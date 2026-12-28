// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — synthetic runtime denylist test (no tracked legacy literals).

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REQUIRED_SPDX, runSecurityCheck } from "../security-check.mjs";

test("security-check rejects runtime-generated denylist matches and tracked brain/db files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-pf-security-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const syntheticToken = `SYNTH_FORBIDDEN_${randomBytes(8).toString("hex")}`;
  const denylistPath = join(dir, "denylist.txt");
  writeFileSync(denylistPath, `${syntheticToken}\n`, "utf8");
  const targetPath = join(dir, "target.txt");
  writeFileSync(targetPath, `// ${REQUIRED_SPDX}\nvalue=${syntheticToken}\n`, "utf8");

  const detected = runSecurityCheck({
    root: dir,
    files: ["target.txt"],
    denylistFile: denylistPath,
  });
  assert.equal(detected.ok, false);
  assert.ok(detected.errors.some((entry) => entry.includes("external denylist")));

  writeFileSync(targetPath, `// ${REQUIRED_SPDX}\nclean value\n`, "utf8");
  const clean = runSecurityCheck({
    root: dir,
    files: ["target.txt"],
    denylistFile: denylistPath,
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.errors.length, 0);

  const forbidden = runSecurityCheck({
    root: dir,
    files: [".positronic/config.json", "sample.db"],
    denylistFile: null,
  });
  assert.equal(forbidden.ok, false);
  assert.ok(forbidden.errors.some((entry) => entry.includes(".positronic/")));
  assert.ok(forbidden.errors.some((entry) => entry.includes("database files")));

  writeFileSync(targetPath, "no license header\n", "utf8");
  const missingSpdx = runSecurityCheck({ root: dir, files: ["target.txt"], denylistFile: null });
  assert.equal(missingSpdx.ok, false);
  assert.ok(missingSpdx.errors.some((entry) => entry.includes("missing SPDX")));
});
