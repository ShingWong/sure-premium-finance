// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 1 Level 2 independent golden vectors and Reg Z ledger checks.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as pf from "../dist/index.js";
import { exactPvBrackets } from "./reference.mjs";

const r = pf.rational;
const ZERO = r(0n);

function dec(value, digits = 2) {
  return pf.formatRationalDecimal(value, digits);
}

function eqRat(actual, expected, message = "") {
  assert.equal(pf.eq(actual, expected), true, `${message} ${pf.serializeCanonicalJson(actual)} != ${pf.serializeCanonicalJson(expected)}`);
}

function assertExactAprBracket(regZAmountFinanced, payments, periodicRate) {
  const bracket = exactPvBrackets(regZAmountFinanced, payments, periodicRate);
  assert.ok(bracket.lowSign >= 0, "PV at i_hat - 1e-12 must be >= amount financed");
  assert.ok(bracket.highSign <= 0, "PV at i_hat + 1e-12 must be <= amount financed");
}

function sumRational(values) {
  let total = ZERO;
  for (const value of values) total = pf.add(total, value);
  return total;
}

function assertQuoteInvariants(quote, message = "") {
  const principalSum = sumRational(quote.installmentSchedule.map((row) => row.scheduledPrincipal));
  const interestSum = sumRational(quote.installmentSchedule.map((row) => row.scheduledInterest));
  const totalSum = sumRational(quote.installmentSchedule.map((row) => row.scheduledTotal));
  eqRat(principalSum, quote.contractPrincipal, `${message} principal sum`);
  eqRat(interestSum, quote.interestCharge, `${message} interest sum`);
  eqRat(totalSum, quote.totalScheduledPayments, `${message} total sum`);
  assert.equal(
    pf.eq(pf.add(quote.regZAmountFinanced, quote.totalFinanceCharge), quote.totalScheduledPayments),
    true,
    `${message} Reg Z identity`,
  );
  const finalRow = quote.installmentSchedule[quote.installmentSchedule.length - 1];
  eqRat(finalRow.remainingPrincipal, ZERO, `${message} final remaining`);
  for (const row of quote.installmentSchedule) {
    assert.ok(pf.cmp(row.scheduledPrincipal, ZERO) >= 0, `${message} non-negative principal`);
    assert.ok(pf.cmp(row.scheduledInterest, ZERO) >= 0, `${message} non-negative interest`);
    assert.ok(pf.cmp(row.scheduledTotal, ZERO) > 0, `${message} positive total`);
  }
  eqRat(quote.cashFlowLedger.regZReconciliationDelta, ZERO, `${message} ledger delta`);
  assert.equal(quote.aprCertification.certified, true, `${message} certified APR`);
  assert.ok(quote.aprCertification.diagnostics.maxNormalizedBits <= 512, `${message} normalized bits`);
  assert.ok(quote.aprCertification.diagnostics.maxPreRescaleBits <= 1024, `${message} pre-rescale bits`);
}

const REFERENCE_PAYMENTS = [
  ...Array.from({ length: 9 }, (_, index) => ({
    periodIndex: r(BigInt(index + 1)),
    amount: r(10558n, 100n),
  })),
  { periodIndex: r(10n), amount: r(10560n, 100n) },
];

const genericConfig = {
  approvedConfigAcknowledged: true,
  calculationMethod: "actuarial",
  maxAnnualRate: r(25n, 100n),
  originationFeeCap: r(100n),
  delinquencyGraceDays: 5,
  delinquencyPercentRate: r(5n, 100n),
  delinquencyMinFlat: r(10n),
  delinquencyPersonalMaxFlat: r(50n),
  delinquencyCommercialMaxFlat: null,
  cancellationFeeCap: r(100n),
  nsfFeeCap: r(50n),
  intentToCancelDays: 10,
  refundMethod: "actuarial",
  refundDeMinimis: r(1n),
};

test("reference 10-installment schedule and 12-decimal APR values with exact PV bracketing", () => {
  const quote = pf.calculateQuote({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "commercial",
    grossPremium: r(1000n),
    downPayment: r(0n),
    installmentCount: 10,
    requestedAnnualRate: r(12n, 100n),
    executionMode: "production",
  });
  const expected = [
    ["10.00", "95.58", "105.58", "904.42"],
    ["9.04", "96.54", "105.58", "807.88"],
    ["8.08", "97.50", "105.58", "710.38"],
    ["7.10", "98.48", "105.58", "611.90"],
    ["6.12", "99.46", "105.58", "512.44"],
    ["5.12", "100.46", "105.58", "411.98"],
    ["4.12", "101.46", "105.58", "310.52"],
    ["3.11", "102.47", "105.58", "208.05"],
    ["2.08", "103.50", "105.58", "104.55"],
    ["1.05", "104.55", "105.60", "0.00"],
  ];
  assert.equal(quote.installmentSchedule.length, 10);
  expected.forEach((row, index) => {
    const actual = quote.installmentSchedule[index];
    assert.equal(dec(actual.scheduledInterest), row[0]);
    assert.equal(dec(actual.scheduledPrincipal), row[1]);
    assert.equal(dec(actual.scheduledTotal), row[2]);
    assert.equal(dec(actual.remainingPrincipal), row[3]);
  });
  eqRat(quote.interestCharge, r(5582n, 100n));
  eqRat(quote.totalScheduledPayments, r(105582n, 100n));
  assert.equal(dec(quote.effectivePeriodicRate, 12), "0.009999708836");
  assert.equal(dec(quote.disclosedApr, 12), "0.119996506032");
  assertExactAprBracket(quote.regZAmountFinanced, REFERENCE_PAYMENTS, quote.effectivePeriodicRate);
  assertQuoteInvariants(quote, "reference schedule");

  const withFee = pf.calculateDisclosedApr({
    regZAmountFinanced: r(980n),
    payments: REFERENCE_PAYMENTS,
    periodsPerYear: 12,
  });
  assert.equal(dec(withFee.effectivePeriodicRate, 12), "0.013783619165");
  assert.equal(dec(withFee.disclosedApr, 12), "0.165403429980");
  assert.equal(withFee.certified, true);
  assertExactAprBracket(r(980n), REFERENCE_PAYMENTS, withFee.effectivePeriodicRate);
});

test("all five packs across 2026 and 2027 with itemized Reg Z ledger reconciliation", () => {
  const packInputs = {
    "US-LA": {
      borrowerType: "commercial",
      grossPremium: r(1000n),
      downPayment: r(0n),
      originationFee: r(10n),
    },
    "US-MS": {
      borrowerType: "commercial",
      grossPremium: r(1000n),
      downPayment: r(0n),
    },
    "US-TX": {
      borrowerType: "commercial",
      grossPremium: r(1000n),
      downPayment: r(0n),
      originationFee: r(10n),
    },
    "US-FL": {
      borrowerType: "personal",
      grossPremium: r(1000n),
      downPayment: r(0n),
      originationFee: r(10n),
      instrumentClassification: "taxable_written_obligation",
      taxableObligation: r(1000n),
      docStampTaxMode: "upfront",
    },
    "US-GENERIC": {
      borrowerType: "commercial",
      grossPremium: r(1000n),
      downPayment: r(0n),
      originationFee: r(10n),
      genericConfig,
      executionMode: "controlled_preview",
      allowProvisionalRules: true,
    },
  };
  for (const [jurisdictionCode, base] of Object.entries(packInputs)) {
    for (const year of [2026, 2027]) {
      const quote = pf.calculateQuote({
        jurisdictionCode,
        effectiveYear: year,
        effectiveDate: `${year}-02-01`,
        installmentCount: 6,
        requestedAnnualRate: r(12n, 100n),
        executionMode: "production",
        ...base,
      });
      assert.equal(quote.effectiveYear, year);
      assert.ok(quote.ruleVersion.includes(String(year)) || jurisdictionCode === "US-TX");
      assert.ok(quote.statutoryMetadata.sourceUrls.length > 0);
      assert.ok(quote.statutoryMetadata.verifiedAsOf.match(/^\d{4}-\d{2}-\d{2}$/));
      assert.ok(quote.ruleParamsSnapshotJson.startsWith("{"));
      assert.ok(quote.components.length >= (jurisdictionCode === "US-MS" ? 0 : 1));
      assertQuoteInvariants(quote, `${jurisdictionCode} ${year}`);
      const payments = quote.installmentSchedule.map((row, index) => ({
        periodIndex: r(BigInt(index + 1)),
        amount: row.scheduledTotal,
      }));
      assertExactAprBracket(quote.regZAmountFinanced, payments, quote.effectivePeriodicRate);
    }
  }
});

test("Florida four upfront/financed fee and tax combinations reconcile exactly", () => {
  const combos = [
    ["upfront", "upfront", "1000.00", "980.00", "1100.00", "23.50", "1000.00"],
    ["upfront", "financed", "1003.50", "983.50", "1103.50", "20.00", "1003.50"],
    ["financed", "upfront", "1020.00", "1000.00", "1120.00", "3.50", "1000.00"],
    ["financed", "financed", "1023.50", "1003.50", "1123.50", "0.00", "1003.50"],
  ];
  for (const [feeMode, taxMode, contract, amountFinanced, totalScheduled, dueAtSigning, ledgerDisbursed] of combos) {
    const quote = pf.calculateQuote({
      jurisdictionCode: "US-FL",
      effectiveYear: 2026,
      effectiveDate: "2026-01-01",
      borrowerType: "personal",
      grossPremium: r(1000n),
      downPayment: r(0n),
      installmentCount: 10,
      requestedAnnualRate: r(12n, 100n),
      originationFee: r(20n),
      originationFeeMode: feeMode,
      instrumentClassification: "taxable_written_obligation",
      taxableObligation: r(1000n),
      docStampTaxMode: taxMode,
      executionMode: "production",
    });
    assert.equal(dec(quote.contractPrincipal), contract, `${feeMode}/${taxMode} contract`);
    assert.equal(dec(quote.prepaidFinanceCharges), "20.00");
    assert.equal(dec(quote.regZAmountFinanced), amountFinanced);
    assert.equal(dec(quote.totalFinanceCharge), "120.00");
    assert.equal(dec(quote.totalScheduledPayments), totalScheduled);
    assert.equal(dec(quote.dueAtSigning), dueAtSigning);
    assert.equal(dec(quote.cashFlowLedger.totalDisbursed), ledgerDisbursed);
    assert.equal(dec(quote.cashFlowLedger.totalUpfrontBorrowerCash), dueAtSigning);
    assert.equal(dec(quote.interestCharge), "100.00");
    assert.equal(dec(quote.statutoryInterestBase), "1000.00");
    const fee = quote.components.find((component) => component.id === "origination_fee");
    const tax = quote.components.find((component) => component.id === "doc_stamp_tax");
    assert.equal(fee.classification, "finance_charge");
    assert.equal(fee.fundingMode, feeMode);
    assert.equal(tax.classification, "excluded_tax");
    assert.equal(tax.fundingMode, taxMode);
    assert.equal(dec(tax.amount), "3.50");
    assertQuoteInvariants(quote, `FL ${feeMode}/${taxMode}`);
  }
});

test("zero-interest with prepaid fee produces a certified positive APR", () => {
  const quote = pf.calculateQuote({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "commercial",
    grossPremium: r(1000n),
    downPayment: r(0n),
    installmentCount: 10,
    requestedAnnualRate: r(0n),
    originationFee: r(20n),
    originationFeeMode: "upfront",
    executionMode: "production",
  });
  eqRat(quote.interestCharge, ZERO);
  eqRat(quote.regZAmountFinanced, r(980n));
  assert.ok(pf.cmp(quote.disclosedApr, ZERO) > 0);
  assert.equal(quote.aprCertification.certified, true);
  const payments = quote.installmentSchedule.map((row, index) => ({
    periodIndex: r(BigInt(index + 1)),
    amount: row.scheduledTotal,
  }));
  assertExactAprBracket(quote.regZAmountFinanced, payments, quote.effectivePeriodicRate);
});

test("odd first-period schedules (t_1 = 3/2 and t_1 = 1/2) certify APR", () => {
  const cases = [
    { firstDueDate: "2026-03-15", expectedT1: r(3n, 2n) },
    { firstDueDate: "2026-02-15", expectedT1: r(1n, 2n) },
  ];
  for (const entry of cases) {
    const quote = pf.calculateQuote({
      jurisdictionCode: "US-LA",
      effectiveYear: 2026,
      effectiveDate: "2026-01-31",
      firstDueDate: entry.firstDueDate,
      borrowerType: "commercial",
      grossPremium: r(1000n),
      downPayment: r(0n),
      installmentCount: 3,
      requestedAnnualRate: r(12n, 100n),
      executionMode: "production",
    });
    const dueDates = quote.installmentSchedule.map((row) => row.dueDate);
    const unitPeriods = pf.computeUnitPeriods({
      effectiveDate: "2026-01-31",
      dueDates,
      periodsPerYear: 12,
    });
    eqRat(unitPeriods[0], entry.expectedT1);
    const payments = quote.installmentSchedule.map((row, index) => ({
      periodIndex: unitPeriods[index],
      amount: row.scheduledTotal,
    }));
    assertExactAprBracket(quote.regZAmountFinanced, payments, quote.effectivePeriodicRate);
    assertQuoteInvariants(quote, `odd ${entry.firstDueDate}`);
  }
});

test("sequential fully-paid Stage 1 payoff quotes reconcile against schedule slices", () => {
  const quote = pf.calculateQuote({
    jurisdictionCode: "US-TX",
    effectiveYear: 2026,
    effectiveDate: "2026-07-01",
    borrowerType: "personal",
    grossPremium: r(1000n),
    downPayment: r(0n),
    installmentCount: 6,
    requestedAnnualRate: r(12n, 100n),
    executionMode: "production",
  });
  const ruleSet = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-TX",
    effectiveYear: 2026,
    effectiveDate: "2026-07-01",
  });
  const schedule = quote.installmentSchedule;
  for (const paid of [0, 2, 4, 6]) {
    const nextRow = schedule[paid];
    const payoffDate = nextRow ? nextRow.periodStart : schedule[schedule.length - 1].dueDate;
    if (payoffDate < "2026-07-01") continue;
    const payoff = pf.calculatePayoffQuote(ruleSet, {
      schedule,
      effectiveDate: "2026-07-01",
      payoffDate,
      paidInstallmentCount: paid,
      refundableFinanceCharge: quote.interestCharge,
    });
    const remaining = schedule.slice(paid);
    eqRat(
      payoff.unpaidPrincipal,
      sumRational(remaining.map((row) => row.scheduledPrincipal)),
      `paid ${paid} unpaid principal`,
    );
    eqRat(
      payoff.remainingScheduledTotal,
      sumRational(remaining.map((row) => row.scheduledTotal)),
      `paid ${paid} remaining total`,
    );
    const expectedBalance = pf.cmp(
      pf.sub(payoff.remainingScheduledTotal, payoff.refund.netRefund),
      ZERO,
    );
    if (expectedBalance >= 0) {
      eqRat(
        payoff.netPayoffAmount,
        pf.sub(payoff.remainingScheduledTotal, payoff.refund.netRefund),
        `paid ${paid} net payoff`,
      );
      eqRat(payoff.rawSurplus, ZERO);
    } else {
      eqRat(payoff.netPayoffAmount, ZERO);
      assert.equal(
        pf.eq(
          payoff.rawSurplus,
          pf.sub(payoff.refund.netRefund, payoff.remainingScheduledTotal),
        ),
        true,
      );
    }
  }
});
