// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 1 Level 4 independent APR certification and N=60 benchmark.

import { test } from "node:test";
import assert from "node:assert/strict";
import { cpus } from "node:os";
import { performance } from "node:perf_hooks";
import * as pf from "../dist/index.js";
import { exactPvBrackets, referenceRootScaled24 } from "./reference.mjs";

const r = pf.rational;
const ZERO = r(0n);

function makeGenericConfig(calculationMethod) {
  return {
    approvedConfigAcknowledged: true,
    calculationMethod,
    maxAnnualRate: r(1n),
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
}

function buildQuote(options) {
  return pf.calculateQuote({
    jurisdictionCode: "US-GENERIC",
    effectiveYear: options.year,
    effectiveDate: options.effectiveDate,
    ...(options.firstDueDate !== undefined ? { firstDueDate: options.firstDueDate } : {}),
    borrowerType: options.borrowerType,
    grossPremium: r(1200n),
    downPayment: ZERO,
    installmentCount: options.installmentCount,
    requestedAnnualRate: options.rate,
    originationFee: r(24n),
    originationFeeMode: options.feeMode,
    genericConfig: makeGenericConfig(options.calculationMethod),
    executionMode: "controlled_preview",
  });
}

test("zero-yield and equal-payment domain checks", () => {
  const zero = pf.calculateDisclosedApr({
    regZAmountFinanced: r(1000n),
    payments: [{ periodIndex: r(1n), amount: r(1000n) }],
    periodsPerYear: 12,
  });
  assert.equal(zero.certified, true);
  assert.equal(zero.iterations, 0);
  assert.equal(pf.eq(zero.effectivePeriodicRate, ZERO), true);
  assert.equal(pf.eq(zero.disclosedApr, ZERO), true);
  assert.equal(pf.eq(zero.maxPeriodicErrorBound, ZERO), true);
  assert.equal(zero.diagnostics.maxNormalizedBits, 0);
  assert.equal(zero.diagnostics.maxPreRescaleBits, 0);
});

test("full-domain independent APR certification across 0%-100%, 1-60 installments, odd periods and fees", () => {
  const rates = [
    r(0n),
    r(5n, 100n),
    r(12n, 100n),
    r(35n, 100n),
    r(70n, 100n),
    r(1n),
  ];
  const installmentCounts = [1, 2, 5, 10, 30, 60];
  let worstErrorScaled = 0n;
  let checked = 0;
  for (let rateIndex = 0; rateIndex < rates.length; rateIndex += 1) {
    for (let countIndex = 0; countIndex < installmentCounts.length; countIndex += 1) {
      const rate = rates[rateIndex];
      const installmentCount = installmentCounts[countIndex];
      const odd = (rateIndex + countIndex) % 3 === 1;
      const year = (rateIndex + countIndex) % 2 === 0 ? 2026 : 2027;
      const effectiveDate = odd ? `${year}-01-31` : `${year}-01-01`;
      const firstDueDate = odd
        ? (rateIndex + countIndex) % 2 === 0
          ? `${year}-03-15`
          : `${year}-02-15`
        : undefined;
      const feeMode = (rateIndex + countIndex) % 2 === 0 ? "upfront" : "financed";
      const calculationMethod = (rateIndex + countIndex) % 2 === 0 ? "actuarial" : "add_on";
      const quote = buildQuote({
        year,
        effectiveDate,
        firstDueDate,
        borrowerType: (rateIndex + countIndex) % 2 === 0 ? "personal" : "commercial",
        installmentCount,
        rate,
        feeMode,
        calculationMethod,
      });
      assert.equal(quote.aprCertification.certified, true);
      assert.ok(quote.aprCertification.diagnostics.maxNormalizedBits <= 512);
      assert.ok(quote.aprCertification.diagnostics.maxPreRescaleBits <= 1024);
      const dueDates = quote.installmentSchedule.map((row) => row.dueDate);
      const periodIndices = pf.computeUnitPeriods({
        effectiveDate,
        dueDates,
        periodsPerYear: 12,
      });
      const payments = quote.installmentSchedule.map((row, index) => ({
        periodIndex: periodIndices[index],
        amount: row.scheduledTotal,
      }));
      const bracket = exactPvBrackets(
        quote.regZAmountFinanced,
        payments,
        quote.effectivePeriodicRate,
      );
      assert.ok(
        bracket.lowSign >= 0,
        `exact PV lower sign failed for rate ${pf.formatRationalDecimal(rate, 2)} N=${installmentCount}`,
      );
      assert.ok(
        bracket.highSign <= 0,
        `exact PV upper sign failed for rate ${pf.formatRationalDecimal(rate, 2)} N=${installmentCount}`,
      );
      const measured = referenceRootScaled24(
        quote.regZAmountFinanced,
        payments,
        quote.effectivePeriodicRate,
      );
      assert.ok(
        measured.errorScaled < 10n ** 15n,
        `periodic error must be < 1e-9; got ${measured.errorScaled}`,
      );
      if (measured.errorScaled > worstErrorScaled) {
        worstErrorScaled = measured.errorScaled;
      }
      checked += 1;
    }
  }
  assert.equal(checked, 36);
  const worstError = Number(worstErrorScaled) / 1e24;
  console.log(
    `APR_CERTIFICATION_MATRIX cases=${checked} worstPeriodicError=${worstError.toExponential(6)}`,
  );
});

test("CI-safe N=60 benchmark report (report-only on shared runners)", () => {
  const samples = 15;
  const durations = [];
  for (let index = 0; index < samples; index += 1) {
    const start = performance.now();
    const quote = buildQuote({
      year: 2026,
      effectiveDate: "2026-01-01",
      firstDueDate: undefined,
      borrowerType: "commercial",
      installmentCount: 60,
      rate: r(12n, 100n),
      feeMode: index % 2 === 0 ? "upfront" : "financed",
      calculationMethod: "actuarial",
    });
    const elapsed = performance.now() - start;
    durations.push(elapsed);
    assert.equal(quote.aprCertification.certified, true);
    assert.ok(quote.aprCertification.diagnostics.maxNormalizedBits <= 512);
    assert.ok(quote.aprCertification.diagnostics.maxPreRescaleBits <= 1024);
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const maximum = sorted[sorted.length - 1];
  const cpu = cpus()[0]?.model ?? "unknown";
  console.log(
    `APR_N60_BENCHMARK node=${process.version} cpu="${cpu}" samples=${samples} medianMs=${median.toFixed(3)} maxMs=${maximum.toFixed(3)}`,
  );
  assert.ok(median >= 0);
});
