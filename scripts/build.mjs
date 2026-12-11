import * as esbuild from "esbuild";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(ROOT, "dist");
const DIST_TESTS_DIR = path.join(ROOT, "dist-tests");
const BUILD_ID = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
const ADAPTER_BUILD_SHA256 = (() => {
  const adapterDir = path.join(ROOT, "src", "core", "adapters");
  const safetySources = ["approvals.ts", "config.ts", "development_git.ts", "development_plan.ts", "engine.ts",
    "execution_capability.ts", "formal_review_evidence.ts", "policy.ts", "prepare_worker_inputs.ts",
    "review_scheduling.ts", "staff_scheduler.ts", "worker_inputs.ts", "worker_materials.ts", "worker_proof.ts", "worktree.ts"]
    .map(file => path.join(ROOT, "src", "core", file));
  const files = [...safetySources,
    ...fs.readdirSync(adapterDir).filter(file => file.endsWith(".ts")).map(file => path.join(adapterDir, file))].sort();
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(path.relative(ROOT, file));
    hash.update("\0");
    hash.update(fs.readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
})();

const NODE_ESM_BANNER = `import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);`;

async function readInlineCss(file) {
  const source = fs.readFileSync(path.join(ROOT, "src", "ui", file), "utf8");
  const { code } = await esbuild.transform(source, { loader: "css", minifyWhitespace: true, legalComments: "none" });
  return code;
}

async function buildSingleFileHtml(entryTs, cssFile, htmlTemplate, outName, withWorkbench = false) {
  const uiResult = await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "ui", entryTs)],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    loader: { ".webp": "dataurl" },
    charset: "utf8",
    minify: true,
    legalComments: "none",
    pure: ["console.debug"],
    define: {
      __POLY_SWARM_BUILD_ID__: JSON.stringify(BUILD_ID),
      __POLY_SWARM_EMBED_WORKBENCH__: JSON.stringify(withWorkbench),
    },
  });

  const jsCode = uiResult.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  const cssCode = await readInlineCss(cssFile);
  const workbenchCss = withWorkbench ? await readInlineCss("styles.css") : "";
  const template = fs.readFileSync(path.join(ROOT, "src", "ui", htmlTemplate), "utf8");

  const finalHtml = template
    .replace("/*__INLINE_CSS__*/", () => cssCode)
    .replace("<!--__WORKBENCH_STYLE__-->", () => withWorkbench
      ? `<style id="workbench-style" media="not all">${workbenchCss}</style>` : "")
    .replace("<!--__WORKBENCH_ROOT__-->", withWorkbench ? `<div id="inline-workbench" hidden>
      <div class="app-shell"><div class="panel-card">Loading Poly Swarm...</div></div>
    </div>` : "")
    .replace("/*__INLINE_JS__*/", () => jsCode);

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const outPath = path.join(DIST_DIR, outName);
  fs.writeFileSync(outPath, finalHtml, "utf8");
  console.error(`[build] wrote ${outPath} (${Buffer.byteLength(finalHtml, "utf8")} bytes)`);
}

async function buildUiHtml() {
  await Promise.all([
    buildSingleFileHtml("dashboard.ts", "styles.css", "index.html", "dashboard.html"),
    buildSingleFileHtml("inline.ts", "inline.css", "inline.html", "inline-nodes.html"),
    buildSingleFileHtml("inline.ts", "inline.css", "inline.html", "codex-inline-nodes.html", true),
  ]);
}

async function buildServer() {
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const outPath = path.join(DIST_DIR, "server.mjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "server", "index.ts")],
    outfile: outPath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: ["node22"],
    external: ["node:*"],
    banner: { js: NODE_ESM_BANNER },
    sourcemap: false,
    define: {
      __POLY_SWARM_BUILD_ID__: JSON.stringify(BUILD_ID),
      __POLY_SWARM_ADAPTER_BUILD_SHA256__: JSON.stringify(ADAPTER_BUILD_SHA256),
    },
  });
  console.error(`[build] wrote ${outPath}`);
}

async function buildHook() {
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const outPath = path.join(DIST_DIR, "hook.mjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "server", "hook_cli.ts")],
    outfile: outPath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: ["node22"],
    external: ["node:*"],
    banner: { js: NODE_ESM_BANNER },
    sourcemap: false,
    define: {
      __POLY_SWARM_BUILD_ID__: JSON.stringify(BUILD_ID),
    },
  });
  console.error(`[build] wrote ${outPath}`);
}

async function buildTests() {
  const testsDir = path.join(ROOT, "tests");
  if (!fs.existsSync(testsDir)) return;
  const files = fs.readdirSync(testsDir).filter((f) => f.endsWith(".test.ts"));
  if (files.length === 0) return;

  fs.rmSync(DIST_TESTS_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_TESTS_DIR, { recursive: true });

  await esbuild.build({
    entryPoints: files.map((f) => path.join(testsDir, f)),
    outdir: DIST_TESTS_DIR,
    outExtension: { ".js": ".mjs" },
    loader: { ".webp": "dataurl" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: ["node22"],
    external: ["node:*"],
    banner: { js: NODE_ESM_BANNER },
    define: {
      __POLY_SWARM_BUILD_ID__: JSON.stringify(BUILD_ID),
      __POLY_SWARM_ADAPTER_BUILD_SHA256__: JSON.stringify(ADAPTER_BUILD_SHA256),
    },
  });
  console.error(`[build] wrote ${files.length} test bundle(s) to ${DIST_TESTS_DIR}`);
}

async function main() {
  const withTests = process.argv.includes("--tests");
  await buildUiHtml();
  await buildServer();
  await buildHook();
  if (withTests) {
    await buildTests();
  }
}

main().catch((err) => {
  console.error("[build] failed:", err);
  process.exit(1);
});
