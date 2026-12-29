// Run after building local-sync and fetching the locked Windows Rust dependencies.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const apps = resolve(import.meta.dirname, "../apps");
const desktop = join(apps, "desktop");
const output = join(desktop, "THIRD-PARTY-NOTICES.txt");
const read = path => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

function bundledPackages() {
  const dist = join(apps, "local-sync/dist");
  const { sources, sourceRoot = "" } = JSON.parse(read(join(dist, "index.cjs.map")));
  const roots = new Set();
  for (const source of sources) {
    // Match the final node_modules segment in pnpm's virtual store paths.
    const match = source.replaceAll("\\", "/").match(/^.*\bnode_modules\/(?:@[^/]+\/)?[^/]+/);
    if (match) roots.add(resolve(dist, sourceRoot, match[0]));
  }
  if (!roots.size) throw new Error("The local-sync source map has no bundled packages");
  return [...roots].map(root => {
    const { name, version, license } = JSON.parse(read(join(root, "package.json")));
    return { root, name, version, license };
  });
}

function windowsCrates() {
  // Cargo.lock also lists inactive features and other targets. Resolve locally.
  const metadata = JSON.parse(execFileSync("cargo", [
    "metadata", "--offline", "--locked", "--format-version", "1",
    "--filter-platform", "x86_64-pc-windows-msvc",
  ], { cwd: desktop, encoding: "utf8", windowsHide: true }));
  return metadata.packages.filter(pkg => pkg.source).map(pkg => ({
    root: dirname(pkg.manifest_path), name: pkg.name, version: pkg.version, license: pkg.license,
  }));
}

function notices(title, packages) {
  const groups = new Map();
  for (const { root, name, version, license } of packages) {
    // Use the MIT option for dual-licensed crates. Require review of new terms.
    const unicode = name === "unicode-ident" && license === "(MIT OR Apache-2.0) AND Unicode-3.0";
    const terms = unicode || license?.split(" OR ").includes("MIT") ? "MIT" : license;
    if (!["MIT", "ISC"].includes(terms)) throw new Error(`Review license for ${name}: ${license}`);
    const files = readdirSync(root);
    const filename = files.find(file => file.toUpperCase() === `LICENSE-${terms}`) ??
      files.find(file => /^licen[cs]e(?:\.(?:txt|md))?$/i.test(file));
    // The webview2-rs crates publish the license in the upstream repository only.
    const webview = ["webview2-com@0.39.1", "webview2-com-macros@0.8.1", "webview2-com-sys@0.39.1"].includes(`${name}@${version}`);
    if (!filename && !webview) throw new Error(`Missing ${terms} license for ${name}`);
    const text = read(webview ? join(desktop, "licenses/webview2-rs-MIT.txt") : join(root, filename)).trimEnd();
    if (!text.includes("Permission") || !text.includes("WARRANT")) {
      throw new Error(`Review incomplete license text for ${name}`);
    }
    const key = `${terms}\n\n${text}` + (unicode ? "\n\n" + read(join(root, "LICENSE-UNICODE")).trimEnd() : "");
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(`${name}@${version}`);
  }
  const blocks = [...groups].map(([terms, names]) => `${[...names].sort().join("\n")}\n${terms}`);
  return [title, ...blocks.sort()].join("\n\n");
}

const contents = [
  "ChatArchive Desktop for Windows\nThird-party notices",
  "Node.js license and bundled notices are in runtime/LICENSE-node.txt.\nRust standard library notices are in runtime/LICENSE-rust.html.",
  notices("Desktop client (Rust)", windowsCrates()),
  "Microsoft WebView2 SDK 1.0.3800.47 (WebView2LoaderStatic.lib)\n\n" +
    ["LICENSE", "NOTICE"].map(name => read(join(desktop, `licenses/webview2-sdk-${name}.txt`)).trimEnd()).join("\n\n"),
  notices("Local sync engine (npm)", bundledPackages()),
].join("\n\n" + "=".repeat(72) + "\n\n") + "\n";

if (process.argv.includes("--check")) {
  if (read(output) !== contents) {
    throw new Error("Desktop notices are out of date. Run node scripts/desktop-notices.mjs");
  }
  console.log("Desktop third-party notices verified.");
} else {
  writeFileSync(output, contents);
  console.log("Updated apps/desktop/THIRD-PARTY-NOTICES.txt");
}
