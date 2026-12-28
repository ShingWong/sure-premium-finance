// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — documentation gate: dual SPDX headers, hygiene and relative
// Markdown link verification across tracked files.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REQUIRED_SPDX =
  "SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial";
const PRIVATE_IP_RE =
  /(^|[^\d.])(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})([^\d.]|$)/;
const LOCAL_PATH_RE = /\/usr\/local\/|\/home\/[a-z0-9_-]+\/|\/Users\/[A-Za-z0-9_-]+\//i;

function trackedFiles(root) {
  try {
    const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
    return out.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

export function runVerifyDocs(options = {}) {
  const root = resolve(options.root ?? ROOT);
  const files = options.files ?? trackedFiles(root);
  const errors = [];
  if (files.length === 0) {
    errors.push("no tracked files found (git ls-files returned empty)");
  }
  for (const rawRel of files) {
    const rel = String(rawRel).replaceAll("\\", "/");
    const full = resolve(root, rel);
    if (!existsSync(full)) continue;
    let content;
    try {
      content = readFileSync(full, "utf8");
    } catch (error) {
      errors.push(`${rel}: unreadable tracked file (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    if (!content.includes(REQUIRED_SPDX)) {
      errors.push(`${rel}: missing SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial`);
    }
    if (PRIVATE_IP_RE.test(content)) {
      errors.push(`${rel}: contains private RFC1918 IPv4 address`);
    }
    if (LOCAL_PATH_RE.test(content)) {
      errors.push(`${rel}: contains local host filesystem path`);
    }
    if (extname(rel).toLowerCase() === ".md") {
      const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g;
      let match;
      while ((match = linkRe.exec(content)) !== null) {
        const target = match[1].trim();
        if (/^(https?:|mailto:)/i.test(target) || target.length === 0) continue;
        const targetPath = resolve(dirname(full), target);
        try {
          statSync(targetPath);
        } catch {
          errors.push(`${rel}: broken relative link -> ${target}`);
        }
      }
    }
  }
  return Object.freeze({
    ok: errors.length === 0,
    filesChecked: files.length,
    errors: Object.freeze(errors),
  });
}

function main() {
  const result = runVerifyDocs();
  if (!result.ok) {
    console.error(`verify:docs FAILED (${result.errors.length} issue(s)):`);
    for (const error of result.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(
    `verify:docs OK (${result.filesChecked} tracked files checked: SPDX, hygiene, relative links)`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
