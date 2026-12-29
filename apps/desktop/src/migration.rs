//! One-time import of the previous Windows sync agent. Only the sync profile
//! and its acknowledged cursors are eligible. Never import MCP credentials.
use crate::config::parse_server;
use serde_json::{json, Value};
use std::os::windows::fs::MetadataExt;
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
    path::{Path, PathBuf},
    sync::Mutex,
    time::SystemTime,
};
use windows_sys::Win32::Storage::FileSystem::{
    FileDispositionInfo, GetFileInformationByHandle, MoveFileExW, SetFileInformationByHandle,
    BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, MOVEFILE_WRITE_THROUGH,
};

const CONFIG: &str = "local-sync.json";
const STATE: &str = "local-sync-state.json";
const CHANGES: &str = "local-sync-state.json.changes";
const OLD_CONFIG: &str = "openclaw-sync.json";
const OLD_STATE: &str = "openclaw-sync-state.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    None,
    Migrated,
    Failed,
    Conflict,
}

type Result<T> = std::result::Result<T, Outcome>;

impl From<io::Error> for Outcome {
    fn from(error: io::Error) -> Self {
        if error.kind() == io::ErrorKind::AlreadyExists {
            Self::Conflict
        } else {
            Self::Failed
        }
    }
}

fn default_root(config: &Path) -> Option<PathBuf> {
    if env::var_os("CHATARCHIVE_SYNC_CONFIG").is_some() {
        return None;
    }
    let root = PathBuf::from(env::var_os("USERPROFILE")?).join(".config");
    (root.is_absolute() && config == root.join("chatarchive").join(CONFIG)).then_some(root)
}

/// Distinguish no legacy profile from a profile that cannot be migrated.
pub fn candidate(config: &Path) -> bool {
    default_root(config).is_some_and(|root| {
        fs::symlink_metadata(config).is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
            && fs::symlink_metadata(root.join("ai-archive").join(OLD_CONFIG)).is_ok()
    })
}

/// Read-only preflight before suspending the old task. Never reuse this
/// snapshot during the switch: the active agent may still acknowledge files.
pub fn eligible(config: &Path) -> bool {
    default_root(config).is_some_and(|root| inspect(&root).is_ok())
}

static RECEIPT: Mutex<Option<Receipt>> = Mutex::new(None);

pub fn migrate(config: &Path) -> Outcome {
    let Some(root) = default_root(config) else {
        return Outcome::None;
    };
    let Ok(mut receipt) = RECEIPT.lock() else {
        return Outcome::Failed;
    };
    match import(&root) {
        Ok(created) => {
            *receipt = Some(created);
            Outcome::Migrated
        }
        Err(outcome) => outcome,
    }
}

/// Refuse to remove any file from a previous process or a modified profile.
/// The caller stops the newly started worker before requesting rollback.
pub fn rollback(config: &Path) -> bool {
    let Ok(mut receipt) = RECEIPT.lock() else {
        return false;
    };
    let Some(created) = receipt.as_ref() else {
        return false;
    };
    if created.config != config || created.undo().is_err() {
        return false;
    }
    *receipt = None;
    true
}

// Do not follow junctions, symlinks or cloud placeholders into other
// accounts. Missing files are distinct from inaccessible or malformed ones.
fn present(path: &Path, directory: bool) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(info)
            if info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || info.is_dir() != directory =>
        {
            Err(Outcome::Conflict)
        }
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn checked_directory(dir: &Path) -> Result<bool> {
    for ancestor in dir.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if !present(ancestor, true)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn read(path: &Path) -> Result<String> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(Outcome::Conflict);
    }
    let mut text = String::new();
    file.read_to_string(&mut text)?;
    Ok(text)
}

fn parse(raw: &str) -> Result<Value> {
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| Outcome::Failed)
}

fn validate_config(raw: &str) -> Result<()> {
    parse_server(raw).ok_or(Outcome::Failed)?;
    let config = parse(raw)?;
    let path = |value: &Value| {
        value
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0'))
    };
    if config.get("openClawRoot").is_some_and(|v| !path(v))
        || config
            .get("codexAttachments")
            .is_some_and(|v| !v.is_boolean())
        || config
            .get("scanSeconds")
            .is_some_and(|v| !matches!(v.as_u64(), Some(15..=3600)))
    {
        return Err(Outcome::Failed);
    }
    for key in [
        "codexRoots",
        "claudeCodeRoots",
        "grokBuildRoots",
        "antigravityRoots",
    ] {
        if let Some(value) = config.get(key) {
            if !value.as_array().is_some_and(|list| list.iter().all(path)) {
                return Err(Outcome::Failed);
            }
        }
    }
    Ok(())
}

fn journal(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    if present(dir, true)? {
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path.extension().is_some_and(|ext| ext == "json") {
                paths.push(path);
            }
        }
        paths.sort();
    }
    Ok(paths)
}

/// Match SyncStateStore.read, including a journal-only first sync, deletions,
/// and metadata updates. Packing locks and unfinished writes are not cursors.
fn load_state(source: &Path) -> Result<Option<Vec<u8>>> {
    let path = source.join(OLD_STATE);
    let dir = source.join(format!("{OLD_STATE}.changes"));
    let entries = journal(&dir)?;
    let mut state = if present(&path, false)? {
        parse(&read(&path)?)?
    } else if entries.is_empty() {
        return Ok(None);
    } else {
        json!({"files": {}})
    };
    if !state["files"].is_object() {
        return Err(Outcome::Failed);
    }
    for entry in &entries {
        let change = parse(&read(entry)?)?;
        if change.get("files").is_none() && change.get("metadata").is_none() {
            return Err(Outcome::Failed);
        }
        if let Some(changed) = change.get("files") {
            let files = state["files"].as_object_mut().ok_or(Outcome::Failed)?;
            for (key, value) in changed.as_object().ok_or(Outcome::Failed)? {
                if value.is_null() {
                    files.remove(key);
                } else {
                    files.insert(key.clone(), value.clone());
                }
            }
        }
        if let Some(metadata) = change.get("metadata") {
            let fields = metadata.as_object().ok_or(Outcome::Failed)?;
            if fields.contains_key("files") {
                return Err(Outcome::Failed);
            }
            state
                .as_object_mut()
                .ok_or(Outcome::Failed)?
                .extend(fields.clone());
        }
    }
    if !state["files"]
        .as_object()
        .ok_or(Outcome::Failed)?
        .values()
        .all(|v| v.is_string() || v.is_object())
        || journal(&dir)? != entries
    {
        return Err(Outcome::Failed);
    }
    Ok(Some(
        serde_json::to_vec(&state).map_err(|_| Outcome::Failed)?,
    ))
}

// std::fs::rename can overwrite a concurrent pairing. The Windows API with
// only WRITE_THROUGH performs a same-volume rename without replacement.
fn publish(from: &Path, to: &Path) -> Result<()> {
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>()
    };
    if unsafe {
        MoveFileExW(
            wide(from).as_ptr(),
            wide(to).as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
struct Stamp {
    id: (u32, u32, u32),
    created: SystemTime,
    modified: SystemTime,
    length: u64,
}

impl Stamp {
    fn read(file: &File) -> Result<Self> {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(Outcome::Failed);
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.nNumberOfLinks != 1 {
            return Err(Outcome::Conflict);
        }
        let metadata = file.metadata()?;
        Ok(Self {
            id: (
                info.dwVolumeSerialNumber,
                info.nFileIndexHigh,
                info.nFileIndexLow,
            ),
            created: metadata.created()?,
            modified: metadata.modified()?,
            length: metadata.len(),
        })
    }

    fn stage(path: &Path, data: &[u8]) -> Result<Self> {
        let mut file = File::create_new(path)?;
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        Self::read(&File::open(path)?)
    }

    fn lock(&self, path: &Path) -> Result<File> {
        let file = OpenOptions::new()
            .access_mode(FILE_GENERIC_READ | DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(0)
            .open(path)?;
        if Self::read(&file)? != *self {
            return Err(Outcome::Conflict);
        }
        Ok(file)
    }
}

// Delete through the verified handle, never by a separately resolved path.
fn discard(file: File) -> Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&info as *const FILE_DISPOSITION_INFO).cast(),
            size_of_val(&info) as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}

struct Receipt {
    config: PathBuf,
    profile: Stamp,
    state: Option<Stamp>,
}

impl Receipt {
    fn undo(&self) -> Result<()> {
        let dir = self.config.parent().ok_or(Outcome::Conflict)?;
        if !checked_directory(dir)?
            || present(&dir.join(CHANGES), true)?
            || present(&dir.join(STATE), false)? != self.state.is_some()
        {
            return Err(Outcome::Conflict);
        }
        let config = self.profile.lock(&self.config)?;
        let state = self
            .state
            .as_ref()
            .map(|s| s.lock(&dir.join(STATE)))
            .transpose()?;
        discard(config)?;
        if let Some(file) = state {
            discard(file)?;
        }
        Ok(())
    }
}

struct Snapshot {
    target: PathBuf,
    exists: bool,
    raw: String,
    state: Option<Vec<u8>>,
}

fn inspect(root: &Path) -> Result<Snapshot> {
    let source = root.join("ai-archive");
    let target = root.join("chatarchive");
    let config = target.join(CONFIG);
    if !checked_directory(root)? {
        return Err(Outcome::None);
    }
    let exists = present(&target, true)?;
    if present(&config, false)?
        || !present(&source, true)?
        || !present(&source.join(OLD_CONFIG), false)?
    {
        return Err(Outcome::None);
    }
    if present(&target.join(STATE), false)? || present(&target.join(CHANGES), true)? {
        return Err(Outcome::Conflict);
    }
    let raw = read(&source.join(OLD_CONFIG))?;
    validate_config(&raw)?;
    let state = load_state(&source)?;
    if read(&source.join(OLD_CONFIG))? != raw {
        return Err(Outcome::Failed);
    }
    Ok(Snapshot {
        target,
        exists,
        raw,
        state,
    })
}

fn import(root: &Path) -> Result<Receipt> {
    let Snapshot {
        target,
        exists,
        raw,
        state,
    } = inspect(root)?;
    let config = target.join(CONFIG);

    // Stage only allowlisted files, with the same inherited ACL as the final
    // profile. A fresh installation becomes visible in one directory rename.
    let stamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let stage = if exists { &target } else { root }.join(format!(
        ".chatarchive-import-{}-{stamp}",
        std::process::id()
    ));
    fs::create_dir(&stage)?;
    let result = (|| {
        let profile = Stamp::stage(&stage.join(CONFIG), raw.as_bytes())?;
        let state = state
            .map(|data| Stamp::stage(&stage.join(STATE), &data))
            .transpose()?;
        if !exists {
            publish(&stage, &target)?;
        } else {
            // Other settings (e.g. MCP) may already occupy the destination.
            // The config is the commit point. No worker can load partial state.
            if state.is_some() {
                publish(&stage.join(STATE), &target.join(STATE))?;
            }
            if let Err(error) = publish(&stage.join(CONFIG), &config) {
                if let Some(s) = &state {
                    discard(s.lock(&target.join(STATE))?)?;
                }
                return Err(error);
            }
        }
        Ok(Receipt {
            config,
            profile,
            state,
        })
    })();
    if exists || result.is_err() {
        let _ = fs::remove_file(stage.join(CONFIG));
        let _ = fs::remove_file(stage.join(STATE));
        let _ = fs::remove_dir(stage);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const DIRECT: &str = "https://chatarchive.gyee.tech:18447";
    const RELAY: &str = "https://chatarchiverelay.gyeetech.cn";

    struct Fixture {
        root: PathBuf,
        old: PathBuf,
        new: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let root =
                env::temp_dir().join(format!("chatarchive-migrate-{}-{id}", std::process::id()));
            fs::create_dir(&root).unwrap();
            let old = root.join("ai-archive");
            let new = root.join("chatarchive");
            fs::create_dir(&old).unwrap();
            let raw = json!({
                "serverUrl": DIRECT,
                "deviceId": "33333333-3333-4333-8333-333333333333",
                "deviceToken": "offline-migration-fixture",
                "codexRoots": ["D:/会话归档"],
                "claudeCodeRoots": [],
                "codexAttachments": false, "scanSeconds": 90
            });
            fs::write(old.join(OLD_CONFIG), format!("\u{feff}{raw}\n")).unwrap();
            Self { root, old, new }
        }

        fn journal(&self) -> PathBuf {
            let dir = self.old.join(format!("{OLD_STATE}.changes"));
            fs::create_dir(&dir).unwrap();
            dir
        }
    }

    #[test]
    fn custom_server_does_not_trigger_a_switch_or_retarget_credentials() {
        let f = Fixture::new();
        let path = f.old.join(OLD_CONFIG);
        let raw = read(&path)
            .unwrap()
            .replace(DIRECT, "https://sync.example.org");
        fs::write(&path, &raw).unwrap();
        assert!(matches!(inspect(&f.root), Err(Outcome::Failed)));
        assert!(matches!(import(&f.root), Err(Outcome::Failed)));
        assert_eq!(read(&path).unwrap(), raw);
        assert!(!f.new.exists());
    }

    #[test]
    fn relay_profile_passes_read_only_preflight_and_migrates() {
        let f = Fixture::new();
        let path = f.old.join(OLD_CONFIG);
        let raw = read(&path).unwrap().replace(DIRECT, RELAY);
        fs::write(&path, &raw).unwrap();
        assert!(inspect(&f.root).is_ok());
        assert!(!f.new.exists());
        fs::write(f.old.join(OLD_STATE), r#"{"files":{"x":"latest"}}"#).unwrap();
        import(&f.root).unwrap();
        assert_eq!(read(&path).unwrap(), raw);
        assert_eq!(
            parse_server(&read(&f.new.join(CONFIG)).unwrap()).as_deref(),
            Some(DIRECT)
        );
        assert_eq!(
            parse(&read(&f.new.join(STATE)).unwrap()).unwrap()["files"]["x"],
            "latest"
        );
        assert!(matches!(inspect(&f.root), Err(Outcome::None)));
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            assert_eq!(self.root.parent(), Some(env::temp_dir().as_path()));
            fs::remove_dir_all(&self.root).unwrap();
        }
    }

    #[test]
    fn merges_all_acknowledged_updates_and_keeps_old_files_and_preferences() {
        let f = Fixture::new();
        fs::write(f.old.join("mcp-bridge.json"), "unrelated").unwrap();
        let original =
            r#"{"files":{"keep":"legacy","remove":"legacy"},"codexHistoryLineageVersion":3}"#;
        fs::write(f.old.join(OLD_STATE), original).unwrap();
        let dir = f.journal();
        fs::write(
            dir.join("002.json"),
            r#"{"files":{"remove":null,"x":{"readOffset":11}}}"#,
        )
        .unwrap();
        fs::write(
            dir.join("001.json"),
            r#"{"files":{"x":{"readOffset":7}},"metadata":{"codexReview":{"page":4}}}"#,
        )
        .unwrap();
        fs::write(dir.join("packing"), "stale").unwrap();
        fs::write(dir.join("003.json.tmp"), "interrupted").unwrap();
        let receipt = import(&f.root).unwrap();
        assert_eq!(
            fs::read(f.old.join(OLD_CONFIG)).unwrap(),
            fs::read(f.new.join(CONFIG)).unwrap()
        );
        assert_eq!(read(&f.old.join(OLD_STATE)).unwrap(), original);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 4);
        assert!(!f.new.join("mcp-bridge.json").exists());
        assert_eq!(
            parse(&read(&f.new.join(STATE)).unwrap()).unwrap(),
            json!({
                "files":{"keep":"legacy","x":{"readOffset":11}},
                "codexHistoryLineageVersion":3,"codexReview":{"page":4}
            })
        );
        assert!(matches!(import(&f.root), Err(Outcome::None)));
        receipt.undo().unwrap();
        assert!(!f.new.join(CONFIG).exists() && !f.new.join(STATE).exists());
        assert!(f.old.join(OLD_CONFIG).exists() && f.old.join(OLD_STATE).exists());
    }

    #[test]
    fn handles_journal_only_and_existing_mcp_directory() {
        let f = Fixture::new();
        fs::create_dir(&f.new).unwrap();
        fs::write(f.new.join("mcp-bridge.json"), "keep").unwrap();
        fs::write(f.journal().join("1.json"), r#"{"files":{"x":"cursor"}}"#).unwrap();
        let receipt = import(&f.root).unwrap();
        assert_eq!(
            parse(&read(&f.new.join(STATE)).unwrap()).unwrap()["files"]["x"],
            "cursor"
        );
        receipt.undo().unwrap();
        assert_eq!(read(&f.new.join("mcp-bridge.json")).unwrap(), "keep");
    }

    #[test]
    fn custom_destination_and_existing_files_are_never_overwritten() {
        let f = Fixture::new();
        let path = f.root.join("custom.json");
        assert!(!candidate(&path));
        assert!(!eligible(&path));
        assert_eq!(migrate(&path), Outcome::None);
        assert!(!rollback(&path));
        fs::create_dir(&f.new).unwrap();
        fs::write(f.new.join(STATE), "previous").unwrap();
        assert!(matches!(inspect(&f.root), Err(Outcome::Conflict)));
        assert!(matches!(import(&f.root), Err(Outcome::Conflict)));
        assert!(!f.new.join(CONFIG).exists());
        fs::write(f.new.join(CONFIG), "custom").unwrap();
        assert!(matches!(import(&f.root), Err(Outcome::None)));
        assert_eq!(read(&f.new.join(STATE)).unwrap(), "previous");
        assert_eq!(read(&f.new.join(CONFIG)).unwrap(), "custom");
    }

    #[test]
    fn malformed_input_never_activates_a_new_profile() {
        let f = Fixture::new();
        let dir = f.journal();
        fs::write(dir.join("1.json"), "{").unwrap();
        assert!(matches!(inspect(&f.root), Err(Outcome::Failed)));
        assert!(matches!(import(&f.root), Err(Outcome::Failed)));
        fs::write(dir.join("1.json"), r#"{"files":{}}"#).unwrap();
        fs::write(f.old.join(OLD_STATE), r#"{"files":{"x":null}}"#).unwrap();
        assert!(matches!(import(&f.root), Err(Outcome::Failed)));
        fs::remove_file(f.old.join(OLD_STATE)).unwrap();
        let mut malformed = parse(&read(&f.old.join(OLD_CONFIG)).unwrap()).unwrap();
        malformed["codexRoots"] = json!([false]);
        for raw in ["", "{}", &malformed.to_string()] {
            fs::write(f.old.join(OLD_CONFIG), raw).unwrap();
            assert!(matches!(inspect(&f.root), Err(Outcome::Failed)));
            assert!(matches!(import(&f.root), Err(Outcome::Failed)));
            assert!(!f.new.exists());
        }
    }

    #[test]
    fn rollback_rejects_modified_replaced_or_newly_active_files() {
        let f = Fixture::new();
        let receipt = import(&f.root).unwrap();
        let path = f.new.join(CONFIG);
        assert!(!f.new.join(STATE).exists());
        fs::create_dir(f.new.join(CHANGES)).unwrap();
        assert!(receipt.undo().is_err());
        fs::remove_dir(f.new.join(CHANGES)).unwrap();
        fs::rename(&path, f.new.join("first")).unwrap();
        fs::copy(f.new.join("first"), &path).unwrap();
        assert!(receipt.undo().is_err());
        assert!(path.is_file());
        let other = Fixture::new();
        let receipt = import(&other.root).unwrap();
        fs::write(other.new.join(CONFIG), "repaired").unwrap();
        assert!(receipt.undo().is_err());
        assert_eq!(read(&other.new.join(CONFIG)).unwrap(), "repaired");
    }

    #[test]
    fn refuses_linked_destination_if_symlinks_are_available() {
        let f = Fixture::new();
        let elsewhere = f.root.join("unrelated");
        fs::create_dir(&elsewhere).unwrap();
        match std::os::windows::fs::symlink_dir(&elsewhere, &f.new) {
            Err(e) if e.raw_os_error() == Some(1314) => return,
            other => other.unwrap(),
        }
        assert!(matches!(inspect(&f.root), Err(Outcome::Conflict)));
        assert!(matches!(import(&f.root), Err(Outcome::Conflict)));
        assert!(!elsewhere.join(CONFIG).exists());
        fs::remove_dir(&f.new).unwrap();
    }
}
