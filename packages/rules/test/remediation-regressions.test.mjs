// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — regression coverage for Stage 1 remediation findings REV-S1-001..004.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as pf from "../dist/index.js";

const r = pf.rational;
const ZERO = r(0n);

function assertPfError(fn, code, reason) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected ${code} error`);
  assert.equal(caught.code, code);
  if (reason !== undefined) assert.equal(caught.details?.reason, reason);
}

function eqRat(actual, expected, message = "") {
  assert.equal(
    pf.eq(actual, expected),
    true,
    `${message} ${pf.serializeCanonicalJson(actual)} != ${pf.serializeCanonicalJson(expected)}`,
  );
}

function sumRationals(values) {
  let total = ZERO;
  for (const value of values) total = pf.add(total, value);
  return total;
}

test("REV-S1-001: financed fees are excluded from disbursements and zero down payment is omitted", () => {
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
    originationFeeMode: "financed",
    instrumentClassification: "taxable_written_obligation",
    taxableObligation: r(1000n),
    docStampTaxMode: "financed",
    executionMode: "production",
  });
  const ledger = quote.cashFlowLedger;
  assert.deepEqual(
    ledger.disbursements.map((item) => item.id),
    ["net_premium_financed", "doc_stamp_tax"],
  );
  assert.equal(ledger.disbursements[0].label, "Net Premium Financed");
  eqRat(ledger.disbursements[0].amount, r(1000n));
  eqRat(ledger.disbursements[1].amount, r(35n, 10n));
  assert.equal(pf.formatRationalDecimal(ledger.totalDisbursed, 2), "1003.50");
  eqRat(ledger.totalDisbursed, sumRationals(ledger.disbursements.map((item) => item.amount)));
  assert.equal(pf.formatRationalDecimal(quote.contractPrincipal, 2), "1023.50");
  assert.deepEqual(ledger.upfrontBorrowerCash, []);
  eqRat(ledger.totalUpfrontBorrowerCash, ZERO);

  const feeOnly = pf.calculateQuote({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "commercial",
    grossPremium: r(1000n),
    downPayment: r(0n),
    installmentCount: 6,
    requestedAnnualRate: r(12n, 100n),
    originationFee: r(20n),
    originationFeeMode: "financed",
    executionMode: "production",
  });
  assert.deepEqual(
    feeOnly.cashFlowLedger.disbursements.map((item) => item.id),
    ["net_premium_financed"],
  );
  eqRat(feeOnly.cashFlowLedger.totalDisbursed, r(1000n));
  assert.equal(pf.formatRationalDecimal(feeOnly.contractPrincipal, 2), "1020.00");
  assert.deepEqual(feeOnly.cashFlowLedger.upfrontBorrowerCash, []);

  const upfront = pf.calculateQuote({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "commercial",
    grossPremium: r(1000n),
    downPayment: r(0n),
    installmentCount: 6,
    requestedAnnualRate: r(12n, 100n),
    originationFee: r(20n),
    originationFeeMode: "upfront",
    executionMode: "production",
  });
  assert.deepEqual(
    upfront.cashFlowLedger.upfrontBorrowerCash.map((item) => item.id),
    ["origination_fee"],
  );

  const withDown = pf.calculateQuote({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "commercial",
    grossPremium: r(1000n),
    downPayment: r(100n),
    installmentCount: 6,
    requestedAnnualRate: r(12n, 100n),
    originationFee: r(10n),
    originationFeeMode: "upfront",
    executionMode: "production",
  });
  assert.deepEqual(
    withDown.cashFlowLedger.upfrontBorrowerCash.map((item) => item.id),
    ["down_payment", "origination_fee"],
  );
  assert.equal(withDown.cashFlowLedger.upfrontBorrowerCash[0].label, "Down Payment");
  eqRat(withDown.cashFlowLedger.upfrontBorrowerCash[0].amount, r(100n));
  eqRat(
    withDown.cashFlowLedger.totalUpfrontBorrowerCash,
    sumRationals(withDown.cashFlowLedger.upfrontBorrowerCash.map((item) => item.amount)),
  );
  eqRat(withDown.cashFlowLedger.totalDisbursed, r(900n));
});

test("REV-S1-002: commercialRateOverrideApplied survives cloning and drives rejection", () => {
  const base = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
  });
  assert.equal(base.rateCap.commercialRateOverrideApplied, false);
  assert.equal(base.metadata.sourceRevision, "sure-premium-finance-stage1-rev1.2.6");

  const overridden = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    companyOverrides: { commercialMaxAnnualRate: r(10n, 100n) },
  });
  assert.equal(overridden.rateCap.commercialRateOverrideApplied, true);
  eqRat(overridden.rateCap.commercialDefaultCap, r(10n, 100n));
  const cloned = { ...overridden, rateCap: { ...overridden.rateCap } };
  const schedule = pf.calculateInstallmentSchedule(cloned, {
    contractPrincipal: r(1000n),
    statutoryInterestBase: r(1000n),
    installmentCount: 3,
    requestedAnnualRate: r(8n, 100n),
    effectiveDate: "2026-01-01",
    firstDueDate: "2026-02-01",
    borrowerType: "commercial",
  });
  eqRat(schedule.applicableRateCap, r(10n, 100n));
  assertPfError(
    () =>
      pf.calculateInstallmentSchedule(cloned, {
        contractPrincipal: r(1000n),
        statutoryInterestBase: r(1000n),
        installmentCount: 3,
        requestedAnnualRate: r(8n, 100n),
        effectiveDate: "2026-01-01",
        firstDueDate: "2026-02-01",
        borrowerType: "personal",
      }),
    "E_PF_CLI_ARGS",
    "inapplicable_commercial_rate_override",
  );

  const msOverridden = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-MS",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    companyOverrides: { commercialMaxAnnualRate: r(10n, 100n) },
  });
  const msCloned = { ...msOverridden, rateCap: { ...msOverridden.rateCap } };
  assertPfError(
    () =>
      pf.calculateInstallmentSchedule(msCloned, {
        contractPrincipal: r(10000n),
        statutoryInterestBase: r(10000n),
        installmentCount: 3,
        requestedAnnualRate: r(8n, 100n),
        effectiveDate: "2026-01-01",
        firstDueDate: "2026-02-01",
        borrowerType: "commercial",
      }),
    "E_PF_CLI_ARGS",
    "inapplicable_commercial_rate_override",
  );
});

test("REV-S1-003: raw rational bounds, negative taxable obligation and tiny add-on schedules", () => {
  const laRuleSet = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
  });
  const flRuleSet = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-FL",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
  });
  const raw300 = { num: 1n << 300n, denom: 1n << 300n };
  eqRat(raw300, r(1n));

  assertPfError(
    () =>
      pf.calculatePermittedFees(laRuleSet, {
        borrowerType: "commercial",
        netPremiumFinanced: r(1000n),
        originationFee: raw300,
      }),
    "E_PF_CLI_ARGS",
    "rational_too_large",
  );
  assertPfError(
    () =>
      pf.calculatePermittedFees(flRuleSet, {
        borrowerType: "personal",
        netPremiumFinanced: r(1000n),
        instrumentClassification: "taxable_written_obligation",
        taxableObligation: raw300,
      }),
    "E_PF_CLI_ARGS",
    "rational_too_large",
  );
  assertPfError(
    () =>
      pf.calculatePermittedFees(flRuleSet, {
        borrowerType: "personal",
        netPremiumFinanced: r(1000n),
        instrumentClassification: "taxable_written_obligation",
        taxableObligation: r(-1n),
      }),
    "E_PF_CLI_ARGS",
    "negative_taxable_obligation",
  );

  const quote = pf.calculateQuote({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "commercial",
    grossPremium: r(1000n),
    downPayment: r(0n),
    installmentCount: 3,
    requestedAnnualRate: r(12n, 100n),
    executionMode: "production",
  });
  for (const [field, value] of [
    ["unpaidLateFees", raw300],
    ["cancellationFee", raw300],
    ["unappliedCredits", raw300],
  ]) {
    assertPfError(
      () =>
        pf.calculatePayoffQuote(laRuleSet, {
          schedule: quote.installmentSchedule,
          effectiveDate: "2026-01-01",
          payoffDate: quote.installmentSchedule[0].dueDate,
          paidInstallmentCount: 0,
          refundableFinanceCharge: quote.interestCharge,
          [field]: value,
        }),
      "E_PF_CLI_ARGS",
      "rational_too_large",
    );
  }

  for (const [principal, expectedInterest, expectedFinalTotal] of [
    [r(55n, 100n), r(33n, 100n), r(29n, 100n)],
    [r(60n, 100n), r(36n, 100n), r(37n, 100n)],
  ]) {
    const tiny = pf.calculateQuote({
      jurisdictionCode: "US-FL",
      effectiveYear: 2026,
      effectiveDate: "2026-01-01",
      borrowerType: "personal",
      grossPremium: principal,
      downPayment: r(0n),
      installmentCount: 60,
      requestedAnnualRate: r(12n, 100n),
      instrumentClassification: "exempt_instrument",
      executionMode: "production",
    });
    assert.equal(tiny.calculationMethod, "add_on");
    assert.equal(tiny.installmentSchedule.length, 60);
    eqRat(tiny.interestCharge, expectedInterest);
    eqRat(
      sumRationals(tiny.installmentSchedule.map((row) => row.scheduledPrincipal)),
      principal,
    );
    eqRat(
      sumRationals(tiny.installmentSchedule.map((row) => row.scheduledInterest)),
      expectedInterest,
    );
    const finalRow = tiny.installmentSchedule[tiny.installmentSchedule.length - 1];
    eqRat(finalRow.scheduledTotal, expectedFinalTotal);
    eqRat(finalRow.remainingPrincipal, ZERO);
    for (const row of tiny.installmentSchedule) {
      assert.ok(pf.cmp(row.scheduledTotal, ZERO) > 0);
    }
    assert.equal(tiny.aprCertification.certified, true);
  }
});

test("REV-S1-004: per-due-date odd decomposition and unsafe integer rejection", () => {
  const irregular = pf.computeUnitPeriods({
    effectiveDate: "2026-01-31",
    dueDates: ["2026-03-15", "2026-04-15", "2026-06-20"],
  });
  eqRat(irregular[0], r(3n, 2n));
  eqRat(irregular[1], r(5n, 2n));
  eqRat(irregular[2], r(14n, 3n));

  const unsafe = 1e20;
  assertPfError(
    () => pf.assertIntegerInRange(unsafe, 0, unsafe * 10, "count"),
    "E_PF_CLI_ARGS",
    "invalid_integer",
  );
  assertPfError(
    () => pf.assertNonNegativeInteger(unsafe, "count"),
    "E_PF_CLI_ARGS",
    "invalid_integer",
  );
  assertPfError(
    () => pf.addCalendarDays("2026-01-01", unsafe),
    "E_PF_CLI_ARGS",
    "invalid_day_count",
  );
  assertPfError(
    () => pf.addCalendarMonthsAnchored("2026-01-01", unsafe),
    "E_PF_CLI_ARGS",
    "invalid_month_count",
  );
  assertPfError(
    () => pf.addBusinessDays("2026-01-01", unsafe),
    "E_PF_CLI_ARGS",
    "invalid_business_day_count",
  );
  assertPfError(() => pf.isLeapYear(unsafe), "E_PF_CLI_ARGS", "invalid_year");
  assertPfError(() => pf.powInt(r(2n), unsafe), "E_PF_CLI_ARGS", "invalid_exponent");
  assertPfError(
    () => pf.formatRationalDecimal(r(1n), unsafe),
    "E_PF_CLI_ARGS",
    "invalid_scale_digits",
  );

  const ruleSet = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
  });
  assertPfError(
    () =>
      pf.calculateDelinquencyFee(ruleSet, {
        borrowerType: "personal",
        installmentAmount: r(100n),
        daysPastDue: unsafe,
      }),
    "E_PF_CLI_ARGS",
    "invalid_days_past_due",
  );
});
