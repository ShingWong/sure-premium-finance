// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — tests for *_FILE and systemd CREDENTIALS_DIRECTORY secret loading.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PfPiiVault, readPfSecretEnv } from "../dist/index.js";

test("readPfSecretEnv resolves *_FILE, CREDENTIALS_DIRECTORY, and fails closed on loose perms", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pf-secret-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const keyJson = JSON.stringify({ k1: "a".repeat(64) });
  const keyFile = join(dir, "pii-keys.json");
  writeFileSync(keyFile, `${keyJson}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);

  const credDir = mkdtempSync(join(tmpdir(), "pf-creds-"));
  t.after(() => rmSync(credDir, { recursive: true, force: true }));
  const credFile = join(credDir, "SURE_PF_PII_KEYS_JSON");
  writeFileSync(credFile, `${JSON.stringify({ k2: "b".repeat(64) })}\n`, { mode: 0o400 });
  chmodSync(credFile, 0o400);

  assert.equal(
    readPfSecretEnv("SURE_PF_PII_KEYS_JSON", {
      SURE_PF_PII_KEYS_JSON_FILE: keyFile,
      CREDENTIALS_DIRECTORY: credDir,
      SURE_PF_PII_KEYS_JSON: "ignored",
    }),
    keyJson,
  );
  assert.equal(
    readPfSecretEnv("SURE_PF_PII_KEYS_JSON", {
      CREDENTIALS_DIRECTORY: credDir,
      SURE_PF_PII_KEYS_JSON: "ignored",
    }),
    JSON.stringify({ k2: "b".repeat(64) }),
  );

  // PfPiiVault picks up SURE_PF_PII_KEYS_JSON_FILE cleanly without raw env secret
  const prevFile = process.env.SURE_PF_PII_KEYS_JSON_FILE;
  const prevRaw = process.env.SURE_PF_PII_KEYS_JSON;
  delete process.env.SURE_PF_PII_KEYS_JSON;
  process.env.SURE_PF_PII_KEYS_JSON_FILE = keyFile;
  try {
    const vault = new PfPiiVault();
    assert.equal(vault.getPrimaryKeyId(), "k1");
  } finally {
    if (prevFile === undefined) delete process.env.SURE_PF_PII_KEYS_JSON_FILE;
    else process.env.SURE_PF_PII_KEYS_JSON_FILE = prevFile;
    if (prevRaw === undefined) delete process.env.SURE_PF_PII_KEYS_JSON;
    else process.env.SURE_PF_PII_KEYS_JSON = prevRaw;
  }

  if (process.platform !== "win32") {
    const loose = join(dir, "loose.json");
    writeFileSync(loose, keyJson, { mode: 0o644 });
    chmodSync(loose, 0o644);
    assert.throws(
      () => readPfSecretEnv("SURE_PF_PII_KEYS_JSON", { SURE_PF_PII_KEYS_JSON_FILE: loose }),
      (err) => err?.code === "E_PF_CLI_ARGS" && err?.details?.reason === "secret_file_permissions_too_open",
    );
  }
});
