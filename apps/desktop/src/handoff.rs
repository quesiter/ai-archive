//! Import one stable snapshot. Only take over a recognized current-user task.
//! A paused, untrusted or independent uploader must never run beside our worker.
use crate::{bridge, config::paired_server, migration, Desktop, Worker};
use std::{
    env,
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    sync::atomic::Ordering,
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

fn task(operation: &str) -> i32 {
    let Some(root) = env::var_os("SystemRoot") else {
        return 13;
    };
    let exe = std::path::PathBuf::from(root).join("System32/WindowsPowerShell/v1.0/powershell.exe");
    Command::new(exe)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("../legacy-task.ps1"),
        ])
        .env("CHATARCHIVE_HANDOFF", operation)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .ok()
        .and_then(|status| status.code())
        .unwrap_or(13)
}

impl Desktop {
    pub(super) fn import_legacy(&mut self) {
        if !migration::candidate(&self.paths.config) {
            return;
        }
        self.view().migration = "checking";
        self.status("正在检查旧版配置");
        if !migration::eligible(&self.paths.config) {
            self.block_import("unsupported");
            return;
        }
        let previous = task("stop");
        if !matches!(previous, 0 | 11 | 12) {
            self.block_import("conflict");
            return;
        }
        let result = migration::migrate(&self.paths.config);
        let mut issue = match result {
            migration::Outcome::Migrated => {
                if self.start_imported() {
                    self.view().migration = "done";
                    self.status("旧版配置及同步进度已迁移");
                    return;
                }
                self.stop();
                if migration::rollback(&self.paths.config) {
                    "failed"
                } else {
                    "conflict"
                }
            }
            migration::Outcome::None | migration::Outcome::Conflict => "conflict",
            migration::Outcome::Failed => "failed",
        };
        if previous != 0 {
            let command = if previous == 11 {
                "restore-running"
            } else {
                "restore-idle"
            };
            if task(command) != 0 {
                issue = "restore";
            }
        }
        self.block_import(issue);
    }

    fn start_imported(&mut self) -> bool {
        if paired_server(&self.paths.config).is_none() {
            return false;
        };
        let Ok(mut worker) = Worker::launch(&self.paths, None) else {
            return false;
        };
        self.status("正在启动迁移后的同步进程");
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if !matches!(worker.child.try_wait(), Ok(None)) {
                break;
            }
            if worker.ready.load(Ordering::Acquire) {
                self.worker = Some(worker);
                let mut view = self.view();
                view.sources = bridge::sources(&self.paths.config);
                view.needs_pairing = false;
                return true;
            }
            thread::sleep(Duration::from_millis(100));
        }
        worker.stop();
        false
    }

    fn block_import(&mut self, issue: &'static str) {
        self.view().migration = issue;
        self.revoked = true;
        self.status(match issue {
            "unsupported" => "旧版配置或进度不适用，原任务未改动",
            "conflict" => "发现同步任务或进度冲突，未接管",
            "restore" => "迁移失败，请检查旧版任务",
            _ => "配置迁移失败，已保留原文件",
        });
    }
}
