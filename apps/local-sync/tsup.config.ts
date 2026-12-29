import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["cjs"],
  target: "node22",
  // node:sqlite is prefix-only. Stripping node: turns it into a nonexistent
  // npm dependency even though source-mode tests can import it successfully.
  removeNodeProtocol: false,
  outDir: "dist",
  sourcemap: true,
  clean: true,
  outExtension: () => ({ js: ".cjs" }),
  noExternal: ["@chatarchive/contracts", "chokidar", "fast-glob", "mdast-util-from-markdown", "zod"]
});
