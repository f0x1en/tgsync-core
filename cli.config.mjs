// Bundles the terminal app into one file, dist/tgsync.mjs (needs only Node). `npm run cli`
import esbuild from "esbuild";
import { chmod } from "node:fs/promises";

const outfile = "dist/tgsync.mjs";
await esbuild.build({
  entryPoints: ["host/src/cli/main.ts"], outfile, bundle: true, platform: "node", format: "esm", target: "node20",
  loader: { ".wasm": "binary" }, logLevel: "warning", logOverride: { "empty-import-meta": "silent" },
  // the shared code reads Node's modules and timers through `window`, as in Obsidian's desktop window (test/node-window.mjs)
  banner: { js: `#!/usr/bin/env node
import { createRequire as nodeRequire } from "node:module";
globalThis.window ??= globalThis;
globalThis.require ??= nodeRequire(import.meta.url);` },
});
await chmod(outfile, 0o755);
