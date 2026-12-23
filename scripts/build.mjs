// Bundle extension/src into extension/dist, next to the manifest that loads it.
// The unpacked extension keeps its folder, so Chrome keeps its id and with it
// the reader's settings and glossary.
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = fileURLToPath(new URL("../extension/", import.meta.url));
const watch = process.argv.includes("--watch");

const shared = {
  absWorkingDir: root,
  bundle: true,
  outdir: "dist",
  target: "chrome120",
  charset: "utf8",
  logLevel: "info"
};

const builds = [
  { ...shared, format: "esm", entryPoints: { background: "src/background/index.ts" } },
  {
    ...shared,
    // Injected scripts and extension pages are classic scripts.
    format: "iife",
    entryPoints: {
      content: "src/content/index.ts",
      popup: "src/popup/index.ts",
      options: "src/options/index.ts"
    }
  }
];

await rm(new URL("../extension/dist", import.meta.url), { recursive: true, force: true });
if (watch) {
  for (const options of builds) await (await esbuild.context(options)).watch();
} else {
  await Promise.all(builds.map((options) => esbuild.build(options)));
}
