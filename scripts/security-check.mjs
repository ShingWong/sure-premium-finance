// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — local security/hygiene gate: dual SPDX headers, forbidden
// tracked project-brain/database files, private IPs, host paths, secrets and
// an optional external denylist supplied only at runtime by environment path.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const REQUIRED_SPDX =
  "SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial";

const PRIVATE_IP_RE =
  /(^|[^\d.])(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})([^\d.]|$)/;
const LOCAL_PATH_RE = /\/usr\/local\/|\/home\/[a-z0-9_-]+\/|\/Users\/[A-Za-z0-9_-]+\//i;
const SECRET_PATTERNS = [
  { label: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { label: "OpenAI-style key", re: /\bsk-[A-Za-z0-9]{20,}\b/ },
];

export function trackedFiles(root = ROOT) {
  try {
    const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
    return out.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

function readDenylist(pathValue, root) {
  const path = isAbsolute(pathValue) ? pathValue : resolve(root, pathValue);
  if (!existsSync(path)) {
    return { terms: [], error: `external denylist file does not exist: ${pathValue}` };
  }
  try {
    const raw = readFileSync(path, "utf8");
    const terms = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    return { terms, error: null };
  } catch (error) {
    return {
      terms: [],
      error: `external denylist file could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function runSecurityCheck(options = {}) {
  const root = resolve(options.root ?? ROOT);
  const files = options.files ?? trackedFiles(root);
  const denylistFile =
    options.denylistFile ??
    process.env.SURE_PF_DENYLIST_FILE ??
    process.env.SURE_SECURITY_DENYLIST_FILE ??
    null;
  const errors = [];
  if (files.length === 0) {
    errors.push("no tracked files found (git ls-files returned empty)");
  }
  let denylistTerms = [];
  if (denylistFile) {
    const loaded = readDenylist(denylistFile, root);
    if (loaded.error) errors.push(loaded.error);
    denylistTerms = loaded.terms;
  }

  for (const rawRel of files) {
    const rel = String(rawRel).replaceAll("\\", "/");
    if (/(^|\/)\.positronic(\/|$)/.test(rel)) {
      errors.push(`${rel}: .positronic/ must never be tracked`);
      continue;
    }
    if (/(^|\/)\.env(\.|$)/.test(rel) && !/\.env\.example$/.test(rel)) {
      errors.push(`${rel}: .env* files must never be tracked`);
      continue;
    }
    if (/\.(db|sqlite|sqlite3)(-wal|-shm)?$/i.test(rel)) {
      errors.push(`${rel}: database files must never be tracked`);
      continue;
    }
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
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.re.test(content)) errors.push(`${rel}: contains ${pattern.label}`);
    }
    if (denylistTerms.length > 0) {
      const haystack = content.toLowerCase();
      const relLower = rel.toLowerCase();
      for (const term of denylistTerms) {
        const needle = term.toLowerCase();
        if (needle && (haystack.includes(needle) || relLower.includes(needle))) {
          errors.push(`${rel}: matches an external denylist term`);
          break;
        }
      }
    }
  }

  return Object.freeze({
    ok: errors.length === 0,
    filesScanned: files.length,
    errors: Object.freeze(errors),
  });
}

function main() {
  const result = runSecurityCheck();
  if (!result.ok) {
    console.error(`security:check FAILED (${result.errors.length} issue(s)):`);
    for (const error of result.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(
    `security:check OK (${result.filesScanned} tracked files scanned: SPDX, hygiene, secrets)`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
