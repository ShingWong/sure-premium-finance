// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 3 deterministic 28-contract sample dataset and recovery tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PfPiiVault,
  createAgency,
  listContactInquiries,
  seedPelicanSampleData,
  initializeDemoDatabase,
  asRational,
  markTransactionScope,
} from "../dist/index.js";
import { ENGINES, assertPfError, inCtx, withEngine } from "./engine-fixture.mjs";

function countingDriver(driver, failPredicate) {
  return {
    engineName: driver.engineName,
    query: (sql, params) => driver.query(sql, params),
    execute: (sql, params) => driver.execute(sql, params),
    close: () => driver.close(),
    withTransaction(fn) {
      return driver.withTransaction(async (tx) => {
        const wrapped = markTransactionScope({
          engineName: tx.engineName,
          query: (sql, params) => tx.query(sql, params),
          execute: (sql, params) => {
            if (failPredicate(sql)) throw new Error("simulated_seed_failure");
            return tx.execute(sql, params);
          },
        });
        return fn(wrapped);
      });
    },
  };
}

async function totalRows(driver) {
  let total = 0;
  for (const table of [
    "pf_agencies",
    "pf_carriers",
    "pf_borrowers",
    "pf_contracts",
    "pf_policies",
    "pf_installments",
    "pf_quotes",
    "pf_servicing_events",
    "pf_carrier_disbursements",
    "pf_notices",
    "pf_payment_notices",
    "pf_ach_authorizations",
    "pf_contact_inquiries",
    "pf_submission_audit_log",
  ]) {
    const rows = await driver.query(`SELECT COUNT(*) AS n FROM ${table}`);
    total += Number(rows[0]?.n ?? 0);
  }
  return total;
}

for (const engine of ENGINES) {
  test(`Pelican 28-contract deterministic sample DB, force guard and atomic recovery (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const vault = new PfPiiVault({
        keys: { k1: "sample-key-one-material", k2: "sample-key-two-material" },
        primaryKeyId: "k1",
      });

      // Unmarked empty DB fails closed for both normal seed and force seed.
      await assertPfError(
        () => seedPelicanSampleData(driver, { vault }),
        "E_PF_CONFLICT",
        "demo_marker_missing",
      );
      await assertPfError(
        () => seedPelicanSampleData(driver, { vault, force: true }),
        "E_PF_CONFLICT",
        "demo_marker_missing",
      );

      // Explicit initializer marks an empty DB with the portable metadata rows.
      const initialized = await initializeDemoDatabase(driver);
      assert.deepEqual(initialized, {
        initialized: true,
        companyId: "demo-pelican-pf",
        demoMarker: "sure-pf-demo-v1",
      });
      const markerRows = await driver.query("SELECT key, value FROM pf_demo_metadata ORDER BY key");
      assert.deepEqual(markerRows.map((row) => [row.key, row.value]), [
        ["company_id", "demo-pelican-pf"],
        ["demo_marker", "sure-pf-demo-v1"],
      ]);

      // Interrupted seed rolls back to zero domain rows across all 15 pf_* tables.
      const failing = countingDriver(driver, (sql) => /INSERT INTO pf_contact_inquiries/i.test(sql));
      await assert.rejects(
        () => seedPelicanSampleData(failing, { vault }),
        /simulated_seed_failure/,
      );
      assert.equal(await totalRows(driver), 0, "failed seed must leave zero partial rows");

      const summary = await seedPelicanSampleData(driver, { vault });
      assert.equal(summary.companyId, "demo-pelican-pf");
      assert.equal(summary.companyName, "Pelican Premium Finance LLC (Demo)");
      assert.equal(summary.agencies, 4);
      assert.equal(summary.carriers, 5);
      assert.equal(summary.contracts, 28);
      assert.equal(summary.policies >= 30, true);
      assert.deepEqual(summary.byJurisdiction, { "US-FL": 6, "US-LA": 10, "US-MS": 6, "US-TX": 6 });
      assert.equal(summary.lifecycle.draft, 2);
      assert.equal(summary.lifecycle.pending_funding, 3);
      assert.equal(summary.lifecycle.active, 14);
      assert.equal(summary.lifecycle.delinquent, 3);
      assert.equal(summary.lifecycle.notice_of_intent, 2);
      assert.equal(summary.lifecycle.cancelled, 2);
      assert.equal(summary.lifecycle.paid_off, 2);
      for (const type of [
        "agreement",
        "notice_of_acceptance",
        "coupon_sheet",
        "intent_to_cancel",
        "cancellation",
        "reinstatement_request",
      ]) {
        assert.ok((summary.noticeTypes[type] ?? 0) >= 1, `missing notice type ${type}`);
      }
      assert.equal(summary.paymentNotices, 3);
      assert.deepEqual(summary.paymentNoticeStatuses, { applied: 1, received: 1, rejected: 1 });
      assert.equal(summary.contactInquiries, 2);
      assert.ok(summary.disbursementStatuses.pending >= 1);
      assert.ok(summary.disbursementStatuses.approved >= 1);
      assert.ok(summary.disbursementStatuses.paid >= 1);
      const years = await driver.query("SELECT DISTINCT effective_year FROM pf_contracts WHERE company_id = ? ORDER BY effective_year", ["demo-pelican-pf"]);
      assert.deepEqual(years.map((row) => Number(row.effective_year)), [2026, 2027]);
      const agencies = await driver.query("SELECT id FROM pf_agencies WHERE company_id = ? ORDER BY agency_code", ["demo-pelican-pf"]);
      const idsBefore = agencies.map((row) => row.id);

      // Repeat without force fails closed; verify mode is idempotent.
      await assertPfError(
        () => seedPelicanSampleData(driver, { vault }),
        "E_PF_CONFLICT",
        "demo_already_seeded",
      );
      const verified = await seedPelicanSampleData(driver, { vault, ifAlreadySeeded: "verify" });
      assert.equal(verified.alreadySeeded, true);
      assert.equal(verified.contracts, 28);

      // Force reseed on demo-only DB produces deterministic IDs.
      const reseeded = await seedPelicanSampleData(driver, { vault, force: true });
      assert.equal(reseeded.contracts, 28);
      assert.equal(reseeded.forcedReseed, true);
      const agenciesAfter = await driver.query("SELECT id FROM pf_agencies WHERE company_id = ? ORDER BY agency_code", ["demo-pelican-pf"]);
      assert.deepEqual(agenciesAfter.map((row) => row.id), idsBefore);

      // A non-demo row makes force reseed fail closed without deleting demo or other data.
      await inCtx(
        driver,
        { companyId: "non_demo_company", actorId: "other_admin", actorRoles: ["pf_admin"], vault },
        (ctx) =>
          createAgency(ctx, {
            agencyCode: "OTHER-1",
            name: "Other Tenant Agency",
            stateCode: "TX",
            email: "other@example.test",
            phone: "555-9999",
            address: { line1: "1 Other St", city: "Austin", state: "TX", zip: "78701" },
          }),
      );
      await assertPfError(
        () => seedPelicanSampleData(driver, { vault, force: true }),
        "E_PF_CONFLICT",
        "non_demo_data_present",
      );
      await assertPfError(
        () => initializeDemoDatabase(driver),
        "E_PF_CONFLICT",
        "non_demo_data_present",
      );
      const otherRows = await driver.query("SELECT COUNT(*) AS n FROM pf_agencies WHERE company_id = ?", ["non_demo_company"]);
      assert.equal(Number(otherRows[0].n), 1, "non-demo data must remain untouched");
      const demoContracts = await driver.query("SELECT COUNT(*) AS n FROM pf_contracts WHERE company_id = ?", ["demo-pelican-pf"]);
      assert.equal(Number(demoContracts[0].n), 28, "demo data must remain intact after rejected force");
    });
  });
}

for (const engine of ENGINES) {
  test(`seedPelicanSampleData initDemo directly seeds a fresh empty DB without a prior marker table (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const vault = new PfPiiVault({
        keys: { k1: "direct-init-demo-key" },
        primaryKeyId: "k1",
      });
      const summary = await seedPelicanSampleData(driver, { initDemo: true, vault });
      assert.equal(summary.companyId, "demo-pelican-pf");
      assert.equal(summary.contracts, 28);
      assert.deepEqual(summary.byJurisdiction, { "US-FL": 6, "US-LA": 10, "US-MS": 6, "US-TX": 6 });
      const markerRows = await driver.query("SELECT key, value FROM pf_demo_metadata ORDER BY key");
      assert.deepEqual(markerRows.map((row) => [row.key, row.value]), [
        ["company_id", "demo-pelican-pf"],
        ["demo_marker", "sure-pf-demo-v1"],
      ]);
    });
  });
}

test("Stage 2 P2 cleanups: malformed rational strings and mixed-role contact inquiry access", async (t) => {
  assert.throws(
    () => asRational({ num: "not-a-number", denom: "1" }, "amount"),
    (error) => error.code === "E_PF_CLI_ARGS" && error.details?.reason === "invalid_rational",
  );
  await withEngine("sqlite", t, async (driver) => {
    const vault = new PfPiiVault({ keys: { k1: "mix-key" }, primaryKeyId: "k1" });
    await seedPelicanSampleData(driver, { vault, initDemo: true });
    // Mixed internal + portal role sees internal explicit actions and is not denied by portal-only guard.
    const asMixed = await inCtx(
      driver,
      {
        companyId: "demo-pelican-pf",
        actorId: "mixed",
        actorRoles: ["pf_underwriter", "pf_agent"],
        agencyScopes: ["ag_00000001"],
        vault,
      },
      (ctx) => listContactInquiries(ctx),
    );
    assert.equal(asMixed.length, 2);
    await assertPfError(
      () =>
        inCtx(
          driver,
          {
            companyId: "demo-pelican-pf",
            actorId: "agent",
            actorRoles: ["pf_agent"],
            agencyScopes: ["ag_00000001"],
            vault,
          },
          (ctx) => listContactInquiries(ctx),
        ),
      "E_PF_AUTH_DENIED",
      "portal_report_forbidden",
    );
  });
});
