use std::{env, fs, os::unix::fs::symlink};

// The build script includes the actual Desktop tool_open::relative function and links the
// installed target's crates. Keep both layers used by Workspace.Relative in this check.
include!("relative.rs");

fn allowed(path: &str, directory: &str, exists: bool) -> bool {
    let Some(rel) = relative(path, directory) else { return false };
    let path = opencode_kit::path::absolute(directory, &rel);
    browser_policy::verify_within_root(&path, directory, exists).is_some()
}

fn run() -> Result<i32, std::io::Error> {
    let home = env::var("HOME").unwrap_or_default();
    if !home.ends_with("/dev.ocmobile.pathcheck/files") { return Ok(1) }
    let dir = format!("{home}/projects/Пример с пробелами");
    let file = format!("{dir}/src/Код.ts");
    fs::create_dir_all(format!("{dir}/src"))?;
    fs::write(&file, "export const answer = 42")?;
    fs::write(format!("{home}/outside.txt"), "outside")?;
    symlink(&home, format!("{dir}/linked"))?;
    symlink(&file, format!("{dir}/alias"))?;
    symlink(&dir, format!("{home}/alias-root"))?;
    if relative("src/Код.ts", &dir).is_none() { return Ok(2) }
    if !allowed("src/Код.ts", &dir, false) { return Ok(3) }
    if !allowed(&file, &dir, true) || !allowed("./src/Код.ts", &dir, true) { return Ok(4) }
    if !allowed("src/deleted.ts", &dir, false) || allowed("src/deleted.ts", &dir, true) { return Ok(5) }
    for path in ["../outside.txt", "src/../../outside.txt", "linked/outside.txt", "alias", "linked/missing", "src/../alias"] {
        if allowed(path, &dir, false) { return Ok(6) }
    }
    if allowed(&format!("{home}/outside.txt"), &dir, false)
        || allowed(&format!("{dir}-other/file.txt"), &dir, false)
        || allowed("src/Код.ts", &format!("{home}/alias-root"), false) { return Ok(7) }
    Ok(0)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_ocmobile_pathcheck_PathCheck_check(_: *mut (), _: *mut ()) -> i32 {
    run().unwrap_or(9)
}
