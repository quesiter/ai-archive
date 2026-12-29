//! The panel is local, compiled into the binary. It only gets display data.
use super::{Action, View};
use serde_json::{json, Value};
use std::{fs, io::Read, path::Path, sync::mpsc::Sender};

const SOURCES: [&str; 5] = [
    "OpenClaw",
    "Codex",
    "Claude Code",
    "Grok Build",
    "Antigravity",
];

fn recent_entry(row: &Value) -> Option<Value> {
    let title = row["title"].as_str()?.trim();
    let source = row["source"].as_str()?;
    let synced = row["syncedAt"].as_str()?;
    if title.is_empty()
        || title.chars().count() > 120
        || title.chars().any(char::is_control)
        || !SOURCES.contains(&source)
        || synced.len() != 24
        || !synced.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            10 => b == b'T',
            13 | 16 => b == b':',
            19 => b == b'.',
            23 => b == b'Z',
            _ => b.is_ascii_digit(),
        })
    {
        return None;
    }
    Some(json!({"title":title, "source":source, "syncedAt":synced}))
}

pub fn report(config: &Path, pid: u32, device: Option<&str>) -> Value {
    let Some(device) = device else {
        return Value::Null;
    };
    let Ok(file) = fs::File::open(config.with_file_name("desktop-status.json")) else {
        return Value::Null;
    };
    let mut raw = Vec::new();
    if file.take(65537).read_to_end(&mut raw).is_err() || raw.len() > 65536 {
        return Value::Null;
    }
    report_data(&raw, pid, device)
}

fn report_data(raw: &[u8], pid: u32, device: &str) -> Value {
    let Ok(data) = serde_json::from_slice::<Value>(raw) else {
        return Value::Null;
    };
    if data["pid"] != pid || data["deviceId"] != device {
        return Value::Null;
    }
    let date = |key: &str| {
        data[key]
            .as_str()
            .filter(|s| s.len() <= 32 && s.ends_with('Z'))
    };
    let recent: Vec<_> = data["recentConversations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(recent_entry)
        .take(20)
        .collect();
    let enabled: Vec<_> = SOURCES
        .into_iter()
        .filter(|source| {
            data["sources"]
                .as_array()
                .is_some_and(|v| v.iter().any(|item| item == *source))
        })
        .collect();
    json!({
        "tracked":data["trackedFiles"].as_u64(), "skipped":data["skippedFiles"].as_u64(),
        "sources":enabled, "recentConversations":recent,
        "route":data["route"].as_str().filter(|s|matches!(*s,"direct"|"relay")),
        "error":data["lastError"].is_string(), "connected":data["connected"].as_bool(),
        "checked":date("checkedAt"), "last":date("lastSync")
    })
}

pub fn desktop_html() -> String {
    include_str!("../panel.html")
        .replace("/*STYLE*/", include_str!("../panel.css"))
        .replace("<!--ART-->", include_str!("../archive.svg"))
        .replace("/*SCRIPT*/", include_str!("../panel.js"))
}

pub fn sources(config: &Path) -> Vec<&'static str> {
    let Ok(raw) = fs::read_to_string(config) else {
        return vec![];
    };
    let Ok(data) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')) else {
        return vec![];
    };
    let mut names = vec!["OpenClaw"];
    for (key, label) in [
        ("codexRoots", "Codex"),
        ("claudeCodeRoots", "Claude Code"),
        ("grokBuildRoots", "Grok Build"),
        ("antigravityRoots", "Antigravity"),
    ] {
        if data[key].as_array().is_some_and(|v| !v.is_empty()) {
            names.push(label);
        }
    }
    names
}

impl View {
    pub fn to_json(&self) -> String {
        json!({
            "version": env!("CARGO_PKG_VERSION"),
            "attempt":self.attempt, "pairError":self.pair_error,
            "status": self.status,
            "paused": self.paused, "needsPairing": self.needs_pairing,
            "pairing": self.pairing, "autostart": self.autostart,
            "migration": self.migration, "sources": self.sources,
            "stats": self.stats,
        })
        .to_string()
    }
}

pub fn handle_message(message: &str, tx: &Sender<Action>) {
    if message.len() > 4096 {
        return;
    }
    let Ok(msg) = serde_json::from_str::<Value>(message) else {
        return;
    };
    let action = match msg["action"].as_str() {
        Some("pair") => {
            let Some(code) = msg["code"].as_str() else {
                return;
            };
            Action::Pair {
                code: code.to_owned(),
            }
        }
        Some("web") => Action::OpenWeb,
        Some("pause") => Action::TogglePause,
        Some("startup") => Action::ToggleAutostart,
        Some("logs") => Action::OpenLogs,
        _ => return,
    };
    let _ = tx.send(action);
}

pub fn open_console(runtime: std::path::PathBuf) {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
        sync::atomic::{AtomicBool, Ordering},
    };
    static OPENING: AtomicBool = AtomicBool::new(false);
    if OPENING.swap(true, Ordering::AcqRel) {
        return;
    }
    std::thread::spawn(move || {
        let result = Command::new(runtime.join("node.exe"))
            .current_dir(&runtime)
            .arg(runtime.join("worker.cjs"))
            .arg("entry")
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env("CHATARCHIVE_DESKTOP", "1")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .output();
        let origin = result
            .ok()
            .filter(|r| r.status.success())
            .and_then(|r| crate::config::origin(std::str::from_utf8(&r.stdout).ok()?));
        if let Some(origin) = origin {
            crate::platform::open(format!("{origin}/devices"));
        } else {
            crate::platform::notify("直连与中转线路暂时均不可用，请检查网络后重试。");
        }
        OPENING.store(false, Ordering::Release);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_current_worker_and_device_can_display_recent_titles() {
        let entry = json!({
            "title":"  本地会话  ", "source":"Claude Code", "syncedAt":"2026-12-30T01:02:03.456Z",
            "path":"private", "messages":["private"]
        });
        let raw = json!({
            "pid":42, "deviceId":"device-a", "deviceToken":"private",
            "recentConversations":vec![entry; 30]
        })
        .to_string();
        assert!(report_data(raw.as_bytes(), 41, "device-a").is_null());
        assert!(report_data(raw.as_bytes(), 42, "device-b").is_null());
        let view = report_data(raw.as_bytes(), 42, "device-a");
        let rows = view["recentConversations"].as_array().unwrap();
        assert_eq!(rows.len(), 20);
        assert_eq!(rows[0]["title"], "本地会话");
        assert!(!view.to_string().contains("private"));
        assert!(view.get("deviceId").is_none());
    }

    #[test]
    fn malformed_recent_entries_are_discarded() {
        let row = json!({
            "title":"Hello", "source":"Codex", "syncedAt":"2026-12-30T01:02:03.456Z"
        });
        assert!(recent_entry(&row).is_some());
        for (key, value) in [
            ("title", json!(" ")),
            ("title", json!("x".repeat(121))),
            ("title", json!("a\nb")),
            ("source", json!("unsupported")),
            ("syncedAt", json!("yesterday")),
            ("syncedAt", json!(42)),
        ] {
            let mut invalid = row.clone();
            invalid[key] = value;
            assert!(recent_entry(&invalid).is_none());
        }
    }
}
