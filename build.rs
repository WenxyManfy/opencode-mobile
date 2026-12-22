use std::{env, fs, path::PathBuf};

fn main() {
    // Reuse the geometry of the 160pt OpenCode wordmark from the pinned desktop release.
    let source = "upstream/opencode/packages/desktop/apps/desktop/src/workspace/servers/connect_screen/view.rs";
    println!("cargo:rerun-if-changed={source}");
    let view = fs::read_to_string(source).expect("Initialize the OpenCode submodule");
    let (_, logo) = view
        .split_once("fn brand_wordmark(")
        .expect("Desktop wordmark changed");
    let (_, rects) = logo
        .split_once("const RECTS:")
        .expect("Desktop wordmark geometry changed");
    let (rects, _) = rects.split_once("];").expect("Invalid Desktop wordmark");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("wordmark.rs"), format!("const RECTS:{rects}];")).unwrap();
    // Use Desktop's two ANSI palettes without linking its platform-specific Ghostty binary.
    let source = "upstream/opencode/packages/desktop/crates/terminal/src/theme.rs";
    println!("cargo:rerun-if-changed={source}");
    let themes = fs::read_to_string(source).expect("Initialize the OpenCode submodule");
    let mut output = String::new();
    for theme in ["dark", "light"] {
        let (_, definition) = themes
            .split_once(&format!("fn opencode_{theme}()"))
            .expect("Desktop terminal theme changed");
        let (_, colors) = definition.split_once("ansi_base: [").unwrap();
        let (colors, _) = colors.split_once(']').unwrap();
        let colors = colors.replace("Rgb::new", "");
        output.push_str(&format!(
            "const {}: [(u8,u8,u8);16] = [{colors}];\n",
            theme.to_uppercase()
        ));
    }
    fs::write(out.join("ansi.rs"), output).unwrap();
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo:rerun-if-changed=.build/assets/runtime.mjs");
    }
}
