import { captureOrigins } from "./lib/adapters/definitions";
import { defineConfig } from "wxt";
import { readFileSync } from "node:fs";
import { ARCHIVE_DIRECT_ORIGIN, archiveOrigins } from "../../packages/contracts/src/archive-endpoints";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

const archiveServerOrigin = new URL(
  process.env.ARCHIVE_SERVER_ORIGIN ?? ARCHIVE_DIRECT_ORIGIN,
).origin;
const archiveServerUrl = new URL(archiveServerOrigin);
if (
  archiveServerUrl.protocol !== "https:" &&
  !["localhost", "127.0.0.1", "::1"].includes(archiveServerUrl.hostname)
) {
  throw new Error("ARCHIVE_SERVER_ORIGIN must use HTTPS outside local development");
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
  hooks: {
    "entrypoints:resolved"(_wxt, entrypoints) {
      for (let index = entrypoints.length - 1; index >= 0; index -= 1) {
        if (entrypoints[index]?.inputPath.includes("_Conflict.")) {
          entrypoints.splice(index, 1);
        }
      }
    },
  },
  manifest: {
    key: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqVzNtkfScpEbGTjXMN5K/kttoKDDckV2iTBHhrCw3MvL7bmghrmlsblIJGZTV/mV6+K9DBXE6KL0zXrwjTXcmaYKQ7oD/yzfSxpjD7ZApQpMU8KdvdNfE0DFrUjXC5KvfYQFfKdz0RcEbotzKtY4yYvcs9umkDddpOlm3xpTvr638oSFWQ/SNTWSyesEtSYeOF74CUD3+LLWk+42C8Um31GF+e8tImlW5c5efdAKEkwaE6PcXvLmy7DBtUSswtkvjWXVRdiQekWst6ORbxll06lDBb4n3eRsNx/dbZdrGoESwHxEl6VtUSJo8QXYmkhijq4wxdlbFtMRe8UclbXghwIDAQAB",
    name: "知言归藏",
    description: "归档、检索并按项目与标签整理当前打开的 AI 会话。",
    version,
    version_name: `V${version}`,
    incognito: "split",
    permissions: ["storage", "alarms", "tabs", "scripting"],
    optional_host_permissions: [
      ...archiveOrigins(archiveServerOrigin).map(hostPermissionPattern),
      ...captureOrigins,
    ],
    icons: {
      16: "icon/16.png",
      32: "icon/32.png",
      48: "icon/48.png",
      128: "icon/128.png",
    },
    action: {
      default_title: "知言归藏",
      default_icon: {
        16: "icon/16.png",
        32: "icon/32.png",
        48: "icon/48.png",
        128: "icon/128.png",
      },
    },
  },
  vite: () => ({
    define: {
      __ARCHIVE_SERVER_ORIGIN__: JSON.stringify(archiveServerOrigin),
    },
  }),
});
