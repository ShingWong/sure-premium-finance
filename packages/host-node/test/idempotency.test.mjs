// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 2 five-case idempotency and concurrent race matrix.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  approveDisbursement,
  createContract,
  fundContract,
  payDisbursement,
  postPayment,
  reversePayment,
  submitPaymentNotice,
} from "../dist/index.js";
import { ENGINES, assertPfError, inCtx, withEngine } from "./engine-fixture.mjs";
import { r, seedFundedContract, seedOrganization, seedPendingContract, uniqueSuffix } from "./seed.mjs";

async function count(driver, table, where = "", params = []) {
  const rows = await driver.query(`SELECT COUNT(*) AS n FROM ${table} ${where}`, params);
  return Number(rows[0].n);
}

for (const engine of ENGINES) {
  test(`five-case idempotency matrix and concurrent races (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const suffix = uniqueSuffix("IDEM");
      const org = await seedOrganization(driver, { suffix });
      const quoteInput = {
        jurisdictionCode: "US-LA",
        effectiveYear: 2026,
        effectiveDate: "2026-01-01",
        borrowerType: "commercial",
        grossPremium: r(1000n),
        downPayment: r(0n),
        installmentCount: 6,
        requestedAnnualRate: r(12n, 100n),
        originationFee: r(0n),
        executionMode: "production",
      };
      const policies = [
        {
          carrierId: org.carrier.id,
          policyNumber: `POL-${suffix}`,
          lineOfBusiness: "auto",
          effectiveDate: "2026-01-01",
          expirationDate: "2026-12-31",
          grossPremium: r(1000n),
          downPayment: r(0n),
        },
      ];
      const createBase = {
        agencyId: org.agency.id,
        borrowerId: org.borrower.id,
        quoteInput,
        policies,
      };

      // ---- createContract ----
      await assertPfError(
        () => inCtx(driver, { actorId: "creator_actor" }, (ctx) => createContract(ctx, createBase)),
        "E_PF_CLI_ARGS",
        "missing_idempotency_key",
      );
      const createKey = `create-${suffix}`;
      const created1 = await inCtx(driver, { actorId: "creator_actor" }, (ctx) =>
        createContract(ctx, { ...createBase, idempotencyKey: createKey }),
      );
      const created2 = await inCtx(driver, { actorId: "creator_actor" }, (ctx) =>
        createContract(ctx, { ...createBase, idempotencyKey: createKey }),
      );
      assert.equal(created2.id, created1.id);
      assert.equal(created2.replayed, true);
      assert.equal(
        await count(driver, "pf_contracts", "WHERE company_id = ? AND idempotency_key = ?", [org.companyId, createKey]),
        1,
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "creator_actor" }, (ctx) =>
            createContract(ctx, {
              ...createBase,
              idempotencyKey: createKey,
              quoteInput: { ...quoteInput, installmentCount: 5 },
            }),
          ),
        "E_PF_CONFLICT",
        "idempotency_payload_mismatch",
      );
      const created3 = await inCtx(driver, { actorId: "creator_actor" }, (ctx) =>
        createContract(ctx, { ...createBase, idempotencyKey: `${createKey}-other` }),
      );
      assert.notEqual(created3.id, created1.id);

      // ---- fundContract ----
      const fundSeed = await seedPendingContract(driver, { suffix: uniqueSuffix("FUND") });
      const fundPayload = {
        contractId: fundSeed.contract.id,
        expectedVersion: fundSeed.contract.version,
        fundedAt: "2026-01-15T00:00:00.000Z",
        disbursementMethod: "ach",
        scheduledDisbursementDate: "2026-01-16",
      };
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "funder_actor", actorRoles: ["pf_servicer"] }, (ctx) =>
            fundContract(ctx, fundPayload),
          ),
        "E_PF_CLI_ARGS",
        "missing_idempotency_key",
      );
      const fundKey = `fund-${suffix}`;
      const funded1 = await inCtx(
        driver,
        { actorId: "funder_actor", actorRoles: ["pf_servicer"], idempotencyKey: fundKey },
        (ctx) => fundContract(ctx, fundPayload),
      );
      const funded2 = await inCtx(
        driver,
        { actorId: "funder_actor", actorRoles: ["pf_servicer"], idempotencyKey: fundKey },
        (ctx) => fundContract(ctx, fundPayload),
      );
      assert.equal(funded2.replayed, true);
      assert.equal(funded2.eventId, funded1.eventId);
      assert.equal(
        await count(driver, "pf_servicing_events", "WHERE company_id = ? AND idempotency_key = ?", [fundSeed.companyId, fundKey]),
        1,
      );
      assert.equal(
        await count(driver, "pf_carrier_disbursements", "WHERE company_id = ? AND contract_id = ?", [fundSeed.companyId, fundSeed.contract.id]),
        1,
      );
      await assertPfError(
        () =>
          inCtx(
            driver,
            { actorId: "funder_actor", actorRoles: ["pf_servicer"], idempotencyKey: fundKey },
            (ctx) => fundContract(ctx, { ...fundPayload, disbursementMethod: "wire" }),
          ),
        "E_PF_CONFLICT",
        "idempotency_payload_mismatch",
      );
      const fundSeed2 = await seedPendingContract(driver, { suffix: uniqueSuffix("FUND2") });
      const fundedOtherKey = await inCtx(
        driver,
        { actorId: "funder_actor", actorRoles: ["pf_servicer"], idempotencyKey: `${fundKey}-2` },
        (ctx) =>
          fundContract(ctx, {
            ...fundPayload,
            contractId: fundSeed2.contract.id,
            expectedVersion: fundSeed2.contract.version,
          }),
      );
      assert.equal(fundedOtherKey.replayed, false);
      assert.equal(fundedOtherKey.contract.status, "active");

      // Concurrent race on fundContract same contract/version.
      const raceFund = await seedPendingContract(driver, { suffix: uniqueSuffix("RACEF") });
      const raceFundResults = await Promise.allSettled([
        inCtx(
          driver,
          { actorId: "funder_actor", actorRoles: ["pf_servicer"], idempotencyKey: `race-fund-a-${suffix}` },
          (ctx) =>
            fundContract(ctx, {
              contractId: raceFund.contract.id,
              expectedVersion: raceFund.contract.version,
              fundedAt: "2026-01-15T00:00:00.000Z",
              disbursementMethod: "ach",
              scheduledDisbursementDate: "2026-01-16",
            }),
        ),
        inCtx(
          driver,
          { actorId: "funder_actor", actorRoles: ["pf_servicer"], idempotencyKey: `race-fund-b-${suffix}` },
          (ctx) =>
            fundContract(ctx, {
              contractId: raceFund.contract.id,
              expectedVersion: raceFund.contract.version,
              fundedAt: "2026-01-15T00:00:00.000Z",
              disbursementMethod: "ach",
              scheduledDisbursementDate: "2026-01-16",
            }),
        ),
      ]);
      const raceFundFulfilled = raceFundResults.filter((entry) => entry.status === "fulfilled");
      const raceFundRejected = raceFundResults.filter((entry) => entry.status === "rejected");
      assert.equal(raceFundFulfilled.length, 1);
      assert.equal(raceFundRejected.length, 1);
      assert.equal(raceFundRejected[0].reason.code, "E_PF_CONFLICT");

      // ---- postPayment ----
      const paySeed = await seedFundedContract(driver, { suffix: uniqueSuffix("PAY") });
      const payContract = paySeed.contract;
      const payPayload = {
        contractId: payContract.id,
        amount: r(10n),
        effectiveDate: "2026-02-01",
        paymentMethod: "ach",
      };
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "poster_actor", actorRoles: ["pf_servicer"] }, (ctx) =>
            postPayment(ctx, payPayload),
          ),
        "E_PF_CLI_ARGS",
        "missing_idempotency_key",
      );
      const payKey = `pay-${suffix}`;
      const payment1 = await inCtx(
        driver,
        { actorId: "poster_actor", actorRoles: ["pf_servicer"], idempotencyKey: payKey },
        (ctx) => postPayment(ctx, payPayload),
      );
      const payment2 = await inCtx(
        driver,
        { actorId: "poster_actor", actorRoles: ["pf_servicer"], idempotencyKey: payKey },
        (ctx) => postPayment(ctx, payPayload),
      );
      assert.equal(payment2.eventId, payment1.eventId);
      assert.equal(payment2.replayed, true);
      assert.equal(
        await count(driver, "pf_servicing_events", "WHERE company_id = ? AND idempotency_key = ?", [paySeed.companyId, payKey]),
        1,
      );
      await assertPfError(
        () =>
          inCtx(
            driver,
            { actorId: "poster_actor", actorRoles: ["pf_servicer"], idempotencyKey: payKey },
            (ctx) => postPayment(ctx, { ...payPayload, amount: r(20n) }),
          ),
        "E_PF_CONFLICT",
        "idempotency_payload_mismatch",
      );
      const paymentOtherKey = await inCtx(
        driver,
        { actorId: "poster_actor", actorRoles: ["pf_servicer"], idempotencyKey: `${payKey}-other` },
        (ctx) => postPayment(ctx, payPayload),
      );
      assert.notEqual(paymentOtherKey.eventId, payment1.eventId);
      assert.equal(paymentOtherKey.replayed, false);

      // ---- reversePayment ----
      const reversePayload = {
        contractId: payContract.id,
        originalEventId: payment1.eventId,
        effectiveDate: "2026-02-02",
        reason: "test reversal",
      };
      await assertPfError(
        () =>
          inCtx(
            driver,
            { actorId: "reverser_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" },
            (ctx) => reversePayment(ctx, reversePayload),
          ),
        "E_PF_CLI_ARGS",
        "missing_idempotency_key",
      );
      const revKey = `reverse-${suffix}`;
      const reverse1 = await inCtx(
        driver,
        { actorId: "reverser_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: revKey },
        (ctx) => reversePayment(ctx, reversePayload),
      );
      const reverse2 = await inCtx(
        driver,
        { actorId: "reverser_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: revKey },
        (ctx) => reversePayment(ctx, reversePayload),
      );
      assert.equal(reverse2.eventId, reverse1.eventId);
      assert.equal(reverse2.replayed, true);
      assert.equal(
        await count(
          driver,
          "pf_servicing_events",
          "WHERE company_id = ? AND idempotency_key = ?",
          [paySeed.companyId, revKey],
        ),
        1,
      );
      await assertPfError(
        () =>
          inCtx(
            driver,
            { actorId: "reverser_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: revKey },
            (ctx) => reversePayment(ctx, { ...reversePayload, reason: "different reason" }),
          ),
        "E_PF_CONFLICT",
        "idempotency_payload_mismatch",
      );
      await assertPfError(
        () =>
          inCtx(
            driver,
            { actorId: "reverser_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: `${revKey}-other` },
            (ctx) => reversePayment(ctx, reversePayload),
          ),
        "E_PF_INVALID_STATE",
        "payment_already_reversed",
      );

      // ---- payDisbursement ----
      const disbSeed = await seedFundedContract(driver, { suffix: uniqueSuffix("DISB") });
      const pendingDisb = disbSeed.disbursements[0];
      const approvedDisb = await inCtx(
        driver,
        { actorId: "approver_actor", actorRoles: ["pf_admin"] },
        (ctx) => approveDisbursement(ctx, { disbursementId: pendingDisb.id, expectedVersion: pendingDisb.version }),
      );
      const payDisbPayload = {
        disbursementId: approvedDisb.id,
        expectedVersion: approvedDisb.version,
        paidAt: "2026-01-18T00:00:00.000Z",
        referenceNumber: "REF-1",
      };
      await assertPfError(
        () =>
          inCtx(
            driver,
            { actorId: "payer_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" },
            (ctx) => payDisbursement(ctx, payDisbPayload),
          ),
        "E_PF_CLI_ARGS",
        "missing_idempotency_key",
      );
      const payDisbKey = `paydisb-${suffix}`;
      const paid1 = await inCtx(
        driver,
        { actorId: "payer_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: payDisbKey },
        (ctx) => payDisbursement(ctx, payDisbPayload),
      );
      const paid2 = await inCtx(
        driver,
        { actorId: "payer_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: payDisbKey },
        (ctx) => payDisbursement(ctx, payDisbPayload),
      );
      assert.equal(paid1.status, "paid");
      assert.equal(paid2.replayed, true);
      assert.equal(paid2.eventId, paid1.eventId);
      assert.equal(
        await count(driver, "pf_servicing_events", "WHERE company_id = ? AND idempotency_key = ?", [disbSeed.companyId, payDisbKey]),
        1,
      );
      await assertPfError(
        () =>
          inCtx(
            driver,
            { actorId: "payer_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: payDisbKey },
            (ctx) => payDisbursement(ctx, { ...payDisbPayload, referenceNumber: "REF-2" }),
          ),
        "E_PF_CONFLICT",
        "idempotency_payload_mismatch",
      );
      const otherDisbSeed = await seedFundedContract(driver, { suffix: uniqueSuffix("DISB2") });
      const otherPending = otherDisbSeed.disbursements[0];
      const otherApproved = await inCtx(
        driver,
        { actorId: "approver_actor", actorRoles: ["pf_admin"] },
        (ctx) => approveDisbursement(ctx, { disbursementId: otherPending.id, expectedVersion: otherPending.version }),
      );
      const paidOtherKey = await inCtx(
        driver,
        { actorId: "payer_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: `${payDisbKey}-other` },
        (ctx) =>
          payDisbursement(ctx, {
            disbursementId: otherApproved.id,
            expectedVersion: otherApproved.version,
            paidAt: "2026-01-18T00:00:00.000Z",
            referenceNumber: "REF-1",
          }),
      );
      assert.equal(paidOtherKey.replayed, false);
      assert.equal(paidOtherKey.status, "paid");

      // Concurrent race on payDisbursement same disbursement/version.
      const raceDisbSeed = await seedFundedContract(driver, { suffix: uniqueSuffix("RACED") });
      const racePending = raceDisbSeed.disbursements[0];
      const raceApproved = await inCtx(
        driver,
        { actorId: "approver_actor", actorRoles: ["pf_admin"] },
        (ctx) => approveDisbursement(ctx, { disbursementId: racePending.id, expectedVersion: racePending.version }),
      );
      const racePayResults = await Promise.allSettled([
        inCtx(
          driver,
          { actorId: "payer_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: `race-pay-work-a-${suffix}` },
          (ctx) =>
            payDisbursement(ctx, {
              disbursementId: raceApproved.id,
              expectedVersion: raceApproved.version,
              paidAt: "2026-01-18T00:00:00.000Z",
              referenceNumber: "RACE-A",
            }),
        ),
        inCtx(
          driver,
          { actorId: "payer_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: `race-pay-b-${suffix}` },
          (ctx) =>
            payDisbursement(ctx, {
              disbursementId: raceApproved.id,
              expectedVersion: raceApproved.version,
              paidAt: "2026-01-18T00:00:00.000Z",
              referenceNumber: "RACE-B",
            }),
        ),
      ]);
      assert.equal(racePayResults.filter((entry) => entry.status === "fulfilled").length, 1);
      const rejectedPay = racePayResults.filter((entry) => entry.status === "rejected");
      assert.equal(rejectedPay.length, 1);
      assert.equal(rejectedPay[0].reason.code, "E_PF_CONFLICT");

      // ---- submitPaymentNotice ----
      const noticeSeed = await seedFundedContract(driver, { suffix: uniqueSuffix("NOTICE") });
      const noticeBase = {
        contractId: noticeSeed.contract.id,
        dataClassification: "ach_payment_notice",
        amount: r(50n),
        routingNumber: "021000021",
        accountNumber: "1234567890",
        payerName: "Payer One",
        consentVersion: "1.0",
        consentText: "I authorize ACH payment",
      };
      await assertPfError(
        () =>
          inCtx(driver, { companyId: noticeSeed.companyId, actorId: "staff", actorRoles: ["pf_servicer"] }, (ctx) =>
            submitPaymentNotice(ctx, noticeBase),
          ),
        "E_PF_CLI_ARGS",
        "missing_idempotency_key",
      );
      const noticeKey = `notice-${suffix}`;
      const notice1 = await inCtx(driver, { companyId: noticeSeed.companyId, actorId: "staff", actorRoles: ["pf_servicer"] }, (ctx) =>
        submitPaymentNotice(ctx, { ...noticeBase, idempotencyKey: noticeKey }),
      );
      const notice2 = await inCtx(driver, { companyId: noticeSeed.companyId, actorId: "staff", actorRoles: ["pf_servicer"] }, (ctx) =>
        submitPaymentNotice(ctx, { ...noticeBase, idempotencyKey: noticeKey }),
      );
      assert.equal(notice2.id, notice1.id);
      assert.equal(notice2.replayed, true);
      assert.equal(
        await count(driver, "pf_payment_notices", "WHERE company_id = ? AND idempotency_key = ?", [noticeSeed.companyId, noticeKey]),
        1,
      );
      await assertPfError(
        () =>
          inCtx(driver, { companyId: noticeSeed.companyId, actorId: "staff", actorRoles: ["pf_servicer"] }, (ctx) =>
            submitPaymentNotice(ctx, { ...noticeBase, amount: r(51n), idempotencyKey: noticeKey }),
          ),
        "E_PF_CONFLICT",
        "idempotency_payload_mismatch",
      );
      const noticeOther = await inCtx(driver, { companyId: noticeSeed.companyId, actorId: "staff", actorRoles: ["pf_servicer"] }, (ctx) =>
        submitPaymentNotice(ctx, { ...noticeBase, idempotencyKey: `${noticeKey}-other` }),
      );
      assert.notEqual(noticeOther.id, notice1.id);
    });
  });
}
