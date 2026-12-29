#![windows_subsystem = "windows"]

mod bridge;
mod config;
mod handoff;
mod migration;
mod platform;
mod ui;

use bridge::{desktop_html, handle_message};
use config::{paired_server, Paths};
use std::{
    env, fs,
    io::{self, Read, Write},
    os::windows::process::CommandExt,
    process::{Child, Command, ExitCode, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

struct View {
    attempt: u64,
    pair_error: Option<&'static str>,
    migration: &'static str,
    stats: serde_json::Value,
    sources: Vec<&'static str>,
    status: String,
    paused: bool,
    needs_pairing: bool,
    pairing: bool,
    autostart: bool,
}

enum Action {
    OpenWeb,
    Pair { code: String },
    TogglePause,
    OpenLogs,
    ToggleAutostart,
    Exit,
}

struct Worker {
    child: Child,
    _job: platform::Handle,
    started: Instant,
    ready: Arc<AtomicBool>,
}

impl Worker {
    fn launch(paths: &Paths, pair: Option<&str>) -> io::Result<Self> {
        let mut cmd = Command::new(paths.runtime.join("node.exe"));
        cmd.current_dir(&paths.runtime)
            .arg(paths.runtime.join("worker.cjs"))
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env_remove("CHATARCHIVE_WINDOWS_UPDATE_SUPERVISOR")
            .env("CHATARCHIVE_DESKTOP", "1")
            .env("CHATARCHIVE_SYNC_CONFIG", &paths.config)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(if pair.is_none() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stderr(Stdio::null());
        if pair.is_some() {
            cmd.arg("pair");
            if paired_server(&paths.config).is_some() {
                cmd.arg("--preserve-config");
            }
        } else {
            cmd.arg("run");
        }
        let mut child = cmd.spawn()?;
        let job = match platform::child_job(&child) {
            Ok(job) => job,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };
        let mut worker = Self {
            child,
            _job: job,
            started: Instant::now(),
            ready: Arc::new(AtomicBool::new(false)),
        };
        let mut stdin = worker.child.stdin.take().expect("piped stdin");
        if let Some(code) = pair {
            stdin.write_all(code.as_bytes())?;
        } else {
            let mut output = worker.child.stdout.take().expect("startup pipe");
            let ready = worker.ready.clone();
            thread::spawn(move || {
                let mut marker = [0u8];
                if output.read_exact(&mut marker).is_ok() && marker == *b"R" {
                    ready.store(true, Ordering::Release);
                }
                let _ = io::copy(&mut output, &mut io::sink());
            });
            stdin.write_all(&[1])?;
            worker.child.stdin = Some(stdin);
        }
        Ok(worker)
    }

    fn stop(mut self) {
        // EOF asks the watcher to close. Limit shutdown time during stalled I/O.
        drop(self.child.stdin.take());
        for _ in 0..40 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

const WAITING: &str = "等待配对，单击托盘图标开始";
const PAUSED: &str = "同步已暂停";
const PAIR_FAILED: &str = "配对失败，请检查网络或重新获取配对码";

struct Desktop {
    paths: Paths,
    view: Arc<Mutex<View>>,
    worker: Option<Worker>,
    retry: Instant,
    failures: u32,
    revoked: bool,
    next_report: Instant,
    report_device: Option<String>,
}

impl Desktop {
    fn new(paths: Paths) -> Self {
        let server = paired_server(&paths.config);
        let view = View {
            attempt: 0,
            pair_error: None,
            migration: "none",
            stats: serde_json::Value::Null,
            sources: bridge::sources(&paths.config),
            status: String::new(),
            needs_pairing: server.is_none(),
            pairing: false,
            paused: false,
            autostart: platform::autostart(),
        };
        Self {
            paths,
            view: Arc::new(Mutex::new(view)),
            worker: None,
            retry: Instant::now(),
            failures: 0,
            revoked: false,
            next_report: Instant::now(),
            report_device: None,
        }
    }

    fn view(&self) -> std::sync::MutexGuard<'_, View> {
        self.view.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn status(&self, message: &str) {
        let mut view = self.view();
        if view.status == message {
            return;
        }
        view.status = message.to_owned();
        drop(view);
        // Only fixed status messages reach disk. Never forward CLI output,
        // server responses, file paths, tokens or pairing codes.
        let file = self.paths.logs.join("desktop.log");
        if fs::metadata(&file).is_ok_and(|m| m.len() > 512 * 1024) {
            let _ = fs::rename(&file, file.with_extension("log.1"));
        }
        if let Ok(mut out) = fs::OpenOptions::new().create(true).append(true).open(file) {
            let time = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let _ = writeln!(out, "{time} [{pid}] {message}", pid = std::process::id());
        }
    }

    fn stop(&mut self) {
        if let Some(worker) = self.worker.take() {
            worker.stop();
        }
    }

    fn reject_pair(&self, error: &'static str) {
        let mut view = self.view();
        view.pair_error = Some(error);
        view.attempt += 1;
    }

    fn pair(&mut self, code: String) {
        if self.view().pairing {
            return;
        }
        if self.paths.config.exists() && paired_server(&self.paths.config).is_none() {
            self.reject_pair("本机已有其他服务或无效的配置。请先备份并移出原配置目录。");
            return;
        }
        if !(6..=32).contains(&code.len()) || !code.bytes().all(|b| b.is_ascii_alphanumeric()) {
            self.reject_pair("配对码应为 6 至 32 个英文字母或数字。");
            return;
        }
        {
            let mut view = self.view();
            view.pairing = true;
            view.stats = serde_json::Value::Null;
        }
        self.status("正在配对…");
        self.stop();
        match Worker::launch(&self.paths, Some(&code)) {
            Ok(child) => self.worker = Some(child),
            Err(_) => self.pair_result(false),
        }
    }

    fn pair_result(&mut self, success: bool) {
        let server = paired_server(&self.paths.config).filter(|_| success);
        if server.is_some() {
            self.revoked = false;
            self.failures = 0;
            self.retry = Instant::now();
            let mut view = self.view();
            view.pairing = false;
            view.attempt += 1;
            view.pair_error = None;
            view.sources = bridge::sources(&self.paths.config);
            view.stats = serde_json::Value::Null;
            view.migration = "none";
            view.needs_pairing = false;
            let paused = view.paused;
            drop(view);
            self.status(if paused { PAUSED } else { "配对成功" });
        } else {
            {
                let mut view = self.view();
                view.pairing = false;
                view.attempt += 1;
                view.pair_error = Some(PAIR_FAILED);
            }
            self.status(PAIR_FAILED);
            self.retry = Instant::now() + Duration::from_secs(10);
        }
    }

    fn act(&mut self, action: Action) {
        match action {
            Action::Pair { code } => self.pair(code),
            Action::OpenWeb => bridge::open_console(self.paths.runtime.clone()),
            Action::OpenLogs => platform::open(&self.paths.logs),
            Action::ToggleAutostart => {
                if platform::set_autostart(!platform::autostart()).is_err() {
                    platform::notify("修改登录启动项失败，请检查当前用户权限。");
                }
                self.view().autostart = platform::autostart();
            }
            Action::TogglePause => {
                let mut view = self.view();
                if view.pairing || view.needs_pairing {
                    return;
                }
                view.paused = !view.paused;
                let paused = view.paused;
                drop(view);
                if paused {
                    self.stop();
                    self.status(PAUSED);
                } else {
                    self.failures = 0;
                    self.retry = Instant::now();
                }
            }
            Action::Exit => unreachable!(),
        }
    }

    fn exited(&mut self, code: i32) {
        if self.view().pairing {
            self.pair_result(code == 0);
            return;
        }
        let (status, seconds) = match code {
            3 => {
                self.revoked = true;
                self.clear_authorization();
                self.status("授权已失效，请重新配对");
                return;
            }
            9 => ("请先停用独立同步任务，稍后自动重试", 60),
            10 => ("无法检查独立同步任务，稍后自动重试", 60),
            _ => {
                let delay = retry_delay(self.failures);
                self.failures = self.failures.saturating_add(1);
                ("同步进程已停止，稍后自动重试", delay)
            }
        };
        self.status(status);
        self.retry = Instant::now() + Duration::from_secs(seconds);
    }

    fn tick(&mut self) {
        let pairing = self.view().pairing;
        if let Some(worker) = self.worker.as_mut() {
            let age = worker.started.elapsed().as_secs();
            match worker.child.try_wait() {
                Ok(Some(result)) => {
                    self.worker.take();
                    self.exited(result.code().unwrap_or(-1));
                }
                Ok(None) if pairing && age >= 60 => {
                    self.stop();
                    self.pair_result(false);
                }
                Ok(None) if !pairing && worker.ready.load(Ordering::Acquire) => {
                    let pid = worker.child.id();
                    if age > 120 {
                        self.failures = 0;
                    }
                    if Instant::now() >= self.next_report {
                        self.next_report = Instant::now() + Duration::from_secs(3);
                        self.report_device = config::paired_device(&self.paths.config);
                        let report =
                            bridge::report(&self.paths.config, pid, self.report_device.as_deref());
                        let message = match report["connected"].as_bool() {
                            Some(false) => "暂时无法连接服务器",
                            Some(true) if report["error"] == true => "部分文件同步失败",
                            Some(true) => "同步正常",
                            None => "同步进程运行中",
                        };
                        self.view().stats = report;
                        self.status(message);
                    }
                }
                Ok(None) => {}
                Err(_) => {
                    self.stop();
                    self.exited(-1);
                }
            }
            return;
        }
        // A paused worker no longer refreshes the snapshot. Don't keep the
        // previous profile's conversation names visible after a profile change.
        if self.report_device.is_some() && Instant::now() >= self.next_report {
            self.next_report = Instant::now() + Duration::from_secs(3);
            if config::paired_device(&self.paths.config) != self.report_device {
                self.report_device = None;
                self.view().stats = serde_json::Value::Null;
            }
        }
        if self.revoked || self.view().paused || Instant::now() < self.retry {
            return;
        }
        if paired_server(&self.paths.config).is_none() {
            self.clear_authorization();
            if self.paths.config.exists() {
                self.view().migration = "unsupported";
                self.status("本机配置不可用，原文件已保留");
            } else if self.view().status != PAIR_FAILED {
                self.status(WAITING);
            }
            self.retry = Instant::now() + Duration::from_secs(10);
            return;
        };
        self.view().needs_pairing = false;
        if self.view().migration == "unsupported" {
            self.view().migration = "none";
        }
        self.next_report = Instant::now();
        self.status("正在启动同步进程…");
        match Worker::launch(&self.paths, None) {
            Ok(child) => self.worker = Some(child),
            Err(_) => self.exited(-1),
        }
    }

    fn clear_authorization(&self) {
        let mut view = self.view();
        view.needs_pairing = true;
        view.stats = serde_json::Value::Null;
    }

    fn supervise(
        mut self,
        event: platform::Handle,
        rx: Receiver<Action>,
        shutdown: Arc<AtomicBool>,
    ) {
        self.import_legacy();
        while !event.signalled() && !shutdown.load(Ordering::Acquire) {
            self.tick();
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(Action::Exit) | Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => {}
                Ok(action) => self.act(action),
            }
        }
        shutdown.store(true, Ordering::Release);
        self.stop();
        self.status("客户端已退出");
    }
}

fn retry_delay(failures: u32) -> u64 {
    (5u64 << failures.min(6)).min(300)
}

fn start() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let background = match args.as_slice() {
        [] => false,
        [arg] if arg == "--background" => true,
        [arg] if arg == "--quit" => return platform::quit(),
        [arg] if arg == "--enable-autostart" => return platform::set_autostart(true),
        [arg] if arg == "--disable-autostart" => return platform::set_autostart(false),
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    };
    let Some(event) = platform::instance(!background)? else {
        return Ok(());
    };
    let desktop = Desktop::new(Paths::discover()?);
    let view = desktop.view.clone();
    let (tx, rx) = mpsc::channel();
    let shutdown = Arc::new(AtomicBool::new(false));
    let signal = shutdown.clone();
    let supervisor = thread::spawn(move || desktop.supervise(event, rx, signal));
    let result = ui::run(view, tx, shutdown.clone());
    shutdown.store(true, Ordering::Release);
    supervisor
        .join()
        .map_err(|_| io::Error::other("Supervisor thread failed"))?;
    result.map_err(io::Error::other)
}

fn main() -> ExitCode {
    match start() {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn isolated_desktop() -> Desktop {
        // A file cannot have children. Keep all config and log access away
        // from both real user folders and the source tree.
        let root = env::current_exe().unwrap();
        Desktop::new(Paths {
            runtime: root.join("runtime"),
            config: root.join("local-sync.json"),
            logs: root.join("logs"),
        })
    }

    #[test]
    fn retry_is_bounded() {
        assert_eq!(
            [0, 1, 2, 5, 6, u32::MAX].map(retry_delay),
            [5, 10, 20, 160, 300, 300]
        );
    }

    #[test]
    fn conflict_retries_but_revoked_requires_user_action() {
        let mut desktop = isolated_desktop();
        desktop.exited(9);
        assert!(!desktop.revoked);
        assert!(desktop.retry > Instant::now());
        desktop.view().stats = serde_json::json!({"recentConversations":[{"title":"private"}]});
        desktop.exited(3);
        assert!(desktop.view().stats.is_null());
        assert!(desktop.revoked && desktop.view().needs_pairing);
        desktop.retry = Instant::now();
        desktop.tick();
        assert!(desktop.view().status.contains("授权"));
    }

    #[test]
    fn pause_closes_own_worker_and_resume_cancels_backoff() {
        // A pipe-only stand-in: this test never loads a user's sync config.
        let child = Command::new("node.exe")
            .args(["-e", "process.stdin.resume()"])
            .env_remove("NODE_OPTIONS")
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let job = platform::child_job(&child).unwrap();
        let mut desktop = isolated_desktop();
        desktop.worker = Some(Worker {
            child,
            _job: job,
            started: Instant::now(),
            ready: Arc::default(),
        });
        desktop.view().needs_pairing = false;
        desktop.retry = Instant::now() + Duration::from_secs(60);
        desktop.act(Action::TogglePause);
        assert!(desktop.view().paused && desktop.worker.is_none());
        desktop.tick();
        assert_eq!(desktop.view().status, PAUSED);
        desktop.act(Action::TogglePause);
        assert!(!desktop.view().paused);
        assert!(desktop.retry <= Instant::now());
    }
}
