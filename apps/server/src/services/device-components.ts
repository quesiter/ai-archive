import { createHash } from "node:crypto";
import { lstat, open, readFile, realpath, readdir, stat, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { config } from "../config.js";

export type DeviceComponentId = "desktop" | "chrome" | "windows" | "macos";

export interface DeviceComponentDownload {
  id: DeviceComponentId;
  name: string;
  platform: string;
  description: string;
  archiveType: "exe" | "zip" | "tar.gz";
  sha256?: string;
  available: boolean;
  filename: string | null;
  version: string | null;
  sizeBytes: number | null;
  updatedAt: string | null;
  downloadUrl: string | null;
}

interface ComponentDefinition {
  id: DeviceComponentId;
  name: string;
  platform: string;
  description: string;
  archiveType: DeviceComponentDownload["archiveType"];
  pattern: RegExp;
}

const COMPONENT_DEFINITIONS: ComponentDefinition[] = [
  {
    id: "desktop",
    name: "Windows 桌面客户端",
    platform: "Windows 10/11 x64",
    description: "从开始菜单打开知言归藏，自动迁移旧配置，支持后台同步和线路自动切换。此版使用自签名证书。",
    archiveType: "exe",
    pattern: /^chatarchive-desktop-(V\d+\.\d\.\d)-windows-x64-setup\.exe$/,
  },
  {
    id: "windows",
    name: "Windows 独立同步代理",
    platform: "Windows 10/11",
    description: "同步本机 OpenClaw、Codex 和 Claude Code 对话，支持后台计划任务。",
    archiveType: "zip",
    pattern: /^chatarchive-windows-sync-(.+)\.zip$/,
  },
  {
    id: "macos",
    name: "macOS 电脑上传组件",
    platform: "macOS",
    description: "同步本机 OpenClaw、Codex 和 Claude Code 对话，支持 LaunchAgent 后台运行。",
    archiveType: "tar.gz",
    pattern: /^chatarchive-macos-sync-(.+)\.tar\.gz$/,
  },
  {
    id: "chrome",
    name: "Chrome 采集扩展",
    platform: "Chrome / Chromium",
    description: "采集 ChatGPT、Gemini、Grok、元宝等网页 AI 会话。",
    archiveType: "zip",
    pattern: /^chatarchive-extension-(.+)-chrome\.zip$/,
  },
];

type ResolvedComponent = DeviceComponentDownload & { absolutePath: string | null };

const releaseVersion = /^V(?:0|[1-9]\d*)\.\d\.\d$/;

async function installerDigest(file: FileHandle): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
  return hash.digest("hex").toUpperCase();
}

// Cache only the newest installer for listing. Re-read its small sidecar every time.
let lastInstaller: { key: string; sha256: string } | undefined;
async function verifiedChecksum(path: string, filename: string): Promise<string | null> {
  const sidecar = `${path}.sha256`;
  const info = await lstat(sidecar);
  if (!info.isFile() || info.size > 512) return null;
  const match = /^([A-Fa-f0-9]{64})  ([^\r\n]+)(?:\r?\n)?$/.exec(await readFile(sidecar, "utf8"));
  if (match?.[2] !== filename) return null;
  const expected = match[1]!.toUpperCase();
  const file = await open(path, "r");
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = await file.stat({ bigint: true });
    if (!size) return null;
    const key = [path, dev, ino, size, mtimeNs, ctimeNs].join(":");
    if (lastInstaller?.key !== key) lastInstaller = { key, sha256: await installerDigest(file) };
    return lastInstaller.sha256 === expected ? expected : null;
  } finally {
    await file.close();
  }
}

// Hash and serve the same open file so an atomic upgrade cannot swap the payload
// between verification and download. The returned stream owns the descriptor.
export async function openDesktopInstaller(path: string, expected: string) {
  const file = await open(path, "r");
  try {
    if (await installerDigest(file) === expected) return file.createReadStream({ start: 0 });
  } catch (error) {
    await file.close();
    throw error;
  }
  await file.close();
  return null;
}

async function releaseFiles(directory: string, desktopOnly = false) {
  try {
    const base = await realpath(resolve(directory));
    const root = desktopOnly ? resolve(base, "desktop") : base;
    if (desktopOnly && !(await lstat(root)).isDirectory()) return [];
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map(({ name }) => ({ root, name, desktopOnly }));
  } catch {
    return [];
  }
}

export async function discoverDeviceComponents(
  releaseDirectory?: string,
): Promise<ResolvedComponent[]> {
  const entries = await releaseFiles(releaseDirectory ?? config.COMPONENT_RELEASE_DIR);
  if (releaseDirectory === undefined && config.WINDOWS_SYNC_UPDATE_DIR) {
    entries.push(...await releaseFiles(config.WINDOWS_SYNC_UPDATE_DIR, true));
  }

  return Promise.all(
    COMPONENT_DEFINITIONS.map(async (definition): Promise<ResolvedComponent> => {
      const matches = entries.flatMap((entry) => {
        if (entry.desktopOnly && definition.id !== "desktop") return [];
        const version = definition.pattern.exec(entry.name)?.[1];
        return version && releaseVersion.test(version)
          ? [{ ...entry, version }]
          : [];
      });
      matches.sort((left, right) => Number(right.desktopOnly) - Number(left.desktopOnly)
        || right.version.localeCompare(left.version, "en", { numeric: true }));
      let selected;
      for (const { root, name: filename, version } of matches) {
        try {
          const canonical = resolve(root, filename);
          if (await realpath(canonical) !== canonical) continue;
          const fileStat = await stat(canonical);
          if (!fileStat.isFile()) continue;
          const sha256 = definition.id === "desktop" ? await verifiedChecksum(canonical, filename) : undefined;
          if (sha256 === null) continue;
          selected = {
            filename,
            version,
            absolutePath: canonical,
            sizeBytes: fileStat.size,
            updatedAt: fileStat.mtime.toISOString(),
            sha256,
          };
          break;
        } catch {
          // Missing, unreadable or incomplete releases must not hide an older valid one.
        }
      }
      return {
        id: definition.id,
        name: definition.name,
        platform: definition.platform,
        description: definition.description,
        archiveType: definition.archiveType,
        ...(selected?.sha256 ? { sha256: selected.sha256 } : {}),
        available: Boolean(selected),
        filename: selected?.filename ?? null,
        version: selected?.version ?? null,
        sizeBytes: selected?.sizeBytes ?? null,
        updatedAt: selected?.updatedAt ?? null,
        downloadUrl: selected
          ? `/api/v1/device-components/${definition.id}/download`
          : null,
        absolutePath: selected?.absolutePath ?? null,
      };
    }),
  );
}

export async function resolveDeviceComponent(
  id: DeviceComponentId,
  releaseDirectory?: string,
): Promise<ResolvedComponent | null> {
  const components = await discoverDeviceComponents(releaseDirectory);
  return components.find((component) => component.id === id && component.available) ?? null;
}

export function publicDeviceComponent(
  component: ResolvedComponent,
): DeviceComponentDownload {
  const { absolutePath: _absolutePath, ...payload } = component;
  return payload;
}
