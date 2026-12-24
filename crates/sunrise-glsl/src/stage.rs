//! One stage the caller has already preprocessed and written as the Vulkan-flavoured GLSL 450
//! naga reads, parsed and validated ([`compile_stage`]): the entry point of a caller that does
//! its own rewriting (`sunrise-shaders`' Iris/OptiFine programs), where [`crate::translate`] does
//! all of it for a vanilla-format program. The caller keeps its names and its rewrites; this
//! adds only what any GLSL needs from naga:
//! - a few things GL takes and naga's frontend refuses, rewritten where naga points and parsed
//!   again: a scalar's swizzle (`f.x`, GLSL 4.20), a matrix column's component written to
//!   (`m[1].y =`), `min`/`max`/`clamp` of a `uint` and integer literals, a function prototype
//!   declared again;
//! - in the parsed module, a function returning a value that reaches its end returns its type's
//!   zero, and `.length()` of a buffer's runtime-sized array is taken of the array itself;
//! - the resources the author's code declares are moved to their binding in the caller's
//!   [`BindingMap`];
//! - the module is validated with every capability and subgroup operation naga has.
//!
//! Errors name the stage and where [`Source::locate`] says each line came from.

use std::collections::BTreeMap;
use std::fmt::Write;

use naga::ShaderStage;
use naga::front::glsl::{Frontend, InterfaceLimits, Options};
use naga::valid::{Capabilities, ValidationFlags, Validator};

use crate::{Error, Location};

/// Where each resource the author's code declares at a `(group, binding)` (its
/// `layout(set = group, binding = binding)`, group 0 when it names no set) is bound instead.
/// A resource whose `(group, binding)` isn't a key keeps it.
pub type BindingMap = BTreeMap<naga::ResourceBinding, naga::ResourceBinding>;

/// One stage to compile ([`compile_stage`]).
pub struct Source<'a> {
    /// Vertex, fragment or compute: naga has no geometry stage, so a caller runs a geometry
    /// program inside the vertex stage it gives here.
    pub stage: ShaderStage,
    /// The caller's own declarations, first in the stage and at their final bindings: the
    /// [`BindingMap`] leaves what they declare alone.
    pub header: &'a str,
    /// The author's code as the caller wrote it again, with any code of the caller's after it.
    pub code: &'a str,
    /// Where line `n` (from 0) of `header` followed by `code` came from, which an error there
    /// names.
    pub locate: &'a dyn Fn(usize) -> Location,
}

/// How many times a stage is parsed, each parse after the first following a rewrite of one
/// refusal naga's frontend points at; a stage still refused after this many is refused with the
/// errors of its last parse. The bound `sunrise-shaders`' `compile` had (`tries < 256`), moved
/// here with it.
const MAX_PARSES: u32 = 256;

/// `source` parsed under `limits` and validated, the resources its code declares bound through
/// `bindings`. Diagnostics carry `source`'s stage and the caller's line mapping.
pub fn compile_stage(
    source: &Source,
    bindings: &BindingMap,
    limits: InterfaceLimits,
) -> Result<naga::Module, Vec<Error>> {
    let options = Options {
        interface_limits: limits,
        ..Options::from(source.stage)
    };
    let at = |text: &str, span: naga::Span, message: String| {
        let start = span.to_range().map_or(0, |r| r.start);
        let line = text[..start.min(text.len())].matches('\n').count();
        (source.locate)(line)
            .error(message)
            .with_stage(source.stage)
    };
    let mut text = String::with_capacity(source.header.len() + source.code.len());
    text.push_str(source.header);
    text.push_str(source.code);
    #[cfg(target_arch = "wasm32")]
    if text.contains("isinf") {
        text = rewrite_wgsl_isinf(&text);
    }
    let mut parses = 0;
    let mut module = loop {
        parses += 1;
        match Frontend::default().parse(&options, &text) {
            Ok(m) => break m,
            Err(e) => match e.errors.iter().find_map(|e| {
                scalar_swizzle(&text, e)
                    .or_else(|| unsigned_literals(&text, e))
                    .or_else(|| repeated_prototype(&text, e))
            }) {
                Some(fixed) if parses < MAX_PARSES => text = fixed,
                _ => {
                    return Err(e
                        .errors
                        .into_iter()
                        .map(|e| at(&text, e.meta, e.kind.to_string()))
                        .collect());
                }
            },
        }
    };
    end_returns_give_zero(&mut module);
    lengths_of_loaded_arrays(&mut module);
    #[cfg(target_arch = "wasm32")]
    {
        lower_wgsl_unsupported_relational(&mut module);
        lower_switch_fallthrough(&mut module);
    }
    rebind(&mut module, source.header.len(), bindings);
    Validator::new(ValidationFlags::all(), Capabilities::all())
        .subgroup_operations(naga::valid::SubgroupOperationSet::all())
        .subgroup_stages(naga::valid::ShaderStages::all())
        .validate(&module)
        .map_err(|e| {
            let span = e.spans().next().map_or(naga::Span::default(), |(s, _)| *s);
            vec![at(&text, span, validation_message(e.into_inner()))]
        })?;
    Ok(module)
}

/// A validation error with every reason it nests, `: ` between them.
pub(crate) fn validation_message(error: naga::valid::ValidationError) -> String {
    let mut message = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(s) = source {
        write!(message, ": {s}").unwrap();
        source = s.source();
    }
    message
}

/// The globals declared at or after byte `code` of the stage (the author's code) moved to their
/// binding in `bindings`.
fn rebind(module: &mut naga::Module, code: usize, bindings: &BindingMap) {
    let authored: Vec<_> = (module.global_variables.iter())
        .filter(|&(handle, _)| {
            let span = module.global_variables.get_span(handle);
            span.to_range().is_some_and(|r| r.start >= code)
        })
        .map(|(handle, _)| handle)
        .collect();
    for handle in authored {
        let global = &mut module.global_variables[handle];
        if let Some(to) = global.binding.and_then(|b| bindings.get(&b)) {
            global.binding = Some(*to);
        }
    }
}

/// `block.member.length()` of a buffer block's runtime-sized array: naga's frontend loads the
/// array and takes the length of the loaded value, which its validator refuses, since a
/// runtime-sized array can't be loaded. The length is taken of the array's pointer instead. The
/// load's slot becomes that length, and the old length expression a plain conversion of it, so
/// every handle and emitted range stays as it was.
fn lengths_of_loaded_arrays(module: &mut naga::Module) {
    use naga::Expression as E;
    let functions = module.functions.iter_mut().map(|(_, f)| f);
    for f in functions.chain(module.entry_points.iter_mut().map(|e| &mut e.function)) {
        let loads: Vec<_> = f
            .expressions
            .iter()
            .filter_map(|(at, e)| match *e {
                E::ArrayLength(loaded) => match f.expressions[loaded] {
                    E::Load { pointer } => Some((at, loaded, pointer)),
                    _ => None,
                },
                _ => None,
            })
            .collect();
        for (at, loaded, pointer) in loads {
            f.expressions[loaded] = E::ArrayLength(pointer);
            f.expressions[at] = E::As {
                expr: loaded,
                kind: naga::ScalarKind::Uint,
                convert: Some(4),
            };
        }
    }
}

/// GLSL lets a function that returns a value reach its end without a `return`: what it returns
/// then is undefined (GLSL 4.60, 6.1). naga's frontend ends every body that can reach its end
/// with a `return` of no value, which its validator refuses in such a function; those returns
/// give the result type's zero instead.
fn end_returns_give_zero(module: &mut naga::Module) {
    fn fill(block: &mut naga::Block, zero: &mut dyn FnMut() -> naga::Handle<naga::Expression>) {
        // The ends naga's frontend gives a `return` to (`naga::proc::ensure_block_returns`).
        match block.last_mut() {
            Some(naga::Statement::Block(b)) => fill(b, zero),
            Some(naga::Statement::If { accept, reject, .. }) => {
                fill(accept, zero);
                fill(reject, zero);
            }
            Some(naga::Statement::Switch { cases, .. }) => {
                for case in cases.iter_mut().filter(|c| !c.fall_through) {
                    fill(&mut case.body, zero);
                }
            }
            Some(naga::Statement::Return { value }) if value.is_none() => *value = Some(zero()),
            _ => {}
        }
    }
    for (_, f) in module.functions.iter_mut() {
        let Some(ty) = f.result.as_ref().map(|r| r.ty) else {
            continue;
        };
        let (body, expressions) = (&mut f.body, &mut f.expressions);
        let mut made = None;
        fill(body, &mut || {
            *made.get_or_insert_with(|| {
                expressions.append(naga::Expression::ZeroValue(ty), naga::Span::default())
            })
        });
    }
}

/// `text` without the scalar swizzle naga's frontend refused (`e`, GLSL 4.20's `f.x`, `f.xx`): one
/// component dropped, more a vector constructor of the scalar.
fn scalar_swizzle(text: &str, e: &naga::front::glsl::Error) -> Option<String> {
    if !e
        .kind
        .to_string()
        .starts_with("Can't lookup field on this type")
    {
        return None;
    }
    let r = e.meta.to_range()?;
    let field = text.get(r.clone())?.strip_prefix('.')?;
    let one = |c: char| field.chars().all(|f| f == c);
    let indexed = text[..r.start].trim_end().ends_with(']');
    let component = field.len() == 1 && "xyzwrgbastpq".contains(field);
    if field.is_empty()
        || field.len() > 4
        || !(one('x') || one('r') || one('s') || indexed && component)
    {
        return None;
    }
    let mut out = text.to_owned();
    if field.len() == 1 && indexed {
        // A matrix column's component, written to: `m[1].y` as `m[1][1]`.
        let k = "xyzwrgbastpq".find(field).map(|k| k % 4)?;
        out.replace_range(r, &format!("[{k}]"));
    } else if field.len() == 1 {
        out.replace_range(r, "");
    } else {
        let start = expression_start(text, r.start)?;
        out.replace_range(r, ")");
        out.insert_str(start, &format!("vec{}(", field.len()));
    }
    Some(out)
}

/// `text` with the integer literals of the `min`/`max`/`clamp` call naga found ambiguous (`e`)
/// made unsigned: with a `uint` beside them GL takes the `uint` overload.
fn unsigned_literals(text: &str, e: &naga::front::glsl::Error) -> Option<String> {
    let kind = e.kind.to_string();
    let f = kind
        .strip_prefix("Ambiguous best function for '")?
        .trim_end_matches('\'');
    if !matches!(f, "min" | "max" | "clamp") {
        return None;
    }
    let r = e.meta.to_range()?;
    let call = text.get(r.clone())?;
    let b = call.as_bytes();
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'.';
    let mut out = String::with_capacity(call.len() + 8);
    let mut i = 0;
    let mut changed = false;
    while i < b.len() {
        if b[i].is_ascii_digit() && (i == 0 || !word(b[i - 1])) {
            let start = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            out.push_str(&call[start..i]);
            if i == b.len() || !(word(b[i])) {
                out.push('u');
                changed = true;
            }
            continue;
        }
        out.push(b[i] as char);
        i += 1;
    }
    changed.then(|| format!("{}{out}{}", &text[..r.start], &text[r.end..]))
}

/// `text` without the function prototype naga's frontend refused as declared before (`e`): GLSL
/// lets a function be declared again (packs include the same helper's prototype from two
/// files). The prototype and its `;` turn to spaces, keeping lines where they are; one with
/// qualifiers before its type (naga's span starts at the type) is left alone.
fn repeated_prototype(text: &str, e: &naga::front::glsl::Error) -> Option<String> {
    if e.kind.to_string() != "Prototype already defined" {
        return None;
    }
    let r = e.meta.to_range()?;
    let end = r.end + text.get(r.end..)?.find(';')? + 1;
    if !text.get(r.end..end - 1)?.trim().is_empty() {
        return None;
    }
    let before = text.get(..r.start)?.trim_end();
    let line = &before[before.rfind('\n').map_or(0, |n| n + 1)..];
    let boundary =
        before.is_empty() || before.ends_with([';', '}']) || line.trim_start().starts_with('#');
    if !boundary {
        return None;
    }
    let blank: String = text[r.start..end]
        .chars()
        .map(|c| if c == '\n' { '\n' } else { ' ' })
        .collect();
    Some(format!("{}{blank}{}", &text[..r.start], &text[end..]))
}

/// Where the operand that ends right before byte `end` begins: a name, a call or an index (with
/// what it is of), or a bracketed expression.
fn expression_start(text: &str, end: usize) -> Option<usize> {
    let b = text.as_bytes();
    let mut i = end;
    while i > 0 && b[i - 1].is_ascii_whitespace() {
        i -= 1;
    }
    loop {
        match b.get(i.checked_sub(1)?) {
            Some(b')') | Some(b']') => {
                let mut level = 0i32;
                loop {
                    i = i.checked_sub(1)?;
                    match b[i] {
                        b')' | b']' => level += 1,
                        b'(' | b'[' => {
                            level -= 1;
                            if level == 0 {
                                break;
                            }
                        }
                        _ => {}
                    }
                }
            }
            Some(c) if c.is_ascii_alphanumeric() || *c == b'_' || *c == b'.' => i -= 1,
            _ => return Some(i),
        }
        if i == 0 {
            return Some(0);
        }
    }
}


/// Lowers `RelationalFunction::IsNan` in-place to `argument != argument` before WebGPU WGSL
/// emission (`naga::back::wgsl` returns `Err(UnsupportedRelationalFunction(IsNan))`, which
/// `wgpu`'s webgpu backend unwraps). Mutating in-place preserves all handle indices and
/// `Statement::Emit` ranges and works for both `f32` and `vecN<f32>`.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub(crate) fn lower_wgsl_unsupported_relational(module: &mut naga::Module) {
    use naga::{BinaryOperator as BinOp, Expression as E, RelationalFunction as Rel};

    let functions = module.functions.iter_mut().map(|(_, f)| f);
    for f in functions.chain(module.entry_points.iter_mut().map(|e| &mut e.function)) {
        let targets: Vec<_> = f
            .expressions
            .iter()
            .filter_map(|(h, expr)| match *expr {
                E::Relational {
                    fun: Rel::IsNan,
                    argument,
                } => Some((h, argument)),
                _ => None,
            })
            .collect();

        for (handle, argument) in targets {
            f.expressions[handle] = E::Binary {
                op: BinOp::NotEqual,
                left: argument,
                right: argument,
            };
        }
    }
}

/// Replaces whole-word `isinf(` calls with `_sr_wgsl_isinf(` and injects scalar/vector overloads
/// right after `#version ...` so `naga::front::glsl` never emits `RelationalFunction::IsInf`
/// (which `naga::back::wgsl` rejects on WebGPU).
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub(crate) fn rewrite_wgsl_isinf(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len() + 384);
    let mut replaced = false;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"isinf") {
            let prev_ok = i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            let mut j = i + 5;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if prev_ok && j < bytes.len() && bytes[j] == b'(' {
                out.push_str("_sr_wgsl_isinf");
                i += 5;
                replaced = true;
                continue;
            }
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    if !replaced {
        return out;
    }
    const HELPERS: &str = "bool _sr_wgsl_isinf(float x){return (x==x)&&((x-x)!=(x-x));} bvec2 _sr_wgsl_isinf(vec2 x){vec2 d=x-x;return bvec2((x.x==x.x)&&(d.x!=d.x),(x.y==x.y)&&(d.y!=d.y));} bvec3 _sr_wgsl_isinf(vec3 x){vec3 d=x-x;return bvec3((x.x==x.x)&&(d.x!=d.x),(x.y==x.y)&&(d.y!=d.y),(x.z==x.z)&&(d.z!=d.z));} bvec4 _sr_wgsl_isinf(vec4 x){vec4 d=x-x;return bvec4((x.x==x.x)&&(d.x!=d.x),(x.y==x.y)&&(d.y!=d.y),(x.z==x.z)&&(d.z!=d.z),(x.w==x.w)&&(d.w!=d.w));}\n";
    // Insert right after the #version line (or at the start if absent)
    if let Some(vpos) = out.find("#version")
        && let Some(nl) = out[vpos..].find('\n')
    {
        let insert_at = vpos + nl + 1;
        out.insert_str(insert_at, HELPERS);
    } else {
        out.insert_str(0, HELPERS);
    }
    out
}


/// Lowers `Statement::Switch` blocks containing non-empty fall-through cases into a
/// single-iteration `loop` with a boolean fall-through flag (`_sr_sw_ft`).
///
/// `naga::back::wgsl` rejects any non-empty switch case with `fall_through: true`
/// (`Err(Unimplemented("fall-through switch case block"))`). Unlike cloning the target case
/// body (which duplicates `Statement::Emit` ranges and causes WGSL `let _eN = _eN;` self-shadow
/// errors), moving each case body once into sequential `if (_sr_sw_ft || match)` blocks inside
/// a `loop { ... break; }` preserves exact GLSL fall-through and `break`/`continue` semantics
/// with zero duplicated expressions.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub fn lower_switch_fallthrough(module: &mut naga::Module) {
    use naga::{
        BinaryOperator, Block, Expression, Handle, Literal, LocalVariable, Range, Scalar, Span,
        Statement, SwitchValue, Type, TypeInner, UnaryOperator,
    };

    fn block_has_fallthrough_switch(block: &Block) -> bool {
        for stmt in block.iter() {
            match stmt {
                Statement::Block(b) => {
                    if block_has_fallthrough_switch(b) {
                        return true;
                    }
                }
                Statement::If { accept, reject, .. } => {
                    if block_has_fallthrough_switch(accept) || block_has_fallthrough_switch(reject)
                    {
                        return true;
                    }
                }
                Statement::Loop {
                    body, continuing, ..
                } => {
                    if block_has_fallthrough_switch(body)
                        || block_has_fallthrough_switch(continuing)
                    {
                        return true;
                    }
                }
                Statement::Switch { cases, .. } => {
                    if cases
                        .iter()
                        .take(cases.len().saturating_sub(1))
                        .any(|c| c.fall_through && !c.body.is_empty())
                    {
                        return true;
                    }
                    if cases
                        .iter()
                        .any(|c| block_has_fallthrough_switch(&c.body))
                    {
                        return true;
                    }
                }
                _ => {}
            }
        }
        false
    }

    fn contains_outer_continue(block: &Block) -> bool {
        for stmt in block.iter() {
            match stmt {
                Statement::Continue => return true,
                Statement::Block(b) => {
                    if contains_outer_continue(b) {
                        return true;
                    }
                }
                Statement::If { accept, reject, .. } => {
                    if contains_outer_continue(accept) || contains_outer_continue(reject) {
                        return true;
                    }
                }
                Statement::Switch { cases, .. } => {
                    if cases.iter().any(|c| contains_outer_continue(&c.body)) {
                        return true;
                    }
                }
                // Nested loops intercept their own `continue`.
                Statement::Loop { .. } => {}
                _ => {}
            }
        }
        false
    }

    fn rewrite_outer_continue(
        block: &mut Block,
        cont_ptr: Handle<Expression>,
        lit_true: Handle<Expression>,
    ) {
        let old = std::mem::take(block);
        for (stmt, span) in old.span_into_iter() {
            match stmt {
                Statement::Continue => {
                    block.push(
                        Statement::Store {
                            pointer: cont_ptr,
                            value: lit_true,
                        },
                        span,
                    );
                    block.push(Statement::Break, span);
                }
                Statement::Block(mut b) => {
                    rewrite_outer_continue(&mut b, cont_ptr, lit_true);
                    block.push(Statement::Block(b), span);
                }
                Statement::If {
                    condition,
                    mut accept,
                    mut reject,
                } => {
                    rewrite_outer_continue(&mut accept, cont_ptr, lit_true);
                    rewrite_outer_continue(&mut reject, cont_ptr, lit_true);
                    block.push(
                        Statement::If {
                            condition,
                            accept,
                            reject,
                        },
                        span,
                    );
                }
                Statement::Switch {
                    selector,
                    mut cases,
                } => {
                    for c in &mut cases {
                        rewrite_outer_continue(&mut c.body, cont_ptr, lit_true);
                    }
                    block.push(Statement::Switch { selector, cases }, span);
                }
                other => block.push(other, span),
            }
        }
    }

    fn lower_block(
        block: &mut Block,
        f_exprs: &mut naga::Arena<Expression>,
        f_locals: &mut naga::Arena<LocalVariable>,
        bool_ty: Handle<Type>,
    ) {
        let old = std::mem::take(block);
        for (stmt, span) in old.span_into_iter() {
            match stmt {
                Statement::Block(mut b) => {
                    lower_block(&mut b, f_exprs, f_locals, bool_ty);
                    block.push(Statement::Block(b), span);
                }
                Statement::If {
                    condition,
                    mut accept,
                    mut reject,
                } => {
                    lower_block(&mut accept, f_exprs, f_locals, bool_ty);
                    lower_block(&mut reject, f_exprs, f_locals, bool_ty);
                    block.push(
                        Statement::If {
                            condition,
                            accept,
                            reject,
                        },
                        span,
                    );
                }
                Statement::Loop {
                    mut body,
                    mut continuing,
                    break_if,
                } => {
                    lower_block(&mut body, f_exprs, f_locals, bool_ty);
                    lower_block(&mut continuing, f_exprs, f_locals, bool_ty);
                    block.push(
                        Statement::Loop {
                            body,
                            continuing,
                            break_if,
                        },
                        span,
                    );
                }
                Statement::Switch {
                    selector,
                    mut cases,
                } => {
                    for c in &mut cases {
                        lower_block(&mut c.body, f_exprs, f_locals, bool_ty);
                    }
                    if let Some(last) = cases.last_mut() {
                        last.fall_through = false;
                    }
                    let has_non_empty_ft = cases
                        .iter()
                        .take(cases.len().saturating_sub(1))
                        .any(|c| c.fall_through && !c.body.is_empty());
                    if !has_non_empty_ft {
                        block.push(Statement::Switch { selector, cases }, span);
                        continue;
                    }

                    // Group empty fall-through selectors with the case body they lead into.
                    struct Group {
                        selectors: Vec<SwitchValue>,
                        has_default: bool,
                        body: Block,
                        fall_through: bool,
                    }
                    let mut groups: Vec<Group> = Vec::new();
                    let mut pending_selectors: Vec<SwitchValue> = Vec::new();
                    let mut pending_default = false;
                    let total = cases.len();
                    for (idx, c) in cases.into_iter().enumerate() {
                        match c.value {
                            SwitchValue::Default => pending_default = true,
                            v => pending_selectors.push(v),
                        }
                        let is_last = idx + 1 == total;
                        if c.fall_through && c.body.is_empty() && !is_last {
                            continue;
                        }
                        groups.push(Group {
                            selectors: std::mem::take(&mut pending_selectors),
                            has_default: std::mem::take(&mut pending_default),
                            body: c.body,
                            fall_through: c.fall_through && !is_last,
                        });
                    }

                    let has_outer_cont = groups.iter().any(|g| contains_outer_continue(&g.body));

                    let ft_var = f_locals.append(
                        LocalVariable {
                            name: Some("_sr_sw_ft".into()),
                            ty: bool_ty,
                            init: None,
                        },
                        span,
                    );
                    let ft_ptr = f_exprs.append(Expression::LocalVariable(ft_var), span);
                    let lit_false = f_exprs.append(Expression::Literal(Literal::Bool(false)), span);
                    let lit_true = f_exprs.append(Expression::Literal(Literal::Bool(true)), span);

                    let cont_ptr = if has_outer_cont {
                        let cont_var = f_locals.append(
                            LocalVariable {
                                name: Some("_sr_sw_cont".into()),
                                ty: bool_ty,
                                init: None,
                            },
                            span,
                        );
                        let ptr = f_exprs.append(Expression::LocalVariable(cont_var), span);
                        for g in &mut groups {
                            rewrite_outer_continue(&mut g.body, ptr, lit_true);
                        }
                        Some(ptr)
                    } else {
                        None
                    };

                    // Pre-create literal expressions for all switch selector values so they are
                    // never included inside `Statement::Emit` ranges.
                    let mut val_lits: Vec<(SwitchValue, Handle<Expression>)> = Vec::new();
                    let mut get_lit = |v: SwitchValue, exprs: &mut naga::Arena<Expression>| {
                        if let Some(&(_, h)) = val_lits.iter().find(|(sv, _)| *sv == v) {
                            return h;
                        }
                        let lit = match v {
                            SwitchValue::I32(n) => Literal::I32(n),
                            SwitchValue::U32(n) => Literal::U32(n),
                            SwitchValue::Default => Literal::Bool(true),
                        };
                        let h = exprs.append(Expression::Literal(lit), span);
                        val_lits.push((v, h));
                        h
                    };
                    for g in &groups {
                        for &sv in &g.selectors {
                            get_lit(sv, f_exprs);
                        }
                    }

                    let mut replacement = Block::new();
                    replacement.push(
                        Statement::Store {
                            pointer: ft_ptr,
                            value: lit_false,
                        },
                        span,
                    );
                    if let Some(cptr) = cont_ptr {
                        replacement.push(
                            Statement::Store {
                                pointer: cptr,
                                value: lit_false,
                            },
                            span,
                        );
                    }

                    let all_group_selectors: Vec<Vec<SwitchValue>> =
                        groups.iter().map(|g| g.selectors.clone()).collect();

                    let mut loop_body = Block::new();
                    for (g_idx, g) in groups.into_iter().enumerate() {
                        let mut first_emitted: Option<Handle<Expression>> = None;
                        let mut last_emitted: Option<Handle<Expression>> = None;
                        let mut push_emit_expr =
                            |exprs: &mut naga::Arena<Expression>, e: Expression| {
                                let h = exprs.append(e, span);
                                if first_emitted.is_none() {
                                    first_emitted = Some(h);
                                }
                                last_emitted = Some(h);
                                h
                            };

                        let match_expr = if g.has_default {
                            let other_vals: Vec<SwitchValue> = all_group_selectors
                                .iter()
                                .enumerate()
                                .filter(|&(i, _)| i != g_idx)
                                .flat_map(|(_, vs)| vs.iter().copied())
                                .collect();
                            if other_vals.is_empty() {
                                lit_true
                            } else {
                                let mut any_other: Option<Handle<Expression>> = None;
                                for sv in other_vals {
                                    let lit_h = get_lit(sv, f_exprs);
                                    let eq = push_emit_expr(
                                        f_exprs,
                                        Expression::Binary {
                                            op: BinaryOperator::Equal,
                                            left: selector,
                                            right: lit_h,
                                        },
                                    );
                                    any_other = Some(match any_other {
                                        None => eq,
                                        Some(prev) => push_emit_expr(
                                            f_exprs,
                                            Expression::Binary {
                                                op: BinaryOperator::LogicalOr,
                                                left: prev,
                                                right: eq,
                                            },
                                        ),
                                    });
                                }
                                push_emit_expr(
                                    f_exprs,
                                    Expression::Unary {
                                        op: UnaryOperator::LogicalNot,
                                        expr: any_other.unwrap(),
                                    },
                                )
                            }
                        } else if g.selectors.is_empty() {
                            lit_false
                        } else {
                            let mut any_match: Option<Handle<Expression>> = None;
                            for sv in g.selectors {
                                let lit_h = get_lit(sv, f_exprs);
                                let eq = push_emit_expr(
                                    f_exprs,
                                    Expression::Binary {
                                        op: BinaryOperator::Equal,
                                        left: selector,
                                        right: lit_h,
                                    },
                                );
                                any_match = Some(match any_match {
                                    None => eq,
                                    Some(prev) => push_emit_expr(
                                        f_exprs,
                                        Expression::Binary {
                                            op: BinaryOperator::LogicalOr,
                                            left: prev,
                                            right: eq,
                                        },
                                    ),
                                });
                            }
                            any_match.unwrap()
                        };

                        let cond = if g_idx > 0 {
                            let ft_val = push_emit_expr(
                                f_exprs,
                                Expression::Load { pointer: ft_ptr },
                            );
                            push_emit_expr(
                                f_exprs,
                                Expression::Binary {
                                    op: BinaryOperator::LogicalOr,
                                    left: ft_val,
                                    right: match_expr,
                                },
                            )
                        } else {
                            match_expr
                        };

                        if let (Some(first), Some(last)) = (first_emitted, last_emitted) {
                            loop_body.push(
                                Statement::Emit(Range::new_from_bounds(first, last)),
                                span,
                            );
                        }

                        let mut accept = g.body;
                        let terminates = matches!(
                            accept.last(),
                            Some(
                                Statement::Return { .. }
                                    | Statement::Break
                                    | Statement::Continue
                                    | Statement::Kill
                            )
                        );
                        if !terminates {
                            if g.fall_through {
                                accept.push(
                                    Statement::Store {
                                        pointer: ft_ptr,
                                        value: lit_true,
                                    },
                                    span,
                                );
                            } else {
                                accept.push(Statement::Break, span);
                            }
                        }
                        loop_body.push(
                            Statement::If {
                                condition: cond,
                                accept,
                                reject: Block::new(),
                            },
                            span,
                        );
                    }
                    loop_body.push(Statement::Break, span);

                    replacement.push(
                        Statement::Loop {
                            body: loop_body,
                            continuing: Block::new(),
                            break_if: None,
                        },
                        span,
                    );

                    if let Some(cptr) = cont_ptr {
                        let c_val = f_exprs.append(Expression::Load { pointer: cptr }, span);
                        replacement.push(
                            Statement::Emit(Range::new_from_bounds(c_val, c_val)),
                            span,
                        );
                        let mut cont_block = Block::new();
                        cont_block.push(Statement::Continue, span);
                        replacement.push(
                            Statement::If {
                                condition: c_val,
                                accept: cont_block,
                                reject: Block::new(),
                            },
                            span,
                        );
                    }

                    block.push(Statement::Block(replacement), span);
                }
                other => block.push(other, span),
            }
        }
    }

    let any_ft = module
        .functions
        .iter()
        .any(|(_, f)| block_has_fallthrough_switch(&f.body))
        || module
            .entry_points
            .iter()
            .any(|ep| block_has_fallthrough_switch(&ep.function.body));
    if !any_ft {
        return;
    }

    let bool_ty = module.types.insert(
        Type {
            name: None,
            inner: TypeInner::Scalar(Scalar::BOOL),
        },
        Span::default(),
    );

    for (_, f) in module.functions.iter_mut() {
        if block_has_fallthrough_switch(&f.body) {
            lower_block(&mut f.body, &mut f.expressions, &mut f.local_variables, bool_ty);
            // WGSL's Tint validator cannot always prove a lowered switch-loop
            // returns on every path; append an unreachable zero-value return so
            // non-void functions always satisfy WGSL's static return check.
            if let Some(res) = &f.result {
                if !matches!(f.body.last(), Some(Statement::Return { .. })) {
                    let zero = f.expressions.append(Expression::ZeroValue(res.ty), Span::default());
                    f.body.push(Statement::Return { value: Some(zero) }, Span::default());
                }
            }
        }
    }
    for ep in module.entry_points.iter_mut() {
        if block_has_fallthrough_switch(&ep.function.body) {
            lower_block(
                &mut ep.function.body,
                &mut ep.function.expressions,
                &mut ep.function.local_variables,
                bool_ty,
            );
        }
    }
}

#[cfg(test)]
#[path = "stage_tests.rs"]
mod tests;
