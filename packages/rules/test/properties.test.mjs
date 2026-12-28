// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 1 Level 3 property-based invariants.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as pf from "../dist/index.js";

const r = pf.rational;
const ZERO = r(0n);

function eqRat(actual, expected, message = "") {
  assert.equal(
    pf.eq(actual, expected),
    true,
    `${message} ${pf.serializeCanonicalJson(actual)} != ${pf.serializeCanonicalJson(expected)}`,
  );
}

function sumRational(values) {
  let total = ZERO;
  for (const value of values) total = pf.add(total, value);
  return total;
}

const genericConfig = {
  approvedConfigAcknowledged: true,
  calculationMethod: "actuarial",
  maxAnnualRate: r(30n, 100n),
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

const PACKS = [
  { code: "US-LA", fee: r(10n) },
  { code: "US-MS", fee: r(0n) },
  { code: "US-TX", fee: r(10n) },
  { code: "US-FL", fee: r(10n) },
  { code: "US-GENERIC", fee: r(10n) },
];

function quoteFor(pack, options) {
  const base = {
    jurisdictionCode: pack.code,
    effectiveYear: options.year,
    effectiveDate: `${options.year}-03-01`,
    borrowerType: options.borrowerType,
    grossPremium: options.grossPremium,
    downPayment: options.downPayment ?? ZERO,
    installmentCount: options.installmentCount,
    requestedAnnualRate: options.rate,
    originationFee: pack.fee,
    executionMode: "production",
  };
  if (pack.code === "US-GENERIC") {
    return pf.calculateQuote({
      ...base,
      executionMode: "controlled_preview",
      genericConfig,
    });
  }
  if (pack.code === "US-FL") {
    return pf.calculateQuote({
      ...base,
      instrumentClassification: "taxable_written_obligation",
    });
  }
  return pf.calculateQuote(base);
}

test("property sweep: >= 200 deterministic quotes preserve exact cent reconciliation", () => {
  const principals = [r(500n), r(5000n), r(100000n), r(1000000n)];
  const installmentCounts = [3, 7, 12];
  const borrowerTypes = ["personal", "commercial"];
  const years = [2026, 2027];
  let count = 0;

  for (const pack of PACKS) {
    for (const year of years) {
      for (const borrowerType of borrowerTypes) {
        for (let principalIndex = 0; principalIndex < principals.length; principalIndex += 1) {
          for (let countIndex = 0; countIndex < installmentCounts.length; countIndex += 1) {
            const grossPremium = principals[principalIndex];
            const installmentCount = installmentCounts[countIndex];
            const rateIndex = (principalIndex + countIndex + year) % 2;
            const rate = rateIndex === 0 ? r(8n, 100n) : r(11n, 100n);
            const downPayment = rateIndex === 0 ? ZERO : pf.div(grossPremium, r(10n));
            const quote = quoteFor(pack, {
              year,
              borrowerType,
              grossPremium,
              downPayment,
              installmentCount,
              rate,
            });
            count += 1;

            const principalSum = sumRational(
              quote.installmentSchedule.map((row) => row.scheduledPrincipal),
            );
            const interestSum = sumRational(
              quote.installmentSchedule.map((row) => row.scheduledInterest),
            );
            const totalSum = sumRational(
              quote.installmentSchedule.map((row) => row.scheduledTotal),
            );
            eqRat(principalSum, quote.contractPrincipal, `${pack.code} principal sum`);
            eqRat(interestSum, quote.interestCharge, `${pack.code} interest sum`);
            eqRat(totalSum, quote.totalScheduledPayments, `${pack.code} total sum`);
            assert.equal(
              pf.eq(
                pf.add(quote.regZAmountFinanced, quote.totalFinanceCharge),
                quote.totalScheduledPayments,
              ),
              true,
              `${pack.code} Reg Z reconciliation`,
            );
            eqRat(
              quote.installmentSchedule[quote.installmentSchedule.length - 1].remainingPrincipal,
              ZERO,
              `${pack.code} final remaining`,
            );
            let previousRemaining = null;
            for (const row of quote.installmentSchedule) {
              assert.ok(pf.cmp(row.scheduledPrincipal, ZERO) >= 0);
              assert.ok(pf.cmp(row.scheduledInterest, ZERO) >= 0);
              assert.ok(pf.cmp(row.scheduledTotal, ZERO) > 0);
              if (previousRemaining !== null) {
                assert.ok(pf.cmp(row.remainingPrincipal, previousRemaining) <= 0);
              }
              previousRemaining = row.remainingPrincipal;
            }
            if (quote.calculationMethod === "add_on") {
              assert.equal(quote.installmentSchedule.length, installmentCount);
              const last = quote.installmentSchedule[quote.installmentSchedule.length - 1];
              assert.ok(pf.cmp(last.scheduledTotal, ZERO) > 0);
              assert.ok(pf.cmp(last.scheduledTotal, quote.totalScheduledPayments) <= 0);
            }
            const serializedA = pf.serializeCanonicalJson(quote);
            const serializedB = pf.serializeCanonicalJson(quote);
            assert.equal(serializedA, serializedB);
            const dbRate = pf.toDbRational(quote.effectivePeriodicRate);
            eqRat(
              pf.fromDbRational(dbRate.num, dbRate.denom),
              quote.effectivePeriodicRate,
              `${pack.code} db-codec round-trip`,
            );
            const dbApr = pf.toDbRational(quote.disclosedApr);
            eqRat(pf.fromDbRational(dbApr.num, dbApr.denom), quote.disclosedApr);
          }
        }
      }
    }
  }
  assert.ok(count >= 200, `expected >= 200 property quotes, got ${count}`);
});

test("property sweep: finance charge monotonic non-decreasing and strictly increasing for >=100 bps", () => {
  const rateSeries = [r(0n), r(4n, 100n), r(8n, 100n), r(9n, 100n)];
  for (const pack of PACKS) {
    for (const year of [2026, 2027]) {
      for (const borrowerType of ["personal", "commercial"]) {
        let previous = null;
        for (const rate of rateSeries) {
          const quote = quoteFor(pack, {
            year,
            borrowerType,
            grossPremium: r(500n),
            downPayment: ZERO,
            installmentCount: 3,
            rate,
          });
          if (previous !== null) {
            assert.ok(
              pf.cmp(quote.totalFinanceCharge, previous.totalFinanceCharge) >= 0,
              `${pack.code} ${year} ${borrowerType} monotonic at ${pf.formatRationalDecimal(rate, 4)}`,
            );
          }
          previous = quote;
        }
        const low = quoteFor(pack, {
          year,
          borrowerType,
          grossPremium: r(500n),
          downPayment: ZERO,
          installmentCount: 3,
          rate: r(8n, 100n),
        });
        const high = quoteFor(pack, {
          year,
          borrowerType,
          grossPremium: r(500n),
          downPayment: ZERO,
          installmentCount: 3,
          rate: r(9n, 100n),
        });
        assert.ok(
          pf.cmp(high.totalFinanceCharge, low.totalFinanceCharge) > 0,
          `${pack.code} ${year} ${borrowerType} strict 100 bps increase`,
        );
      }
    }
  }
});
