// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 4 exact double-entry accounting bridge tests
// (SQLite, Turso and PostgreSQL; runs unconditionally without sure-accounting).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  add,
  cmp,
  eq,
  parseDecimalToRational,
  rational,
  sub,
} from "@shing.wong/sure-premium-finance-rules";
import {
  approveDisbursement,
  assessLateFee,
  buildCancellationJournal,
  buildFundingJournal,
  cancelContract,
  checkDisableBlockers,
  computeFundingChargeSummary,
  computePfControlAccountExpectations,
  computePfJournalPayloadSha256,
  createPfExecutionContext,
  dispatchPfJournal,
  formatPfRational,
  fundContract,
  payDisbursement,
  postPayment,
  recordBorrowerRefund,
  recordUpfrontCollection,
  reversePayment,
  submitPaymentNotice,
  rejectPaymentNotice,
  validateFundingChargeComponents,
  wrapHostTransaction,
} from "../dist/index.js";
import { ENGINES, assertPfError, makeCtx, withEngine } from "./engine-fixture.mjs";
import { r, seedFundedContract, seedPendingContract, uniqueSuffix } from "./seed.mjs";

const ZERO = rational(0n);
const CONTROL_CODES = ["1200", "1210", "1220", "1230", "2100", "2200"];

function parseAmount(text) {
  if (typeof text !== "string") throw new Error("amount must be string");
  const slash = /^(-?\d+)\/(-?\d+)$/.exec(text.trim());
  if (slash) return rational(BigInt(slash[1]), BigInt(slash[2]));
  return parseDecimalToRational(text.trim());
}

function splitTotals(journal) {
  const totals = new Map();
  let debits = ZERO;
  let credits = ZERO;
  for (const split of journal.splits) {
    const amount = parseAmount(split.amount);
    assert.ok(cmp(amount, ZERO) > 0, "zero/negative split must never be emitted");
    const key = `${split.accountCode}:${split.direction}`;
    totals.set(key, add(totals.get(key) ?? ZERO, amount));
    if (split.direction === "debit") debits = add(debits, amount);
    else credits = add(credits, amount);
  }
  assert.ok(eq(debits, credits), `journal must be zero-sum (${formatPfRational(debits)} != ${formatPfRational(credits)})`);
  return totals;
}

function accountTotal(totals, code, direction) {
  return totals.get(`${code}:${direction}`) ?? ZERO;
}

function makeRecorder(mode = "ledger") {
  const journals = [];
  if (mode === "ledger") {
    return {
      journals,
      accountingPorts: {
        ledgerPost: {
          async postJournalInTransaction(hostCtx, input) {
            assert.ok(hostCtx.tx, "host execution context must carry the underlying transaction");
            journals.push(input);
            return {
              transactionId: `tx-${journals.length}`,
              status: "posted",
              payloadSha256: computePfJournalPayloadSha256(input),
              replayed: false,
            };
          },
        },
      },
    };
  }
  const enqueueOutboxJournal = async (hostCtx, input) => {
    assert.ok(hostCtx.tx, "host execution context must carry the underlying transaction");
    journals.push(input);
    return {
      id: `outbox-${journals.length}`,
      status: "pending",
      payloadSha256: computePfJournalPayloadSha256(input),
      replayed: false,
    };
  };
  return { journals, accountingPorts: { enqueueOutboxJournal } };
}

function withPorts(ports, overrides = {}) {
  return {
    ...makeCtx(overrides.tx, overrides),
    ...(ports ? { accountingPorts: ports } : {}),
  };
}

async function inCtxWithPorts(driver, ports, overrides, fn) {
  return driver.withTransaction(async (tx) => {
    const ctx = createPfExecutionContext(tx, {
      companyId: overrides.companyId ?? "co_1",
      bookId: overrides.bookId ?? "default",
      actorId: overrides.actorId ?? "admin_1",
      actorRoles: overrides.actorRoles ?? ["pf_admin"],
      ...(overrides.agencyScopes !== undefined ? { agencyScopes: overrides.agencyScopes } : {}),
      mfaVerifiedAt:
        overrides.mfaVerifiedAt === undefined ? "2026-01-01T00:00:00.000Z" : overrides.mfaVerifiedAt,
      ...(overrides.idempotencyKey !== undefined ? { idempotencyKey: overrides.idempotencyKey } : {}),
      operationId: overrides.operationId ?? "accounting-bridge-test",
      now: overrides.now ?? new Date("2026-01-15T12:00:00.000Z"),
      ...(overrides.vault !== undefined ? { vault: overrides.vault } : {}),
      ...(ports ? { accountingPorts: ports } : {}),
    });
    return fn(ctx, tx);
  });
}

function applyJournalToGl(gl, journal) {
  for (const split of journal.splits) {
    const amount = parseAmount(split.amount);
    const signed = split.direction === "debit" ? amount : sub(ZERO, amount);
    gl[split.accountCode] = add(gl[split.accountCode] ?? ZERO, signed);
  }
}

async function assertControlReconciled(driver, companyId, bookId, gl, contextLabel) {
  const expectations = await computePfControlAccountExpectations(driver, companyId, bookId);
  for (const code of CONTROL_CODES) {
    assert.ok(
      eq(gl[code] ?? ZERO, expectations[code]),
      `${contextLabel}: control ${code} GL ${formatPfRational(gl[code] ?? ZERO)} != PF ${formatPfRational(expectations[code])}`,
    );
  }
  return expectations;
}

const extraComponents = [
  { id: "upfront_fin_fee", label: "Upfront finance fee", amount: r(10n), classification: "finance_charge", fundingMode: "upfront" },
  {
    id: "upfront_ex_tax",
    label: "Upfront excluded tax",
    amount: r(5n),
    classification: "excluded_tax",
    fundingMode: "upfront",
    taxExclusionEligibility: { itemizedAndDisclosed: true, prescribedByLaw: true, payableToPublicOfficial: true },
  },
  { id: "upfront_principal", label: "Upfront principal disbursement", amount: r(7n), classification: "principal_disbursement", fundingMode: "upfront" },
  { id: "financed_fin_fee", label: "Financed finance fee", amount: r(9n), classification: "finance_charge", fundingMode: "financed" },
  {
    id: "financed_ex_tax",
    label: "Financed excluded tax",
    amount: r(4n),
    classification: "excluded_tax",
    fundingMode: "financed",
    taxExclusionEligibility: { itemizedAndDisclosed: true, prescribedByLaw: true, payableToPublicOfficial: true },
  },
  { id: "financed_principal", label: "Financed principal disbursement", amount: r(11n), classification: "principal_disbursement", fundingMode: "financed" },
];

for (const engine of ENGINES) {
  test(`ChargeComponent mapping, FL cap modes, upfront no-double-collection and fail-closed validation (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      for (const mode of ["financed", "upfront"]) {
        const suffix = uniqueSuffix("CHG");
        const seeded = await seedPendingContract(driver, {
          suffix,
          jurisdictionCode: "US-FL",
          grossPremium: r(5000n),
          downPayment: r(0n),
          requestedAnnualRate: r(12n, 100n),
          originationFee: r(20n),
          quoteInput: {
            instrumentClassification: "taxable_written_obligation",
            taxableObligation: r(800000n),
            docStampTaxMode: mode,
            docStampItemizedAndDisclosed: true,
            extraComponents,
          },
        });
        const rawContract = (
          await driver.query("SELECT * FROM pf_contracts WHERE id = ?", [seeded.contract.id])
        )[0];
        const summary = computeFundingChargeSummary(rawContract);
        if (mode === "financed") {
          assert.ok(cmp(summary.financedExcludedTax, rational(2450n)) >= 0);
        } else {
          assert.ok(cmp(summary.upfrontExcludedTax, rational(2450n)) >= 0);
        }
        assert.ok(cmp(summary.upfrontExcludedTax, ZERO) > 0);
        assert.ok(cmp(summary.financedExcludedTax, ZERO) > 0);
        assert.ok(cmp(summary.financedFinanceCharge, ZERO) > 0);
        assert.ok(cmp(summary.upfrontFinanceCharge, ZERO) > 0);
        assert.ok(cmp(summary.financedPrincipal, ZERO) > 0);
        assert.ok(cmp(summary.upfrontPrincipal, ZERO) > 0);
        if (mode === "financed") {
          const stamp = summary.components.find((component) => component.id === "doc_stamp_tax");
          assert.equal(stamp.classification, "excluded_tax");
          assert.equal(stamp.fundingMode, "financed");
          assert.ok(eq(stamp.amount, rational(2450n)));
          assert.ok(cmp(summary.financedExcludedTax, rational(2450n)) >= 0);
        } else {
          const stamp = summary.components.find((component) => component.id === "doc_stamp_tax");
          assert.equal(stamp.classification, "excluded_tax");
          assert.equal(stamp.fundingMode, "upfront");
          assert.ok(eq(stamp.amount, rational(2450n)));
          assert.ok(cmp(summary.upfrontExcludedTax, rational(2450n)) >= 0);
        }

        const recorder = makeRecorder("ledger");
        const funded = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          {
            companyId: seeded.companyId,
            idempotencyKey: `fund-${suffix}`,
            now: new Date("2026-01-15T12:00:00.000Z"),
          },
          (ctx) =>
            fundContract(ctx, {
              contractId: seeded.contract.id,
              expectedVersion: seeded.contract.version,
              fundedAt: "2026-01-15T00:00:00.000Z",
              disbursementMethod: "ach",
              scheduledDisbursementDate: "2026-01-16",
            }),
        );
        assert.equal(recorder.journals.length, 1);
        const journal = recorder.journals[0];
        assert.deepEqual(journal, funded.journal);
        assert.equal(journal.verticalId, "premium-finance");
        assert.equal(journal.companyId, seeded.companyId);
        assert.equal(journal.bookId, "default");
        assert.equal(journal.currency, "USD");
        assert.equal(journal.idempotencyKey, `pf:contract_funded:${funded.eventId}`);
        const totals = splitTotals(journal);
        assert.ok(eq(accountTotal(totals, "1200", "debit"), summary.totalOfPayments));
        assert.ok(eq(accountTotal(totals, "1230", "debit"), summary.totalUpfront));
        assert.ok(
          eq(
            accountTotal(totals, "2100", "credit"),
            add(add(summary.netPremiumFinanced, summary.financedPrincipal), summary.upfrontPrincipal),
          ),
        );
        assert.ok(eq(accountTotal(totals, "1210", "credit"), summary.interestCharge));
        assert.ok(
          eq(
            accountTotal(totals, "4110", "credit"),
            add(summary.financedFinanceCharge, summary.upfrontFinanceCharge),
          ),
        );
        assert.ok(
          eq(
            accountTotal(totals, "2210", "credit"),
            add(summary.financedExcludedTax, summary.upfrontExcludedTax),
          ),
        );
        const serialized = JSON.stringify(journal);
        for (const pii of [
          seeded.borrower.legalName,
          seeded.borrower.tin,
          seeded.borrower.email,
          seeded.borrower.phone,
        ]) {
          if (pii) assert.equal(serialized.includes(String(pii)), false, `journal leaked PII ${pii}`);
        }

        // Upfront no-double-collection guard, replay, and separate DR 1010 / CR 1230.
        const upfrontTotal = summary.totalUpfront;
        assert.ok(cmp(upfrontTotal, ZERO) > 0);
        await assertPfError(
          () =>
            inCtxWithPorts(
              driver,
              recorder.accountingPorts,
              { companyId: seeded.companyId, idempotencyKey: `upfront-over-${suffix}` },
              (ctx) =>
                recordUpfrontCollection(ctx, {
                  contractId: seeded.contract.id,
                  amount: add(upfrontTotal, r(1n)),
                  effectiveDate: "2026-01-16",
                }),
            ),
          "E_PF_CONFLICT",
        );
        const collected = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          { companyId: seeded.companyId, idempotencyKey: `upfront-${suffix}` },
          (ctx) =>
            recordUpfrontCollection(ctx, {
              contractId: seeded.contract.id,
              amount: upfrontTotal,
              effectiveDate: "2026-01-16",
            }),
        );
        assert.equal(collected.replayed, false);
        assert.equal(recorder.journals.length, 2);
        const upfrontJournal = recorder.journals[1];
        assert.equal(upfrontJournal.idempotencyKey, `pf:upfront_collected:${collected.event.id}`);
        const upfrontTotals = splitTotals(upfrontJournal);
        assert.ok(eq(accountTotal(upfrontTotals, "1010", "debit"), upfrontTotal));
        assert.ok(eq(accountTotal(upfrontTotals, "1230", "credit"), upfrontTotal));
        const replay = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          { companyId: seeded.companyId, idempotencyKey: `upfront-${suffix}` },
          (ctx) =>
            recordUpfrontCollection(ctx, {
              contractId: seeded.contract.id,
              amount: upfrontTotal,
              effectiveDate: "2026-01-16",
            }),
        );
        assert.equal(replay.replayed, true);
        assert.equal(recorder.journals.length, 2, "identical idempotencyKey must not emit a second journal");
        await assertPfError(
          () =>
            inCtxWithPorts(
              driver,
              recorder.accountingPorts,
              { companyId: seeded.companyId, idempotencyKey: `upfront-second-${suffix}` },
              (ctx) =>
                recordUpfrontCollection(ctx, {
                  contractId: seeded.contract.id,
                  amount: r(1n),
                  effectiveDate: "2026-01-17",
                }),
            ),
          "E_PF_CONFLICT",
        );
        assert.equal(recorder.journals.length, 2);
        const stateRow = (
          await driver.query(
            "SELECT * FROM pf_contract_accounting_state WHERE company_id = ? AND contract_id = ?",
            [seeded.companyId, seeded.contract.id],
          )
        )[0];
        assert.equal(Number(stateRow.upfront_receivable_num), 0);

        // Extra principal_disbursement components (financed + upfront) must
        // appear in generated disbursements and sum to carrierPayableCredit.
        let disbursementSum = ZERO;
        for (const disbursement of funded.disbursements) {
          disbursementSum = add(disbursementSum, disbursement.amount);
        }
        assert.ok(
          eq(disbursementSum, summary.carrierPayableCredit),
          `sum(pf_carrier_disbursements.amount) ${formatPfRational(disbursementSum)} != carrierPayableCredit ${formatPfRational(summary.carrierPayableCredit)}`,
        );
        for (const disbursement of funded.disbursements) {
          const approved = await inCtxWithPorts(
            driver,
            recorder.accountingPorts,
            {
              companyId: seeded.companyId,
              actorId: "disb_approver",
              actorRoles: ["pf_servicer"],
            },
            (ctx) =>
              approveDisbursement(ctx, {
                disbursementId: disbursement.id,
                expectedVersion: disbursement.version,
              }),
          );
          assert.equal(approved.status, "approved");
        }
        for (const disbursement of funded.disbursements) {
          await inCtxWithPorts(
            driver,
            recorder.accountingPorts,
            {
              companyId: seeded.companyId,
              actorId: "disb_payer",
              actorRoles: ["pf_admin"],
              mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
              idempotencyKey: `pay-disb-${disbursement.id}`,
            },
            (ctx) =>
              payDisbursement(ctx, {
                disbursementId: disbursement.id,
                expectedVersion: disbursement.version + 1,
                paidAt: "2026-01-18T00:00:00.000Z",
                referenceNumber: `REF-${disbursement.id}`,
              }),
          );
        }
        const resolvedExpectations = await computePfControlAccountExpectations(
          driver,
          seeded.companyId,
          "default",
        );
        assert.ok(
          eq(resolvedExpectations["2100"], ZERO),
          `2100 must be zero after paying all generated disbursements (got ${formatPfRational(resolvedExpectations["2100"])})`,
        );
      }

      // Fail-closed unsupported classification ("disbursement") before funding commits.
      const badSuffix = uniqueSuffix("BAD");
      const badSeed = await seedPendingContract(driver, {
        suffix: badSuffix,
        grossPremium: r(1000n),
        requestedAnnualRate: r(12n, 100n),
        originationFee: r(15n),
      });
      const rawRow = (
        await driver.query("SELECT * FROM pf_contracts WHERE id = ?", [badSeed.contract.id])
      )[0];
      const rawSnapshot =
        typeof rawRow.rule_params_snapshot_json === "string"
          ? JSON.parse(rawRow.rule_params_snapshot_json)
          : rawRow.rule_params_snapshot_json;
      assert.ok(Array.isArray(rawSnapshot.quoteResult.components));
      const mutatedDisbursement = {
        ...rawSnapshot,
        quoteResult: {
          ...rawSnapshot.quoteResult,
          components: rawSnapshot.quoteResult.components.map((component, index) =>
            index === 0 ? { ...component, classification: "disbursement" } : component,
          ),
        },
      };
      await driver.execute(
        "UPDATE pf_contracts SET rule_params_snapshot_json = ? WHERE id = ?",
        [JSON.stringify(mutatedDisbursement), badSeed.contract.id],
      );
      const badRecorder = makeRecorder("ledger");
      await assert.rejects(
        () =>
          inCtxWithPorts(
            driver,
            badRecorder.accountingPorts,
            { companyId: badSeed.companyId, idempotencyKey: `bad-fund-${badSuffix}` },
            (ctx) =>
              fundContract(ctx, {
                contractId: badSeed.contract.id,
                expectedVersion: badSeed.contract.version,
                fundedAt: "2026-01-15T00:00:00.000Z",
                disbursementMethod: "ach",
                scheduledDisbursementDate: "2026-01-16",
              }),
          ),
        (error) =>
          error?.code === "E_PF_CLI_ARGS" &&
          error?.httpStatus === 400 &&
          error?.details?.reason === "unsupported_charge_component",
      );
      assert.equal(badRecorder.journals.length, 0);
      const unchanged = (
        await driver.query("SELECT status FROM pf_contracts WHERE id = ?", [badSeed.contract.id])
      )[0];
      assert.equal(String(unchanged.status), "pending_funding");
      assert.equal(
        (
          await driver.query(
            "SELECT COUNT(*) AS n FROM pf_contract_accounting_state WHERE company_id = ? AND contract_id = ?",
            [badSeed.companyId, badSeed.contract.id],
          )
        )[0].n,
        0,
      );

      // Direct builder fail-closed matrix: "disbursement", bad funding mode, negative amount.
      for (const mutate of [
        (component) => ({ ...component, classification: "disbursement" }),
        (component) => ({ ...component, fundingMode: "balloon" }),
        (component) => ({ ...component, amount: { num: "-1", denom: "1" } }),
      ]) {
        const row = {
          ...rawRow,
          rule_params_snapshot_json: JSON.stringify({
            ...rawSnapshot,
            quoteResult: {
              ...rawSnapshot.quoteResult,
              components: [mutate(rawSnapshot.quoteResult.components[0])],
            },
          }),
        };
        assert.throws(
          () => validateFundingChargeComponents(row),
          (error) =>
            error?.code === "E_PF_CLI_ARGS" &&
            error?.httpStatus === 400 &&
            error?.details?.reason === "unsupported_charge_component",
        );
      }
      assert.ok(mutatedDisbursement.quoteResult.components[0].classification === "disbursement");
    });
  });

  test(`Late-fee single recognition and independent payment reversal (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const suffix = uniqueSuffix("LATE");
      const recorder = makeRecorder("ledger");
      const seeded = await seedFundedContract(driver, {
        suffix,
        installmentCount: 3,
        grossPremium: r(600n),
        downPayment: r(0n),
        requestedAnnualRate: r(12n, 100n),
        effectiveDate: "2026-01-01",
      });
      const companyId = seeded.companyId;
      const contractId = seeded.contract.id;
      const late = await inCtxWithPorts(
        driver,
        recorder.accountingPorts,
        {
          companyId,
          actorId: "servicer_actor",
          actorRoles: ["pf_servicer"],
          idempotencyKey: `late-${suffix}`,
        },
        (ctx) =>
          assessLateFee(ctx, {
            contractId,
            installmentNo: 1,
            asOfDate: "2026-03-20",
          }),
      );
      const fee = late.feeAmount;
      assert.ok(cmp(fee, ZERO) > 0);
      assert.equal(recorder.journals.length, 1);
      const lateTotals = splitTotals(recorder.journals[0]);
      assert.ok(eq(accountTotal(lateTotals, "1220", "debit"), fee));
      assert.ok(eq(accountTotal(lateTotals, "4120", "credit"), fee));

      const payAmount = add(late.installment.scheduledTotal, fee);
      const paid = await inCtxWithPorts(
        driver,
        recorder.accountingPorts,
        {
          companyId,
          actorId: "poster_actor",
          actorRoles: ["pf_servicer"],
          idempotencyKey: `pay-${suffix}`,
        },
        (ctx) =>
          postPayment(ctx, {
            contractId,
            amount: payAmount,
            effectiveDate: "2026-03-21",
            targetInstallmentNo: 1,
            paymentMethod: "ach",
          }),
      );
      assert.equal(recorder.journals.length, 2);
      const payJournal = recorder.journals[1];
      const payTotals = splitTotals(payJournal);
      assert.equal(accountTotal(payTotals, "4120", "credit"), ZERO, "payment must never credit late fee income");
      assert.ok(eq(accountTotal(payTotals, "1220", "credit"), fee));
      assert.ok(eq(accountTotal(payTotals, "1010", "debit"), payAmount));
      assert.ok(
        eq(accountTotal(payTotals, "1210", "debit"), paid.allocations[0].interestPaid),
      );
      assert.ok(
        eq(accountTotal(payTotals, "4100", "credit"), paid.allocations[0].interestPaid),
      );

      const reversed = await inCtxWithPorts(
        driver,
        recorder.accountingPorts,
        {
          companyId,
          actorId: "reverser_actor",
          actorRoles: ["pf_admin"],
          idempotencyKey: `reverse-${suffix}`,
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
        },
        (ctx) =>
          reversePayment(ctx, {
            contractId,
            originalEventId: paid.eventId,
            effectiveDate: "2026-03-22",
            reason: "operator correction",
          }),
      );
      assert.equal(recorder.journals.length, 3);
      const reversalJournal = recorder.journals[2];
      assert.equal(reversalJournal.idempotencyKey, `pf:payment_reversed:${reversed.eventId}`);
      const revTotals = splitTotals(reversalJournal);
      assert.equal(accountTotal(revTotals, "4120", "credit"), ZERO);
      assert.equal(accountTotal(revTotals, "4120", "debit"), ZERO);
      assert.ok(eq(accountTotal(revTotals, "1220", "debit"), fee));
      assert.ok(eq(accountTotal(revTotals, "1010", "credit"), payAmount));
      // Total 4120 credits across the sequence equals exactly one assessment.
      let total4120 = ZERO;
      for (const journal of recorder.journals) {
        for (const split of journal.splits) {
          if (split.accountCode === "4120" && split.direction === "credit") {
            total4120 = add(total4120, parseAmount(split.amount));
          }
        }
      }
      assert.ok(eq(total4120, fee));
    });
  });

  test(`Authoritative cancellation, surplus/refund and de minimis control reconciliation (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      // Scenario A: partial payment + reversal + cancellation with persisted state deltas.
      {
        const suffix = uniqueSuffix("CAN");
        const recorder = makeRecorder("ledger");
        const seeded = await seedFundedContract(driver, {
          suffix,
          installmentCount: 3,
          grossPremium: r(600n),
          downPayment: r(0n),
          requestedAnnualRate: r(12n, 100n),
          effectiveDate: "2026-01-01",
        });
        const companyId = seeded.companyId;
        const contractId = seeded.contract.id;
        const gl = {};
        const baseline = await computePfControlAccountExpectations(driver, companyId, "default");
        for (const code of CONTROL_CODES) gl[code] = baseline[code];

        const partial = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          {
            companyId,
            actorId: "poster_actor",
            actorRoles: ["pf_servicer"],
            idempotencyKey: `can-partial-${suffix}`,
          },
          (ctx) =>
            postPayment(ctx, {
              contractId,
              amount: r(50n),
              effectiveDate: "2026-02-01",
              paymentMethod: "ach",
            }),
        );
        applyJournalToGl(gl, recorder.journals.at(-1));
        await assertControlReconciled(driver, companyId, "default", gl, "after partial payment");

        const reversed = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          {
            companyId,
            actorId: "reverser_actor",
            actorRoles: ["pf_admin"],
            idempotencyKey: `can-reverse-${suffix}`,
            mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          },
          (ctx) =>
            reversePayment(ctx, {
              contractId,
              originalEventId: partial.eventId,
              effectiveDate: "2026-02-02",
              reason: "reversal before cancel",
            }),
        );
        applyJournalToGl(gl, recorder.journals.at(-1));
        await assertControlReconciled(driver, companyId, "default", gl, "after reversal");

        const beforeCancel = (
          await driver.query("SELECT version FROM pf_contracts WHERE id = ? AND company_id = ?", [
            contractId,
            companyId,
          ])
        )[0];
        const canceled = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          {
            companyId,
            actorId: "canceller_actor",
            actorRoles: ["pf_admin"],
            idempotencyKey: `can-cancel-${suffix}`,
            mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          },
          (ctx) =>
            cancelContract(ctx, {
              contractId,
              expectedVersion: Number(beforeCancel.version),
              cancellationDate: "2026-02-10",
              cancellationFee: r(25n),
            }),
        );
        const cancelJournal = recorder.journals.at(-1);
        assert.deepEqual(cancelJournal, canceled.journal);
        assert.equal(cancelJournal.idempotencyKey, `pf:cancellation_refund:${canceled.event.id}`);
        splitTotals(cancelJournal);
        applyJournalToGl(gl, cancelJournal);
        const finalExpectations = await assertControlReconciled(
          driver,
          companyId,
          "default",
          gl,
          "after cancellation",
        );
        assert.ok(eq(finalExpectations["1210"], ZERO), "unearned interest must be cleared");
        assert.ok(cmp(canceled.payoff.netPayoffAmount, ZERO) >= 0);
      }

      // Scenario B: prior borrower overpayment credit, surplus payable on 2200, cash refund.
      {
        const suffix = uniqueSuffix("SUR");
        const recorder = makeRecorder("ledger");
        const seeded = await seedFundedContract(driver, {
          suffix,
          installmentCount: 3,
          grossPremium: r(300n),
          downPayment: r(0n),
          requestedAnnualRate: r(12n, 100n),
          effectiveDate: "2026-01-01",
        });
        const companyId = seeded.companyId;
        const contractId = seeded.contract.id;
        const gl = {};
        const baseline = await computePfControlAccountExpectations(driver, companyId, "default");
        for (const code of CONTROL_CODES) gl[code] = baseline[code];
        const overpay = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          {
            companyId,
            actorId: "poster_actor",
            actorRoles: ["pf_servicer"],
            idempotencyKey: `sur-over-${suffix}`,
          },
          (ctx) =>
            postPayment(ctx, {
              contractId,
              amount: add(seeded.contract.totalOfPayments, r(25n)),
              effectiveDate: "2026-02-01",
              paymentMethod: "ach",
            }),
        );
        applyJournalToGl(gl, recorder.journals.at(-1));
        await assertControlReconciled(driver, companyId, "default", gl, "after overpayment");
        assert.equal(cmp(overpay.unappliedCash, r(25n)), 0);
        // Simulate a servicing adjustment returning the fully prepaid contract to active.
        await driver.execute(
          "UPDATE pf_contracts SET status = 'active', version = version + 1 WHERE id = ? AND company_id = ?",
          [contractId, companyId],
        );
        const contractRow = (
          await driver.query("SELECT * FROM pf_contracts WHERE id = ? AND company_id = ?", [
            contractId,
            companyId,
          ])
        )[0];
        const canceled = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          {
            companyId,
            actorId: "canceller_actor",
            actorRoles: ["pf_admin"],
            idempotencyKey: `sur-cancel-${suffix}`,
            mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          },
          (ctx) =>
            cancelContract(ctx, {
              contractId,
              expectedVersion: Number(contractRow.version),
              cancellationDate: "2026-02-10",
              cancellationFee: r(5n),
            }),
        );
        assert.equal(cmp(canceled.payoff.surplusDueBorrower, r(20n)), 0);
        let expectations = await (async () => {
          applyJournalToGl(gl, recorder.journals.at(-1));
          return await assertControlReconciled(driver, companyId, "default", gl, "after surplus cancel");
        })();
        assert.ok(eq(expectations["2200"], r(-20n)));
        const refund = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          {
            companyId,
            actorId: "refunder_actor",
            actorRoles: ["pf_servicer"],
            idempotencyKey: `sur-refund-${suffix}`,
          },
          (ctx) =>
            recordBorrowerRefund(ctx, {
              contractId,
              amount: r(20n),
              effectiveDate: "2026-02-11",
            }),
        );
        assert.equal(refund.replayed, false);
        const refundJournal = recorder.journals.at(-1);
        const refundTotals = splitTotals(refundJournal);
        assert.ok(eq(accountTotal(refundTotals, "2200", "debit"), r(20n)));
        assert.ok(eq(accountTotal(refundTotals, "1010", "credit"), r(20n)));
        applyJournalToGl(gl, refundJournal);
        expectations = await assertControlReconciled(
          driver,
          companyId,
          "default",
          gl,
          "after borrower refund",
        );
        assert.ok(eq(expectations["2200"], ZERO));
        await assertPfError(
          () =>
            inCtxWithPorts(
              driver,
              recorder.accountingPorts,
              { companyId, idempotencyKey: `sur-refund-again-${suffix}` },
              (ctx) =>
                recordBorrowerRefund(ctx, {
                  contractId,
                  amount: r(1n),
                  effectiveDate: "2026-02-12",
                }),
            ),
          "E_PF_CONFLICT",
        );
      }

      // Scenario C: TX de minimis surplus retained to cancellation fee income (4130).
      {
        const suffix = uniqueSuffix("DMI");
        const recorder = makeRecorder("ledger");
        const seeded = await seedFundedContract(driver, {
          suffix,
          jurisdictionCode: "US-TX",
          effectiveYear: 2026,
          installmentCount: 3,
          grossPremium: r(300n),
          downPayment: r(0n),
          requestedAnnualRate: r(12n, 100n),
          effectiveDate: "2026-01-01",
        });
        const companyId = seeded.companyId;
        const contractId = seeded.contract.id;
        const gl = {};
        const baseline = await computePfControlAccountExpectations(driver, companyId, "default");
        for (const code of CONTROL_CODES) gl[code] = baseline[code];
        await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          {
            companyId,
            actorId: "poster_actor",
            actorRoles: ["pf_servicer"],
            idempotencyKey: `dmi-over-${suffix}`,
          },
          (ctx) =>
            postPayment(ctx, {
              contractId,
              amount: add(seeded.contract.totalOfPayments, r(3n)),
              effectiveDate: "2026-02-01",
              paymentMethod: "ach",
            }),
        );
        applyJournalToGl(gl, recorder.journals.at(-1));
        await driver.execute(
          "UPDATE pf_contracts SET status = 'active', version = version + 1 WHERE id = ? AND company_id = ?",
          [contractId, companyId],
        );
        const row = (
          await driver.query("SELECT * FROM pf_contracts WHERE id = ? AND company_id = ?", [
            contractId,
            companyId,
          ])
        )[0];
        const canceled = await inCtxWithPorts(
          driver,
          recorder.accountingPorts,
          {
            companyId,
            actorId: "canceller_actor",
            actorRoles: ["pf_admin"],
            idempotencyKey: `dmi-cancel-${suffix}`,
            mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          },
          (ctx) =>
            cancelContract(ctx, {
              contractId,
              expectedVersion: Number(row.version),
              cancellationDate: "2026-02-10",
              cancellationFee: r(0n),
            }),
        );
        assert.equal(canceled.payoff.surplusDeMinimisApplied, true);
        assert.equal(cmp(canceled.payoff.surplusDueBorrower, ZERO), 0);
        const journal = recorder.journals.at(-1);
        const totals = splitTotals(journal);
        assert.ok(eq(accountTotal(totals, "4130", "credit"), r(3n)));
        applyJournalToGl(gl, journal);
        const expectations = await assertControlReconciled(
          driver,
          companyId,
          "default",
          gl,
          "after de minimis cancellation",
        );
        assert.ok(eq(expectations["2200"], ZERO));
      }
    });
  });
}

test("Dual-path Mode A vs Mode B dispatch emits byte-identical canonical journals + payloadSha256", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const suffix = uniqueSuffix("DUAL");
    const seeded = await seedPendingContract(driver, {
      suffix,
      installmentCount: 3,
      grossPremium: r(500n),
      downPayment: r(0n),
      requestedAnnualRate: r(12n, 100n),
      originationFee: r(15n),
    });
    const modeA = makeRecorder("ledger");
    const fundedA = await inCtxWithPorts(
      driver,
      modeA.accountingPorts,
      { companyId: seeded.companyId, idempotencyKey: `dual-${suffix}` },
      (ctx) =>
        fundContract(ctx, {
          contractId: seeded.contract.id,
          expectedVersion: seeded.contract.version,
          fundedAt: "2026-01-15T00:00:00.000Z",
          disbursementMethod: "ach",
          scheduledDisbursementDate: "2026-01-16",
        }),
    );
    const canonicalA = modeA.journals[0];
    const modeB = makeRecorder("outbox");
    // Dispatch the exact same canonical journal through the Mode B port on the same tx.
    const receiptB = await inCtxWithPorts(
      driver,
      modeB.accountingPorts,
      { companyId: seeded.companyId, idempotencyKey: `dual-${suffix}` },
      (ctx) => dispatchPfJournal(ctx, canonicalA, seeded.contract.id),
    );
    assert.ok(receiptB !== null);
    const canonicalB = modeB.journals[0];
    assert.deepEqual(canonicalB, canonicalA);
    assert.equal(
      computePfJournalPayloadSha256(canonicalA),
      computePfJournalPayloadSha256(canonicalB),
    );
    const link = (
      await driver.query(
        "SELECT payload_sha256, contract_seq FROM pf_accounting_journal_links WHERE company_id = ? AND source_event_id = ?",
        [seeded.companyId, fundedA.eventId],
      )
    )[0];
    assert.equal(String(link.payload_sha256), computePfJournalPayloadSha256(canonicalA));
    assert.equal(Number(link.contract_seq), 1);
  });
});

test("wrapHostTransaction PG placeholder translation and cross-engine rollback", async (t) => {
  const translated = [];
  const raw = {
    engineName: "postgres",
    bindingName: "pg",
    async query(sql, params) {
      translated.push({ kind: "query", sql, params });
      return [{ ok: 1 }];
    },
    async execute(sql, params) {
      translated.push({ kind: "execute", sql, params });
      return { affectedRows: 2 };
    },
  };
  const wrapped = wrapHostTransaction(raw);
  assert.equal(wrapped.engineName, "postgres");
  await wrapped.query("SELECT '?' AS literal, id FROM t WHERE a = ? AND b = ?", [10, 20]);
  assert.equal(translated[0].sql, "SELECT '?' AS literal, id FROM t WHERE a = $1 AND b = $2");
  assert.deepEqual(translated[0].params, [10, 20]);
  const execResult = await wrapped.execute("UPDATE t SET a = ? WHERE b = '?'", [30]);
  assert.equal(execResult.rowCount, 2);
  assert.equal(translated[1].sql, "UPDATE t SET a = $1 WHERE b = '?'");

  for (const engine of ENGINES) {
    await withEngine(engine, t, async (driver) => {
      await driver.execute(
        "INSERT INTO pf_agencies (id, company_id, agency_code, name, state_code, status, version, created_at, updated_at) VALUES ('rollback-1', 'co_rollback', 'R1', 'Rollback', 'LA', 'active', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      );
      await assert.rejects(
        () =>
          driver.withTransaction(async (tx) => {
            const wrappedTx = wrapHostTransaction(tx);
            await wrappedTx.execute("UPDATE pf_agencies SET name = ? WHERE id = ?", ["Changed", "rollback-1"]);
            throw new Error("injected rollback");
          }),
        /injected rollback/,
      );
      const rows = await driver.query("SELECT name FROM pf_agencies WHERE id = 'rollback-1'");
      assert.equal(String(rows[0].name), "Rollback");
    });
  }
});

for (const engine of ENGINES) {
  test(`Control expectations and checkDisableBlockers fail closed until resolved (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const suffix = uniqueSuffix("CTL");
      const seeded = await seedPendingContract(driver, {
        suffix,
        installmentCount: 3,
        grossPremium: r(600n),
        downPayment: r(0n),
        requestedAnnualRate: r(12n, 100n),
        originationFee: r(20n),
      });
      const companyId = seeded.companyId;
      assert.notEqual(await checkDisableBlockers(driver, { companyId }), null, "draft/pending contract blocks");
      const recorder = makeRecorder("ledger");
      const funded = await inCtxWithPorts(
        driver,
        recorder.accountingPorts,
        { companyId, idempotencyKey: `ctl-fund-${suffix}` },
        (ctx) =>
          fundContract(ctx, {
            contractId: seeded.contract.id,
            expectedVersion: seeded.contract.version,
            fundedAt: "2026-01-15T00:00:00.000Z",
            disbursementMethod: "ach",
            scheduledDisbursementDate: "2026-01-16",
          }),
      );
      let expectations = await computePfControlAccountExpectations(driver, companyId, "default");
      assert.ok(cmp(expectations["1200"], ZERO) > 0);
      assert.ok(cmp(expectations["1210"], ZERO) < 0);
      assert.ok(cmp(expectations["1230"], ZERO) > 0);
      assert.ok(cmp(expectations["2100"], ZERO) < 0);

      // Open payment notice blocks disable until rejected/applied.
      const notice = await inCtxWithPorts(
        driver,
        null,
        { companyId, actorId: "notice_actor", actorRoles: ["pf_servicer"], now: new Date("2026-01-16T12:00:00.000Z") },
        (ctx) =>
          submitPaymentNotice(ctx, {
            contractId: seeded.contract.id,
            dataClassification: "ach_payment_notice",
            amount: r(25n),
            routingNumber: "021000021",
            accountNumber: "1234567890",
            payerName: "Demo Payer",
            consentVersion: "1.0",
            consentText: "Test consent for ACH payment notice",
            idempotencyKey: `notice-${suffix}`,
          }),
      );
      assert.notEqual(await checkDisableBlockers(driver, { companyId }), null);

      // Approve + pay generated disbursement resolves 2100 and pending disbursement blocker.
      const disb = funded.disbursements[0];
      await inCtxWithPorts(
        driver,
        recorder.accountingPorts,
        { companyId, actorId: "approver_actor", actorRoles: ["pf_admin"] },
        async (ctx) => {
          const { approveDisbursement } = await import("../dist/index.js");
          return approveDisbursement(ctx, { disbursementId: disb.id, expectedVersion: disb.version });
        },
      );
      assert.match(String(await checkDisableBlockers(driver, { companyId })), /active or pending/i);
      await inCtxWithPorts(
        driver,
        recorder.accountingPorts,
        {
          companyId,
          actorId: "payer_actor",
          actorRoles: ["pf_admin"],
          idempotencyKey: `ctl-pay-disb-${suffix}`,
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
        },
        (ctx) =>
          payDisbursement(ctx, {
            disbursementId: disb.id,
            expectedVersion: disb.version + 1,
            paidAt: "2026-01-18T00:00:00.000Z",
            referenceNumber: "ACH-CTL-1",
          }),
      );
      expectations = await computePfControlAccountExpectations(driver, companyId, "default");
      assert.ok(eq(expectations["2100"], ZERO));

      // Pay off contract so active blocker clears (after refunding any credit).
      await inCtxWithPorts(
        driver,
        recorder.accountingPorts,
        {
          companyId,
          actorId: "poster_actor",
          actorRoles: ["pf_servicer"],
          idempotencyKey: `ctl-payoff-${suffix}`,
        },
        (ctx) =>
          postPayment(ctx, {
            contractId: seeded.contract.id,
            amount: funded.contract.totalOfPayments,
            effectiveDate: "2026-02-01",
            paymentMethod: "ach",
          }),
      );
      assert.match(
        String(await checkDisableBlockers(driver, { companyId })),
        /payment notices/i,
      );
      await inCtxWithPorts(driver, null, { companyId, actorId: "notice_actor", actorRoles: ["pf_servicer"] }, (ctx) =>
        rejectPaymentNotice(ctx, String(notice.id), { reason: "test reject" }),
      );
      assert.equal(await checkDisableBlockers(driver, { companyId }), null);
    });
  });
}
