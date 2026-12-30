// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyPfSchema, renderPfSchema, renderPfDdl } from "@shing.wong/sure-premium-finance-model";
import {
  createPostgresPfStoreDriver,
  createSqlitePfStoreDriver,
  createTursoPfStoreDriver,
} from "@shing.wong/sure-premium-finance-host-node";
import { seedFundedContract, seedOrganization, uniqueSuffix } from "../../host-node/test/seed.mjs";
import {
  createPfDryRunDriver,
  snapshotPfLogicalDbState,
  snapshotPgSequences,
  sequenceBearingTablesFromDdl,
  assertRollbackTxEligible,
  PF_DRY_RUN_INVENTORY,
  PF_DRY_RUN_HUMAN_PREFIX,
} from "../dist/dry-run.js";

const CLI_PATH = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const ENGINES = ["sqlite", "turso", "postgres"];
const REQUIRE_ALL = process.env.SURE_PF_REQUIRE_ALL_ENGINES === "1";
const PG_URL = process.env.SURE_PF_TEST_PGURL ?? process.env.PGURL ?? process.env.DATABASE_URL;

function pgOptions() {
  if (PG_URL) return { connectionString: PG_URL };
  if (process.env.PGHOST || process.env.PGUSER) {
    return {
      host: process.env.PGHOST ?? "localhost",
      port: Number(process.env.PGPORT ?? "5432"),
      database: process.env.PGDATABASE ?? "postgres",
      user: process.env.PGUSER ?? "postgres",
      ...(process.env.PGPASSWORD ? { password: process.env.PGPASSWORD } : {}),
    };
  }
  return null;
}

async function createTarget(engine, t) {
  const dir = mkdtempSync(join(tmpdir(), `sure-pf-dry-${engine}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (engine === "postgres") {
    const base = pgOptions();
    if (!base) {
      if (REQUIRE_ALL) throw new Error("PostgreSQL required but no PG env configured");
      t.skip("PostgreSQL connection environment not set");
      return null;
    }
    const schema = `sure_pf_dry_${process.pid}_${randomBytes(4).toString("hex")}`;
    const opts = { ...base, schema };
    const driver = await createPostgresPfStoreDriver(opts);
    t.after(async () => {
      await driver.close().catch(() => {});
      const pg = (await import("pg")).default;
      const admin = new pg.Pool(base);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await admin.end().catch(() => {});
    });
    await applyPfSchema(driver);
    const org = await seedOrganization(driver, { suffix: uniqueSuffix("DRY") });
    const seeded = await seedFundedContract(driver, { org, suffix: uniqueSuffix("DRYC") });
    const cliArgs = ["--engine", "postgres", ...(base.connectionString ? ["--pg-url", base.connectionString] : []), "--schema", schema];
    return { engine, driver, dir, cliArgs, contractId: seeded.contract.id, cleanup: async () => driver.close().catch(() => {}) };
  }
  const dbPath = join(dir, "pf.db");
  const driver = engine === "sqlite" ? await createSqlitePfStoreDriver(dbPath) : await createTursoPfStoreDriver(dbPath);
  await applyPfSchema(driver);
  const org = await seedOrganization(driver, { suffix: uniqueSuffix("DRY") });
  const seeded = await seedFundedContract(driver, { org, suffix: uniqueSuffix("DRYC") });
  if (engine === "turso") await driver.close().catch(() => {});
  return { engine, driver, dir, dbPath, cliArgs: ["--engine", engine, "--db", dbPath], contractId: seeded.contract.id, cleanup: async () => { if (engine !== "turso") await driver.close().catch(() => {}); } };
}

function runCli(args, timeout = 120000) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8", timeout });
  let parsed = null;
  try { parsed = JSON.parse(res.stdout.trim().split("\n").pop() ?? "null"); } catch { /* human output */ }
  return { code: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", body: parsed };
}

function cliAgent(target, routeArgs, extra = []) {
  return runCli(["--agent", ...target.cliArgs, ...extra, ...routeArgs]);
}

test("PF dry-run module, inventory and sequence guard contracts", () => {
  const entries = Object.values(PF_DRY_RUN_INVENTORY);
  assert.ok(entries.length >= 20);
  for (const entry of entries) {
    assert.ok(["rollback_tx", "plan_only", "read_noop", "preflight"].includes(entry.dryRunMode), entry.command);
    if (entry.dryRunMode === "plan_only") {
      assert.ok(["deterministic", "estimated"].includes(entry.planPrecision), entry.command);
      assert.ok(["pure_plan", "suppressed_exec"].includes(entry.planMechanism), entry.command);
    }
  }
  for (const engine of ENGINES) {
    const ddl = renderPfDdl(engine).join("\n");
    assert.equal(sequenceBearingTablesFromDdl(ddl).size, 0, engine);
    assert.equal(renderPfSchema(engine).tables.length, 18, engine);
  }
  const seq = sequenceBearingTablesFromDdl("CREATE TABLE pf_seq_t (id SERIAL PRIMARY KEY);");
  assert.ok(seq.has("pf_seq_t"));
  const blocked = assertRollbackTxEligible({ dryRunMode: "rollback_tx", targetTables: ["pf_seq_t"] }, seq);
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.effectiveMode, "plan_only");
  assert.equal(PF_DRY_RUN_HUMAN_PREFIX, "[DRY RUN — no changes written]");
});

for (const engine of ENGINES) {
  test(`${engine}: PF CLI dry-run routes preserve logical state and create zero files`, async (t) => {
    const target = await createTarget(engine, t);
    if (!target) return;
    try {
      const snap = async () => {
        const active = target.engine === "turso" ? await createTursoPfStoreDriver(target.dbPath) : target.driver;
        try { return { state: await snapshotPfLogicalDbState(active), seq: await snapshotPgSequences(active) }; }
        finally { if (target.engine === "turso") await active.close().catch(() => {}); }
      };
      const before = await snap();
      const common = ["--company", "co_1", "--actor", "cli_actor", "--role", "pf_admin"];
      const read = cliAgent(target, ["contract", "get", target.contractId, "--dry-run", ...common]);
      assert.equal(read.code, 0, read.stdout + read.stderr);
      assert.equal(read.body.data.dryRunMode, "read_noop");
      assert.equal(read.body.data.wouldMutate, false);
      const report = cliAgent(target, ["report", "portfolio", "--dry-run", ...common]);
      assert.equal(report.code, 0, report.stdout + report.stderr);
      assert.equal(report.body.data.dryRunMode, "read_noop");
      const reconcile = cliAgent(target, ["reconcile", "--dry-run", ...common]);
      assert.equal(reconcile.code, 0, reconcile.stdout + reconcile.stderr);
      assert.equal(reconcile.body.data.dryRunMode, "read_noop");

      const notice = cliAgent(target, ["notice", "issue", target.contractId, "--notice-type", "agreement", "--dry-run", ...common]);
      assert.equal(notice.code, 0, notice.stdout + notice.stderr);
      assert.equal(notice.body.data.dryRunMode, "rollback_tx");
      assert.equal(notice.body.data.rolledBack, true);
      assert.ok(notice.body.data.preview?.id);

      const calc = cliAgent(target, ["quote", "calc", "--input", JSON.stringify({ jurisdictionCode: "US-LA", effectiveYear: 2026, effectiveDate: "2026-01-01", borrowerType: "commercial", grossPremium: "1000", downPayment: "0", installmentCount: 6, requestedAnnualRate: "0.12", executionMode: "production" }), "--dry-run"]);
      assert.equal(calc.code, 0, calc.stdout + calc.stderr);
      assert.equal(calc.body.data.dryRunMode, "read_noop");

      const missingDir = join(target.dir, "missing-parent");
      const schemaMissing = runCli(["--agent", "--dry-run", "--engine", "sqlite", "--db", join(missingDir, "x.db"), "schema", "apply"]);
      assert.equal(schemaMissing.code, 0, schemaMissing.stdout + schemaMissing.stderr);
      assert.equal(schemaMissing.body.data.dryRunMode, "plan_only");
      assert.equal(schemaMissing.body.data.planPrecision, "estimated");
      assert.equal(existsSync(missingDir), false);
      const seedMissing = runCli(["--agent", "--dry-run", "demo", "seed", "--db", join(missingDir, "seed.db")]);
      assert.equal(seedMissing.code, 0, seedMissing.stdout + seedMissing.stderr);
      assert.equal(seedMissing.body.data.dryRunMode, "plan_only");
      assert.equal(seedMissing.body.data.planPrecision, "deterministic");
      assert.equal(seedMissing.body.data.plan.contracts, 28);
      assert.equal(seedMissing.body.data.plan.jurisdictions, 6);
      assert.equal(existsSync(missingDir), false);

      // Missing DB zero-file guard for mutating command (SQLite/Turso only).
      if (engine !== "postgres") {
        const missingDb = join(target.dir, "missing-cmd.db");
        const missing = runCli(["--agent", "--dry-run", "--engine", "sqlite", "--db", missingDb, "--company", "co_1", "--actor", "a", "--role", "pf_admin", "contract", "cancel", "missing"]);
        assert.equal(missing.code, 1, missing.stdout + missing.stderr);
        assert.equal(missing.body.error.code, "E_PF_NOT_FOUND");
        assert.equal(existsSync(missingDb), false);
      }

      const preflight = cliAgent(target, ["preview", "--dry-run", ...(engine === "postgres" ? [] : ["--db", target.dbPath])]);
      if (engine !== "postgres") {
        assert.equal(preflight.code, 0, preflight.stdout + preflight.stderr);
        assert.equal(preflight.body.data.dryRunMode, "preflight");
        assert.equal(preflight.body.data.ready, true);
      }

      const after = await snap();
      assert.deepEqual(after, before);
    } finally {
      await target.cleanup();
    }
  });
}

test("PF createPfDryRunDriver fails closed outside transaction and on swallowed rollback; nested savepoints roll back", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-pf-dry-driver-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = await createSqlitePfStoreDriver(join(dir, "base.db"));
  try {
    await applyPfSchema(base);
    await base.execute("CREATE TABLE pf_dry_tmp (id TEXT PRIMARY KEY)");
    await base.execute("INSERT INTO pf_dry_tmp (id) VALUES ('seed')");
    const dry = createPfDryRunDriver(base);
    await assert.rejects(() => dry.execute("INSERT INTO pf_dry_tmp (id) VALUES ('outside')"), (e) => e?.code === "E_PF_CLI_ARGS");
    const preview = await dry.withTransaction(async (tx) => {
      await tx.execute("INSERT INTO pf_dry_tmp (id) VALUES ('outer')");
      await dry.withTransaction(async (inner) => {
        await inner.execute("INSERT INTO pf_dry_tmp (id) VALUES ('inner')");
        throw new Error("inner fail");
      }).catch(() => undefined);
      const rows = await tx.query("SELECT id FROM pf_dry_tmp ORDER BY id");
      return rows.map((r) => r.id);
    });
    assert.deepEqual(preview, ["outer", "seed"]);
    const rows = await base.query("SELECT id FROM pf_dry_tmp ORDER BY id");
    assert.deepEqual(rows.map((r) => r.id), ["seed"]);
  } finally {
    await base.close().catch(() => {});
  }
  const fakeBase = {
    engineName: "sqlite",
    async query() { return []; },
    async execute() { return { rowCount: 0 }; },
    async withTransaction(fn) {
      const tx = { engineName: "sqlite", async query() { return []; }, async execute() { return { rowCount: 0 }; } };
      try { await fn(tx); } catch { /* swallow sentinel */ }
    },
    async close() {},
  };
  const swallowed = createPfDryRunDriver(fakeBase);
  await assert.rejects(() => swallowed.withTransaction(async () => "x"), (e) => e?.code === "E_PF_INTERNAL");
});
