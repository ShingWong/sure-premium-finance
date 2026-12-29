// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — package the standalone sure-premium-finance Node 22 SEA.
// Uses upstream @shing.wong/sure-wasm-helper packageApp with a staged UI
// directory (only runtime browser assets + index.html) and an embedded
// SHA-256 asset manifest.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageApp } from "@shing.wong/sure-wasm-helper/packager";

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UI_DIST = resolve(ROOT, "packages", "ui", "dist");
const THEMES = ["nord", "forest", "dracula", "dark", "positronic", "vision-system", "vision-atkinson"];
const SKINS = ["classic", "compact", "ledger", "executive"];
const SEA_EXTERNAL = ["pg", "@tursodatabase/database", "@tursodatabase/database/compat"];
const APP_NAME = "sure-premium-finance";
const PACKAGE_VERSION = "0.1.0-alpha.1";

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pelican Premium Finance — Demo</title>
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <div id="pf-app" data-shell="internal"><noscript>Enable JavaScript to use the premium finance workbench.</noscript></div>
</body>
</html>
`;

function argValue(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function fail(message) {
  console.error(`package:sea FAILED — ${message}`);
  process.exit(1);
}

function walkFiles(root, prefix = "") {
  const out = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

const entry = resolve(ROOT, "scripts", "sea-entry.mjs");
const requiredInputs = [
  ["CLI dist", resolve(ROOT, "packages", "cli", "dist", "cli.js")],
  ["UI dist", UI_DIST],
  ["SEA entry", entry],
];
for (const [label, path] of requiredInputs) {
  if (!existsSync(path)) fail(`missing ${label}: ${path}; run npm run build first`);
}
for (const rel of [
  "app.js",
  "public.js",
  "app.css",
  ...THEMES.map((theme) => `themes/${theme}.css`),
  ...SKINS.map((skin) => `skins/${skin}.css`),
]) {
  if (!existsSync(join(UI_DIST, rel))) fail(`missing UI dist asset: ${rel}`);
}
if (!existsSync(join(UI_DIST, "fonts"))) fail(`missing UI dist fonts directory`);
const fontFiles = walkFiles(join(UI_DIST, "fonts"));
if (fontFiles.length === 0) fail("UI dist fonts directory is empty");

const out = resolve(argValue("out") ?? resolve(ROOT, "dist", APP_NAME));
const stageRoot = mkdtempSync(join(tmpdir(), "sure-pf-sea-stage-"));
try {
  const stageUi = join(stageRoot, "ui");
  mkdirSync(stageUi, { recursive: true });
  const stagedRels = [
    "app.js",
    "public.js",
    "app.css",
    ...THEMES.map((theme) => `themes/${theme}.css`),
    ...SKINS.map((skin) => `skins/${skin}.css`),
    ...fontFiles.map((file) => `fonts/${file}`),
  ].sort();
  for (const rel of stagedRels) {
    const dest = join(stageUi, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(UI_DIST, rel), dest);
  }
  writeFileSync(join(stageUi, "index.html"), INDEX_HTML, "utf8");
  stagedRels.push("index.html");
  stagedRels.sort();

  const contractAsset = require.resolve("@shing.wong/sure-store/contracts");
  const manifestAssets = {};
  for (const rel of stagedRels) {
    const bytes = readFileSync(join(stageUi, rel));
    manifestAssets[rel] = { sha256: sha256(bytes), bytes: bytes.length };
  }
  {
    const bytes = readFileSync(contractAsset);
    manifestAssets["contracts/engines.json"] = { sha256: sha256(bytes), bytes: bytes.length };
  }
  const manifest = {
    schemaVersion: 1,
    app: APP_NAME,
    version: PACKAGE_VERSION,
    assets: manifestAssets,
  };
  const manifestPath = join(stageRoot, "asset-manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const startedAt = new Date().toISOString();
  const result = await packageApp({
    app: APP_NAME,
    entry,
    uiDir: stageUi,
    out,
    assets: {
      "asset-manifest.json": manifestPath,
      "contracts/engines.json": contractAsset,
    },
    external: SEA_EXTERNAL,
    log: (message) => console.log(message),
  });
  const artifactBounds = readFileSync(result.out);
  const artifactSha256 = sha256(artifactBounds);
  const artifactSize = statSync(result.out).size;
  let sourceCommitSha = "unknown";
  let sourceCommitFull = "unknown";
  try {
    sourceCommitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
    sourceCommitFull = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    // provenance still records the artifact hashes when git is unavailable
  }
  const packageLockSha256 = sha256(readFileSync(join(ROOT, "package-lock.json")));
  const provenance = {
    schemaVersion: 1,
    app: APP_NAME,
    version: PACKAGE_VERSION,
    nodeVersion: process.version,
    target: "node22",
    platform: `${process.platform}-${process.arch}`,
    buildConfiguration: {
      target: "node22",
      minify: true,
      useCodeCache: true,
      external: SEA_EXTERNAL,
      stagedUiFiles: stagedRels.length,
      assets: ["asset-manifest.json", "contracts/engines.json", ...stagedRels.map((rel) => `ui/${rel}`)].sort(),
    },
    sourceCommitSha,
    sourceCommitFull,
    packageLockSha256,
    buildTimestamp: startedAt,
    artifact: {
      path: result.out,
      sizeBytes: artifactSize,
      sizeMB: Number((artifactSize / 1024 / 1024).toFixed(3)),
      sha256: artifactSha256,
    },
    embeddedUiFiles: result.uiFiles,
    embeddedAssets: result.assets,
    stamp: result.stamp,
  };
  const provenancePath = resolve(ROOT, "dist", "sea-provenance.json");
  mkdirSync(dirname(provenancePath), { recursive: true });
  writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, "utf8");
  console.log(`package:sea ok ${result.out} (${(result.size / 1024 / 1024).toFixed(1)} MB, ui-${result.stamp})`);
  console.log(`SEA_PROVENANCE ${JSON.stringify(provenance)}`);
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}
