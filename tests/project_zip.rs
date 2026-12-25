// Exercise the same module and Desktop ZIP crate linked by the APK in an empty scratch directory.
#[path = "../android/project_zip.rs"]
mod project_zip;

use project_zip::{Error, import};
use std::fs;
use std::path::Path;

fn main() {
    let projects = Path::new("projects");
    fs::create_dir(projects).unwrap();
    let import_file =
        |path: &str, name: &str| import(projects, name, &mut fs::File::open(path).unwrap());
    let one = import_file("tree.zip", "Код.zip").unwrap();
    assert_eq!(one, projects.join("Код/demo-main"));
    let readme = one.join("Пример.txt");
    assert_eq!(fs::read_to_string(&readme).unwrap(), "Привет из Android\n");
    fs::write(&readme, "Мои изменения").unwrap();
    let two = import_file("tree.zip", "Код.zip").unwrap();
    assert_eq!(two, projects.join("Код (2)/demo-main"));
    assert_eq!(
        fs::read_to_string(two.join("Пример.txt")).unwrap(),
        "Привет из Android\n"
    );
    assert_eq!(fs::read_to_string(&readme).unwrap(), "Мои изменения");
    let root = import_file("flat.zip", "Workspace.zip").unwrap();
    assert_eq!(root, projects.join("Workspace"));
    assert_eq!(
        fs::read_to_string(root.join("main.ts")).unwrap(),
        "export const answer = 42\n"
    );
    assert!(root.join("src/app.ts").is_file());
    let exported = import_file("git.zip", "demo.zip").unwrap();
    assert_eq!(exported, projects.join("demo/demo-main"));
    assert_eq!(
        fs::read_to_string(exported.join(".gitignore")).unwrap(),
        "dist/\n"
    );
    assert_eq!(
        fs::read_to_string(exported.join("Код.ts")).unwrap(),
        "export const привет = 1\n"
    );
    assert_eq!(import_file("link.zip", "alias.zip"), Err(Error::Format));
    assert_eq!(
        import_file("metadata.zip", "repo.zip"),
        Err(Error::Metadata)
    );
    assert_eq!(import_file("bad.zip", "broken.zip"), Err(Error::Format));
    assert_eq!(
        import(projects, "truncated.zip", &mut &b"PK"[..]),
        Err(Error::Format)
    );
    assert_eq!(
        import(projects, "big.zip", &mut std::io::repeat(0)),
        Err(Error::Size)
    );
    assert_eq!(fs::read_dir(projects).unwrap().count(), 4);
    println!(
        "Desktop ZIP: Git export, UTF-8, flat and wrapped sources, duplicate import, symlinks, metadata, CRC and size limits passed"
    );
}
