"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const direct = "https://chatarchive.gyee.tech:18447";
const relay = "https://chatarchiverelay.gyeetech.cn";

// All traffic stays on a loopback fixture. Preserve the real URL in the
// response so the desktop reports the selected route just as it does online.
async function mockNetwork(home) {
  await writeFile(join(home, "network.cjs"), `
    const http = global.fetch;
    global.fetch = async (input, init) => {
      const url = new URL(input);
      if (url.origin === "${direct}") throw new Error("direct offline");
      if (url.origin !== "${relay}") throw new Error("unexpected server");
      const result = await http(process.env.TEST_SERVER + url.pathname, init);
      Object.defineProperty(result, "url", { value: String(url) });
      return result;
    };
  `);
}

test("desktop pairing reads stdin privately and preserves credentials on failure", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "chatarchive-worker-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const runtime = join(home, "runtime");
  const configPath = join(home, "local-sync.json");
  await mkdir(runtime);
  await copyFile(join(__dirname, "worker.cjs"), join(runtime, "worker.cjs"));
  await copyFile(join(__dirname, "../local-sync/dist/index.cjs"), join(runtime, "local-sync.cjs"));

  const valid = "PAIR1234";
  const rejected = "EXPIRED9";
  const deviceId = "33333333-3333-4333-8333-333333333333";
  const token = "offline-fixture-device-token";
  const requests = [];
  const claims = [];
  const server = createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/healthz") {
      return response.end(JSON.stringify({ ok: true, version: claims.length ? "V2.9.0" : "V2.8.9" }));
    }
    if (request.url === "/api/v1/devices/claim") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const claim = JSON.parse(body);
      claims.push(claim);
      if (claim.code === valid) return response.end(JSON.stringify({ deviceId, token }));
      response.statusCode = 400;
      // Even if a server echoes the submitted code, it must stay out of the logs.
      return response.end(JSON.stringify({ error: `Invalid code ${claim.code}` }));
    }
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const serverUrl = `http://127.0.0.1:${server.address().port}`;
  await mockNetwork(runtime);

  async function pair(code, expectedExit) {
    const child = spawn(process.execPath, ["--require", "./network.cjs", "worker.cjs", "pair"], {
      cwd: runtime,
      windowsHide: true,
      timeout: 10_000,
      env: {
        SystemRoot: process.env.SystemRoot,
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        TMP: home, TEMP: home, TMPDIR: home,
        CHATARCHIVE_SYNC_CONFIG: configPath,
        CHATARCHIVE_DESKTOP: "1", CHATARCHIVE_SERVER: "https://other.invalid", TEST_SERVER: serverUrl,
      },
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.stdin.end(code + "\r\n");
    const [status] = await once(child, "close");
    assert.equal(output.includes(code), false, "pairing code appeared in worker output");
    assert.equal(output.includes(token), false, "device token appeared in worker output");
    assert.equal(status, expectedExit);
  }

  await pair(valid, 0);
  const saved = await readFile(configPath, "utf8");
  const config = JSON.parse(saved);
  assert.equal(config.serverUrl, direct);
  assert.equal(config.deviceId, deviceId);
  assert.equal(config.deviceToken, token);
  assert.equal(config.openClawRoot, join(home, ".openclaw"));
  assert.equal(saved.includes(valid), false);

  await pair(rejected, 1);
  assert.equal(await readFile(configPath, "utf8"), saved);
  await pair("BAD!", 2);
  assert.equal(await readFile(configPath, "utf8"), saved);
  const endpoints = ["GET /healthz", "GET /healthz", "POST /api/v1/devices/claim"];
  assert.deepEqual(requests, [...endpoints, ...endpoints]);
  assert.deepEqual(claims, [{ code: valid, kind: "openclaw_sync" }, { code: rejected, kind: "local_sync" }]);
  const entry = spawn(process.execPath, ["--require", "./network.cjs", "worker.cjs", "entry"], {
    cwd: runtime, windowsHide: true, timeout: 10000,
    env: { SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TMP: home, TEMP: home,
      CHATARCHIVE_DESKTOP: "1", TEST_SERVER: serverUrl },
  });
  let target = "";
  entry.stdout.on("data", data => { target += data; });
  assert.equal((await once(entry, "close"))[0], 0);
  assert.equal(target, relay);
});

test("desktop worker guards startup and stops its watcher on parent EOF", { timeout: 20000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "chatarchive-run-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  await copyFile(join(__dirname, "worker.cjs"), join(home, "worker.cjs"));
  await copyFile(join(__dirname, "../local-sync/dist/index.cjs"), join(home, "local-sync.cjs"));
  // Simulate each response from the Windows task inventory without modifying it.
  await writeFile(join(home, "probe.cjs"), `
    require("node:child_process").spawnSync = (file, args) => {
      if (!file.endsWith("powershell.exe")) throw new Error("unexpected child");
      const pattern = new RegExp(args.at(-1).match(/CommandLine -match '([^']+)'/)[1], "i");
      const assert = require("node:assert/strict");
      assert.ok(pattern.test('node.exe "F:/Old Kit/openclaw-sync.cjs" run --recent-days 14'));
      assert.ok(pattern.test('node.exe openclaw-sync/dist/index.cjs run'));
      assert.ok(pattern.test('node.exe local-sync.cjs run'));
      assert.ok(!pattern.test('node.exe "F:/ChatArchive/runtime/worker.cjs" run'));
      assert.ok(!pattern.test('node.exe "F:/Old Kit/openclaw-sync.cjs" mcp'));
      return { status: Number(process.env.TEST_PROBE_EXIT) };
    };
  `);
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ version: "test", ok: true }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = join(home, "local-sync.json");
  const root = join(home, ".openclaw");
  await mkdir(join(root, "agents"), { recursive: true });
  const fixture = `http://127.0.0.1:${server.address().port}`;
  await mockNetwork(home);
  const profile = {
    serverUrl: fixture,
    deviceId: "33333333-3333-4333-8333-333333333333", deviceToken: "offline-fixture-device-token",
    openClawRoot: root, codexRoots: [], claudeCodeRoots: [], grokBuildRoots: [], antigravityRoots: [],
  };
  await writeFile(config, JSON.stringify(profile));
  function run(probe, gate = 1, desktop = false) {
    const child = spawn(process.execPath, ["--require", "./probe.cjs",
      ...(desktop ? ["--require", "./network.cjs"] : []), "worker.cjs", "run"], {
      cwd: home, windowsHide: true, timeout: 10000,
      env: {
        SystemRoot: process.env.SystemRoot || home,
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        TMP: home, TEMP: home, TMPDIR: home, TEST_PROBE_EXIT: String(probe),
        CHATARCHIVE_SYNC_CONFIG: config,
        CHATARCHIVE_BACKGROUND_SKIP_INITIAL_SCAN: desktop ? "0" : "1",
        CHATARCHIVE_DESKTOP: desktop ? "1" : "0", TEST_SERVER: fixture,
      },
    });
    const closed = once(child, "close");
    child.stdin.write(Buffer.from([gate]));
    return { child, closed };
  }
  assert.equal((await run(0, 0).closed)[0], 2);
  assert.equal((await run(9).closed)[0], 9);
  assert.equal((await run(1).closed)[0], 10);
  assert.deepEqual(requests, []);
  const { child, closed } = run(0);
  let output = "";
  child.stderr.on("data", data => { output += data; });
  child.stdout.on("data", data => {
    output += data;
    if (output.includes("Local sync watching") && !child.stdin.writableEnded) child.stdin.end();
  });
  const [code] = await closed;
  assert.equal(code, 0, output);
  assert.match(output, /Local sync watching/);
  assert.match(await readFile(join(home, "sync-status.html"), "utf8"), /ChatArchive/);
  assert.deepEqual(requests, ["/healthz"]);

  assert.equal((await run(0, 1, true).closed)[0], 1, "reject unrelated profile before using its credentials");
  assert.deepEqual(requests, ["/healthz"]);
  await writeFile(config, JSON.stringify({ ...profile, serverUrl: relay }));
  const live = run(0, 1, true);
  let stdout = "";
  live.child.stdout.on("data", chunk => { stdout += chunk; });
  let report;
  for (let i = 0; i < 100; i++) {
    try {
      report = JSON.parse(await readFile(join(home, "desktop-status.json"), "utf8"));
      break;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  live.child.stdin.end();
  assert.equal((await live.closed)[0], 0);
  assert.equal(stdout, "R");
  assert.equal(report.pid, live.child.pid);
  assert.equal(report.connected, true);
  assert.equal(report.route, "relay");
  assert.equal(report.trackedFiles, 0);
  assert.deepEqual(report.sources, ["OpenClaw"]);
  assert.ok(!JSON.stringify(report).includes("offline-fixture-device-token"));
});
