// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 2 reconciled payment allocation, late fees, reversals, payoffs and disbursements.

import { test } from "node:test";
import assert from "node:assert/strict";
import { add, cmp, eq, rational, sub } from "@shing.wong/sure-premium-finance-rules";
import {
  approveDisbursement,
  assessLateFee,
  calculateServicingPayoff,
  cancelContract,
  checkDisableBlockers,
  createDisbursement,
  getContract,
  listContractInstallments,
  listContractPolicies,
  payDisbursement,
  postPayment,
  reversePayment,
  voidDisbursement,
} from "../dist/index.js";
import { ENGINES, assertPfError, inCtx, withEngine } from "./engine-fixture.mjs";
import { r, seedFundedContract, seedOrganization, uniqueSuffix } from "./seed.mjs";

function sumRational(values) {
  let total = rational(0n);
  for (const value of values) total = add(total, value);
  return total;
}

for (const engine of ENGINES) {
  test(`reconciled servicing lifecycle: partial/out-of-order/late-fee/payoff/reversal/cancel (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const suffix = uniqueSuffix("SRV");
      const seeded = await seedFundedContract(driver, {
        suffix,
        installmentCount: 6,
        grossPremium: r(1000n),
        downPayment: r(0n),
        requestedAnnualRate: r(12n, 100n),
        effectiveDate: "2026-01-01",
      });
      const contract = seeded.contract;
      const companyId = seeded.companyId;

      const initialRows = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractInstallments(ctx, contract.id),
      );
      assert.equal(initialRows.length, 6);
      const inst1 = initialRows[0];
      const inst3 = initialRows[2];

      // Out-of-order partial payment targets installment 3.
      const outOfOrder = await inCtx(
        driver,
        { companyId, actorId: "poster_actor", actorRoles: ["pf_servicer"], idempotencyKey: `ooo-${suffix}` },
        (ctx) =>
          postPayment(ctx, {
            contractId: contract.id,
            amount: r(50n),
            effectiveDate: "2026-02-05",
            targetInstallmentNo: 3,
            paymentMethod: "check",
            reference: "CHECK-1",
          }),
      );
      assert.equal(outOfOrder.allocations.length, 1);
      assert.equal(outOfOrder.allocations[0].installmentNo, 3);
      assert.equal(cmp(outOfOrder.allocations[0].lateFeePaid, rational(0n)), 0);
      assert.equal(cmp(outOfOrder.allocations[0].interestPaid, inst3.scheduledInterest), 0);
      assert.equal(outOfOrder.allocations[0].newStatus, "partial");
      const rowsAfterPartial = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractInstallments(ctx, contract.id),
      );
      assert.equal(rowsAfterPartial[0].status, "scheduled");
      assert.equal(rowsAfterPartial[2].status, "partial");
      assert.equal(
        eq(add(rowsAfterPartial[2].paidPrincipal, rowsAfterPartial[2].paidInterest), r(50n)),
        true,
      );

      // Assess late fee on installment 1 -> status late and contract delinquent.
      const late = await inCtx(
        driver,
        { companyId, actorId: "servicer_actor", actorRoles: ["pf_servicer"], idempotencyKey: `late-${suffix}` },
        (ctx) =>
          assessLateFee(ctx, {
            contractId: contract.id,
            installmentNo: 1,
            asOfDate: "2026-02-20",
          }),
      );
      assert.equal(late.contract.status, "delinquent");
      assert.equal(late.installment.status, "late");
      assert.equal(cmp(late.feeAmount, r(10n)), 0);

      // Pay installment 1 including late fee -> late-fee waterfall first, then cure.
      const payInst1 = await inCtx(
        driver,
        { companyId, actorId: "poster_actor", actorRoles: ["pf_servicer"], idempotencyKey: `pay-inst1-${suffix}` },
        (ctx) =>
          postPayment(ctx, {
            contractId: contract.id,
            amount: add(inst1.scheduledTotal, late.feeAmount),
            effectiveDate: "2026-02-21",
            targetInstallmentNo: 1,
            paymentMethod: "ach",
          }),
      );
      assert.equal(cmp(payInst1.allocations[0].lateFeePaid, late.feeAmount), 0);
      assert.equal(cmp(payInst1.allocations[0].interestPaid, inst1.scheduledInterest), 0);
      assert.equal(cmp(payInst1.allocations[0].principalPaid, inst1.scheduledPrincipal), 0);
      assert.equal(payInst1.allocations[0].newStatus, "paid");
      assert.equal(payInst1.contract.status, "active");

      // Overpayment creates explicit unapplied cash and paid-off contract.
      const overSeed = await seedFundedContract(driver, {
        suffix: uniqueSuffix("OVER"),
        installmentCount: 3,
        grossPremium: r(300n),
        downPayment: r(0n),
        requestedAnnualRate: r(12n, 100n),
        effectiveDate: "2026-01-01",
      });
      const overContract = overSeed.contract;
      const overPay = await inCtx(
        driver,
        { companyId, actorId: "poster_actor", actorRoles: ["pf_servicer"], idempotencyKey: `over-${suffix}` },
        (ctx) =>
          postPayment(ctx, {
            contractId: overContract.id,
            amount: add(overContract.totalOfPayments, r(25n)),
            effectiveDate: "2026-02-10",
            paymentMethod: "ach",
          }),
      );
      assert.equal(cmp(overPay.unappliedCash, r(25n)), 0);
      assert.equal(overPay.contract.status, "paid_off");
      assert.equal(cmp(overPay.contract.principalBalance, rational(0n)), 0);
      assert.equal(cmp(overPay.contract.unearnedInterest, rational(0n)), 0);
      const overRows = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractInstallments(ctx, overContract.id),
      );
      assert.ok(overRows.every((row) => row.status === "paid" && cmp(row.remainingPrincipal ?? rational(0n), rational(0n)) >= 0));
      const overPayoff = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => calculateServicingPayoff(ctx, { contractId: overContract.id, payoffDate: "2026-02-10" }),
      );
      assert.equal(cmp(overPayoff.unpaidPrincipal, rational(0n)), 0);
      assert.equal(cmp(overPayoff.unappliedCashCredits, r(25n)), 0);
      assert.equal(cmp(overPayoff.rawSurplus, r(25n)), 0);
      assert.equal(cmp(overPayoff.surplusDueBorrower, r(25n)), 0);

      // Reverse the overpayment -> restores installment state and contract balances/status.
      const reversal = await inCtx(
        driver,
        {
          companyId,
          actorId: "reverser_actor",
          actorRoles: ["pf_admin"],
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          idempotencyKey: `reverse-over-${suffix}`,
        },
        (ctx) =>
          reversePayment(ctx, {
            contractId: overContract.id,
            originalEventId: overPay.eventId,
            effectiveDate: "2026-02-11",
            reason: "operator correction",
          }),
      );
      assert.equal(reversal.contract.status, "active");
      assert.equal(cmp(reversal.contract.principalBalance, overContract.principalBalance), 0);
      const reversedRows = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractInstallments(ctx, overContract.id),
      );
      assert.ok(reversedRows.every((row) => row.status === "scheduled"));
      assert.ok(reversedRows.every((row) => cmp(row.paidPrincipal, rational(0n)) === 0 && cmp(row.paidInterest, rational(0n)) === 0));
      await assertPfError(
        () =>
          inCtx(
            driver,
            {
              companyId,
              actorId: "reverser_actor",
              actorRoles: ["pf_admin"],
              mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
              idempotencyKey: `reverse-over-2-${suffix}`,
            },
            (ctx) =>
              reversePayment(ctx, {
                contractId: overContract.id,
                originalEventId: overPay.eventId,
                effectiveDate: "2026-02-12",
                reason: "double reverse",
              }),
          ),
        "E_PF_INVALID_STATE",
      );

      // Partial payment after reversal + reconciled payoff quote.
      const postReversePartial = await inCtx(
        driver,
        { companyId, actorId: "poster_actor", actorRoles: ["pf_servicer"], idempotencyKey: `after-rev-${suffix}` },
        (ctx) =>
          postPayment(ctx, {
            contractId: overContract.id,
            amount: r(20n),
            effectiveDate: "2026-02-13",
            paymentMethod: "ach",
          }),
      );
      const latestRows = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractInstallments(ctx, overContract.id),
      );
      const expectedUnpaidPrincipal = sumRational(
        latestRows.map((row) => sub(row.scheduledPrincipal, row.paidPrincipal)),
      );
      const expectedUnpaidInterest = sumRational(
        latestRows.map((row) => sub(row.scheduledInterest, row.paidInterest)),
      );
      const payoff = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) =>
          calculateServicingPayoff(ctx, {
            contractId: overContract.id,
            payoffDate: "2026-02-15",
            cancellationFee: r(5n),
          }),
      );
      assert.equal(eq(payoff.unpaidPrincipal, expectedUnpaidPrincipal), true);
      assert.equal(eq(payoff.unpaidScheduledInterest, expectedUnpaidInterest), true);
      assert.ok(cmp(payoff.unearnedInterestRefund, rational(0n)) >= 0);
      assert.ok(cmp(payoff.unearnedInterestRefund, payoff.unpaidScheduledInterest) <= 0);
      assert.equal(cmp(payoff.unappliedCashCredits, rational(0n)), 0);
      assert.equal(cmp(payoff.cancellationFee, r(5n)), 0);
      const expectedNet = sub(
        add(
          sub(
            add(payoff.unpaidPrincipal, payoff.unpaidScheduledInterest),
            payoff.unearnedInterestRefund,
          ),
          add(payoff.unpaidLateFees, payoff.cancellationFee),
        ),
        payoff.unappliedCashCredits,
      );
      if (cmp(expectedNet, rational(0n)) >= 0) {
        assert.equal(eq(payoff.netPayoffAmount, expectedNet), true);
        assert.equal(cmp(payoff.rawSurplus, rational(0n)), 0);
      }
      assert.equal(postReversePartial.contract.id, overContract.id);

      // Disbursement lifecycle on overSeed: approve -> pay; then create another -> void; paid void rejected.
      const overDisb = (await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => import("../dist/index.js").then((m) => m.listDisbursements(ctx, { contractId: overContract.id })),
      ))[0];
      const approved = await inCtx(
        driver,
        { companyId, actorId: "approver_actor", actorRoles: ["pf_admin"] },
        (ctx) => approveDisbursement(ctx, { disbursementId: overDisb.id, expectedVersion: overDisb.version }),
      );
      const paid = await inCtx(
        driver,
        {
          companyId,
          actorId: "payer_actor",
          actorRoles: ["pf_admin"],
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          idempotencyKey: `disb-pay-${suffix}`,
        },
        (ctx) =>
          payDisbursement(ctx, {
            disbursementId: approved.id,
            expectedVersion: approved.version,
            paidAt: "2026-02-16T00:00:00.000Z",
            referenceNumber: "ACH-1",
          }),
      );
      assert.equal(paid.status, "paid");
      await assertPfError(
        () =>
          inCtx(
            driver,
            { companyId, actorId: "payer_actor", actorRoles: ["pf_admin"] },
            (ctx) => voidDisbursement(ctx, { disbursementId: paid.id }),
          ),
        "E_PF_INVALID_STATE",
      );
      const secondDisbursement = await inCtx(
        driver,
        { companyId, actorId: "creator_actor", actorRoles: ["pf_admin"] },
        (ctx) =>
          createDisbursement(ctx, {
            contractId: overContract.id,
            carrierId: overSeed.carrier.id,
            amount: r(5n),
            scheduledDate: "2026-02-17",
            disbursementMethod: "check",
            idempotencyKey: `manual-disb-${suffix}`,
          }),
      );
      const voided = await inCtx(
        driver,
        { companyId, actorId: "creator_actor", actorRoles: ["pf_admin"] },
        (ctx) => voidDisbursement(ctx, { disbursementId: secondDisbursement.id }),
      );
      assert.equal(voided.status, "voided");

      // Cancel contract 1 (active) and verify cancellation state + event.
      const latestContract1 = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => getContract(ctx, contract.id),
      );
      const cancelled = await inCtx(
        driver,
        {
          companyId,
          actorId: "canceller_actor",
          actorRoles: ["pf_admin"],
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
        },
        (ctx) =>
          cancelContract(ctx, {
            contractId: contract.id,
            expectedVersion: latestContract1.version,
            cancellationDate: "2026-02-25",
            cancellationFee: r(25n),
          }),
      );
      assert.equal(cancelled.contract.status, "cancelled");
      const contractPolicies = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractPolicies(ctx, contract.id),
      );
      assert.ok(contractPolicies.every((policy) => policy.status === "cancelled"));
      const finalRows = await inCtx(
        driver,
        { companyId, actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => listContractInstallments(ctx, contract.id),
      );
      assert.ok(finalRows.filter((row) => row.status !== "paid").every((row) => row.status === "cancelled"));
    });
  });

  test(`checkDisableBlockers blocks active/pending and clears after payoff and void (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const companyId = "co_blockers";
      const org = await seedOrganization(driver, { suffix: uniqueSuffix("BLK"), companyId });
      const seeded = await seedFundedContract(driver, {
        org,
        companyId,
        suffix: uniqueSuffix("BLKC"),
        installmentCount: 3,
        grossPremium: r(300n),
        downPayment: r(0n),
        requestedAnnualRate: r(12n, 100n),
      });
      assert.ok((await checkDisableBlockers(driver, { companyId })) !== null);
      const contract = seeded.contract;
      const disbursement = seeded.disbursements[0];
      await inCtx(
        driver,
        { companyId, actorId: "creator_actor", actorRoles: ["pf_admin"] },
        (ctx) => voidDisbursement(ctx, { disbursementId: disbursement.id }),
      );
      // Still blocked by active contract.
      assert.ok((await checkDisableBlockers(driver, { companyId })) !== null);
      await inCtx(
        driver,
        { companyId, actorId: "poster_actor", actorRoles: ["pf_servicer"], idempotencyKey: `blockers-pay-${uniqueSuffix()}` },
        (ctx) =>
          postPayment(ctx, {
            contractId: contract.id,
            amount: add(contract.totalOfPayments, r(1n)),
            effectiveDate: "2026-02-10",
            paymentMethod: "ach",
          }),
      );
      assert.equal(await checkDisableBlockers(driver, { companyId }), null);
    });
  });
}
