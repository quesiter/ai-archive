"use strict";

// The desktop host starts this private bridge with a pipe. Pairing codes are
// passed to the existing CLI in memory only, never in a Windows command line.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function checkStandaloneAgent() {
  // A registered background job can restart at login, even when idle now.
  // Check direct CLI launches as well. The host will retry if inspection fails.
  const probe = [
    "$ErrorActionPreference = 'Stop'",
    "$service = New-Object -ComObject Schedule.Service",
    "$service.Connect()",
    "if ($service.GetFolder('\\').GetTasks(1) | Where-Object { $_.Name -like '*Archive Local Sync' -and $_.Enabled }) { exit 9 }",
    "if (Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match '(?:^|[\\\\/\"\\s])(?:[\\w-]+-sync\\.cjs|(?:local|openclaw)-sync[\\\\/]dist[\\\\/]index\\.cjs)\"?\\s+\"?run\"?(?:\\s|$)' }) { exit 9 }",
    "exit 0",
  ].join("\n");
  const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { status } = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", probe], {
    windowsHide: true, timeout: 15000, stdio: "ignore",
  });
  if (status !== 0) process.exit(status === 9 ? 9 : 10);
}

switch (process.argv[2]) {
  case "entry":
    process.argv[2] = "desktop-entry";
    break;
  case "pair": {
    // The host uses the exit status only. Even a server error can echo a code.
    console.log = console.warn = console.error = () => {};
    const code = fs.readFileSync(0, "utf8").trim();
    if (!/^[0-9a-z]{6,32}$/i.test(code)) process.exit(2);
    process.argv.push("--code", code);
    break;
  }
  case "run": {
    // Wait for the host to place this child in a kill-on-close job.
    const gate = Buffer.alloc(1);
    if (fs.readSync(0, gate, 0, 1) !== 1 || gate[0] !== 1) process.exit(2);
    checkStandaloneAgent();
    process.stdin.once("end", () => {
      if (!process.emit("SIGTERM")) process.exit(0);
    });
    process.stdin.resume();
    process.stdin.unref();
    const env = process.env;
    const grok = env.CHATARCHIVE_GROK_BUILD_ROOT || env.GROK_HOME || path.join(require("node:os").homedir(), ".grok");
    if (fs.statSync(grok, { throwIfNoEntry: false })?.isDirectory()) env.CHATARCHIVE_GROK_BUILD_ROOT = grok;
    if (env.CHATARCHIVE_DESKTOP === "1") {
      // The engine sends a single ready byte after loading the profile.
      // Do not forward paths, diagnostics or server responses to the host.
      console.log = console.error = console.warn = () => {};
    }
    process.argv.push(
      "--recent-days", env.CHATARCHIVE_SAFE_RECENT_DAYS || "14",
      "--max-files", env.CHATARCHIVE_SAFE_MAX_FILES || "60",
      "--max-file-mb", env.CHATARCHIVE_SAFE_MAX_FILE_MB || "50",
      "--max-messages", env.CHATARCHIVE_SAFE_MAX_MESSAGES || "12000",
      "--delay-ms", env.CHATARCHIVE_SYNC_DELAY_MS || "750",
    );
    if (/^(1|true|yes)$/i.test(env.CHATARCHIVE_BACKGROUND_SKIP_INITIAL_SCAN || "")) {
      process.argv.push("--skip-initial-scan");
    }
    break;
  }
  default:
    process.exit(2);
}

require("./local-sync.cjs");
