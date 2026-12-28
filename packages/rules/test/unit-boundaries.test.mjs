// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 1 Level 1 unit and boundary tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as pf from "../dist/index.js";

const r = pf.rational;

function assertPfError(fn, code, reason) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected ${code} error`);
  assert.equal(caught.code, code);
  if (reason !== undefined) {
    assert.equal(caught.details?.reason, reason);
  }
}

function eqRat(actual, expected) {
  assert.equal(pf.eq(actual, expected), true, `${pf.serializeCanonicalJson(actual)} !== ${pf.serializeCanonicalJson(expected)}`);
}

function dec(value, digits = 2) {
  return pf.formatRationalDecimal(value, digits);
}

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

function baseQuote(overrides = {}) {
  return {
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "commercial",
    grossPremium: r(1000n),
    downPayment: r(0n),
    installmentCount: 10,
    requestedAnnualRate: r(12n, 100n),
    executionMode: "production",
    ...overrides,
  };
}

test("rational primitives, decimal grammar, canonical JSON and db-codec bounds", () => {
  eqRat(pf.rational(2n, -4n), { num: -1n, denom: 2n });
  eqRat(pf.normalizeRational({ num: 0n, denom: 5n }), { num: 0n, denom: 1n });
  eqRat(pf.add(r(1n, 2n), r(1n, 3n)), r(5n, 6n));
  eqRat(pf.sub(r(1n, 2n), r(1n, 3n)), r(1n, 6n));
  eqRat(pf.mul(r(2n, 3n), r(3n, 4n)), r(1n, 2n));
  eqRat(pf.div(r(2n, 3n), r(4n, 5n)), r(5n, 6n));
  assert.equal(pf.isZero(r(0n)), true);
  assert.equal(pf.isNegative(r(-1n, 2n)), true);
  assert.equal(pf.isPositive(r(1n, 2n)), true);
  assert.equal(pf.cmp(r(1n, 3n), r(1n, 2n)), -1);
  assert.equal(pf.eq(r(2n, 4n), r(1n, 2n)), true);
  eqRat(pf.min(r(1n, 2n), r(1n, 3n)), r(1n, 3n));
  eqRat(pf.max(r(1n, 2n), r(1n, 3n)), r(1n, 2n));
  eqRat(pf.neg(r(1n, 3n)), r(-1n, 3n));
  eqRat(pf.abs(r(-1n, 3n)), r(1n, 3n));
  eqRat(pf.powInt(r(2n, 3n), 3), r(8n, 27n));
  assertPfError(() => pf.div(r(1n), r(0n)), "E_PF_CLI_ARGS", "division_by_zero");
  assertPfError(() => pf.powInt(r(2n), -1), "E_PF_CLI_ARGS");
  assertPfError(() => pf.powInt(r(2n), 1201), "E_PF_CLI_ARGS");
  assert.equal(pf.floorDivBigInt(-7n, 3n), -3n);
  assert.equal(pf.ceilDivBigInt(-7n, 3n), -2n);
  assert.equal(pf.floorDivBigInt(7n, 3n), 2n);
  assert.equal(pf.ceilDivBigInt(7n, 3n), 3n);
  assertPfError(() => pf.floorDivBigInt(1n, 0n), "E_PF_CLI_ARGS");
  assertPfError(() => pf.ceilDivBigInt(1n, -1n), "E_PF_CLI_ARGS");
  assert.equal(pf.ceilRational(r(-7n, 3n)), -2n);
  assert.equal(pf.floorRational(r(-7n, 3n)), -3n);

  assert.equal(pf.roundHalfEvenCents(r(1n, 200n)), 0n);
  assert.equal(pf.roundHalfEvenCents(r(3n, 200n)), 2n);
  assert.equal(pf.roundHalfUpCents(r(1n, 200n)), 1n);
  eqRat(pf.centsToRational(125n), r(5n, 4n));

  eqRat(pf.parseDecimalToRational("007.50"), r(15n, 2n));
  eqRat(pf.parseDecimalToRational("+12.340"), r(617n, 50n));
  eqRat(pf.parseDecimalToRational("-0"), r(0n));
  eqRat(pf.parseDecimalToRational("-0.00"), r(0n));
  for (const bad of ["", ".5", "1.", " 1", "1 ", "1e2", "1_000", "NaN", "Infinity", "1,2", "1".repeat(65)]) {
    assertPfError(() => pf.parseDecimalToRational(bad), "E_PF_CLI_ARGS", "invalid_decimal");
  }

  assert.equal(pf.formatRationalDecimal(r(1n, 3n), 2), "0.33");
  assert.equal(pf.formatRationalDecimal(r(-1n, 3n), 2), "-0.33");
  assert.equal(pf.formatRationalDecimal(r(-67n, 200n), 2, "half_up"), "-0.34");
  assert.equal(pf.formatRationalDecimal(r(2n, 3n), 0), "1");
  assert.equal(pf.formatRationalDecimal(r(-1n, 1000n), 2), "0.00");
  assertPfError(() => pf.formatRationalDecimal(r(1n), 19), "E_PF_CLI_ARGS");

  const canonical = pf.serializeCanonicalJson({
    b: 1,
    a: { num: 1n, denom: 2n },
    c: undefined,
    d: 123n,
  });
  assert.equal(canonical, '{"a":{"denom":"2","num":"1"},"b":1,"d":"123"}');
  const circular = { a: 1 };
  circular.self = circular;
  assertPfError(() => pf.serializeCanonicalJson(circular), "E_PF_CLI_ARGS", "circular_reference");
  assertPfError(() => pf.serializeCanonicalJson(Number.NaN), "E_PF_CLI_ARGS", "non_finite_number");
  assertPfError(() => pf.serializeCanonicalJson(Infinity), "E_PF_CLI_ARGS", "non_finite_number");
  assertPfError(() => pf.serializeCanonicalJson(-Infinity), "E_PF_CLI_ARGS", "non_finite_number");
  assertPfError(() => pf.serializeCanonicalJson(9007199254740992), "E_PF_CLI_ARGS", "unsafe_integer");
  assertPfError(() => pf.serializeCanonicalJson(() => 1), "E_PF_CLI_ARGS", "unsupported_function");
  assertPfError(() => pf.serializeCanonicalJson(Symbol("x")), "E_PF_CLI_ARGS", "unsupported_symbol");

  const db = pf.toDbRational(r(6n, 8n));
  assert.deepEqual(db, { num: 3, denom: 4 });
  eqRat(pf.fromDbRational(3, 4), r(3n, 4n));
  eqRat(pf.fromDbRational(db.num, db.denom), r(3n, 4n));
  assertPfError(
    () => pf.toDbRational(r(9007199254740992n)),
    "E_PF_INTERNAL",
    "db_rational_overflow",
  );
  assertPfError(() => pf.fromDbRational(1.5, 2), "E_PF_CLI_ARGS", "invalid_db_rational");
  assertPfError(() => pf.fromDbRational(1, 0), "E_PF_CLI_ARGS", "invalid_db_rational");

  pf.assertMoneyCents(r(1n, 100n), "amount");
  assertPfError(
    () => pf.assertMoneyCents(r(1001n, 1000n), "amount"),
    "E_PF_CLI_ARGS",
    "not_integer_cents",
  );
  assertPfError(
    () => pf.assertBoundedRational(r(1n << 200n), "huge"),
    "E_PF_CLI_ARGS",
    "rational_too_large",
  );
  assertPfError(() => pf.assertNonNegativeMoney(r(-1n), "amount"), "E_PF_CLI_ARGS", "negative_money");
  assertPfError(() => pf.assertPositiveMoney(r(0n), "amount"), "E_PF_CLI_ARGS", "non_positive_money");
  pf.assertRateWithinBounds(r(1n, 2n), r(0n), r(1n), "rate");
  assertPfError(
    () => pf.assertRateWithinBounds(r(3n, 2n), r(0n), r(1n), "rate"),
    "E_PF_CLI_ARGS",
    "rate_out_of_bounds",
  );
});

test("calendar helpers: anchored months, Gregorian validation and business days", () => {
  assert.equal(pf.addCalendarMonthsAnchored("2026-01-31", 1), "2026-02-28");
  assert.equal(pf.addCalendarMonthsAnchored("2026-01-31", 2), "2026-03-31");
  assert.equal(pf.addCalendarMonthsAnchored("2026-01-31", 3), "2026-04-30");
  assert.equal(pf.addCalendarMonthsAnchored("2024-01-31", 1), "2024-02-29");
  assert.equal(pf.addCalendarDays("2026-12-31", 1), "2027-01-01");
  assert.equal(pf.diffCalendarDays("2024-02-28", "2024-03-01"), 2);
  assert.equal(pf.diffCalendarDays("2025-02-28", "2025-03-01"), 1);
  assert.deepEqual(pf.parseIsoDate("2024-02-29"), { year: 2024, month: 2, day: 29 });
  assertPfError(() => pf.parseIsoDate("2026-02-29"), "E_PF_CLI_ARGS");
  assertPfError(() => pf.parseIsoDate("2026-13-01"), "E_PF_CLI_ARGS");
  assertPfError(() => pf.parseIsoDate("2026-1-01"), "E_PF_CLI_ARGS");
  assert.equal(pf.addBusinessDays("2026-01-09", 1), "2026-01-12");
  assert.equal(pf.addBusinessDays("2026-01-09", 1, new Set(["2026-01-12"])), "2026-01-13");
  assert.equal(pf.addBusinessDays("2026-01-12", 0), "2026-01-12");

  const odd = pf.computeUnitPeriods({
    effectiveDate: "2026-01-31",
    dueDates: ["2026-03-15", "2026-04-15"],
  });
  eqRat(odd[0], r(3n, 2n));
  eqRat(odd[1], r(5n, 2n));
  const half = pf.computeUnitPeriods({
    effectiveDate: "2026-01-31",
    dueDates: ["2026-02-15", "2026-03-15"],
  });
  eqRat(half[0], r(1n, 2n));
  eqRat(half[1], r(3n, 2n));
  const regular = pf.computeUnitPeriods({
    effectiveDate: "2026-01-31",
    dueDates: ["2026-02-28", "2026-03-31"],
  });
  eqRat(regular[0], r(1n));
  eqRat(regular[1], r(2n));
  assertPfError(
    () => pf.computeUnitPeriods({ effectiveDate: "2026-01-01", dueDates: ["2026-02-01"], periodsPerYear: 4 }),
    "E_PF_CLI_ARGS",
    "unsupported_periods_per_year",
  );
});

test("Florida documentary stamp tax exact ceiling and cap boundaries", () => {
  const cases = [
    ["0", "0.00", false, 0n],
    ["0.01", "0.35", false, 1n],
    ["100", "0.35", false, 1n],
    ["100.01", "0.70", false, 2n],
    ["100.0001", "0.70", false, 2n],
    ["699900", "2449.65", false, 6999n],
    ["699900.01", "2450.00", false, 7000n],
    ["700000", "2450.00", false, 7000n],
    ["700000.01", "2450.00", true, 7001n],
    ["1500000", "2450.00", true, 15000n],
  ];
  for (const [input, expected, capApplied, units] of cases) {
    const result = pf.calculateDocStampTax({
      jurisdictionCode: "US-FL",
      instrumentClassification: "taxable_written_obligation",
      taxableObligation: pf.parseDecimalToRational(input),
    });
    assert.equal(dec(result.taxAmount), expected, input);
    assert.equal(result.capApplied, capApplied, input);
    assert.equal(result.hundredDollarUnits, units, input);
  }
  for (const classification of ["exempt_instrument", "non_fl_execution"]) {
    const result = pf.calculateDocStampTax({
      jurisdictionCode: "US-FL",
      instrumentClassification: classification,
      taxableObligation: r(1000n),
    });
    eqRat(result.taxAmount, r(0n));
    assert.equal(result.statuteCitation, "Fla. Stat. § 201.08(1)(a)");
  }
  const nonFl = pf.calculateDocStampTax({
    jurisdictionCode: "US-LA",
    instrumentClassification: "taxable_written_obligation",
    taxableObligation: r(1000n),
  });
  eqRat(nonFl.taxAmount, r(0n));
  assert.equal(nonFl.statuteCitation, null);
});

test("Florida statutory base separation, refund override and tax exclusion reclassification", () => {
  const flQuote = pf.calculateQuote({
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
  eqRat(flQuote.netPremiumFinanced, r(1000n));
  eqRat(flQuote.statutoryInterestBase, r(1000n));
  eqRat(flQuote.contractPrincipal, r(2047n, 2n));
  eqRat(flQuote.interestCharge, r(100n));
  assert.equal(dec(flQuote.docStampTax.taxAmount), "3.50");
  assert.equal(dec(flQuote.prepaidFinanceCharges), "20.00");
  assert.equal(dec(flQuote.regZAmountFinanced), "1003.50");
  assert.equal(dec(flQuote.totalFinanceCharge), "120.00");
  assert.equal(dec(flQuote.totalScheduledPayments), "1123.50");
  assert.equal(dec(flQuote.dueAtSigning), "0.00");

  const multi = pf.calculateQuote({
    jurisdictionCode: "US-FL",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "personal",
    policies: [
      { policyNumber: "P1", grossPremium: r(600n), downPayment: r(100n) },
      { policyNumber: "P2", grossPremium: r(400n), downPayment: r(0n) },
    ],
    grossPremium: r(1000n),
    downPayment: r(100n),
    installmentCount: 6,
    requestedAnnualRate: r(12n, 100n),
    instrumentClassification: "exempt_instrument",
    executionMode: "production",
  });
  eqRat(multi.grossPremium, r(1000n));
  eqRat(multi.downPayment, r(100n));
  eqRat(multi.netPremiumFinanced, r(900n));
  eqRat(multi.statutoryInterestBase, r(900n));
  eqRat(multi.contractPrincipal, r(900n));
  assert.equal(multi.installmentSchedule[0].periodStart, "2026-01-01");
  assert.equal(multi.aprCertification.certified, true);

  const irregular = pf.calculateQuote({
    jurisdictionCode: "US-FL",
    effectiveYear: 2026,
    effectiveDate: "2026-01-31",
    firstDueDate: "2026-03-15",
    borrowerType: "personal",
    grossPremium: r(1000n),
    downPayment: r(0n),
    installmentCount: 3,
    requestedAnnualRate: r(12n, 100n),
    instrumentClassification: "exempt_instrument",
    executionMode: "production",
  });
  assert.equal(irregular.installmentSchedule[0].dueDate, "2026-03-15");
  assert.equal(irregular.installmentSchedule[1].dueDate, "2026-04-15");
  assert.equal(irregular.aprCertification.certified, true);

  const nonItemized = pf.calculateQuote({
    jurisdictionCode: "US-FL",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "personal",
    grossPremium: r(1000n),
    downPayment: r(0n),
    installmentCount: 6,
    requestedAnnualRate: r(12n, 100n),
    instrumentClassification: "taxable_written_obligation",
    taxableObligation: r(1000n),
    docStampItemizedAndDisclosed: false,
    executionMode: "production",
  });
  const stamp = nonItemized.components.find((component) => component.id === "doc_stamp_tax");
  assert.ok(stamp);
  assert.equal(stamp.classification, "finance_charge");
  assert.equal(dec(nonItemized.prepaidFinanceCharges), "3.50");

  assertPfError(
    () =>
      pf.calculateQuote({
        jurisdictionCode: "US-FL",
        effectiveYear: 2026,
        effectiveDate: "2026-01-01",
        borrowerType: "personal",
        grossPremium: r(1000n),
        downPayment: r(0n),
        installmentCount: 6,
        requestedAnnualRate: r(12n, 100n),
        instrumentClassification: "exempt_instrument",
        extraComponents: [
          {
            id: "third_party_tax",
            label: "Third party tax",
            amount: r(5n),
            classification: "excluded_tax",
            fundingMode: "upfront",
            taxExclusionEligibility: {
              itemizedAndDisclosed: false,
              prescribedByLaw: true,
              payableToPublicOfficial: true,
            },
          },
        ],
        executionMode: "production",
      }),
    "E_PF_CLI_ARGS",
    "ineligible_tax_exclusion",
  );

  const flRuleSet = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-FL",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
  });
  const failQuote = pf.calculateQuote({
    jurisdictionCode: "US-FL",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "personal",
    grossPremium: r(500n),
    downPayment: r(0n),
    installmentCount: 12,
    requestedAnnualRate: r(1n, 100n),
    instrumentClassification: "exempt_instrument",
    executionMode: "production",
  });
  assertPfError(
    () =>
      pf.calculateStatutoryRefund(flRuleSet, {
        schedule: failQuote.installmentSchedule,
        effectiveDate: "2026-01-01",
        payoffDate: "2026-03-01",
        refundableFinanceCharge: failQuote.interestCharge,
        refundMethodOverride: "actuarial",
      }),
    "E_PF_STATUTORY_CAP_EXCEEDED",
    "refund_override_less_beneficial_than_statutory_default",
  );
  const passQuote = pf.calculateQuote({
    jurisdictionCode: "US-FL",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
    borrowerType: "personal",
    grossPremium: r(500n),
    downPayment: r(0n),
    installmentCount: 3,
    requestedAnnualRate: r(2n, 100n),
    instrumentClassification: "exempt_instrument",
    executionMode: "production",
  });
  const passRefund = pf.calculateStatutoryRefund(flRuleSet, {
    schedule: passQuote.installmentSchedule,
    effectiveDate: "2026-01-01",
    payoffDate: "2026-02-02",
    refundableFinanceCharge: passQuote.interestCharge,
    refundMethodOverride: "actuarial",
  });
  assert.equal(passRefund.refundMethod, "actuarial");
  assert.ok(pf.cmp(passRefund.netRefund, r(0n)) > 0);
});

test("Mississippi boundaries: inclusive threshold, caps, late fees and de minimis", () => {
  const pass = pf.calculateQuote(
    baseQuote({
      jurisdictionCode: "US-MS",
      borrowerType: "personal",
      grossPremium: r(10000n),
      installmentCount: 3,
      requestedAnnualRate: r(24n, 100n),
    }),
  );
  assert.equal(pass.ruleVersion, "US-MS-2026.1");
  assertPfError(
    () =>
      pf.calculateQuote(
        baseQuote({
          jurisdictionCode: "US-MS",
          borrowerType: "personal",
          grossPremium: r(10000n),
          installmentCount: 3,
          requestedAnnualRate: r(2401n, 10000n),
        }),
      ),
    "E_PF_STATUTORY_CAP_EXCEEDED",
  );
  const above = pf.calculateQuote(
    baseQuote({
      jurisdictionCode: "US-MS",
      borrowerType: "personal",
      grossPremium: r(1000001n, 100n),
      installmentCount: 3,
      requestedAnnualRate: r(26n, 100n),
    }),
  );
  assert.equal(above.aprCertification.certified, true);

  const msRuleSet = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-MS",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
  });
  const schedule = [
    {
      installmentNo: 1,
      periodStart: "2026-01-01",
      dueDate: "2026-02-01",
      scheduledPrincipal: r(100n),
      scheduledInterest: r(3n, 2n),
      scheduledTotal: r(203n, 2n),
      remainingPrincipal: r(0n),
    },
    {
      installmentNo: 2,
      periodStart: "2026-02-01",
      dueDate: "2026-03-01",
      scheduledPrincipal: r(100n),
      scheduledInterest: r(3n, 2n),
      scheduledTotal: r(203n, 2n),
      remainingPrincipal: r(0n),
    },
  ];
  const lowRefund = pf.calculateStatutoryRefund(msRuleSet, {
    schedule,
    effectiveDate: "2026-01-01",
    payoffDate: "2026-01-01",
    refundableFinanceCharge: r(299n, 100n),
  });
  eqRat(lowRefund.grossRefund, r(299n, 100n));
  eqRat(lowRefund.netRefund, r(0n));
  assert.equal(lowRefund.deMinimisApplied, true);
  const atThreshold = pf.calculateStatutoryRefund(msRuleSet, {
    schedule,
    effectiveDate: "2026-01-01",
    payoffDate: "2026-01-01",
    refundableFinanceCharge: r(3n),
  });
  eqRat(atThreshold.grossRefund, r(3n));
  eqRat(atThreshold.netRefund, r(3n));
  assert.equal(atThreshold.deMinimisApplied, false);

  const personalLate = pf.calculateDelinquencyFee(msRuleSet, {
    borrowerType: "personal",
    installmentAmount: r(1000n),
    daysPastDue: 6,
  });
  eqRat(personalLate.feeAmount, r(15n));
  assert.equal(personalLate.capApplied, true);
  assert.equal(personalLate.withinGracePeriod, false);
  const commercialLate = pf.calculateDelinquencyFee(msRuleSet, {
    borrowerType: "commercial",
    installmentAmount: r(1000n),
    daysPastDue: 6,
  });
  eqRat(commercialLate.feeAmount, r(50n));
  assert.equal(commercialLate.capApplied, false);
  const grace = pf.calculateDelinquencyFee(msRuleSet, {
    borrowerType: "personal",
    installmentAmount: r(1000n),
    daysPastDue: 5,
  });
  eqRat(grace.feeAmount, r(0n));
  assert.equal(grace.withinGracePeriod, true);
});

test("Texas date-bounded packs, provisional gate, admin cap and notice timing", () => {
  const makeTx = (effectiveYear, effectiveDate, extra = {}) =>
    pf.calculateQuote(
      baseQuote({
        jurisdictionCode: "US-TX",
        effectiveYear,
        effectiveDate,
        borrowerType: "personal",
        grossPremium: r(1000n),
        installmentCount: 3,
        requestedAnnualRate: r(18n, 100n),
        ...extra,
      }),
    );

  assert.equal(makeTx(2026, "2026-06-30").ruleVersion, "US-TX-2026H1.1");
  assert.equal(makeTx(2026, "2026-07-01").ruleVersion, "US-TX-2026H2.1");
  assert.equal(makeTx(2027, "2027-06-30").ruleVersion, "US-TX-2026H2.1");
  assertPfError(
    () => makeTx(2027, "2027-07-01", { executionMode: "production", allowProvisionalRules: true }),
    "E_PF_UNSUPPORTED_JURISDICTION",
    "provisional_rule_blocked_in_production",
  );
  assertPfError(
    () => makeTx(2027, "2027-07-01", { executionMode: "controlled_preview", allowProvisionalRules: false }),
    "E_PF_UNSUPPORTED_JURISDICTION",
    "provisional_rule_requires_acknowledgement",
  );
  const provisional = makeTx(2027, "2027-07-01", {
    executionMode: "controlled_preview",
    allowProvisionalRules: true,
  });
  assert.equal(provisional.ruleVersion, "US-TX-2027H2.1");

  // $25 fee at/below $1,000 and $100 fee above $1,000; over-cap fails closed.
  const feeAtThreshold = makeTx(2026, "2026-07-01", { originationFee: r(25n) });
  eqRat(feeAtThreshold.originationFee, r(25n));
  assertPfError(
    () => makeTx(2026, "2026-07-01", { originationFee: r(26n) }),
    "E_PF_STATUTORY_CAP_EXCEEDED",
  );
  const feeAbove = makeTx(2026, "2026-07-01", { grossPremium: r(1001n), originationFee: r(100n) });
  eqRat(feeAbove.originationFee, r(100n));
  assertPfError(
    () => makeTx(2026, "2026-07-01", { grossPremium: r(1001n), originationFee: r(101n) }),
    "E_PF_STATUTORY_CAP_EXCEEDED",
  );

  const txRuleSet = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-TX",
    effectiveYear: 2026,
    effectiveDate: "2026-07-01",
  });
  const quote = makeTx(2026, "2026-07-01");
  const schedule = quote.installmentSchedule;
  const payoffDate = schedule[schedule.length - 1].dueDate;
  const surplusBelow = pf.calculatePayoffQuote(txRuleSet, {
    schedule,
    effectiveDate: "2026-07-01",
    payoffDate,
    paidInstallmentCount: schedule.length,
    refundableFinanceCharge: quote.interestCharge,
    unappliedCredits: r(499n, 100n),
  });
  eqRat(surplusBelow.rawSurplus, r(499n, 100n));
  assert.equal(surplusBelow.surplusDeMinimisApplied, true);
  eqRat(surplusBelow.surplusDueBorrower, r(0n));
  const surplusAt = pf.calculatePayoffQuote(txRuleSet, {
    schedule,
    effectiveDate: "2026-07-01",
    payoffDate,
    paidInstallmentCount: schedule.length,
    refundableFinanceCharge: quote.interestCharge,
    unappliedCredits: r(5n),
  });
  assert.equal(surplusAt.surplusDeMinimisApplied, false);
  eqRat(surplusAt.surplusDueBorrower, r(5n));

  const cancellation = pf.calculateCancellationSchedule(txRuleSet, {
    noticeMailedDate: "2026-01-01",
  });
  assert.equal(cancellation.effectiveNoticeDays, 10);
  assert.equal(cancellation.cureDeadlineDate, "2026-01-11");
  assert.equal(cancellation.earliestCancellationEffectiveDate, "2026-01-12");
  assert.equal(cancellation.carrierForwardDeadline, null);
});

test("Louisiana tiers, origination/cancellation caps and notice/carrier timing", () => {
  const laRuleSet = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
  });
  const contract = r(1400n);
  const scheduleAt = pf.calculateInstallmentSchedule(laRuleSet, {
    contractPrincipal: contract,
    statutoryInterestBase: contract,
    installmentCount: 6,
    requestedAnnualRate: r(36n, 100n),
    effectiveDate: "2026-01-01",
    firstDueDate: "2026-02-01",
    borrowerType: "personal",
  });
  eqRat(scheduleAt.applicableRateCap, r(36n, 100n));
  assertPfError(
    () =>
      pf.calculateInstallmentSchedule(laRuleSet, {
        contractPrincipal: r(1401n),
        statutoryInterestBase: r(1401n),
        installmentCount: 6,
        requestedAnnualRate: r(36n, 100n),
        effectiveDate: "2026-01-01",
        firstDueDate: "2026-02-01",
        borrowerType: "personal",
      }),
    "E_PF_STATUTORY_CAP_EXCEEDED",
  );
  for (const principal of [4000n, 7000n]) {
    const stepSchedule = pf.calculateInstallmentSchedule(laRuleSet, {
      contractPrincipal: r(principal),
      statutoryInterestBase: r(principal),
      installmentCount: 3,
      requestedAnnualRate: r(20n, 100n),
      effectiveDate: "2026-01-01",
      firstDueDate: "2026-02-01",
      borrowerType: "personal",
    });
    assert.ok(pf.cmp(stepSchedule.applicableRateCap, r(36n, 100n)) < 0);
  }

  const feeQuote = pf.calculateQuote(
    baseQuote({ jurisdictionCode: "US-LA", originationFee: r(50n) }),
  );
  eqRat(feeQuote.originationFee, r(50n));
  assertPfError(
    () =>
      pf.calculateQuote(
        baseQuote({ jurisdictionCode: "US-LA", originationFee: r(51n) }),
      ),
    "E_PF_STATUTORY_CAP_EXCEEDED",
  );
  const quote = pf.calculateQuote(baseQuote({ jurisdictionCode: "US-LA" }));
  pf.calculatePayoffQuote(laRuleSet, {
    schedule: quote.installmentSchedule,
    effectiveDate: "2026-01-01",
    payoffDate: "2026-02-01",
    paidInstallmentCount: 1,
    refundableFinanceCharge: quote.interestCharge,
    cancellationFee: r(25n),
  });
  assertPfError(
    () =>
      pf.calculatePayoffQuote(laRuleSet, {
        schedule: quote.installmentSchedule,
        effectiveDate: "2026-01-01",
        payoffDate: "2026-02-01",
        paidInstallmentCount: 1,
        refundableFinanceCharge: quote.interestCharge,
        cancellationFee: r(26n),
      }),
    "E_PF_STATUTORY_CAP_EXCEEDED",
  );

  const inState = pf.calculateCancellationSchedule(laRuleSet, {
    noticeMailedDate: "2026-01-01",
  });
  assert.equal(inState.effectiveNoticeDays, 10);
  assert.equal(inState.cureDeadlineDate, "2026-01-11");
  assert.equal(inState.earliestCancellationEffectiveDate, "2026-01-12");
  assert.deepEqual(inState.carrierForwardDeadline, {
    businessDaysCount: 5,
    latestForwardDate: "2026-01-19",
  });
  const outOfState = pf.calculateCancellationSchedule(laRuleSet, {
    noticeMailedDate: "2026-01-01",
    outOfStateNotice: true,
    holidays: new Set(["2026-01-14"]),
  });
  assert.equal(outOfState.effectiveNoticeDays, 14);
  assert.equal(outOfState.cureDeadlineDate, "2026-01-15");
  assert.equal(outOfState.earliestCancellationEffectiveDate, "2026-01-16");
  assert.equal(outOfState.carrierForwardDeadline?.latestForwardDate, "2026-01-23");
  assert.equal(outOfState.carrierForwardDeadline?.businessDaysCount, 5);
});

test("US-GENERIC truth table and fail-closed matrix", () => {
  const genericQuote = (extra = {}) =>
    pf.calculateQuote(
      baseQuote({
        jurisdictionCode: "US-GENERIC",
        effectiveYear: 2026,
        effectiveDate: "2026-01-01",
        genericConfig,
        executionMode: "controlled_preview",
        ...extra,
      }),
    );

  assertPfError(
    () => genericQuote({ genericConfig: { ...genericConfig, approvedConfigAcknowledged: false } }),
    "E_PF_UNAPPROVED_GENERIC_CONFIG",
  );
  assertPfError(
    () => genericQuote({ executionMode: "production" }),
    "E_PF_UNSUPPORTED_JURISDICTION",
    "generic_config_blocked_in_production",
  );
  assertPfError(
    () => genericQuote({ executionMode: "production", allowProvisionalRules: true }),
    "E_PF_UNSUPPORTED_JURISDICTION",
    "generic_config_blocked_in_production",
  );
  const preview = genericQuote();
  assert.equal(preview.jurisdictionCode, "US-GENERIC");
  assert.equal(preview.executionMode, "controlled_preview");
  assert.equal(preview.aprCertification.certified, true);

  assertPfError(
    () =>
      pf.getJurisdictionRuleSet({ jurisdictionCode: "US-XX", effectiveYear: 2026 }),
    "E_PF_UNSUPPORTED_JURISDICTION",
  );
  for (const year of [2025, 2028]) {
    assertPfError(
      () => pf.getJurisdictionRuleSet({ jurisdictionCode: "US-LA", effectiveYear: year }),
      "E_PF_UNSUPPORTED_JURISDICTION",
    );
  }
  assertPfError(
    () =>
      pf.getJurisdictionRuleSet({
        jurisdictionCode: "US-LA",
        effectiveYear: 2026,
        effectiveDate: "2027-01-01",
      }),
    "E_PF_CLI_ARGS",
    "effective_date_year_mismatch",
  );
  assertPfError(
    () => pf.calculateQuote(baseQuote({ firstDueDate: "2026-01-01" })),
    "E_PF_CLI_ARGS",
    "invalid_first_due_date",
  );
  const la = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
  });
  const quote = pf.calculateQuote(baseQuote());
  assertPfError(
    () =>
      pf.calculateStatutoryRefund(la, {
        schedule: quote.installmentSchedule,
        effectiveDate: "2026-01-01",
        payoffDate: "2025-12-31",
        refundableFinanceCharge: r(0n),
      }),
    "E_PF_CLI_ARGS",
    "payoff_before_effective_date",
  );
  assertPfError(
    () =>
      pf.calculateQuote(
        baseQuote({
          extraComponents: [
            {
              id: "origination_fee",
              label: "Duplicate reserved id",
              amount: r(1n),
              classification: "finance_charge",
              fundingMode: "upfront",
            },
          ],
        }),
      ),
    "E_PF_CLI_ARGS",
    "reserved_component_id",
  );
  assertPfError(
    () =>
      pf.calculateQuote(
        baseQuote({
          jurisdictionCode: "US-GENERIC",
          genericConfig,
          executionMode: "controlled_preview",
          borrowerType: "personal",
          grossPremium: r(3n, 100n),
          installmentCount: 12,
          requestedAnnualRate: r(12n, 100n),
        }),
      ),
    "E_PF_CLI_ARGS",
    "installment_below_one_cent",
  );
  assertPfError(
    () =>
      pf.calculateDisclosedApr({
        regZAmountFinanced: r(1000n),
        payments: [
          { periodIndex: r(1n), amount: r(900n) },
        ],
        periodsPerYear: 12,
      }),
    "E_PF_CLI_ARGS",
    "negative_apr_yield",
  );
  assertPfError(
    () =>
      pf.calculateDisclosedApr({
        regZAmountFinanced: r(1000n),
        payments: [{ periodIndex: r(1n), amount: r(1050n) }],
        periodsPerYear: 4,
      }),
    "E_PF_CLI_ARGS",
    "unsupported_periods_per_year",
  );

  // Company override must fail closed when inapplicable.
  assertPfError(
    () =>
      pf.calculateQuote(
        baseQuote({
          jurisdictionCode: "US-FL",
          instrumentClassification: "exempt_instrument",
          companyOverrides: { commercialMaxAnnualRate: r(10n, 100n) },
        }),
      ),
    "E_PF_CLI_ARGS",
    "inapplicable_commercial_rate_override",
  );
  assertPfError(
    () =>
      pf.calculateQuote(
        baseQuote({
          jurisdictionCode: "US-LA",
          borrowerType: "personal",
          companyOverrides: { commercialMaxAnnualRate: r(10n, 100n) },
        }),
      ),
    "E_PF_CLI_ARGS",
    "inapplicable_commercial_rate_override",
  );
  assertPfError(
    () =>
      pf.calculateQuote(
        baseQuote({
          jurisdictionCode: "US-MS",
          borrowerType: "commercial",
          grossPremium: r(10000n),
          installmentCount: 3,
          requestedAnnualRate: r(20n, 100n),
          companyOverrides: { commercialMaxAnnualRate: r(10n, 100n) },
        }),
      ),
    "E_PF_CLI_ARGS",
    "inapplicable_commercial_rate_override",
  );

  // Tiny principal high-rate schedule must preserve all invariants.
  const laRuleSet = pf.getJurisdictionRuleSet({
    jurisdictionCode: "US-LA",
    effectiveYear: 2026,
    effectiveDate: "2026-01-01",
  });
  const customRuleSet = {
    ...laRuleSet,
    rateCap: { ...laRuleSet.rateCap, personalMethod: "actuarial", personalFlatCap: r(1n) },
  };
  const tiny = pf.calculateInstallmentSchedule(customRuleSet, {
    contractPrincipal: r(60n, 100n),
    statutoryInterestBase: r(60n, 100n),
    installmentCount: 60,
    requestedAnnualRate: r(1n),
    effectiveDate: "2026-01-01",
    firstDueDate: "2026-02-01",
    borrowerType: "personal",
  });
  assert.equal(tiny.installmentSchedule.length, 60);
  assert.ok(pf.cmp(tiny.installmentSchedule[0].scheduledInterest, r(0n)) > 0);
});
