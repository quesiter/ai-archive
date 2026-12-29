use serde_json::Value;
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

pub struct Paths {
    pub runtime: PathBuf,
    pub config: PathBuf,
    pub logs: PathBuf,
}

impl Paths {
    pub fn discover() -> io::Result<Self> {
        fn absolute(var: &str) -> io::Result<PathBuf> {
            env::var_os(var)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, var.to_owned()))
        }
        let config = if env::var_os("CHATARCHIVE_SYNC_CONFIG").is_some() {
            absolute("CHATARCHIVE_SYNC_CONFIG")?
        } else {
            absolute("USERPROFILE")?.join(".config/chatarchive/local-sync.json")
        };
        let runtime = env::current_exe()?.with_file_name("runtime");
        let logs = absolute("LOCALAPPDATA")?.join("ChatArchive/Desktop/Logs");
        fs::create_dir_all(&logs)?;
        Ok(Self {
            runtime,
            config,
            logs,
        })
    }
}

// The desktop accepts only profiles belonging to this deployment. Neither a
// server environment override nor a value sent by the view can change it.
pub const DIRECT: &str = "https://chatarchive.gyee.tech:18447";
pub const RELAY: &str = "https://chatarchiverelay.gyeetech.cn";

pub fn origin(input: &str) -> Option<&'static str> {
    let value = input.trim();
    let value = value.strip_suffix('/').unwrap_or(value);
    [DIRECT, RELAY]
        .into_iter()
        .find(|allowed| value.eq_ignore_ascii_case(allowed))
}

pub fn paired_server(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    parse_server(&raw)
}

pub fn paired_device(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let config = parse_profile(&raw)?;
    Some(config.get("deviceId")?.as_str()?.to_owned())
}

pub(super) fn parse_server(raw: &str) -> Option<String> {
    parse_profile(raw).map(|_| DIRECT.to_owned())
}

fn parse_profile(raw: &str) -> Option<Value> {
    let config: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
    let id = config.get("deviceId")?.as_str()?;
    if id.len() != 36
        || !id.bytes().enumerate().all(|(pos, b)| match pos {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
        || config.get("deviceToken")?.as_str()?.trim().len() < 20
    {
        return None;
    }
    origin(config.get("serverUrl")?.as_str()?)?;
    Some(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepted_servers() {
        let shared = include_str!("../../../packages/contracts/src/archive-endpoints.ts");
        for allowed in [DIRECT, RELAY] {
            assert_eq!(origin(&format!("{allowed}/")), Some(allowed));
            assert!(shared.contains(&format!("\"{allowed}\"")));
        }
    }

    #[test]
    fn refuses_unsafe_launch_targets() {
        for bad in [
            "file:///C:/",
            "https://example.org",
            "http://127.0.0.1",
            "https://chatarchive.gyee.tech:18447/evil",
            "https://chatarchiverelay.gyeetech.cn.example.com",
            "http://remote",
            "https://user@server",
            "https://a:99999",
            "https://a:0",
            "https://a:1:2",
            "https://a?q",
            "https://a/#",
            "https://a/path",
            "https://a\\evil",
            "https://a\0b",
            "https://",
            "https://bad host",
            "https://[::1]x",
            "https://\" --bad",
            "shell:startup",
            "http://localhost.example.com",
        ] {
            assert!(origin(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn incomplete_credentials_cannot_start_a_worker() {
        let mut data = serde_json::json!({"serverUrl":DIRECT,
            "deviceId":"11111111-2222-4333-8444-555555555555", "deviceToken":"x".repeat(24)});
        assert_eq!(
            parse_server(&format!("\u{feff}{data}")).as_deref(),
            Some(DIRECT)
        );
        for (field, value) in [
            ("deviceId", "bogus"),
            ("serverUrl", "http://remote"),
            ("deviceToken", "short"),
        ] {
            let old = data[field].take();
            assert!(parse_server(&data.to_string()).is_none());
            data[field] = Value::from(value);
            assert!(parse_server(&data.to_string()).is_none());
            data[field] = old;
        }
        assert!(parse_server("bad json").is_none());
    }
}
