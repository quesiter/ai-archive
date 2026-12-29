import { captureOriginsForEdition } from "./lib/adapters/definitions";
import { extensionName, sourceCleanupMode, sourceCleanupName } from "./lib/edition";
import { defineConfig } from "wxt";
import { readFileSync } from "node:fs";
import { CHATARCHIVE_DIRECT_ORIGIN, archiveOrigins } from "../../packages/contracts/src/archive-endpoints";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

const archiveServerOrigin = new URL(
  process.env.CHATARCHIVE_SERVER_ORIGIN ?? CHATARCHIVE_DIRECT_ORIGIN,
).origin;
const archiveServerUrl = new URL(archiveServerOrigin);
if (
  archiveServerUrl.protocol !== "https:" &&
  !["localhost", "127.0.0.1", "::1"].includes(archiveServerUrl.hostname)
) {
  throw new Error("CHATARCHIVE_SERVER_ORIGIN must use HTTPS outside local development");
}

// Chrome match patterns grant a host, not a single TCP port. Keep the exact
// port in the compiled runtime origin while omitting it from the permission
// pattern so Chrome accepts the manifest.
function hostPermissionPattern(origin: string): string {
  const url = new URL(origin);
  const host = url.hostname.includes(":")
    ? `[${url.hostname.replace(/^\[|\]$/g, "")}]`
    : url.hostname;
  return `${url.protocol}//${host}/*`;
}

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  zip: { name: "chatarchive-extension" },
  hooks: {
    "entrypoints:resolved"(_wxt, entrypoints) {
      for (let index = entrypoints.length - 1; index >= 0; index -= 1) {
        if (entrypoints[index]?.inputPath.includes("_Conflict.")) {
          entrypoints.splice(index, 1);
        }
      }
    },
    "build:manifestGenerated"(wxt, manifest) {
      if (wxt.config.mode === sourceCleanupMode && "action" in manifest && manifest.action) {
        manifest.action.default_title = sourceCleanupName;
      }
    },
  },
  manifest: ({ mode }) => {
    const cleanup = mode === sourceCleanupMode;
    const name = cleanup ? sourceCleanupName : extensionName;
    return {
      key: cleanup ? "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAugBkwQttQ4PXgUNxLd4ma+S5wPC+cqB6Qy9v87wp2y9y+axYBMLh1AidSLeTJr7sNp7NUNc+Uj9E2nVcH5ckCMRQAbav5B/flIvGR/2vlKQrBVeO35YO8/gPeXOVINFj7dr3/BzJ1WvKEPmfdOGUUZZIFR+R5JaMC6CYKRBTiCCbP7OJDFJlz21Zg6AwozFEv0dtoEE54aUT46dAOAdiVsfdrURMqI4/nYnqSvXjvWcgU7jNy2EArxP0pAGAVdDEC+ajPGgY+167hmUSKhkGUFBBKaQ1q+TNP2JkHtgEE9a7Qkd3jF5d8diltcUMY/4RO/ihGyILz8hn81wjpDF17wIDAQAB" : "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqVzNtkfScpEbGTjXMN5K/kttoKDDckV2iTBHhrCw3MvL7bmghrmlsblIJGZTV/mV6+K9DBXE6KL0zXrwjTXcmaYKQ7oD/yzfSxpjD7ZApQpMU8KdvdNfE0DFrUjXC5KvfYQFfKdz0RcEbotzKtY4yYvcs9umkDddpOlm3xpTvr638oSFWQ/SNTWSyesEtSYeOF74CUD3+LLWk+42C8Um31GF+e8tImlW5c5efdAKEkwaE6PcXvLmy7DBtUSswtkvjWXVRdiQekWst6ORbxll06lDBb4n3eRsNx/dbZdrGoESwHxEl6VtUSJo8QXYmkhijq4wxdlbFtMRe8UclbXghwIDAQAB",
      name,
      description: cleanup ? "手动归档当前对话，核对归档回执后删除原对话。" : "归档、检索并按项目与标签整理当前打开的 AI 会话。",
      version,
      version_name: `V${version}`,
      incognito: "split",
      permissions: ["storage", "alarms", "tabs", "scripting"],
      optional_host_permissions: [
        ...archiveOrigins(archiveServerOrigin).map(hostPermissionPattern),
        ...captureOriginsForEdition(cleanup),
      ],
      icons: {
        16: "icon/16.png",
        32: "icon/32.png",
        48: "icon/48.png",
        128: "icon/128.png",
      },
      action: {
        default_title: name,
        default_icon: {
          16: "icon/16.png",
          32: "icon/32.png",
          48: "icon/48.png",
          128: "icon/128.png",
        },
      },
    };
  },
  vite: ({ mode }) => ({
    define: {
      __CHATARCHIVE_SERVER_ORIGIN__: JSON.stringify(archiveServerOrigin),
      __SOURCE_CLEANUP_BUILD__: JSON.stringify(mode === sourceCleanupMode),
    },
  }),
});
