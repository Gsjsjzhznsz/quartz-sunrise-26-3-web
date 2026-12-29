//! Auto-generated Sunrise Wire ABI v2: host dispatcher (`wire_v2_host.rs`) and
//! guest proxy (`wire_v2_guest.rs`) derived directly from `crates/sunrise-mod-vocab/src/host/*.rs`.
//!
//! Both sides share deterministic `u32` opcodes and a 64-bit `WIRE_V2_ABI_FINGERPRINT`
//! so host and dynamically loaded WASM mods stay 100% in sync without hand-written
//! opcode tables.
use crate::host::{Area, Tier};
use quote::ToTokens;
use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::fs;
use std::path::Path;
use syn::{FnArg, GenericArgument, PathArguments, ReturnType, Signature, Type};

pub(crate) const HOST_OUTPUT: &str = "wire_v2_host.rs";
pub(crate) const GUEST_OUTPUT: &str = "wire_v2_guest.rs";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ScopeKind {
    HostRef,
    HostMut,
    ServerRef,
    ServerMut,
    ClientRef,
    ClientMut,
    BackendRef,
    BackendMut,
    ClientBackendMut,
    DrawMut,
    DrawRef,
    RegistrarMut,
}

#[derive(Clone, Debug)]
enum ParamKind {
    Owned(String),
    Ref(String),
    Str,
    OptStr,
    OptRef(String),
    Slice(String),
    StrSlice,
    OptSlice(String),
}

#[derive(Clone, Debug)]
enum ReturnKind {
    Unit,
    Owned(String),
    RefStr,
    OptRefStr,
}

struct WireMethod {
    opcode: u32,
    scope: ScopeKind,
    trait_name: String,
    trait_path: String,
    method_name: String,
    sig: Signature,
    params: Vec<(String, ParamKind)>,
    ret: ReturnKind,
}

/// FNV-1a 64-bit hash update.
fn fnv1a_update(mut h: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01B3);
    }
    h
}

/// Collect type names marked with `// no wire` across `crates/sunrise-mod-vocab/src/`.
fn collect_no_wire_types(root: &Path) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    for builtin in [
        "Path",
        "PathBuf",
        "Value",
        "Map",
        "RawValue",
        "Instant",
        "SystemTime",
        "Any",
        "Vec2",
        "Vec3",
        "Vec4",
        "DVec2",
        "DVec3",
        "DVec4",
        "IVec2",
        "IVec3",
        "IVec4",
        "UVec2",
        "UVec3",
        "UVec4",
        "Mat3",
        "Mat4",
        "Quat",
        "BackendRef",
        "BackendMutRef",
        "ClientBackendMutRef",
        "WireError",
        "Writer",
        "Reader",
        "WireSchema",
        "Registrar",
        "CapabilityProviders",
        "AttachmentStore",
        "ScreenWidgets",
        "ServerReloadResources",
        "GuiCanvas",
        "TooltipFont",
        "TransactionContext",
        "TransactionScopeError",
        "ScratchScopeError",
        "TransactionUnavailable",
        "InvalidTransactionContext",
        "WorldRenderView",
        "DrawContext",
        "Host",
        "ServerHost",
        "ClientHost",
        "Backend",
        "BackendMut",
        "ClientBackendMut",
    ] {
        set.insert(builtin.to_owned());
    }

    let vocab_src = root.join("crates/sunrise-mod-vocab/src");
    scan_dir_for_no_wire(&vocab_src, &mut set);
    for session_key in [
        "BlockKey",
        "BlockEntityTypeKey",
        "ItemKey",
        "FluidKey",
        "EffectKey",
        "DimensionKey",
    ] {
        set.remove(session_key);
    }
    set
}

fn scan_dir_for_no_wire(dir: &Path, out: &mut BTreeSet<String>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            scan_dir_for_no_wire(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let lines: Vec<&str> = text.lines().collect();
            for (i, line) in lines.iter().enumerate() {
                if !line.contains("// no wire") {
                    continue;
                }
                for next in lines.iter().skip(i + 1).take(20) {
                    let trimmed = next.trim();
                    let mut matched = false;
                    for kw in ["pub struct ", "pub enum ", "pub type "] {
                        if let Some(rest) = trimmed.strip_prefix(kw) {
                            let ident: String = rest
                                .chars()
                                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                                .collect();
                            if !ident.is_empty() {
                                out.insert(ident);
                            }
                            matched = true;
                            break;
                        }
                    }
                    if matched {
                        break;
                    }
                    if !(trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with("#[")) {
                        break;
                    }
                }
            }
        }
    }
}

fn type_tokens(ty: &Type) -> String {
    ty.to_token_stream().to_string()
}

fn is_str_type(ty: &Type) -> bool {
    matches!(ty, Type::Path(p) if p.qself.is_none() && p.path.is_ident("str"))
}

fn is_wire_owned_type(ty: &Type, no_wire: &BTreeSet<String>) -> bool {
    match ty {
        Type::Tuple(t) => t.elems.iter().all(|e| is_wire_owned_type(e, no_wire)),
        Type::Array(a) => is_wire_owned_type(&a.elem, no_wire),
        Type::Path(p) => {
            if p.qself.is_some() {
                return false;
            }
            let Some(last) = p.path.segments.last() else {
                return false;
            };
            let name = last.ident.to_string();
            if name == "str" || name == "Self" || no_wire.contains(&name) {
                return false;
            }
            // Reject std::path::*, serde_json::*, glam::* qualified paths
            if p.path.segments.len() > 1 {
                let first = p.path.segments.first().unwrap().ident.to_string();
                if matches!(first.as_str(), "glam" | "serde_json" | "bytemuck") {
                    return false;
                }
                let full = p.path.to_token_stream().to_string().replace(' ', "");
                if full.contains("path::Path") || full.contains("sync::atomic") {
                    return false;
                }
            }
            match &last.arguments {
                PathArguments::None => true,
                PathArguments::AngleBracketed(ab) => ab.args.iter().all(|arg| match arg {
                    GenericArgument::Type(inner) => is_wire_owned_type(inner, no_wire),
                    GenericArgument::Const(_) => true,
                    _ => false,
                }),
                PathArguments::Parenthesized(_) => false,
            }
        }
        _ => false,
    }
}

fn unwrap_option(ty: &Type) -> Option<&Type> {
    let Type::Path(p) = ty else { return None };
    let last = p.path.segments.last()?;
    if last.ident != "Option" {
        return None;
    }
    let PathArguments::AngleBracketed(ab) = &last.arguments else {
        return None;
    };
    if ab.args.len() != 1 {
        return None;
    }
    match ab.args.first()? {
        GenericArgument::Type(inner) => Some(inner),
        _ => None,
    }
}

fn classify_param(ty: &Type, no_wire: &BTreeSet<String>) -> Option<ParamKind> {
    if is_wire_owned_type(ty, no_wire) {
        return Some(ParamKind::Owned(type_tokens(ty)));
    }
    if let Type::Reference(r) = ty {
        if r.mutability.is_some() {
            return None;
        }
        if is_str_type(&r.elem) {
            return Some(ParamKind::Str);
        }
        if let Type::Slice(s) = &*r.elem {
            if let Type::Reference(er) = &*s.elem {
                if er.mutability.is_none() && is_str_type(&er.elem) {
                    return Some(ParamKind::StrSlice);
                }
                return None;
            }
            if is_wire_owned_type(&s.elem, no_wire) {
                return Some(ParamKind::Slice(type_tokens(&s.elem)));
            }
            return None;
        }
        if is_wire_owned_type(&r.elem, no_wire) {
            return Some(ParamKind::Ref(type_tokens(&r.elem)));
        }
        return None;
    }
    if let Some(inner) = unwrap_option(ty) {
        if let Type::Reference(r) = inner {
            if r.mutability.is_some() {
                return None;
            }
            if is_str_type(&r.elem) {
                return Some(ParamKind::OptStr);
            }
            if let Type::Slice(s) = &*r.elem {
                if is_wire_owned_type(&s.elem, no_wire) {
                    return Some(ParamKind::OptSlice(type_tokens(&s.elem)));
                }
                return None;
            }
            if is_wire_owned_type(&r.elem, no_wire) {
                return Some(ParamKind::OptRef(type_tokens(&r.elem)));
            }
        }
    }
    None
}

fn classify_return(ret: &ReturnType, no_wire: &BTreeSet<String>) -> Option<ReturnKind> {
    let ReturnType::Type(_, ty) = ret else {
        return Some(ReturnKind::Unit);
    };
    if let Type::Tuple(t) = &**ty {
        if t.elems.is_empty() {
            return Some(ReturnKind::Unit);
        }
    }
    if is_wire_owned_type(ty, no_wire) {
        return Some(ReturnKind::Owned(type_tokens(ty)));
    }
    if let Type::Reference(r) = &**ty {
        if r.mutability.is_none() && is_str_type(&r.elem) {
            return Some(ReturnKind::RefStr);
        }
    }
    if let Some(inner) = unwrap_option(ty) {
        if let Type::Reference(r) = inner {
            if r.mutability.is_none() && is_str_type(&r.elem) {
                return Some(ReturnKind::OptRefStr);
            }
        }
    }
    None
}

fn has_non_lifetime_generics(sig: &Signature) -> bool {
    sig.generics
        .params
        .iter()
        .any(|p| !matches!(p, syn::GenericParam::Lifetime(_)))
}

fn receiver_mut(sig: &Signature) -> Option<bool> {
    match sig.inputs.first()? {
        FnArg::Receiver(r) => Some(r.mutability.is_some()),
        _ => None,
    }
}

fn parse_draw_context_methods(root: &Path) -> Vec<Signature> {
    let path = root.join("crates/sunrise-mod-vocab/src/host/draw.rs");
    let Ok(text) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(file) = syn::parse_file(&text) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in file.items {
        if let syn::Item::Trait(tr) = item {
            if tr.ident == "DrawContext" {
                for member in tr.items {
                    if let syn::TraitItem::Fn(m) = member {
                        out.push(m.sig);
                    }
                }
            }
        }
    }
    out
}

struct RegistrarTraitDef {
    trait_name: String,
    trait_path: String,
    methods: Vec<Signature>,
}

/// Special trait-object Registrar methods that forward their serializable
/// metadata (names / keys) to the host and attach a host-side proxy.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum SpecialRegistrarOp {
    AddRecipeSerializer,
    AttachBlockEntityPart,
    AttachBlockPart,
    AttachBlockPartTag,
    AttachItemPart,
}

impl SpecialRegistrarOp {
    const ALL: &'static [(Self, &'static str, &'static str)] = &[
        (Self::AddRecipeSerializer, "RecipeSerializersRegistrar", "add_recipe_serializer"),
        (Self::AttachBlockEntityPart, "BlockEntitiesRegistrar", "attach_block_entity_part"),
        (Self::AttachBlockPart, "BlocksRegistrar", "attach_block_part"),
        (Self::AttachBlockPartTag, "BlocksRegistrar", "attach_block_part_tag"),
        (Self::AttachItemPart, "ItemsRegistrar", "attach_item_part"),
    ];

    fn lookup(trait_name: &str, method_name: &str) -> Option<Self> {
        Self::ALL.iter().find_map(|&(op, tn, mn)| {
            (tn == trait_name && mn == method_name).then_some(op)
        })
    }
}

fn parse_registrar_traits(root: &Path) -> Vec<RegistrarTraitDef> {
    let dir = root.join("crates/sunrise-mod-vocab/src/parts");
    let mut files: Vec<_> = fs::read_dir(&dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("rs"))
        .collect();
    files.sort();
    let mut out = Vec::new();
    for path in files {
        let Ok(src) = fs::read_to_string(&path) else { continue };
        let Ok(file) = syn::parse_file(&src) else { continue };
        for item in file.items {
            if let syn::Item::Trait(tr) = item {
                let name = tr.ident.to_string();
                if name.ends_with("Registrar") && name != "Registrar" {
                    let methods = tr
                        .items
                        .into_iter()
                        .filter_map(|it| match it {
                            syn::TraitItem::Fn(f) => Some(f.sig),
                            _ => None,
                        })
                        .collect();
                    out.push(RegistrarTraitDef {
                        trait_path: format!("crate::parts::{name}"),
                        trait_name: name,
                        methods,
                    });
                }
            }
        }
    }
    out
}

fn collect_methods(root: &Path, areas: &[Area]) -> (Vec<WireMethod>, Vec<RegistrarTraitDef>, Vec<(SpecialRegistrarOp, u32)>, u64) {
    let no_wire = collect_no_wire_types(root);
    let mut methods = Vec::new();
    let mut next_opcode: u32 = 1;
    let mut fp: u64 = 0xcbf2_9ce4_8422_2325;
    fp = fnv1a_update(fp, b"sunrise-wire-v2-abi-2026");

    let mut try_push = |scope: ScopeKind,
                                            trait_name: String,
                        trait_path: String,
                        sig: &Signature| {
        if has_non_lifetime_generics(sig) {
            return;
        }
        let Some(_is_mut) = receiver_mut(sig) else {
            return;
        };
        let mut params = Vec::new();
        for (idx, arg) in sig.inputs.iter().skip(1).enumerate() {
            let FnArg::Typed(pat_ty) = arg else {
                return;
            };
            let Some(kind) = classify_param(&pat_ty.ty, &no_wire) else {
                return;
            };
            params.push((format!("a{idx}"), kind));
        }
        let Some(ret) = classify_return(&sig.output, &no_wire) else {
            return;
        };
        let method_name = sig.ident.to_string();
        let opcode = next_opcode;
        next_opcode += 1;

        fp = fnv1a_update(fp, &opcode.to_le_bytes());
        fp = fnv1a_update(fp, trait_name.as_bytes());
        fp = fnv1a_update(fp, b"::");
        fp = fnv1a_update(fp, method_name.as_bytes());
        fp = fnv1a_update(fp, b"(");
        for (_, p) in &params {
            fp = fnv1a_update(fp, format!("{p:?},").as_bytes());
        }
        fp = fnv1a_update(fp, b")->");
        fp = fnv1a_update(fp, format!("{ret:?};").as_bytes());

        methods.push(WireMethod {
            opcode,
            scope,
            trait_name,
            trait_path,
            method_name,
            sig: sig.clone(),
            params,
            ret,
        });
    };

    for area in areas {
        for tier in Tier::ALL {
            let Some(entries) = area.tiers.get(&tier) else {
                continue;
            };
            let trait_name = area.trait_name(tier);
            let trait_path = area.trait_path(tier);
            for entry in entries {
                let is_mut = receiver_mut(&entry.sig).unwrap_or(false);
                let scope = match tier {
                    Tier::Host => {
                        if is_mut {
                            ScopeKind::HostMut
                        } else {
                            ScopeKind::HostRef
                        }
                    }
                    Tier::ServerHost => {
                        if is_mut {
                            ScopeKind::ServerMut
                        } else {
                            ScopeKind::ServerRef
                        }
                    }
                    Tier::ClientHost => {
                        if is_mut {
                            ScopeKind::ClientMut
                        } else {
                            ScopeKind::ClientRef
                        }
                    }
                    Tier::Backend | Tier::ClientBackend => ScopeKind::BackendRef,
                    Tier::BackendMut => ScopeKind::BackendMut,
                    Tier::ClientBackendMut => ScopeKind::ClientBackendMut,
                };
                try_push(
                    scope,
                    trait_name.clone(),
                    trait_path.clone(),
                    &entry.sig,
                );
            }
        }
    }

    for sig in parse_draw_context_methods(root) {
        let is_mut = receiver_mut(&sig).unwrap_or(false);
        let scope = if is_mut {
            ScopeKind::DrawMut
        } else {
            ScopeKind::DrawRef
        };
        try_push(
            scope,
            "DrawContext".to_owned(),
            "crate::host::draw::DrawContext".to_owned(),
            &sig,
        );
    }

    let registrars = parse_registrar_traits(root);
    for reg in &registrars {
        for sig in &reg.methods {
            if SpecialRegistrarOp::lookup(&reg.trait_name, &sig.ident.to_string()).is_some() {
                continue;
            }
            try_push(
                ScopeKind::RegistrarMut,
                reg.trait_name.clone(),
                reg.trait_path.clone(),
                sig,
            );
        }
    }

    let special_base = (methods.len() as u32) + 1;
    let mut special_ops = Vec::new();
    for (idx, &(kind, tn, mn)) in SpecialRegistrarOp::ALL.iter().enumerate() {
        let op = special_base + idx as u32;
        fp = fnv1a_update(fp, tn.as_bytes());
        fp = fnv1a_update(fp, b"::");
        fp = fnv1a_update(fp, mn.as_bytes());
        fp = fnv1a_update(fp, &op.to_le_bytes());
        special_ops.push((kind, op));
    }

    (methods, registrars, special_ops, fp)
}

fn emit_host(methods: &[WireMethod], special_ops: &[(SpecialRegistrarOp, u32)], fp: u64) -> String {
    let mut s = String::with_capacity(256 * 1024);
    s.push_str(
        "// @generated by sunrise-mod-api-gen (wire_v2); do not edit.\n\
         use crate::*;\n\
         use crate::wire::{Reader, Wire, WireError, Writer};\n\n",
    );
    let _ = writeln!(
        s,
        "/// 64-bit ABI fingerprint shared between host dispatcher and WASM guest.\n\
         pub const WIRE_V2_ABI_FINGERPRINT: u64 = 0x{fp:016x}u64;\n\
         /// Total number of auto-generated Wire v2 host opcodes.\n\
         pub const WIRE_V2_OPCODE_COUNT: u32 = {};\n",
        methods.len()
    );
    s.push_str(
        "/// Error returned when dispatching a Wire v2 host opcode.\n\
         #[derive(Clone, Copy, Debug, PartialEq, Eq)]\n\
         pub enum WireV2HostError {\n\
             UnknownOpcode(u32),\n\
             ScopeUnavailable,\n\
             Decode(WireError),\n\
         }\n\n\
         /// Active engine host handles available during a WASM hook invocation.\n\
         struct WireV2ProxyBlockPart;\n\
         impl crate::BlockPart for WireV2ProxyBlockPart {\n\
             fn block_subscribed(&self) -> &'static [Option<crate::HookId>] { &[] }\n\
         }\n\
         struct WireV2ProxyBlockEntityPart;\n\
         impl crate::BlockPart for WireV2ProxyBlockEntityPart {\n\
             fn block_subscribed(&self) -> &'static [Option<crate::HookId>] { &[] }\n\
         }\n\
         impl crate::BlockEntityPart for WireV2ProxyBlockEntityPart {\n\
             fn block_entity_subscribed(&self) -> &'static [Option<crate::HookId>] { &[] }\n\
         }\n\
         struct WireV2ProxyItemPart;\n\
         impl crate::ItemPart for WireV2ProxyItemPart {\n\
             fn item_subscribed(&self) -> &'static [Option<crate::HookId>] { &[] }\n\
         }\n\
         fn intern_host_str(s: String) -> &'static str {\n\
             use std::collections::HashSet;\n\
             use std::sync::{Mutex, OnceLock};\n\
             static POOL: OnceLock<Mutex<HashSet<&'static str>>> = OnceLock::new();\n\
             let pool = POOL.get_or_init(|| Mutex::new(HashSet::new()));\n\
             let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());\n\
             if let Some(&existing) = guard.get(s.as_str()) { return existing; }\n\
             let leaked: &'static str = Box::leak(s.into_boxed_str());\n\
             guard.insert(leaked);\n\
             leaked\n\
         }\n\n\
         pub struct WireV2HostScope<'a> {\n\
             pub host: Option<&'a dyn crate::Host>,\n\
             pub host_mut: Option<&'a mut dyn crate::Host>,\n\
             pub server_ref: Option<&'a dyn crate::ServerHost>,\n\
             pub server: Option<&'a mut dyn crate::ServerHost>,\n\
             pub client_ref: Option<&'a dyn crate::ClientHost>,\n\
             pub client: Option<&'a mut dyn crate::ClientHost>,\n\
             pub draw: Option<&'a mut dyn crate::DrawContext>,\n\
             pub registrar: Option<&'a mut dyn crate::Registrar>,\n\
         }\n\n\
         impl<'a> WireV2HostScope<'a> {\n\
             fn as_host(&self) -> Option<&dyn crate::Host> {\n\
                 if let Some(h) = self.host { return Some(h); }\n\
                 if let Some(h) = self.host_mut.as_deref() { return Some(h); }\n\
                 if let Some(h) = self.server.as_deref() { return Some(h); }\n\
                 if let Some(h) = self.server_ref { return Some(h); }\n\
                 if let Some(h) = self.client.as_deref() { return Some(h); }\n\
                 if let Some(h) = self.client_ref { return Some(h); }\n\
                 None\n\
             }\n\
             fn as_server_ref(&self) -> Option<&dyn crate::ServerHost> {\n\
                 if let Some(h) = self.server.as_deref() { return Some(h); }\n\
                 self.server_ref\n\
             }\n\
             fn as_client_ref(&self) -> Option<&dyn crate::ClientHost> {\n\
                 if let Some(h) = self.client.as_deref() { return Some(h); }\n\
                 self.client_ref\n\
             }\n\
             fn as_host_mut(&mut self) -> Option<&mut dyn crate::Host> {\n\
                 if let Some(h) = self.host_mut.as_deref_mut() { return Some(h); }\n\
                 if let Some(h) = self.server.as_deref_mut() { return Some(h); }\n\
                 if let Some(h) = self.client.as_deref_mut() { return Some(h); }\n\
                 None\n\
             }\n\
             fn as_backend(&self) -> Option<crate::BackendRef<'_>> {\n\
                 self.as_host().and_then(|h| h.backend())\n\
             }\n\
             fn as_backend_mut(&mut self) -> Option<crate::BackendMutRef<'_>> {\n\
                 self.server.as_deref_mut().and_then(|h| h.backend_mut())\n\
             }\n\
             fn as_client_backend_mut(&mut self) -> Option<crate::ClientBackendMutRef<'_>> {\n\
                 self.client.as_deref_mut().and_then(|h| h.client_backend_mut())\n\
             }\n\
         }\n\n\
         /// Dispatch a Wire v2 host opcode against the active scope.\n\
         pub fn dispatch_wire_v2_host(\n\
             op: u32,\n\
             req: &[u8],\n\
             scope: &mut WireV2HostScope<'_>,\n\
         ) -> Result<Vec<u8>, WireV2HostError> {\n\
             let mut r = Reader::new(req);\n\
             let mut w = Writer::new();\n\
             match op {\n",
    );

    for m in methods {
        let _ = writeln!(s, "        {} => {{", m.opcode);
        // Decode params
        for (name, kind) in &m.params {
            match kind {
                ParamKind::Owned(ty) | ParamKind::Ref(ty) => {
                    let _ = writeln!(
                        s,
                        "            let {name}: {ty} = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;"
                    );
                }
                ParamKind::Str => {
                    let _ = writeln!(
                        s,
                        "            let {name}: String = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;"
                    );
                }
                ParamKind::OptStr => {
                    let _ = writeln!(
                        s,
                        "            let {name}: Option<String> = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;"
                    );
                }
                ParamKind::OptRef(ty) => {
                    let _ = writeln!(
                        s,
                        "            let {name}: Option<{ty}> = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;"
                    );
                }
                ParamKind::Slice(ty) => {
                    let _ = writeln!(
                        s,
                        "            let {name}: Vec<{ty}> = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;"
                    );
                }
                ParamKind::StrSlice => {
                    let _ = writeln!(
                        s,
                        "            let {name}_owned: Vec<String> = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;\n\
                         let {name}: Vec<&str> = {name}_owned.iter().map(String::as_str).collect();"
                    );
                }
                ParamKind::OptSlice(ty) => {
                    let _ = writeln!(
                        s,
                        "            let {name}: Option<Vec<{ty}>> = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;"
                    );
                }
            }
        }

        // Acquire receiver
        let recv_expr = match m.scope {
            ScopeKind::HostRef => "let __recv = scope.as_host().ok_or(WireV2HostError::ScopeUnavailable)?;",
            ScopeKind::HostMut => "let __recv = scope.as_host_mut().ok_or(WireV2HostError::ScopeUnavailable)?;",
            ScopeKind::ServerRef => "let __recv = scope.as_server_ref().ok_or(WireV2HostError::ScopeUnavailable)?;",
            ScopeKind::ServerMut => "let __recv = scope.server.as_deref_mut().ok_or(WireV2HostError::ScopeUnavailable)?;",
            ScopeKind::ClientRef => "let __recv = scope.as_client_ref().ok_or(WireV2HostError::ScopeUnavailable)?;",
            ScopeKind::ClientMut => "let __recv = scope.client.as_deref_mut().ok_or(WireV2HostError::ScopeUnavailable)?;",
            ScopeKind::BackendRef => "let __b = scope.as_backend().ok_or(WireV2HostError::ScopeUnavailable)?;\n            let __recv = __b.inner;",
            ScopeKind::BackendMut => "let __b = scope.as_backend_mut().ok_or(WireV2HostError::ScopeUnavailable)?;\n            let __recv = __b.inner;",
            ScopeKind::ClientBackendMut => "let __b = scope.as_client_backend_mut().ok_or(WireV2HostError::ScopeUnavailable)?;\n            let __recv = __b.inner;",
            ScopeKind::DrawMut => "let __recv = scope.draw.as_deref_mut().ok_or(WireV2HostError::ScopeUnavailable)?;",
            ScopeKind::DrawRef => "let __recv = scope.draw.as_deref().ok_or(WireV2HostError::ScopeUnavailable)?;",
            ScopeKind::RegistrarMut => "let __recv = scope.registrar.as_deref_mut().ok_or(WireV2HostError::ScopeUnavailable)?;",
        };
        let _ = writeln!(s, "            {recv_expr}");

        // Build call args
        let mut call_args = String::new();
        for (i, (name, kind)) in m.params.iter().enumerate() {
            if i > 0 {
                call_args.push_str(", ");
            }
            match kind {
                ParamKind::Owned(_) => call_args.push_str(name),
                ParamKind::Ref(_) => {
                    let _ = write!(call_args, "&{name}");
                }
                ParamKind::Str => {
                    let _ = write!(call_args, "{name}.as_str()");
                }
                ParamKind::OptStr => {
                    let _ = write!(call_args, "{name}.as_deref()");
                }
                ParamKind::OptRef(_) => {
                    let _ = write!(call_args, "{name}.as_ref()");
                }
                ParamKind::Slice(_) | ParamKind::StrSlice => {
                    let _ = write!(call_args, "{name}.as_slice()");
                }
                ParamKind::OptSlice(_) => {
                    let _ = write!(call_args, "{name}.as_deref()");
                }
            }
        }

        let call = format!("{}::{}(__recv{}{call_args})", m.trait_path, m.method_name, if call_args.is_empty() { "" } else { ", " });
        match &m.ret {
            ReturnKind::Unit => {
                let _ = writeln!(s, "            {call};");
            }
            ReturnKind::Owned(_) => {
                let _ = writeln!(s, "            let __res = {call};\n            Wire::put(&__res, &mut w);");
            }
            ReturnKind::RefStr => {
                let _ = writeln!(s, "            let __res: &str = {call};\n            w.put_str(__res);");
            }
            ReturnKind::OptRefStr => {
                let _ = writeln!(
                    s,
                    "            let __res: Option<&str> = {call};\n\
                     match __res {{\n\
                         Some(__s) => {{ Wire::put(&1u8, &mut w); w.put_str(__s); }}\n\
                         None => {{ Wire::put(&0u8, &mut w); }}\n\
                     }}"
                );
            }
        }
        s.push_str("            Ok(w.into_bytes())\n        }\n");
    }

    for &(kind, op) in special_ops {
        let _ = writeln!(s, "        {op} => {{");
        s.push_str("            let __recv = scope.registrar.as_deref_mut().ok_or(WireV2HostError::ScopeUnavailable)?;
");
        match kind {
            SpecialRegistrarOp::AddRecipeSerializer => {
                s.push_str(
                    "            let a0: String = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     let a1: String = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     __recv.register_raw_recipe_serializer(&a0, &a1);
"
                );
            }
            SpecialRegistrarOp::AttachBlockEntityPart => {
                s.push_str(
                    "            let a0: crate::BlockEntityTypeKey = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     let a1: String = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     let _ = crate::parts::BlockEntitiesRegistrar::attach_block_entity_part(__recv, &a0, intern_host_str(a1), std::sync::Arc::new(WireV2ProxyBlockEntityPart));
"
                );
            }
            SpecialRegistrarOp::AttachBlockPart => {
                s.push_str(
                    "            let a0: crate::BlockKey = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     let a1: String = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     crate::parts::BlocksRegistrar::attach_block_part(__recv, a0, intern_host_str(a1), std::sync::Arc::new(WireV2ProxyBlockPart));
"
                );
            }
            SpecialRegistrarOp::AttachBlockPartTag => {
                s.push_str(
                    "            let a0: String = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     let a1: String = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     crate::parts::BlocksRegistrar::attach_block_part_tag(__recv, &a0, intern_host_str(a1), std::sync::Arc::new(WireV2ProxyBlockPart));
"
                );
            }
            SpecialRegistrarOp::AttachItemPart => {
                s.push_str(
                    "            let a0: crate::ItemKey = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     let a1: String = Wire::take(&mut r).map_err(WireV2HostError::Decode)?;
                     crate::parts::ItemsRegistrar::attach_item_part(__recv, a0, intern_host_str(a1), std::sync::Arc::new(WireV2ProxyItemPart));
"
                );
            }
        }
        s.push_str("            Ok(w.into_bytes())
        }
");
    }
    s.push_str(
        "        _ => Err(WireV2HostError::UnknownOpcode(op)),\n\
             }\n\
         }\n",
    );
    s
}

fn default_fallback_expr(ret: &ReturnKind, trait_name: &str, method_name: &str) -> String {
    match ret {
        ReturnKind::Unit => "()".to_owned(),
        ReturnKind::RefStr => "\"\"".to_owned(),
        ReturnKind::OptRefStr => "None".to_owned(),
        ReturnKind::Owned(ty) => {
            let compact = ty.replace(' ', "");
            if compact == "bool" {
                "false".to_owned()
            } else if compact.starts_with("Option<") {
                "None".to_owned()
            } else if compact.starts_with("Vec<") {
                "Vec::new()".to_owned()
            } else if compact == "String" {
                "String::new()".to_owned()
            } else if matches!(
                compact.as_str(),
                "u8" | "u16" | "u32" | "u64" | "u128" | "usize" | "i8" | "i16" | "i32" | "i64" | "i128" | "isize"
            ) {
                "0".to_owned()
            } else if matches!(compact.as_str(), "f32" | "f64") {
                "0.0".to_owned()
            } else if compact == "[f32;2]" {
                "[0.0, 0.0]".to_owned()
            } else if compact == "[f32;3]" {
                "[0.0, 0.0, 0.0]".to_owned()
            } else if compact == "[f64;3]" {
                "[0.0, 0.0, 0.0]".to_owned()
            } else if compact == "[i32;3]" {
                "[0, 0, 0]".to_owned()
            } else {
                format!("panic!(\"wire_v2 call {trait_name}::{method_name} unavailable\")")
            }
        }
    }
}

fn emit_guest(areas: &[Area], registrars: &[RegistrarTraitDef], special_ops: &[(SpecialRegistrarOp, u32)], methods: &[WireMethod], fp: u64) -> String {
    let mut s = String::with_capacity(256 * 1024);
    s.push_str(
        "// @generated by sunrise-mod-api-gen (wire_v2); do not edit.\n\
         use crate::*;\n\
         use crate::parts::*;\n\
         use crate::world::custom_registries::CustomRegistryFreezer;\n\
         use crate::world::holder_set_types::ErasedHolderSetKind;\n\
         use crate::wire::{Reader, Wire, WireError, Writer};\n\
         use std::any::{Any, TypeId};\n\
         use std::collections::HashSet;\n\
         use std::sync::{Arc, Mutex, OnceLock};\n\n",
    );
    let _ = writeln!(
        s,
        "/// 64-bit ABI fingerprint shared between host dispatcher and WASM guest.\n\
         pub const WIRE_V2_ABI_FINGERPRINT: u64 = 0x{fp:016x}u64;\n\
         /// Total number of auto-generated Wire v2 host opcodes.\n\
         pub const WIRE_V2_OPCODE_COUNT: u32 = {};\n",
        methods.len()
    );
    s.push_str(
        "/// Safe transport abstraction for sending Wire v2 host calls from a WASM guest.\n\
         pub trait WireV2Transport {\n\
             fn call(&self, op: u32, req: &[u8]) -> Result<Vec<u8>, u32>;\n\
         }\n\n\
         /// Bounded string interner for `&'static str` / `&str` host return values.\n\
         fn intern_str(s: String) -> &'static str {\n\
             static POOL: OnceLock<Mutex<HashSet<&'static str>>> = OnceLock::new();\n\
             let pool = POOL.get_or_init(|| Mutex::new(HashSet::new()));\n\
             let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());\n\
             if let Some(&existing) = guard.get(s.as_str()) {\n\
                 return existing;\n\
             }\n\
             let leaked: &'static str = Box::leak(s.into_boxed_str());\n\
             guard.insert(leaked);\n\
             leaked\n\
         }\n\n\
         /// Proxy implementing `Host`, `ServerHost`, `ClientHost`, `Backend`, `BackendMut`,\n\
         /// `ClientBackendMut`, and `DrawContext` over a `WireV2Transport`.\n\
         pub struct WireGuestHost<T: WireV2Transport> {\n\
             pub transport: T,\n\
         }\n\n\
         impl<T: WireV2Transport> WireGuestHost<T> {\n\
             pub fn new(transport: T) -> Self { Self { transport } }\n\
         }\n\n\
         impl<T: WireV2Transport> crate::Backend for WireGuestHost<T> {}\n\
         impl<T: WireV2Transport> crate::BackendMut for WireGuestHost<T> {}\n\
         impl<T: WireV2Transport> crate::ClientBackendMut for WireGuestHost<T> {}\n\
         impl<T: WireV2Transport> crate::Host for WireGuestHost<T> {\n\
             fn backend(&self) -> Option<crate::BackendRef<'_>> { Some(crate::BackendRef::of(self)) }\n\
         }\n\
         impl<T: WireV2Transport> crate::ServerHost for WireGuestHost<T> {\n\
             fn backend_mut(&mut self) -> Option<crate::BackendMutRef<'_>> { Some(crate::BackendMutRef::of(self)) }\n\
         }\n\
         impl<T: WireV2Transport> crate::host::services::Players for WireGuestHost<T> {
    fn acting_player(&self) -> Option<crate::PlayerRef> {
        let w = Writer::new();
        let Ok(__resp) = self.transport.call(2005, w.bytes()) else { return None; };
        let mut __r = Reader::new(&__resp);
        <Option<crate::PlayerRef> as Wire>::take(&mut __r).unwrap_or(None)
    }
    fn server_players(&self) -> Vec<crate::PlayerRef> {
        let w = Writer::new();
        let Ok(__resp) = self.transport.call(2006, w.bytes()) else { return Vec::new(); };
        let mut __r = Reader::new(&__resp);
        <Vec<crate::PlayerRef> as Wire>::take(&mut __r).unwrap_or_default()
    }
    fn player_by_name(&self, name: &str) -> Option<crate::PlayerRef> {
        let mut w = Writer::new();
        w.put_str(name);
        let Ok(__resp) = self.transport.call(2007, w.bytes()) else { return None; };
        let mut __r = Reader::new(&__resp);
        <Option<crate::PlayerRef> as Wire>::take(&mut __r).unwrap_or(None)
    }
}
impl<T: WireV2Transport> crate::ClientHost for WireGuestHost<T> {\n\
             fn client_backend_mut(&mut self) -> Option<crate::ClientBackendMutRef<'_>> { Some(crate::ClientBackendMutRef::of(self)) }\n\
         }\n\n",
    );

    // Group methods by trait_path
    let mut by_trait: std::collections::BTreeMap<String, Vec<&WireMethod>> =
        std::collections::BTreeMap::new();
    for m in methods {
        by_trait.entry(m.trait_path.clone()).or_default().push(m);
    }

    // Emit impl blocks for EVERY area trait (even if 0 wireable methods, so supertrait bounds are satisfied)
    let mut emitted_traits = BTreeSet::new();
    for area in areas {
        for tier in Tier::ALL {
            if !area.tiers.contains_key(&tier) {
                continue;
            }
            let trait_path = area.trait_path(tier);
            emitted_traits.insert(trait_path.clone());
            emit_guest_trait_impl(&mut s, &trait_path, by_trait.get(&trait_path));
        }
    }
    let draw_path = "crate::host::draw::DrawContext".to_owned();
    if !emitted_traits.contains(&draw_path) {
        emit_guest_trait_impl(&mut s, &draw_path, by_trait.get(&draw_path));
    }

    s.push_str("impl<T: WireV2Transport> crate::Registrar for WireGuestHost<T> {}\n\n");
    for reg in registrars {
        emit_guest_registrar_impl(&mut s, reg, by_trait.get(&reg.trait_path), special_ops);
    }

    s
}

fn registrar_noop_return(ret: &ReturnType) -> String {
    let ReturnType::Type(_, ty) = ret else {
        return String::new();
    };
    let ts = type_tokens(ty);
    if ts.starts_with("Result < ()") {
        return "Ok(())".to_owned();
    }
    if ts.starts_with("Result <") {
        // Check inner Ok type
        if ts.contains("AttachmentError") {
            return "Err(crate::AttachmentError::MissingHolder)".to_owned();
        }
        if ts.contains("RegisteredAttachment") {
            return "Err(String::from(\"unsupported in wasm\"))".to_owned();
        }
        if ts.contains("EntityTypeKey") {
            return "Ok(crate::EntityTypeKey(0))".to_owned();
        }
        if ts.contains("BoolGameRuleKey") {
            return "Ok(crate::BoolGameRuleKey(0))".to_owned();
        }
        if ts.contains("IntGameRuleKey") {
            return "Ok(crate::IntGameRuleKey(0))".to_owned();
        }
        if ts.contains("RecipeBookTypeKey") {
            return "Err(String::from(\"unsupported in wasm\"))".to_owned();
        }
        if ts.contains("SettingKey") {
            return "Err(crate::SettingError::EmptyLabel)".to_owned();
        }
        return "Ok(Default::default())".to_owned();
    }
    if ts.contains("BlockEntityTypeKey") {
        return "crate::BlockEntityTypeKey(0)".to_owned();
    }
    if ts.contains("BlockKey") {
        return "crate::BlockKey(0)".to_owned();
    }
    if ts.contains("ItemKey") {
        return "crate::ItemKey(0)".to_owned();
    }
    if ts.contains("FluidKey") {
        return "crate::FluidKey(0)".to_owned();
    }
    if ts.contains("EffectKey") {
        return "crate::EffectKey(0)".to_owned();
    }
    if ts.contains("ParticleKey") {
        return "crate::ParticleKey(0)".to_owned();
    }
    if ts.contains("EntityTypeKey") {
        return "crate::EntityTypeKey(0)".to_owned();
    }
    if ts.contains("DamageTypeKey") {
        return "crate::DamageTypeKey(0)".to_owned();
    }
    if ts.contains("TagKey") {
        return "crate::TagKey::slot_unchecked(0)".to_owned();
    }
    if ts.contains("CustomArmPose") {
        return "crate::CustomArmPose { slot: 0, both: false, offhand: false }".to_owned();
    }
    if ts.contains("PayloadToken") {
        return "crate::PayloadToken { id: _a0.id, slot: 0, load: 0, protocol: _a0.protocol, direction: _a0.direction, schema: _a1.unwrap_or(0) }".to_owned();
    }
    if ts.contains("TicketController") {
        return "crate::TicketController { slot: 0, token: 0 }".to_owned();
    }
    if ts == "bool" {
        return "false".to_owned();
    }
    if ts.starts_with("Vec <") {
        return "Vec::new()".to_owned();
    }
    if ts == "(u32 , u32)" {
        return "(0, 0)".to_owned();
    }
    "Default::default()".to_owned()
}

fn emit_guest_registrar_impl(
    s: &mut String,
    reg: &RegistrarTraitDef,
    wire_methods: Option<&Vec<&WireMethod>>,
    special_ops: &[(SpecialRegistrarOp, u32)],
) {
    let mut by_name: std::collections::BTreeMap<&str, &WireMethod> = std::collections::BTreeMap::new();
    if let Some(list) = wire_methods {
        for m in list {
            by_name.insert(m.method_name.as_str(), m);
        }
    }
    let _ = writeln!(s, "impl<T: WireV2Transport> {} for WireGuestHost<T> {{", reg.trait_path);
    for raw_sig in &reg.methods {
        let mname = raw_sig.ident.to_string();
        if let Some(&m) = by_name.get(mname.as_str()) {
            // Emit auto-generated wire method
            let mut sig = m.sig.clone();
            for (idx, arg) in sig.inputs.iter_mut().skip(1).enumerate() {
                if let FnArg::Typed(pat_ty) = arg {
                    let ident = syn::Ident::new(&format!("a{idx}"), proc_macro2::Span::call_site());
                    *pat_ty.pat = syn::parse_quote!(#ident);
                }
            }
            let sig_str = sig.to_token_stream().to_string();
            let _ = writeln!(s, "    {sig_str} {{");
            s.push_str("        let mut w = Writer::new();
");
            for (name, kind) in &m.params {
                match kind {
                    ParamKind::Owned(_) => { let _ = writeln!(s, "        Wire::put(&{name}, &mut w);"); }
                    ParamKind::Ref(_) => { let _ = writeln!(s, "        Wire::put({name}, &mut w);"); }
                    ParamKind::Str => { let _ = writeln!(s, "        w.put_str({name});"); }
                    ParamKind::OptStr => {
                        let _ = writeln!(s, "        match {name} {{ Some(__s) => {{ Wire::put(&1u8, &mut w); w.put_str(__s); }} None => {{ Wire::put(&0u8, &mut w); }} }}");
                    }
                    ParamKind::OptRef(_) => {
                        let _ = writeln!(s, "        match {name} {{ Some(__v) => {{ Wire::put(&1u8, &mut w); Wire::put(__v, &mut w); }} None => {{ Wire::put(&0u8, &mut w); }} }}");
                    }
                    ParamKind::Slice(ty) => { let _ = writeln!(s, "        <{ty} as Wire>::put_list({name}, &mut w);"); }
                    ParamKind::StrSlice => {
                        let _ = writeln!(s, "        Wire::put(&({name}.len() as u32), &mut w);
        for __s in {name} {{ w.put_str(__s); }}");
                    }
                    ParamKind::OptSlice(ty) => {
                        let _ = writeln!(s, "        match {name} {{ Some(__v) => {{ Wire::put(&1u8, &mut w); <{ty} as Wire>::put_list(__v, &mut w); }} None => {{ Wire::put(&0u8, &mut w); }} }}");
                    }
                }
            }
            let fallback = registrar_noop_return(&m.sig.output);
            let ret_fallback = if fallback.is_empty() { "return;".to_owned() } else { format!("return {fallback};") };
            let _ = writeln!(
                s,
                "        let Ok(__resp) = self.transport.call({}, w.bytes()) else {{ {ret_fallback} }};",
                m.opcode
            );
            match &m.ret {
                ReturnKind::Unit => {}
                ReturnKind::Owned(ty) => {
                    let _ = writeln!(
                        s,
                        "        let mut __r = Reader::new(&__resp);
        match <{ty} as Wire>::take(&mut __r) {{ Ok(__v) => __v, Err(_) => {fallback} }}"
                    );
                }
                ReturnKind::RefStr => {
                    let _ = writeln!(
                        s,
                        "        let mut __r = Reader::new(&__resp);
        match <String as Wire>::take(&mut __r) {{ Ok(__v) => intern_str(__v), Err(_) => \"\" }}"
                    );
                }
                ReturnKind::OptRefStr => {
                    let _ = writeln!(
                        s,
                        "        let mut __r = Reader::new(&__resp);
        match <Option<String> as Wire>::take(&mut __r) {{ Ok(Some(__v)) => Some(intern_str(__v)), _ => None }}"
                    );
                }
            }
            s.push_str("    }
");
            continue;
        }

        // Clean parameter names for special or noop methods
        let mut sig = raw_sig.clone();
        for (idx, arg) in sig.inputs.iter_mut().skip(1).enumerate() {
            if let FnArg::Typed(pat_ty) = arg {
                let ident = syn::Ident::new(&format!("_a{idx}"), proc_macro2::Span::call_site());
                *pat_ty.pat = syn::parse_quote!(#ident);
            }
        }
        let sig_str = sig.to_token_stream().to_string();

        if let Some(sp) = SpecialRegistrarOp::lookup(&reg.trait_name, &mname) {
            let op = special_ops.iter().find(|&&(k, _)| k == sp).unwrap().1;
            let _ = writeln!(s, "    {sig_str} {{");
            s.push_str("        let mut w = Writer::new();
");
            match sp {
                SpecialRegistrarOp::AddRecipeSerializer => {
                    s.push_str("        w.put_str(_a0);
        w.put_str(_a1);
");
                    let _ = writeln!(s, "        let _ = self.transport.call({op}, w.bytes());");
                }
                SpecialRegistrarOp::AttachBlockEntityPart => {
                    s.push_str("        Wire::put(_a0, &mut w);
        w.put_str(_a1);
");
                    let _ = writeln!(s, "        let _ = self.transport.call({op}, w.bytes());
        Ok(())");
                }
                SpecialRegistrarOp::AttachBlockPart | SpecialRegistrarOp::AttachItemPart => {
                    s.push_str("        Wire::put(&_a0, &mut w);
        w.put_str(_a1);
");
                    let _ = writeln!(s, "        let _ = self.transport.call({op}, w.bytes());");
                }
                SpecialRegistrarOp::AttachBlockPartTag => {
                    s.push_str("        w.put_str(_a0);
        w.put_str(_a1);
");
                    let _ = writeln!(s, "        let _ = self.transport.call({op}, w.bytes());");
                }
            }
            s.push_str("    }
");
        } else {
            let ret_expr = registrar_noop_return(&raw_sig.output);
            let _ = writeln!(s, "    {sig_str} {{ {ret_expr} }}");
        }
    }
    s.push_str("}

");
}

fn emit_guest_trait_impl(
    s: &mut String,
    trait_path: &str,
    methods: Option<&Vec<&WireMethod>>,
) {
    let _ = writeln!(s, "impl<T: WireV2Transport> {trait_path} for WireGuestHost<T> {{");
    if let Some(list) = methods {
        for m in list {
            // Reconstruct signature with our clean parameter names a0, a1, ...
            let mut sig = m.sig.clone();
            for (idx, arg) in sig.inputs.iter_mut().skip(1).enumerate() {
                if let FnArg::Typed(pat_ty) = arg {
                    let ident = syn::Ident::new(&format!("a{idx}"), proc_macro2::Span::call_site());
                    *pat_ty.pat = syn::parse_quote!(#ident);
                }
            }
            let sig_str = sig.to_token_stream().to_string();
            let _ = writeln!(s, "    {sig_str} {{");
            s.push_str("        let mut w = Writer::new();\n");
            for (name, kind) in &m.params {
                match kind {
                    ParamKind::Owned(_) => {
                        let _ = writeln!(s, "        Wire::put(&{name}, &mut w);");
                    }
                    ParamKind::Ref(_) => {
                        let _ = writeln!(s, "        Wire::put({name}, &mut w);");
                    }
                    ParamKind::Str => {
                        let _ = writeln!(s, "        w.put_str({name});");
                    }
                    ParamKind::OptStr => {
                        let _ = writeln!(
                            s,
                            "        match {name} {{ Some(__s) => {{ Wire::put(&1u8, &mut w); w.put_str(__s); }} None => {{ Wire::put(&0u8, &mut w); }} }}"
                        );
                    }
                    ParamKind::OptRef(_) => {
                        let _ = writeln!(
                            s,
                            "        match {name} {{ Some(__v) => {{ Wire::put(&1u8, &mut w); Wire::put(__v, &mut w); }} None => {{ Wire::put(&0u8, &mut w); }} }}"
                        );
                    }
                    ParamKind::Slice(ty) => {
                        let _ = writeln!(s, "        <{ty} as Wire>::put_list({name}, &mut w);");
                    }
                    ParamKind::StrSlice => {
                        let _ = writeln!(
                            s,
                            "        Wire::put(&({name}.len() as u32), &mut w);\n\
                             for __s in {name} {{ w.put_str(__s); }}"
                        );
                    }
                    ParamKind::OptSlice(ty) => {
                        let _ = writeln!(
                            s,
                            "        match {name} {{ Some(__v) => {{ Wire::put(&1u8, &mut w); <{ty} as Wire>::put_list(__v, &mut w); }} None => {{ Wire::put(&0u8, &mut w); }} }}"
                        );
                    }
                }
            }
            let fallback = default_fallback_expr(&m.ret, &m.trait_name, &m.method_name);
            let ret_fallback = if fallback.starts_with("panic!") { fallback.clone() } else { format!("return {fallback};") };
            let _ = writeln!(
                s,
                "        let Ok(__resp) = self.transport.call({}, w.bytes()) else {{ {ret_fallback} }};",
                m.opcode
            );
            match &m.ret {
                ReturnKind::Unit => {}
                ReturnKind::Owned(ty) => {
                    let _ = writeln!(
                        s,
                        "        let mut __r = Reader::new(&__resp);\n\
                         match <{ty} as Wire>::take(&mut __r) {{ Ok(__v) => __v, Err(_) => {fallback} }}"
                    );
                }
                ReturnKind::RefStr => {
                    let _ = writeln!(
                        s,
                        "        let mut __r = Reader::new(&__resp);\n\
                         match <String as Wire>::take(&mut __r) {{ Ok(__v) => intern_str(__v), Err(_) => \"\" }}"
                    );
                }
                ReturnKind::OptRefStr => {
                    let _ = writeln!(
                        s,
                        "        let mut __r = Reader::new(&__resp);\n\
                         match <Option<String> as Wire>::take(&mut __r) {{ Ok(Some(__v)) => Some(intern_str(__v)), _ => None }}"
                    );
                }
            }
            s.push_str("    }\n");
        }
    }
    match trait_path {
        "crate::host::config::ConfigHost" => {
            s.push_str("    fn config_dir(&self) -> &std::path::Path { std::path::Path::new(\"/config\") }\n");
        }
        "crate::host::client_input::ClientInputClientHost" => {
            s.push_str(r##"    fn modifiers(&self) -> crate::ClientModifiers {
        let w = Writer::new();
        let Ok(__resp) = self.transport.call(2008, w.bytes()) else { return crate::ClientModifiers::new(0); };
        let mut __r = Reader::new(&__resp);
        crate::ClientModifiers::new(<u32 as Wire>::take(&mut __r).unwrap_or(0))
    }
    fn vanilla_key_mapping(&self, name: &str) -> Result<crate::VanillaKeyMappingRef, crate::MappingError> {
        let mut w = Writer::new();
        w.put_str(name);
        let Ok(__resp) = self.transport.call(2010, w.bytes()) else { return Err(crate::MappingError::Unavailable); };
        let mut __r = Reader::new(&__resp);
        match <u8 as Wire>::take(&mut __r) {
            Ok(0) => {
                let Ok(__g) = <u64 as Wire>::take(&mut __r) else { return Err(crate::MappingError::Unavailable); };
                let Ok(__s) = <u64 as Wire>::take(&mut __r) else { return Err(crate::MappingError::Unavailable); };
                let Some(__nz) = std::num::NonZeroU64::new(__g) else { return Err(crate::MappingError::Unavailable); };
                Ok(crate::client::key_mapping::vanilla_key_mapping_ref(__nz, __s as usize))
            }
            Ok(1) => match <u8 as Wire>::take(&mut __r) {
                Ok(0) => Err(crate::MappingError::Unknown { key: name.to_owned() }),
                Ok(1) => Err(crate::MappingError::Stale),
                _ => Err(crate::MappingError::Unavailable),
            },
            _ => Err(crate::MappingError::Unavailable),
        }
    }
    fn mod_key_mapping(&self, owner: &str, id: &str) -> Result<crate::ModKeyMappingRef, crate::ModKeyRefusal> {
        let mut w = Writer::new();
        w.put_str(owner);
        w.put_str(id);
        let Ok(__resp) = self.transport.call(2001, w.bytes()) else { return Err(crate::ModKeyRefusal::Unavailable); };
        let mut __r = Reader::new(&__resp);
        match <u8 as Wire>::take(&mut __r) {
            Ok(0) => {
                let Ok(__g) = <u64 as Wire>::take(&mut __r) else { return Err(crate::ModKeyRefusal::Unavailable); };
                let Ok(__s) = <u64 as Wire>::take(&mut __r) else { return Err(crate::ModKeyRefusal::Unavailable); };
                let Some(__nz) = std::num::NonZeroU64::new(__g) else { return Err(crate::ModKeyRefusal::Unavailable); };
                Ok(crate::client::key_mapping::mod_key_mapping_ref(__nz, __s as usize))
            }
            Ok(1) => match <u8 as Wire>::take(&mut __r) {
                Ok(0) => Err(crate::ModKeyRefusal::NotRegistered),
                Ok(1) => Err(crate::ModKeyRefusal::UnknownKey),
                Ok(2) => Err(crate::ModKeyRefusal::UnknownModifiers),
                Ok(4) => Err(crate::ModKeyRefusal::Stale),
                _ => Err(crate::ModKeyRefusal::Unavailable),
            },
            _ => Err(crate::ModKeyRefusal::Unavailable),
        }
    }
"##);
        }
        "crate::host::client_input::ClientInputBackend" => {
            s.push_str(r##"    fn vanilla_key_mapping_is_down(&self, mapping: crate::VanillaKeyMappingRef) -> Result<bool, crate::MappingError> {
        let mut w = Writer::new();
        let (__g, __s) = crate::client::key_mapping::vanilla_key_mapping_parts(mapping);
        Wire::put(&__g.get(), &mut w);
        Wire::put(&(__s as u64), &mut w);
        let Ok(__resp) = self.transport.call(2011, w.bytes()) else { return Err(crate::MappingError::Unavailable); };
        let mut __r = Reader::new(&__resp);
        match <u8 as Wire>::take(&mut __r) {
            Ok(0) => <bool as Wire>::take(&mut __r).map_err(|_| crate::MappingError::Unavailable),
            Ok(1) => match <u8 as Wire>::take(&mut __r) {
                Ok(1) => Err(crate::MappingError::Stale),
                _ => Err(crate::MappingError::Unavailable),
            },
            _ => Err(crate::MappingError::Unavailable),
        }
    }
    fn mod_key_mapping_is_down(&self, mapping: crate::ModKeyMappingRef) -> Result<bool, crate::ModKeyRefusal> {
        let mut w = Writer::new();
        let (__g, __s) = crate::client::key_mapping::mod_key_mapping_parts(mapping);
        Wire::put(&__g.get(), &mut w);
        Wire::put(&(__s as u64), &mut w);
        let Ok(__resp) = self.transport.call(2002, w.bytes()) else { return Err(crate::ModKeyRefusal::Unavailable); };
        let mut __r = Reader::new(&__resp);
        match <u8 as Wire>::take(&mut __r) {
            Ok(0) => <bool as Wire>::take(&mut __r).map_err(|_| crate::ModKeyRefusal::Unavailable),
            Ok(1) => match <u8 as Wire>::take(&mut __r) {
                Ok(0) => Err(crate::ModKeyRefusal::NotRegistered),
                Ok(1) => Err(crate::ModKeyRefusal::UnknownKey),
                Ok(2) => Err(crate::ModKeyRefusal::UnknownModifiers),
                Ok(4) => Err(crate::ModKeyRefusal::Stale),
                _ => Err(crate::ModKeyRefusal::Unavailable),
            },
            _ => Err(crate::ModKeyRefusal::Unavailable),
        }
    }
"##);
        }
        "crate::host::client_input::ClientInputClientBackendMut" => {
            s.push_str(r##"    fn mod_key_mapping_consume_click(&mut self, mapping: crate::ModKeyMappingRef) -> Result<bool, crate::ModKeyRefusal> {
        let mut w = Writer::new();
        let (__g, __s) = crate::client::key_mapping::mod_key_mapping_parts(mapping);
        Wire::put(&__g.get(), &mut w);
        Wire::put(&(__s as u64), &mut w);
        let Ok(__resp) = self.transport.call(2003, w.bytes()) else { return Err(crate::ModKeyRefusal::Unavailable); };
        let mut __r = Reader::new(&__resp);
        match <u8 as Wire>::take(&mut __r) {
            Ok(0) => <bool as Wire>::take(&mut __r).map_err(|_| crate::ModKeyRefusal::Unavailable),
            Ok(1) => match <u8 as Wire>::take(&mut __r) {
                Ok(0) => Err(crate::ModKeyRefusal::NotRegistered),
                Ok(1) => Err(crate::ModKeyRefusal::UnknownKey),
                Ok(2) => Err(crate::ModKeyRefusal::UnknownModifiers),
                Ok(4) => Err(crate::ModKeyRefusal::Stale),
                _ => Err(crate::ModKeyRefusal::Unavailable),
            },
            _ => Err(crate::ModKeyRefusal::Unavailable),
        }
    }
"##);
        }
        "crate::host::screens::ScreensClientHost" => {
            s.push_str(r##"    fn observed_screen_id(&self) -> Option<crate::ScreenId> {
        let w = Writer::new();
        let Ok(__resp) = self.transport.call(2004, w.bytes()) else { return None; };
        let mut __r = Reader::new(&__resp);
        match <Option<String> as Wire>::take(&mut __r) {
            Ok(Some(id)) => Some(crate::ScreenId { id }),
            _ => None,
        }
    }
"##);
        }
        "crate::host::recipes::RecipesHost" => {
            s.push_str(r##"    fn recipes_of_type(&self, kind: &str) -> std::sync::Arc<[crate::Recipe]> {
        let mut w = Writer::new();
        w.put_str(kind);
        let Ok(__resp) = self.transport.call(2009, w.bytes()) else { return std::sync::Arc::from([]); };
        let mut __r = Reader::new(&__resp);
        let Ok(__n) = <u32 as Wire>::take(&mut __r) else { return std::sync::Arc::from([]); };
        let mut __out = Vec::with_capacity((__n as usize).min(4096));
        for _ in 0..__n {
            let (Ok(id), Ok(rkind), Ok(group)) = (<String as Wire>::take(&mut __r), <String as Wire>::take(&mut __r), <String as Wire>::take(&mut __r)) else { break; };
            let Ok(__ing_n) = <u32 as Wire>::take(&mut __r) else { break; };
            let mut ingredients = Vec::with_capacity((__ing_n as usize).min(64));
            for _ in 0..__ing_n {
                let Ok(__on) = <u32 as Wire>::take(&mut __r) else { break; };
                let mut order = Vec::with_capacity((__on as usize).min(128));
                for _ in 0..__on {
                    if let Ok(s) = <String as Wire>::take(&mut __r) { order.push(s); }
                }
                let Ok(__in) = <u32 as Wire>::take(&mut __r) else { break; };
                let mut items = std::collections::HashSet::with_capacity((__in as usize).min(128));
                for _ in 0..__in {
                    if let Ok(s) = <String as Wire>::take(&mut __r) { items.insert(s); }
                }
                ingredients.push(crate::Ingredient {
                    items,
                    order,
                    custom: None,
                    children: None,
                    rule: None,
                    display: None,
                });
            }
            let Ok(results) = <Vec<crate::ItemStack> as Wire>::take(&mut __r) else { break; };
            let Ok(cooking_time) = <Option<u32> as Wire>::take(&mut __r) else { break; };
            let Ok(experience) = <Option<f32> as Wire>::take(&mut __r) else { break; };
            let Ok(__js) = <String as Wire>::take(&mut __r) else { break; };
            let json = std::sync::Arc::new(serde_json::from_str(&__js).unwrap_or(serde_json::Value::Null));
            __out.push(crate::Recipe {
                id,
                kind: rkind,
                group,
                ingredients,
                results,
                cooking_time,
                experience,
                rule: None,
                json,
            });
        }
        std::sync::Arc::from(__out)
    }
"##);
        }
        "crate::host::client_view::ClientViewClientHost" => {
            s.push_str(r##"    fn crosshair_target(&self) -> Option<crate::CrosshairTarget> {
        let w = Writer::new();
        let Ok(__resp) = self.transport.call(2012, w.bytes()) else { return None; };
        let mut __r = Reader::new(&__resp);
        match <u8 as Wire>::take(&mut __r) {
            Ok(1) => {
                let pos = <crate::BlockPos as Wire>::take(&mut __r).ok()?;
                let state = <crate::BlockState as Wire>::take(&mut __r).ok()?;
                let hit = <crate::BlockHit as Wire>::take(&mut __r).ok()?;
                Some(crate::CrosshairTarget::Block { pos, state, hit })
            }
            Ok(2) => {
                let entity = <crate::EntityRef as Wire>::take(&mut __r).ok()?;
                let point = <[f64; 3] as Wire>::take(&mut __r).ok()?;
                Some(crate::CrosshairTarget::Entity { entity, point })
            }
            _ => None,
        }
    }
"##);
        }
        "crate::host::services::ServicesServerHost" => {
            s.push_str("    fn players(&self) -> &dyn crate::host::services::Players { self }\n");
        }
        _ => {}
    }
    s.push_str("}\n\n");
}

/// Generate both `wire_v2_host.rs` and `wire_v2_guest.rs`.
pub(crate) fn generate_host_and_guest(
    root: &Path,
    areas: &[Area],
) -> Result<(String, String), String> {
    let (methods, registrars, special_ops, fp) = collect_methods(root, areas);
    let host_code = emit_host(&methods, &special_ops, fp);
    let guest_code = emit_guest(areas, &registrars, &special_ops, &methods, fp);
    syn::parse_file(&host_code).map_err(|e| format!("generated {HOST_OUTPUT}: {e}"))?;
    syn::parse_file(&guest_code).map_err(|e| format!("generated {GUEST_OUTPUT}: {e}"))?;
    Ok((host_code, guest_code))
}
