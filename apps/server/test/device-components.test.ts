import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WINDOWS_SYNC_UPDATE_FILE } from "@chatarchive/contracts";
import { config } from "../src/config.js";
import { SESSION_COOKIE } from "../src/http.js";
import { deviceRoutes } from "../src/routes/devices.js";
import { writeOperationLog } from "../src/services/operation-log.js";
import { readWindowsSyncUpdate } from "../src/services/windows-sync-update.js";
import {
  discoverDeviceComponents,
  openDesktopInstaller,
  publicDeviceComponent,
  resolveDeviceComponent,
} from "../src/services/device-components.js";

vi.mock("../src/db.js", () => ({ db: {} }));
vi.mock("../src/services/auth.js", () => ({
  authenticateWebSession: async (token?: string) => token === "ok" ? { id: "admin" } : null,
  authenticateDevice: vi.fn(), claimPairingCode: vi.fn(), createPairingCode: vi.fn(),
}));
vi.mock("../src/services/operation-log.js", () => ({ writeOperationLog: vi.fn(async () => {}) }));

const roots: string[] = [];
const original = { release: config.COMPONENT_RELEASE_DIR, updates: config.WINDOWS_SYNC_UPDATE_DIR };
const installer = "chatarchive-desktop-V2.9.0-windows-x64-setup.exe";
const bytes = Buffer.from([77, 90, 255, 0, 42]);
const digest = createHash("sha256").update(bytes).digest("hex").toUpperCase();

async function publish(root: string, name = installer) {
  await writeFile(join(root, name), bytes);
  await writeFile(join(root, name + ".sha256"), `${digest}  ${name}\r\n`);
}

afterEach(async () => {
  config.COMPONENT_RELEASE_DIR = original.release;
  config.WINDOWS_SYNC_UPDATE_DIR = original.updates;
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function releaseRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "chatarchive-components-"));
  roots.push(root);
  return root;
}

describe("device component discovery", () => {
  it("finds the newest matching archive for every supported platform", async () => {
    const root = await releaseRoot();
    await Promise.all([
      publish(root),
      writeFile(join(root, "chatarchive-extension-V10.0.0-chrome.zip"), "chrome"),
      writeFile(join(root, "chatarchive-extension-V9.9.9-chrome.zip"), "older"),
      writeFile(join(root, "chatarchive-windows-sync-V10.0.0.zip"), "windows"),
      writeFile(join(root, "chatarchive-macos-sync-V10.0.0.tar.gz"), "macos"),
      writeFile(join(root, "ignore-me.zip"), "ignored"),
    ]);

    const components = await discoverDeviceComponents(root);
    expect(components.map((component) => component.id)).toEqual([
      "desktop",
      "windows",
      "macos",
      "chrome",
    ]);
    expect(components.every((component) => component.available)).toBe(true);
    expect(components[0]).toMatchObject({
      filename: installer, sha256: digest, archiveType: "exe", sizeBytes: bytes.length,
      downloadUrl: "/api/v1/device-components/desktop/download",
    });
    expect(components.find((component) => component.id === "chrome")?.version).toBe(
      "V10.0.0",
    );
    expect(
      publicDeviceComponent(components[0]!),
    ).not.toHaveProperty("absolutePath");
  });

  it("ignores packages outside the ChatArchive release naming convention", async () => {
    const root = await releaseRoot();
    await Promise.all([
      publish(root, installer.replace("-setup", "-unsigned-setup")),
      publish(root, installer.replace("2.9.0", "02.9.0")),
      publish(root, installer.replace(".exe", ".zip")),
      writeFile(join(root, "chatarchive-extension-V260822-4-chrome.zip"), "legacy"),
      writeFile(join(root, "chatarchive-windows-sync-2.0.0.zip"), "no version prefix"),
      writeFile(join(root, "other-macos-sync-V2.0.0.tar.gz"), "different product"),
    ]);

    const components = await discoverDeviceComponents(root);
    expect(components.every((component) => !component.available)).toBe(true);
  });

  it("returns unavailable entries for a missing release directory", async () => {
    const root = await releaseRoot();
    const missing = join(root, "missing");
    const components = await discoverDeviceComponents(missing);
    expect(components).toHaveLength(4);
    expect(components.every((component) => !component.available)).toBe(true);
  });

  it("requires a checksum for the exact installer and verifies bytes again when opening", async () => {
    const root = await releaseRoot();
    const path = join(root, installer);
    await writeFile(path, bytes);
    expect(await resolveDeviceComponent("desktop", root)).toBeNull();
    await writeFile(path + ".sha256", `${digest}  another.exe\n`);
    expect(await resolveDeviceComponent("desktop", root)).toBeNull();
    await publish(root);
    expect(await resolveDeviceComponent("desktop", root)).toMatchObject({ sha256: digest });
    await writeFile(path, "tampered");
    expect(await openDesktopInstaller(path, digest)).toBeNull();
    expect(await resolveDeviceComponent("desktop", root)).toBeNull();
  });

  it("limits mounted releases to desktop/ and only falls back to a matching release", async () => {
    const release = config.COMPONENT_RELEASE_DIR = await releaseRoot();
    const updates = config.WINDOWS_SYNC_UPDATE_DIR = await releaseRoot();
    const desktop = join(updates, "desktop");
    await mkdir(desktop);
    await publish(updates);
    await writeFile(join(desktop, "chatarchive-windows-sync-V9.9.9.zip"), "not an installer");
    expect(await resolveDeviceComponent("desktop")).toBeNull();
    expect(await resolveDeviceComponent("windows")).toBeNull();
    await publish(desktop);
    expect(await resolveDeviceComponent("desktop", release)).toBeNull();
    const fallback = installer.replace("2.9.0", "3.0.0");
    await publish(release, fallback);
    expect(await resolveDeviceComponent("desktop")).toMatchObject({ filename: installer });
    await writeFile(join(desktop, installer + ".sha256"), "invalid");
    expect(await resolveDeviceComponent("desktop")).toMatchObject({ filename: fallback });
  });

  it("requires a web session, streams the checked EXE and audits successful downloads", async () => {
    const root = config.COMPONENT_RELEASE_DIR = await releaseRoot();
    config.WINDOWS_SYNC_UPDATE_DIR = undefined;
    await publish(root);
    const app = Fastify();
    await app.register(cookie);
    await app.register(deviceRoutes);
    const url = "/api/v1/device-components/desktop/download";
    const cookies = { [SESSION_COOKIE]: "ok" };
    try {
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect(writeOperationLog).not.toHaveBeenCalled();
      const response = await app.inject({ url, cookies });
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).toEqual(bytes);
      expect(response.headers).toMatchObject({
        "content-type": "application/octet-stream",
        "x-content-type-options": "nosniff",
        "content-disposition": `attachment; filename*=UTF-8''${installer}`,
        "cache-control": "private, no-store",
      });
      expect(writeOperationLog).toHaveBeenCalledWith(expect.objectContaining({
        entityId: "desktop", metadata: expect.objectContaining({ sha256: digest, userId: "admin" }),
      }));
      await writeFile(join(root, installer), "tampered");
      expect((await app.inject({ url, cookies })).statusCode).toBe(404);
      expect(writeOperationLog).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });

  it("never serves a directory that merely matches an archive name", async () => {
    const root = await releaseRoot();
    await mkdir(join(root, "chatarchive-extension-V2.0.0-chrome.zip"));
    expect(await resolveDeviceComponent("chrome", root)).toBeNull();
  });

  it("offers an explicitly promoted Windows update only to older versions", async () => {
    const root = await releaseRoot();
    await writeFile(join(root, "chatarchive-windows-sync-V2.8.0.zip"), "manual download");
    expect(await readWindowsSyncUpdate("V2.7.4", root)).toBeNull();
    const payload = JSON.stringify({ version: "V2.8.0", sha256: "a".repeat(64), signature: "A".repeat(86) + "==", bundle: "YQ==" });
    await writeFile(join(root, WINDOWS_SYNC_UPDATE_FILE), payload);
    expect((await readWindowsSyncUpdate("V2.7.4", root))?.toString()).toBe(payload);
    expect(await readWindowsSyncUpdate("V2.8.0", root)).toBeNull();
    expect(await readWindowsSyncUpdate("V2.9.0", root)).toBeNull();
  });
});
