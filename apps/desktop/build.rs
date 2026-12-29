use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=app.manifest");
    println!("cargo:rerun-if-changed=../web/public/favicon.ico");
    println!("cargo:rerun-if-env-changed=RC");
    println!("cargo:rerun-if-env-changed=ProgramFiles(x86)");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let rc = env::var_os("RC").map(PathBuf::from).unwrap_or_else(|| {
        let kits =
            PathBuf::from(env::var_os("ProgramFiles(x86)").unwrap()).join("Windows Kits/10/bin");
        fs::read_dir(kits)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path().join("x64/rc.exe"))
            .filter(|path| path.is_file())
            .max()
            .unwrap_or_else(|| "rc.exe".into())
    });
    let version = env!("CARGO_PKG_VERSION");
    let numbers = version.replace('.', ",");
    let resource = format!(
        r#"
#pragma code_page(65001)
1 ICON "../web/public/favicon.ico"
1 24 "app.manifest"
1 VERSIONINFO
 FILEVERSION {numbers},0
 PRODUCTVERSION {numbers},0
 FILEOS 0x40004
 FILETYPE 1
 BEGIN
   BLOCK "StringFileInfo"
   BEGIN
     BLOCK "040904b0"
     BEGIN
       VALUE "FileDescription", "知言归藏 ChatArchive"
       VALUE "FileVersion", "{version}"
       VALUE "OriginalFilename", "ChatArchive.exe"
       VALUE "ProductName", "知言归藏 ChatArchive"
       VALUE "ProductVersion", "{version}"
     END
   END
   BLOCK "VarFileInfo"
   BEGIN
     VALUE "Translation", 0x409, 1200
   END
 END
"#
    );
    let source = out.join("desktop.rc");
    let res = out.join("desktop.res");
    fs::write(&source, resource).unwrap();
    let status = Command::new(rc)
        .args(["/nologo", "/fo"])
        .arg(&res)
        .arg(source)
        .status()
        .expect("Install the Windows SDK or set RC to the path of rc.exe");
    assert!(
        status.success(),
        "Could not embed the ChatArchive icon and manifest"
    );
    println!("cargo:rustc-link-arg={}", res.display());
}
