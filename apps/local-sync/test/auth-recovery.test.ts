import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "./antigravity-fixture.js";

const execFileAsync = promisify(execFile);
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const cliPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const directories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

type AuthEndpoint = "capture" | "heartbeat" | "lineage";

async function fixture(input: {
  revoked?: AuthEndpoint;
  claim?: Record<string, unknown>;
  claimStatus?: number;
  empty?: boolean;
  scanSeconds?: number;
  malformedUnauthorizedBody?: boolean;
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "chatarchive-auth-test-"));
  directories.push(directory);
  const root = join(directory, "custom-codex");
  await mkdir(join(root, "sessions"), { recursive: true });
  if (input.revoked !== "heartbeat" && !input.empty) {
    for (const id of ["first", "second"]) {
      await writeFile(join(root, "sessions", `${id}.jsonl`), [
        { type: "session_meta", payload: {
          id,
          source: input.revoked === "lineage"
            ? { subagent: { thread_spawn: { parent_thread_id: "main-thread" } } }
            : "appServer",
        } },
        { type: "response_item", payload: {
          type: "message", role: "user", content: `Archive ${id}`,
        } },
      ].map((record) => JSON.stringify(record)).join("\n") + "\n");
    }
  }
  const requests: string[] = [];
  const claims: unknown[] = [];
  let revoked = input.revoked;
  let firstHeartbeatReceived: (() => void) | undefined;
  const firstHeartbeat = new Promise<void>((resolve) => { firstHeartbeatReceived = resolve; });
  const server = createServer(async (request, response) => {
    requests.push(request.url ?? "");
    let claimBody = "";
    for await (const chunk of request) {
      if (request.url === "/api/v1/devices/claim") claimBody += chunk;
    }
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/api/v1/devices/claim") {
      claims.push(JSON.parse(claimBody));
      response.statusCode = input.claimStatus ?? 200;
      response.end(JSON.stringify(input.claim ?? {
        deviceId: "33333333-3333-4333-8333-333333333333",
        token: "replacement-device-token-for-local-server",
      }));
      return;
    }
    const endpoint = request.url === "/api/v1/captures" ? "capture"
      : request.url === "/api/v1/devices/heartbeat" ? "heartbeat"
      : request.url === "/api/v1/captures/codex-lineage" ? "lineage" : undefined;
    if (endpoint === revoked && endpoint !== undefined) {
      response.statusCode = 401;
      if (input.malformedUnauthorizedBody) {
        response.setHeader("Content-Encoding", "gzip");
        response.end("broken-gzip-body");
        return;
      }
      response.end(JSON.stringify({ error: "Valid device token required" }));
      return;
    }
    response.end(JSON.stringify(endpoint === "lineage"
      ? { updated: 0, unchanged: 0, notFound: 2, rejected: 0 }
      : endpoint === "capture"
        ? { revisionId: "11111111-1111-4111-8111-111111111111", messageCount: 1 }
        : { version: "test", ok: true }));
    if (endpoint === "heartbeat") firstHeartbeatReceived?.();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server port");
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const configPath = join(directory, "local-sync.json");
  const config = {
    serverUrl,
    deviceId: "22222222-2222-4222-8222-222222222222",
    deviceToken: "previous-device-token-for-local-server",
    openClawRoot: join(directory, "custom-openclaw"),
    codexRoots: [root, join(directory, "second-codex")],
    claudeCodeRoots: [join(directory, "custom-claude"), join(directory, "second-claude")],
    scanSeconds: input.scanSeconds ?? 17,
    customSetting: { enabled: true, label: "Preserve this unknown field" },
  };
  const configBytes = JSON.stringify(config, null, 4) + "\n";
  await writeFile(configPath, configBytes);
  const statePath = join(directory, "local-sync-state.json");
  const stateBytes = JSON.stringify({
    files: {},
    ...(input.revoked === "lineage" ? {} : { codexHistoryLineageVersion: 1 }),
    customState: "preserve the exact bytes\nincluding whitespace",
  }, null, 4) + "\n\n";
  await writeFile(statePath, stateBytes);
  const runWithEnv = async (overrides: NodeJS.ProcessEnv, ...args: string[]) => {
    try {
      const result = await execFileAsync(process.execPath, ["--import", loader, cliPath, ...args], {
        cwd: directory,
        env: { ...process.env, CHATARCHIVE_SYNC_CONFIG: configPath, CHATARCHIVE_ANTIGRAVITY_ROOT: "", HOME: directory, USERPROFILE: directory, PATH: directory,
          CHATARCHIVE_CLAUDE_CODE_ROOT: "", CLAUDE_CONFIG_DIR: join(directory, "claude-profile"), ...overrides },
        timeout: 20_000,
      });
      return { ...result, code: 0 };
    } catch (error) {
      const result = error as Error & { stdout: string; stderr: string; code: number | string; killed?: boolean };
      if (result.killed || typeof result.code !== "number") throw error;
      return { stdout: result.stdout, stderr: result.stderr, code: result.code };
    }
  };
  return {
    directory, configPath, config, configBytes, stateBytes, requests, claims, serverUrl, runWithEnv, firstHeartbeat,
    run: (...args: string[]) => runWithEnv({}, ...args),
    setRevoked: (endpoint: AuthEndpoint) => { revoked = endpoint; },
    readConfig: () => readFile(configPath, "utf8"),
    readState: () => readFile(statePath, "utf8"),
  };
}

describe("Antigravity discovery for existing pairings", () => {
  it("discovers the installed default root without rewriting config, and honors an explicit opt-out", async () => {
    const test = await fixture({ empty: true });
    const root = join(test.directory, ".gemini", "antigravity", "conversations");
    await mkdir(root, { recursive: true });
    createDatabase(join(root, "installed.db")).close();
    expect((await test.run("rebuild", "--delay-ms", "0")).code).toBe(0);
    expect(await test.readConfig()).toBe(test.configBytes);
    expect(test.requests.filter(path => path === "/api/v1/captures")).toHaveLength(1);
    createDatabase(join(root, "opted-out.db")).close();
    await writeFile(test.configPath, JSON.stringify({ ...test.config, antigravityRoots: [] }));
    expect((await test.run("rebuild", "--delay-ms", "0")).code).toBe(0);
    expect(test.requests.filter(path => path === "/api/v1/captures")).toHaveLength(1);
    expect(test.requests).not.toContain("/api/v1/devices/claim");
  }, 30_000);
});

describe("upgrading paired Claude Code sources", () => {
  it.each(["missing", "empty"])("repairs a %s source list and picks up a later transcript", async (kind) => {
    const test = await fixture({ empty: true });
    const { claudeCodeRoots, ...otherSettings } = test.config;
    const original = kind === "missing" ? otherSettings : { ...otherSettings, claudeCodeRoots: [] };
    await writeFile(test.configPath, "\uFEFF" + JSON.stringify(original));
    const projects = join(test.directory, "claude-profile", "projects");
    expect((await test.run("ensure-claude-root")).code).toBe(0);
    const saved = await test.readConfig();
    expect(JSON.parse(saved)).toEqual({ ...otherSettings, claudeCodeRoots: [projects] });
    expect((await test.run("ensure-claude-root")).code).toBe(0);
    expect(await test.readConfig()).toBe(saved);
    expect(await test.readState()).toBe(test.stateBytes);
    expect(test.requests).toEqual([]);
    await mkdir(join(projects, "demo"), { recursive: true });
    await writeFile(join(projects, "demo", "upgraded.jsonl"), JSON.stringify({
      type: "user", sessionId: "upgraded", message: { role: "user", content: "First question after upgrade" },
    }) + "\n");
    expect((await test.run("rebuild", "--delay-ms", "0")).code).toBe(0);
    expect(test.requests.filter(path => path === "/api/v1/captures")).toHaveLength(1);
    expect(test.requests).not.toContain("/api/v1/devices/claim");
  }, 30_000);

  it("respects an explicit transcript root and discovers the default profiles when unset", async () => {
    const test = await fixture({ empty: true });
    const original = JSON.stringify({ ...test.config, claudeCodeRoots: [] });
    const explicit = join(test.directory, "custom exports");
    const alternate = join(test.directory, ".config", "claude", "projects");
    await mkdir(alternate, { recursive: true });
    await writeFile(test.configPath, original);
    expect((await test.runWithEnv({ CHATARCHIVE_CLAUDE_CODE_ROOT: explicit }, "ensure-claude-root")).code).toBe(0);
    expect(JSON.parse(await test.readConfig()).claudeCodeRoots).toEqual([explicit]);
    await writeFile(test.configPath, original);
    expect((await test.runWithEnv({ CLAUDE_CONFIG_DIR: "" }, "ensure-claude-root")).code).toBe(0);
    expect(JSON.parse(await test.readConfig()).claudeCodeRoots).toEqual([join(test.directory, ".claude", "projects"), alternate]);
  }, 30_000);

  it("leaves custom source lists and invalid pairing files untouched", async () => {
    const test = await fixture();
    expect((await test.run("ensure-claude-root")).code).toBe(0);
    expect(await test.readConfig()).toBe(test.configBytes);
    const broken = JSON.stringify({ ...test.config, deviceId: "invalid", claudeCodeRoots: [] });
    await writeFile(test.configPath, broken);
    expect((await test.run("ensure-claude-root")).code).not.toBe(0);
    expect(await test.readConfig()).toBe(broken);
    expect(await test.readState()).toBe(test.stateBytes);
    expect(test.requests).toEqual([]);
  }, 30_000);
});

describe("local sync authorization recovery", () => {
  it("claims a local_sync device and writes the default ChatArchive config", async () => {
    const test = await fixture({ empty: true });
    const pair = await test.runWithEnv({ CHATARCHIVE_SYNC_CONFIG: undefined },
      "pair", "--server", test.serverUrl, "--code", "NEWCODE1");
    expect(pair.code).toBe(0);
    expect(test.claims).toEqual([{ code: "NEWCODE1", kind: "local_sync" }]);
    const path = join(test.directory, ".config", "chatarchive", "local-sync.json");
    expect(JSON.parse(await readFile(path, "utf8")).serverUrl).toBe(test.serverUrl);
    expect(await test.readConfig()).toBe(test.configBytes);
  }, 30_000);

  it("pairs before the first Claude Code transcript exists and imports it on the next scan", async () => {
    const test = await fixture({ empty: true });
    const pair = await test.run("pair", "--server", test.serverUrl, "--code", "NEWCODE1");
    expect(pair.code).toBe(0);
    const projects = join(test.directory, "claude-profile", "projects");
    expect(JSON.parse(await test.readConfig()).claudeCodeRoots).toEqual([projects]);
    await mkdir(join(projects, "demo"), { recursive: true });
    await writeFile(join(projects, "demo", "session.jsonl"), JSON.stringify({
      type: "user", sessionId: "session", message: { role: "user", content: "First question" },
    }) + "\n");
    const scan = await test.run("rebuild", "--delay-ms", "0");
    expect(scan.code).toBe(0);
    expect(test.requests.filter(path => path === "/api/v1/captures")).toHaveLength(1);
  }, 30_000);

  it("stops on 401 headers even when the error response body cannot be decoded", async () => {
    const test = await fixture({ revoked: "capture", malformedUnauthorizedBody: true });
    const result = await test.run("run", "--delay-ms", "0");
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("AUTH_REVOKED");
    expect(result.stderr).not.toContain("upload retry");
    expect(result.stdout).not.toContain("sync watching");
    expect(test.requests.filter((path) => path !== "/healthz")).toEqual(["/api/v1/captures"]);
    expect(await test.readConfig()).toBe(test.configBytes);
    expect(await test.readState()).toBe(test.stateBytes);
  }, 30_000);

  it("replaces credentials while preserving all existing settings and the exact sync state", async () => {
    const test = await fixture();
    const result = await test.run("pair", "--preserve-config", "--code", "NEWCODE1");
    expect(result.code).toBe(0);
    expect(JSON.parse(await test.readConfig())).toEqual({
      ...test.config,
      deviceId: "33333333-3333-4333-8333-333333333333",
      deviceToken: "replacement-device-token-for-local-server",
    });
    expect(await test.readState()).toBe(test.stateBytes);
    expect(test.requests.filter((path) => path === "/api/v1/devices/claim")).toHaveLength(1);
  }, 30_000);

  it.each([
    { name: "rejected claim", claimStatus: 400, claim: { error: "Pairing code is invalid" } },
    { name: "invalid device UUID", claim: { deviceId: "not-a-uuid", token: "replacement-device-token-for-local-server" } },
    { name: "invalid device token", claim: { deviceId: "33333333-3333-4333-8333-333333333333", token: "short" } },
  ])("preserves config and state after a $name", async ({ claim, claimStatus }) => {
    const test = await fixture({ claim, ...(claimStatus === undefined ? {} : { claimStatus }) });
    const result = await test.run("pair", "--preserve-config", "--code", "BADCODE1");
    expect(result.code).not.toBe(0);
    expect(result.stderr).not.toContain(test.config.deviceToken);
    expect(result.stderr).not.toContain("replacement-device-token-for-local-server");
    expect(await test.readConfig()).toBe(test.configBytes);
    expect(await test.readState()).toBe(test.stateBytes);
  }, 30_000);

  it.each([
    { command: "run", revoked: "capture" },
    { command: "run", revoked: "heartbeat" },
    { command: "run", revoked: "lineage" },
    { command: "rebuild", revoked: "capture" },
    { command: "rebuild", revoked: "heartbeat" },
    { command: "rebuild", revoked: "lineage" },
  ] as const)("stops $command after the first $revoked authorization rejection", async ({ command, revoked }) => {
    const test = await fixture({ revoked });
    const result = await test.run(command, "--recent-days", "0", "--max-files", "0", "--delay-ms", "0");
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("AUTH_REVOKED");
    expect(result.stdout).not.toContain("sync watching");
    expect(result.stdout).not.toContain("Rebuild completed");
    const authenticated = test.requests.filter((path) => path !== "/healthz");
    expect(authenticated).toEqual([revoked === "capture" ? "/api/v1/captures"
      : revoked === "heartbeat" ? "/api/v1/devices/heartbeat"
      : "/api/v1/captures/codex-lineage"]);
    expect(await test.readConfig()).toBe(test.configBytes);
    expect(await test.readState()).toBe(test.stateBytes);
  }, 30_000);

  it.each(["run", "rebuild"] as const)("lets launchd stop %s successfully after revoked authorization", async (command) => {
    const test = await fixture({ revoked: "heartbeat" });
    const result = await test.run(command, "--delay-ms", "0", "--auth-revoked-exit-success");
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("AUTH_REVOKED");
    expect(result.stdout).not.toContain("sync watching");
    expect(result.stdout).not.toContain("Rebuild completed");
    expect(test.requests.filter((path) => path !== "/healthz")).toEqual(["/api/v1/devices/heartbeat"]);
    expect(await test.readConfig()).toBe(test.configBytes);
    expect(await test.readState()).toBe(test.stateBytes);
  }, 30_000);

  it("closes the watcher and scan timer when authorization is revoked after startup", async () => {
    const test = await fixture({ empty: true, scanSeconds: 15 });
    const completed = test.run("run", "--delay-ms", "0");
    await test.firstHeartbeat;
    test.setRevoked("heartbeat");
    const result = await completed;
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("sync watching");
    expect(result.stderr).toContain("AUTH_REVOKED");
    expect(test.requests.filter((path) => path !== "/healthz")).toEqual([
      "/api/v1/devices/heartbeat", "/api/v1/devices/heartbeat",
    ]);
    expect(await test.readConfig()).toBe(test.configBytes);
    expect(await test.readState()).toBe(test.stateBytes);
  }, 25_000);
});
