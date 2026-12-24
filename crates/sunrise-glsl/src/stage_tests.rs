use super::*;

/// The lowest stage interface limits a device has.
const LIMITS: InterfaceLimits = crate::tests::LIMITS;

/// Line `n` of a stage as the author's file `pack.csh` at line `100 + n`.
fn locate(line: usize) -> Location {
    Location {
        file: "pack.csh".into(),
        line: 100 + line as u32,
    }
}

fn binding(group: u32, binding: u32) -> naga::ResourceBinding {
    naga::ResourceBinding { group, binding }
}

/// The binding of the global named `name`.
fn bound(module: &naga::Module, name: &str) -> Option<naga::ResourceBinding> {
    (module.global_variables.iter())
        .find(|(_, g)| g.name.as_deref() == Some(name))
        .and_then(|(_, g)| g.binding)
}

fn compute(header: &str, code: &str, bindings: &BindingMap) -> Result<naga::Module, Vec<Error>> {
    compile_stage(
        &Source {
            stage: ShaderStage::Compute,
            header,
            code,
            locate: &locate,
        },
        bindings,
        LIMITS,
    )
}

#[test]
fn the_binding_map_moves_what_the_code_declares_not_the_header() {
    // The header and the code both declare a resource at set 0, binding 2, and the main reads
    // both: unmoved they collide, and moved alike they collide in set 4.
    let header = "#version 450\nlayout(set = 0, binding = 2) uniform Frame { float t; } frame;\n";
    let code = "layout(local_size_x = 1) in;\n\
                layout(std430, binding = 2) buffer Data { float v[]; } data;\n\
                void main() { data.v[0] = frame.t; }\n";
    let bindings = BindingMap::from([(binding(0, 2), binding(4, 2))]);
    let module = compute(header, code, &bindings).unwrap_or_else(|e| panic!("{e:?}"));
    assert_eq!(bound(&module, "frame"), Some(binding(0, 2)));
    assert_eq!(bound(&module, "data"), Some(binding(4, 2)));
}

#[test]
fn the_binding_map_is_keyed_by_group_and_binding() {
    let header = "#version 450\n";
    let code = "layout(local_size_x = 1) in;\n\
                layout(std430, set = 1, binding = 2) buffer A { float a[]; } ga;\n\
                layout(std430, set = 0, binding = 2) buffer B { float b[]; } gb;\n\
                layout(std430, set = 1, binding = 3) buffer C { float c[]; } gc;\n\
                void main() { ga.a[0] = gb.b[0] + gc.c[0]; }\n";
    let bindings = BindingMap::from([(binding(1, 2), binding(6, 0))]);
    let module = compute(header, code, &bindings).unwrap_or_else(|e| panic!("{e:?}"));
    assert_eq!(bound(&module, "ga"), Some(binding(6, 0)));
    assert_eq!(bound(&module, "gb"), Some(binding(0, 2)));
    assert_eq!(bound(&module, "gc"), Some(binding(1, 3)));
}

#[test]
fn parse_errors_name_where_the_caller_says_their_line_came_from() {
    let header = "#version 450\n// ours\n";
    let code = "layout(local_size_x = 1) in;\nvoid main() {\n    float x = undefined_name;\n}\n";
    let errors = compute(header, code, &BindingMap::new()).unwrap_err();
    // The undefined name is on line 4 of the stage (from 0): the code's third.
    assert_eq!(
        errors
            .iter()
            .map(|e| (e.file.as_str(), e.line, e.stage))
            .collect::<Vec<_>>(),
        [("pack.csh", 104, Some(ShaderStage::Compute))]
    );
}

#[test]
fn validation_errors_name_where_the_caller_says_their_line_came_from() {
    // Two buffers the main reads at one binding: naga's validator refuses the second, which is
    // on line 3 of the stage (from 0).
    let header = "#version 450\n";
    let code = "layout(local_size_x = 1) in;\n\
                layout(std430, binding = 2) buffer A { float a[]; } ga;\n\
                layout(std430, binding = 2) buffer B { float b[]; } gb;\n\
                void main() { ga.a[0] = gb.b[0]; }\n";
    let errors = compute(header, code, &BindingMap::new()).unwrap_err();
    assert_eq!(
        errors
            .iter()
            .map(|e| (e.file.as_str(), e.line))
            .collect::<Vec<_>>(),
        [("pack.csh", 103)]
    );
}

#[test]
fn lower_wgsl_relational_replaces_isnan_and_isinf_for_scalars_and_vectors() {
    let raw = "#version 450\n               layout(location = 0) in vec3 v;\n               layout(location = 0) out vec4 fragColor;\n               void main() {\n                   bool a = isnan(v.x);\n                   bvec3 b = isnan(v);\n                   bool c = isinf(v.y);\n                   bvec3 d = isinf(v);\n                   fragColor = vec4(float(a), float(any(b)), float(c), float(any(d)));\n               }\n";
    let rewritten = rewrite_wgsl_isinf(raw);
    let source = Source {
        stage: naga::ShaderStage::Fragment,
        header: "",
        code: &rewritten,
        locate: &|line| crate::Location {
            file: "test.fsh".into(),
            line: line as u32 + 1,
        },
    };
    let mut module = compile_stage(&source, &BindingMap::new(), InterfaceLimits::WGPU_DEFAULT)
        .expect("GLSL with isnan/isinf should compile");
    lower_wgsl_unsupported_relational(&mut module);
    for ep in &module.entry_points {
        for (_, expr) in ep.function.expressions.iter() {
            assert!(
                !matches!(
                    expr,
                    naga::Expression::Relational {
                        fun: naga::RelationalFunction::IsNan | naga::RelationalFunction::IsInf,
                        ..
                    }
                ),
                "unexpected IsNan/IsInf remaining after lowering: {expr:?}"
            );
        }
    }
    Validator::new(ValidationFlags::all(), Capabilities::all())
        .validate(&module)
        .expect("lowered module must pass naga validation");
}

#[test]
fn lower_switch_fallthrough_handles_chained_and_conditional_cases() {
    let glsl = r#"#version 450
layout(location = 0) flat in int v_mode;
layout(location = 0) out vec4 fragColor;
void main() {
    float x = 0.0;
    switch (v_mode) {
        case 0:
            x += 1.0;
            // non-empty fallthrough into empty case 1 -> case 2
        case 1:
        case 2:
            x += 2.0;
            if (x > 2.5) break;
            // conditional break + fallthrough into default
        default:
            x += 4.0;
            break;
    }
    fragColor = vec4(x, 0.0, 0.0, 1.0);
}
"#;
    let mut module = naga::front::glsl::Frontend::default()
        .parse(&naga::front::glsl::Options::from(naga::ShaderStage::Fragment), glsl)
        .expect("parse GLSL");
    super::lower_switch_fallthrough(&mut module);
    let info = naga::valid::Validator::new(
        naga::valid::ValidationFlags::all(),
        naga::valid::Capabilities::all(),
    )
    .validate(&module)
    .expect("validate lowered module");
    // Verify no non-empty fall_through case remains anywhere in the module
    let check_block = |b: &naga::Block| {
        for stmt in b.iter() {
            if let naga::Statement::Switch { cases, .. } = stmt {
                for c in cases {
                    assert!(
                        !(c.fall_through && !c.body.is_empty()),
                        "found remaining non-empty fall_through case"
                    );
                }
            }
        }
    };
    for ep in &module.entry_points {
        check_block(&ep.function.body);
    }
    let _ = info.get_entry_point(0);
}
