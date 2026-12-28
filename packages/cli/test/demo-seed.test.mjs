// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 3 CLI demo seed command tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyPfSchema } from "@shing.wong/sure-premium-finance-model";
import {
  PfPiiVault,
  createAgency,
  createSqlitePfStoreDriver,
  pelicanEmail,
} from "@shing.wong/sure-premium-finance-host-node";

const CLI_PATH = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const REPO_ROOT = resolve(dirname(CLI_PATH), "..", "..", "..");

function runCli(args) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    timeout: 60000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("CLI demo seed writes outside repo, returns deterministic summary, and enforces force/non-demo guards", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-pf-cli-demo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "demo.db");

  const unmarked = runCli(["--agent", "demo", "seed", "--db", dbPath]);
  assert.equal(unmarked.status, 4);
  const unmarkedJson = JSON.parse(unmarked.stdout);
  assert.equal(unmarkedJson.ok, false);
  assert.equal(unmarkedJson.error.code, "E_PF_CONFLICT");
  assert.equal(unmarkedJson.error.details.reason, "demo_marker_missing");

  const seeded = runCli(["--agent", "demo", "seed", "--db", dbPath, "--init-demo"]);
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
  const parsed = JSON.parse(seeded.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.companyId, "demo-pelican-pf");
  assert.equal(parsed.data.agencies, 4);
  assert.equal(parsed.data.carriers, 5);
  assert.equal(parsed.data.contracts, 28);
  assert.deepEqual(parsed.data.byJurisdiction, { "US-FL": 6, "US-LA": 10, "US-MS": 6, "US-TX": 6 });

  const duplicate = runCli(["--agent", "demo", "seed", "--db", dbPath]);
  assert.equal(duplicate.status, 4);
  const duplicateJson = JSON.parse(duplicate.stdout);
  assert.equal(duplicateJson.ok, false);
  assert.equal(duplicateJson.error.code, "E_PF_CONFLICT");
  assert.equal(duplicateJson.error.details.reason, "demo_already_seeded");

  const forced = runCli(["--agent", "demo", "seed", "--db", dbPath, "--force"]);
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(JSON.parse(forced.stdout).data.contracts, 28);
  const markerDriver = await createSqlitePfStoreDriver(dbPath);
  try {
    const markerRows = await markerDriver.query("SELECT key, value FROM pf_demo_metadata ORDER BY key");
    assert.deepEqual(markerRows.map((row) => [row.key, row.value]), [
      ["company_id", "demo-pelican-pf"],
      ["demo_marker", "sure-pf-demo-v1"],
    ]);
  } finally {
    await markerDriver.close();
  }

  const insideRepo = join(REPO_ROOT, "demo-seed-forbidden.db");
  const refused = runCli(["--agent", "demo", "seed", "--db", insideRepo]);
  assert.equal(refused.status, 2);
  assert.equal(JSON.parse(refused.stdout).error.details.reason, "demo_db_inside_repository");
  assert.equal(existsSync(insideRepo), false);

  const mixedPath = join(dir, "mixed.db");
  const driver = await createSqlitePfStoreDriver(mixedPath);
  try {
    await applyPfSchema(driver);
    const vault = new PfPiiVault({ keys: { k1: "cli-mixed-test-key" }, primaryKeyId: "k1" });
    await driver.withTransaction(async (tx) => {
      const { createPfExecutionContext } = await import("@shing.wong/sure-premium-finance-host-node");
      const ctx = createPfExecutionContext(tx, {
        companyId: "real_company",
        actorId: "real_admin",
        actorRoles: ["pf_admin"],
        operationId: "cli-test",
        now: new Date("2026-12-28T15:00:00.000Z"),
        vault,
      });
      await createAgency(ctx, {
        agencyCode: "REAL-1",
        name: "Real Agency",
        stateCode: "LA",
        email: pelicanEmail("real-agency"),
        phone: "555-1212",
        address: { line1: "1 Real St", city: "Baton Rouge", state: "LA", zip: "70801" },
      });
    });
  } finally {
    await driver.close();
  }
  const mixed = runCli(["--agent", "demo", "seed", "--db", mixedPath, "--force"]);
  assert.equal(mixed.status, 4);
  const mixedJson = JSON.parse(mixed.stdout);
  assert.equal(mixedJson.error.code, "E_PF_CONFLICT");
  assert.equal(mixedJson.error.details.reason, "non_demo_data_present");
  const mixedInit = runCli(["--agent", "demo", "seed", "--db", mixedPath, "--force", "--init-demo"]);
  assert.equal(mixedInit.status, 4);
  assert.equal(JSON.parse(mixedInit.stdout).error.details.reason, "non_demo_data_present");
  const verifyDriver = await createSqlitePfStoreDriver(mixedPath);
  try {
    const rows = await verifyDriver.query("SELECT COUNT(*) AS n FROM pf_agencies WHERE company_id = ?", ["real_company"]);
    assert.equal(Number(rows[0].n), 1);
  } finally {
    await verifyDriver.close();
  }
});
