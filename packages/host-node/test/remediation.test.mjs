// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 2 remediation regression tests REV-S2-001..004.

import { test } from "node:test";
import assert from "node:assert/strict";
import { cmp, eq } from "@shing.wong/sure-premium-finance-rules";
import {
  PfPiiVault,
  applyPaymentNotice,
  assessLateFee,
  calculateServicingPayoff,
  canRetirePiiKey,
  createPublicRoutes,
  createRoutes,
  getAgency,
  getBorrower,
  listContactInquiries,
  listDisbursements,
  listContractInstallments,
  listPaymentNotices,
  postPayment,
  retirePiiKey,
  reversePayment,
  rotatePiiKeys,
  submitPaymentNotice,
  updateAgency,
  updateBorrower,
} from "../dist/index.js";
import { ENGINES, assertPfError, inCtx, withEngine } from "./engine-fixture.mjs";
import { r, seedFundedContract, seedOrganization, uniqueSuffix } from "./seed.mjs";

const email = (...parts) => parts.join("@");

for (const engine of ENGINES) {
  test(`REV-S2-001 PII cross-company retirement, partial update re-seal and contact inquiry deny (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const vault = new PfPiiVault({
        keys: { k1: "remediation-key-one", k2: "remediation-key-two" },
        primaryKeyId: "k1",
      });
      const suffix = uniqueSuffix("R1");
      const orgA = await seedOrganization(driver, {
        companyId: "co_a",
        suffix,
        vault,
        agencyEmail: email("agency-a", "example.test"),
        agencyPhone: "555-0101",
        agencyAddress: { line1: "1 Alpha St", city: "Baton Rouge", state: "LA", zip: "70801" },
        email: email("borrower-a", "example.test"),
        phone: "555-0202",
        tin: "TIN-ALPHA-111",
        address: { line1: "2 Alpha St", city: "Baton Rouge", state: "LA", zip: "70802" },
      });
      // Cross-company retirement guard: company B must be blocked by company A rows.
      await inCtx(driver, { companyId: "co_b", actorId: "admin_b", actorRoles: ["pf_admin"], vault }, async (ctx) => {
        const check = await canRetirePiiKey(ctx, "k1");
        assert.equal(check.canRetire, false);
        assert.ok(check.activeRowCount >= 2);
      });
      await assertPfError(
        () =>
          inCtx(
            driver,
            {
              companyId: "co_b",
              actorId: "admin_b",
              actorRoles: ["pf_admin"],
              mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
              vault,
            },
            (ctx) => retirePiiKey(ctx, "k1"),
          ),
        "E_PF_CONFLICT",
      );
      assert.equal(vault.hasKey("k1"), true);

      // Partial encrypted update on an old-key row re-seals every *_enc column.
      const rawAgency = (await driver.query("SELECT * FROM pf_agencies WHERE id = ?", [orgA.agency.id]))[0];
      assert.equal(rawAgency.pii_key_id, "k1");
      assert.ok(String(rawAgency.email_enc).startsWith("v2:k1:"));
      assert.ok(String(rawAgency.phone_enc).startsWith("v2:k1:"));
      assert.ok(String(rawAgency.address_json_enc).startsWith("v2:k1:"));
      vault.setPrimaryKey("k2");
      const updatedAgency = await inCtx(
        driver,
        { companyId: "co_a", actorId: "admin_a", actorRoles: ["pf_admin"], vault },
        (ctx) =>
          updateAgency(ctx, {
            id: orgA.agency.id,
            expectedVersion: 1,
            email: email("agency-a-new", "example.test"),
          }),
      );
      assert.equal(updatedAgency.email, email("agency-a-new", "example.test"));
      assert.equal(updatedAgency.phone, "555-0101");
      const rawAgencyAfter = (await driver.query("SELECT * FROM pf_agencies WHERE id = ?", [orgA.agency.id]))[0];
      assert.equal(rawAgencyAfter.pii_key_id, "k2");
      assert.ok(String(rawAgencyAfter.email_enc).startsWith("v2:k2:"));
      assert.ok(String(rawAgencyAfter.phone_enc).startsWith("v2:k2:"));
      assert.ok(String(rawAgencyAfter.address_json_enc).startsWith("v2:k2:"));
      const agencyRead = await inCtx(
        driver,
        { companyId: "co_a", actorId: "reader", actorRoles: ["pf_admin"], vault },
        (ctx) => getAgency(ctx, orgA.agency.id),
      );
      assert.deepEqual(agencyRead.address, { line1: "1 Alpha St", city: "Baton Rouge", state: "LA", zip: "70801" });

      const rawBorrower = (await driver.query("SELECT * FROM pf_borrowers WHERE id = ?", [orgA.borrower.id]))[0];
      assert.equal(rawBorrower.pii_key_id, "k1");
      const updatedBorrower = await inCtx(
        driver,
        { companyId: "co_a", actorId: "admin_a", actorRoles: ["pf_admin"], vault },
        (ctx) =>
          updateBorrower(ctx, {
            id: orgA.borrower.id,
            expectedVersion: 1,
            email: email("borrower-a-new", "example.test"),
          }),
      );
      assert.equal(updatedBorrower.email, email("borrower-a-new", "example.test"));
      assert.equal(updatedBorrower.tin, "TIN-ALPHA-111");
      const rawBorrowerAfter = (await driver.query("SELECT * FROM pf_borrowers WHERE id = ?", [orgA.borrower.id]))[0];
      assert.equal(rawBorrowerAfter.pii_key_id, "k2");
      for (const column of ["tin_enc", "email_enc", "phone_enc", "address_json_enc"]) {
        assert.ok(String(rawBorrowerAfter[column]).startsWith("v2:k2:"), `${column} must be re-sealed`);
      }
      const borrowerRead = await inCtx(
        driver,
        { companyId: "co_a", actorId: "reader", actorRoles: ["pf_admin"], vault },
        (ctx) => getBorrower(ctx, orgA.borrower.id),
      );
      assert.equal(borrowerRead.phone, "555-0202");
      assert.deepEqual(borrowerRead.address, { line1: "2 Alpha St", city: "Baton Rouge", state: "LA", zip: "70802" });

      // After company A rotation, company B may retire k1 globally.
      await inCtx(
        driver,
        {
          companyId: "co_a",
          actorId: "admin_a",
          actorRoles: ["pf_admin"],
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          vault,
        },
        (ctx) => rotatePiiKeys(ctx, { targetKeyId: "k2" }),
      );
      await inCtx(
        driver,
        {
          companyId: "co_b",
          actorId: "admin_b",
          actorRoles: ["pf_admin"],
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          vault,
        },
        async (ctx) => {
          const check = await canRetirePiiKey(ctx, "k1");
          assert.equal(check.canRetire, true);
          await retirePiiKey(ctx, "k1");
        },
      );
      assert.equal(vault.hasKey("k1"), false);

      // Direct store-level contact inquiry deny for pf_agent.
      await assertPfError(
        () =>
          inCtx(
            driver,
            { companyId: "co_a", actorId: "agent", actorRoles: ["pf_agent"], agencyScopes: [orgA.agency.id], vault },
            (ctx) => listContactInquiries(ctx),
          ),
        "E_PF_AUTH_DENIED",
        "portal_report_forbidden",
      );

      // Account lookup token hash is company-salted.
      const seeded = await seedFundedContract(driver, { org: orgA, companyId: "co_a", suffix: uniqueSuffix("R1C"), vault });
      const notice = await inCtx(
        driver,
        { companyId: "co_a", actorId: "staff", actorRoles: ["pf_servicer"], vault },
        (ctx) =>
          submitPaymentNotice(ctx, {
            contractId: seeded.contract.id,
            dataClassification: "ach_payment_notice",
            amount: r(40n),
            routingNumber: "021000021",
            accountNumber: "1234567890",
            payerName: "Payer One",
            consentVersion: "1.0",
            consentText: "I authorize",
            idempotencyKey: `remediation-notice-${suffix}`,
          }),
      );
      const { createHash } = await import("node:crypto");
      const expectedHash = createHash("sha256")
        .update(`sure-pf-account:co_a:1234567890`, "utf8")
        .digest("hex");
      assert.equal(notice.accountLookupTokenHash, expectedHash);
    });
  });
}

for (const engine of ENGINES) {
  test(`REV-S2-002 conditional notice claims, reverse recomputation and payoff error propagation (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const suffix = uniqueSuffix("R2");

      // Concurrent applyPaymentNotice race: exactly one winner, one E_PF_INVALID_STATE.
      const seeded = await seedFundedContract(driver, { suffix: uniqueSuffix("R2A") });
      const notice = await inCtx(
        driver,
        { companyId: seeded.companyId, actorId: "staff", actorRoles: ["pf_servicer"] },
        (ctx) =>
          submitPaymentNotice(ctx, {
            contractId: seeded.contract.id,
            dataClassification: "ach_payment_notice",
            amount: r(30n),
            routingNumber: "021000021",
            accountNumber: "1234567890",
            payerName: "Payer Two",
            consentVersion: "1.0",
            consentText: "I authorize",
            idempotencyKey: `apply-race-${suffix}`,
          }),
      );
      const race = await Promise.allSettled([
        inCtx(driver, { companyId: seeded.companyId, actorId: "staff", actorRoles: ["pf_servicer"] }, (ctx) =>
          applyPaymentNotice(ctx, notice.id, { idempotencyKey: `apply-race-a-${suffix}` }),
        ),
        inCtx(driver, { companyId: seeded.companyId, actorId: "staff", actorRoles: ["pf_servicer"] }, (ctx) =>
          applyPaymentNotice(ctx, notice.id, { idempotencyKey: `apply-race-b-${suffix}` }),
        ),
      ]);
      assert.equal(race.filter((entry) => entry.status === "fulfilled").length, 1);
      const rejected = race.filter((entry) => entry.status === "rejected");
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].reason.code, "E_PF_INVALID_STATE");

      // Reverse payment recomputes partial and late status from actual balances.
      const srv = await seedFundedContract(driver, { suffix: uniqueSuffix("R2B") });
      const contract = srv.contract;
      const installments = await inCtx(
        driver,
        { companyId: srv.companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractInstallments(ctx, contract.id),
      );
      const firstPartial = await inCtx(
        driver,
        { companyId: srv.companyId, actorId: "poster_a", actorRoles: ["pf_servicer"], idempotencyKey: `oo-1-${suffix}` },
        (ctx) =>
          postPayment(ctx, {
            contractId: contract.id,
            amount: r(20n),
            effectiveDate: "2026-02-01",
            targetInstallmentNo: 2,
            paymentMethod: "ach",
          }),
      );
      const secondPartial = await inCtx(
        driver,
        { companyId: srv.companyId, actorId: "poster_a", actorRoles: ["pf_servicer"], idempotencyKey: `oo-2-${suffix}` },
        (ctx) =>
          postPayment(ctx, {
            contractId: contract.id,
            amount: r(10n),
            effectiveDate: "2026-02-02",
            targetInstallmentNo: 2,
            paymentMethod: "ach",
          }),
      );
      await inCtx(
        driver,
        {
          companyId: srv.companyId,
          actorId: "reverser_b",
          actorRoles: ["pf_admin"],
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          idempotencyKey: `oo-rev-${suffix}`,
        },
        (ctx) =>
          reversePayment(ctx, {
            contractId: contract.id,
            originalEventId: secondPartial.eventId,
            effectiveDate: "2026-02-03",
            reason: "reverse second partial",
          }),
      );
      const rowsAfterPartialReverse = await inCtx(
        driver,
        { companyId: srv.companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractInstallments(ctx, contract.id),
      );
      assert.equal(rowsAfterPartialReverse[1].status, "partial");
      assert.equal(
        eq(rowsAfterPartialReverse[1].paidPrincipal, firstPartial.allocations[0].principalPaid),
        true,
      );
      assert.equal(rowsAfterPartialReverse[1].paidAt, null);

      // Late-fee preservation: partial payment, late assessment, then reverse the payment.
      const latePayment = await inCtx(
        driver,
        { companyId: srv.companyId, actorId: "poster_a", actorRoles: ["pf_servicer"], idempotencyKey: `late-pay-${suffix}` },
        (ctx) =>
          postPayment(ctx, {
            contractId: contract.id,
            amount: r(15n),
            effectiveDate: "2026-02-04",
            targetInstallmentNo: 1,
            paymentMethod: "ach",
          }),
      );
      await inCtx(
        driver,
        { companyId: srv.companyId, actorId: "servicer_a", actorRoles: ["pf_servicer"], idempotencyKey: `late-assess-${suffix}` },
        (ctx) =>
          assessLateFee(ctx, {
            contractId: contract.id,
            installmentNo: 1,
            asOfDate: "2026-02-20",
          }),
      );
      await inCtx(
        driver,
        {
          companyId: srv.companyId,
          actorId: "reverser_b",
          actorRoles: ["pf_admin"],
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          idempotencyKey: `late-rev-${suffix}`,
        },
        (ctx) =>
          reversePayment(ctx, {
            contractId: contract.id,
            originalEventId: latePayment.eventId,
            effectiveDate: "2026-02-21",
            reason: "reverse after late assessment",
          }),
      );
      const rowsAfterLateReverse = await inCtx(
        driver,
        { companyId: srv.companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractInstallments(ctx, contract.id),
      );
      assert.equal(rowsAfterLateReverse[0].status, "late");
      assert.equal(cmp(rowsAfterLateReverse[0].paidPrincipal, r(0n)), 0);
      assert.equal(cmp(rowsAfterLateReverse[0].paidInterest, r(0n)), 0);
      assert.equal(cmp(rowsAfterLateReverse[0].lateFee, r(10n)), 0);
      assert.equal(rowsAfterLateReverse[0].paidAt, null);
      assert.ok(installments.length === 6);

      // computePayoffForContract preserves Stage 1 E_PF_CLI_ARGS for disallowed refund override.
      const ms = await seedFundedContract(driver, {
        suffix: uniqueSuffix("R2MS"),
        jurisdictionCode: "US-MS",
        grossPremium: r(1000n),
        downPayment: r(0n),
        installmentCount: 6,
        requestedAnnualRate: r(12n, 100n),
      });
      await assertPfError(
        () =>
          inCtx(
            driver,
            { companyId: ms.companyId, actorId: "reader", actorRoles: ["pf_admin"] },
            (ctx) =>
              calculateServicingPayoff(ctx, {
                contractId: ms.contract.id,
                payoffDate: "2026-02-01",
                refundMethodOverride: "actuarial",
              }),
          ),
        "E_PF_CLI_ARGS",
        "refund_method_not_allowed",
      );
    });
  });
}

test("REV-S2-003 route strict modes, legal port-only config and scopeDenied filters", async () => {
  const routes = createRoutes({ demoContribute: undefined });
  for (const key of [
    "POST /contracts/:id/payments",
    "POST /contracts/:id/late-fees",
    "POST /disbursements/:id/approve",
    "POST /disbursements/:id/void",
    "POST /payment-notices/:id/apply",
  ]) {
    assert.equal(routes[key].ssoMode, "strict", `${key} must be strict`);
  }
  const configuredEmail = email("server-configured", "example.test");
  const publicRoutes = createPublicRoutes({
    companyName: "Configured Company",
    supportEmail: configuredEmail,
  });
  for (const path of ["GET /legal/terms", "GET /legal/privacy"]) {
    const res = await publicRoutes[path](
      {
        companyName: "Spoofed Company",
        supportEmail: email("spoofed", "example.test"),
        query: {
          companyName: "Query Spoof",
          supportEmail: email("query-spoof", "example.test"),
        },
      },
      {},
    );
    assert.equal(res.data.companyName, "Configured Company");
    assert.equal(res.data.supportEmail, configuredEmail);
    assert.ok(!res.data.content.includes("Spoof"));
  }
});

for (const engine of ENGINES) {
  test(`REV-S2-003 spoofed agency filters return 403 E_PF_SCOPE_DENIED (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      await assertPfError(
        () =>
          inCtx(
            driver,
            {
              companyId: "co_1",
              actorId: "scoped_reader",
              actorRoles: ["pf_admin"],
              agencyScopes: ["agency_a"],
            },
            (ctx) => listDisbursements(ctx, { agencyId: "agency_b" }),
          ),
        "E_PF_SCOPE_DENIED",
        "agency_scope_denied",
      );
      await assertPfError(
        () =>
          inCtx(
            driver,
            {
              companyId: "co_1",
              actorId: "scoped_reader",
              actorRoles: ["pf_admin"],
              agencyScopes: ["agency_a"],
            },
            (ctx) => listPaymentNotices(ctx, { agencyId: "agency_b" }),
          ),
        "E_PF_SCOPE_DENIED",
        "agency_scope_denied",
      );
    });
  });
}
