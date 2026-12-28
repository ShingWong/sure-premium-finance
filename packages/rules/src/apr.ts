// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Regulation Z Appendix J unit-period decomposition and
// bounded-interval certified exact-rational APR solver.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  add,
  cmp,
  floorRational,
  mul,
  normalizeRational,
  rational,
  sub,
  type Rational,
} from "./rational.js";
import {
  assertBoundedRational,
  assertPositiveMoney,
  MAX_INSTALLMENT_COUNT,
} from "./validation.js";
import {
  addCalendarMonthsAnchored,
  diffCalendarDays,
  parseIsoDate,
} from "./calendar.js";
import type {
  AprDiagnostics,
  AprInput,
  AprPayment,
  AprResult,
} from "./types.js";

const INTERNAL_SCALE = 10n ** 18n;
const OUTPUT_SCALE = 10n ** 12n;
const RESCALE_FACTOR = 10n ** 6n;
const MAX_PERIODIC_RATE_SCALED = 1000n * INTERNAL_SCALE;
const CERTIFICATION_EPSILON_SCALED = 10n ** 8n;
const MAX_APR_PERIOD_INDEX = 1200n;
const ZERO = rational(0n);
const ONE = rational(1n);

function argError(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_CLI_ARGS", message, details);
}

function bitLength(value: bigint): number {
  if (value === 0n) return 0;
  const magnitude = value < 0n ? -value : value;
  return magnitude.toString(2).length;
}

function floorDivBigIntLocal(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  return r !== 0n && a < 0n ? q - 1n : q;
}

function ceilDivBigIntLocal(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  return r !== 0n && a > 0n ? q + 1n : q;
}

function divRoundHalfEvenNonNegative(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  const remainder = value % divisor;
  const twice = remainder * 2n;
  if (twice > divisor) return quotient + 1n;
  if (twice === divisor && quotient % 2n !== 0n) return quotient + 1n;
  return quotient;
}

function moneyCents(value: Rational, fieldName: string): bigint {
  assertPositiveMoney(value, fieldName);
  const normalized = normalizeRational(value);
  return (normalized.num * 100n) / normalized.denom;
}

interface PaymentInfo {
  readonly W: bigint;
  readonly fn: bigint;
  readonly fd: bigint;
  readonly amountCents: bigint;
  readonly amountScaledSquared: bigint;
}

interface PvBounds {
  readonly lo: bigint;
  readonly hi: bigint;
  readonly maxNormalizedBits: number;
  readonly maxPreRescaleBits: number;
}

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function trackMax(current: bigint, value: bigint): bigint {
  const magnitude = absBigInt(value);
  return magnitude > current ? magnitude : current;
}

function evaluatePvBounds(
  iScaled: bigint,
  _pnetCents: bigint,
  payments: readonly PaymentInfo[],
): PvBounds {
  if (iScaled < 0n) {
    argError("Scaled rate must be non-negative", {
      field: "iScaled",
      reason: "negative_scaled_rate",
    });
  }
  const neededPowers = new Set<bigint>();
  let maxW = 0n;
  for (const payment of payments) {
    neededPowers.add(payment.W);
    if (payment.W > maxW) maxW = payment.W;
  }
  if (maxW > MAX_APR_PERIOD_INDEX) {
    argError("APR payment period index exceeds bounded support", {
      field: "periodIndex",
      reason: "period_index_out_of_bounds",
    });
  }
  let maxNormValue = trackMax(INTERNAL_SCALE, iScaled);
  let maxPreValue = 0n;

  const powers = new Map<bigint, { readonly lo: bigint; readonly hi: bigint }>();
  let currentW = 0n;
  let dLo = INTERNAL_SCALE;
  let dHi = INTERNAL_SCALE;
  if (neededPowers.has(0n)) {
    powers.set(0n, { lo: dLo, hi: dHi });
  }
  const rateFactor = INTERNAL_SCALE + iScaled;
  maxNormValue = trackMax(maxNormValue, rateFactor);
  while (currentW < maxW) {
    const preLo = dLo * rateFactor;
    const preHi = dHi * rateFactor;
    maxPreValue = trackMax(maxPreValue, preLo);
    maxPreValue = trackMax(maxPreValue, preHi);
    dLo = floorDivBigIntLocal(preLo, INTERNAL_SCALE);
    dHi = ceilDivBigIntLocal(preHi, INTERNAL_SCALE);
    currentW = currentW + 1n;
    maxNormValue = trackMax(maxNormValue, dLo);
    maxNormValue = trackMax(maxNormValue, dHi);
    if (neededPowers.has(currentW)) {
      powers.set(currentW, { lo: dLo, hi: dHi });
    }
  }

  let pvLo = 0n;
  let pvHi = 0n;
  for (const payment of payments) {
    const power = powers.get(payment.W);
    if (!power) {
      throw new PfError("E_PF_INTERNAL", "Missing scaled APR denominator power", {
        reason: "apr_internal_missing_power",
      });
    }
    let fLo = INTERNAL_SCALE;
    let fHi = INTERNAL_SCALE;
    let denomLo = power.lo;
    let denomHi = power.hi;
    if (payment.fn !== 0n) {
      const fNumerator = iScaled * payment.fn;
      maxPreValue = trackMax(maxPreValue, fNumerator);
      fLo = INTERNAL_SCALE + floorDivBigIntLocal(fNumerator, payment.fd);
      fHi = INTERNAL_SCALE + ceilDivBigIntLocal(fNumerator, payment.fd);
      maxNormValue = trackMax(maxNormValue, fLo);
      maxNormValue = trackMax(maxNormValue, fHi);
      const denomPreLo = power.lo * fLo;
      const denomPreHi = power.hi * fHi;
      maxPreValue = trackMax(maxPreValue, denomPreLo);
      maxPreValue = trackMax(maxPreValue, denomPreHi);
      denomLo = floorDivBigIntLocal(denomPreLo, INTERNAL_SCALE);
      denomHi = ceilDivBigIntLocal(denomPreHi, INTERNAL_SCALE);
      maxNormValue = trackMax(maxNormValue, denomLo);
      maxNormValue = trackMax(maxNormValue, denomHi);
    }
    maxPreValue = trackMax(maxPreValue, payment.amountScaledSquared);
    const termLo = floorDivBigIntLocal(payment.amountScaledSquared, denomHi);
    const termHi = ceilDivBigIntLocal(payment.amountScaledSquared, denomLo);
    pvLo = pvLo + termLo;
    pvHi = pvHi + termHi;
    maxNormValue = trackMax(maxNormValue, pvLo);
    maxNormValue = trackMax(maxNormValue, pvHi);
  }

  return {
    lo: pvLo,
    hi: pvHi,
    maxNormalizedBits: bitLength(maxNormValue),
    maxPreRescaleBits: bitLength(maxPreValue),
  };
}

export function computeUnitPeriods(input: {
  readonly effectiveDate: string;
  readonly dueDates: readonly string[];
  readonly periodsPerYear?: number;
}): readonly Rational[] {
  const periodsPerYear = input.periodsPerYear ?? 12;
  if (periodsPerYear !== 12) {
    argError("Only monthly unit periods (periodsPerYear = 12) are supported in Stage 1", {
      field: "periodsPerYear",
      reason: "unsupported_periods_per_year",
    });
  }
  parseIsoDate(input.effectiveDate);
  if (!Array.isArray(input.dueDates) || input.dueDates.length === 0) {
    argError("dueDates must be a non-empty array", {
      field: "dueDates",
      reason: "invalid_due_dates",
    });
  }
  const firstDueDate = input.dueDates[0];
  if (firstDueDate === undefined) {
    argError("dueDates must be a non-empty array", {
      field: "dueDates",
      reason: "invalid_due_dates",
    });
  }
  parseIsoDate(firstDueDate);
  if (firstDueDate <= input.effectiveDate) {
    argError("First due date must be after effectiveDate", {
      field: "dueDates",
      reason: "invalid_due_dates",
    });
  }
  for (let index = 1; index < input.dueDates.length; index = index + 1) {
    const dueDate = input.dueDates[index];
    const previous = input.dueDates[index - 1];
    if (dueDate === undefined || previous === undefined) {
      argError("dueDates contains an invalid entry", {
        field: "dueDates",
        reason: "invalid_due_dates",
      });
    }
    parseIsoDate(dueDate);
    if (dueDate <= previous) {
      argError("dueDates must be strictly ascending", {
        field: "dueDates",
        reason: "invalid_due_dates",
      });
    }
  }

  let regular = firstDueDate === addCalendarMonthsAnchored(input.effectiveDate, 1);
  if (regular) {
    for (let index = 0; index < input.dueDates.length; index = index + 1) {
      const expected = addCalendarMonthsAnchored(firstDueDate, index);
      if (input.dueDates[index] !== expected) {
        regular = false;
        break;
      }
    }
  }
  if (regular) {
    return input.dueDates.map((_, index) => rational(BigInt(index + 1)));
  }

  let wholeMonths = 0;
  while (true) {
    const nextAnchor = addCalendarMonthsAnchored(input.effectiveDate, wholeMonths + 1);
    if (nextAnchor <= firstDueDate) {
      wholeMonths = wholeMonths + 1;
    } else {
      break;
    }
  }
  const anchor = addCalendarMonthsAnchored(input.effectiveDate, wholeMonths);
  const oddDays = diffCalendarDays(anchor, firstDueDate);
  const t1 = rational(BigInt(wholeMonths) * 30n + BigInt(oddDays), 30n);
  const result: Rational[] = [];
  for (let index = 0; index < input.dueDates.length; index = index + 1) {
    result.push(add(t1, rational(BigInt(index))));
  }
  return result;
}

function normalizeAprPayments(input: AprInput): {
  readonly pnetCents: bigint;
  readonly payments: readonly PaymentInfo[];
  readonly totalPaymentsCents: bigint;
} {
  const pnetCents = moneyCents(input.regZAmountFinanced, "regZAmountFinanced");
  if (!Array.isArray(input.payments) || input.payments.length === 0) {
    argError("payments must be a non-empty array", {
      field: "payments",
      reason: "invalid_payments",
    });
  }
  if (input.payments.length > MAX_INSTALLMENT_COUNT) {
    argError("payments exceeds maximum bounded installment count", {
      field: "payments",
      reason: "too_many_payments",
    });
  }
  const payments: PaymentInfo[] = [];
  let totalPaymentsCents = 0n;
  for (let index = 0; index < input.payments.length; index = index + 1) {
    const payment = input.payments[index] as AprPayment | undefined;
    if (!payment || typeof payment !== "object") {
      argError("APR payment is malformed", {
        field: `payments[${index}]`,
        reason: "invalid_payment",
      });
    }
    assertBoundedRational(payment.periodIndex, `payments[${index}].periodIndex`);
    if (cmp(payment.periodIndex, ZERO) < 0) {
      argError("APR period index must be non-negative", {
        field: `payments[${index}].periodIndex`,
        reason: "negative_period_index",
      });
    }
    const W = floorRational(payment.periodIndex);
    if (W > MAX_APR_PERIOD_INDEX) {
      argError("APR period index exceeds bounded support", {
        field: `payments[${index}].periodIndex`,
        reason: "period_index_out_of_bounds",
      });
    }
    const fraction = sub(payment.periodIndex, rational(W));
    const amountCents = moneyCents(payment.amount, `payments[${index}].amount`);
    totalPaymentsCents = totalPaymentsCents + amountCents;
    payments.push({
      W,
      fn: fraction.num,
      fd: fraction.denom,
      amountCents,
      amountScaledSquared: amountCents * INTERNAL_SCALE * INTERNAL_SCALE,
    });
  }
  return { pnetCents, payments, totalPaymentsCents };
}

export function calculateDisclosedApr(input: AprInput): AprResult {
  if (!input || typeof input !== "object") {
    argError("APR input is required", { field: "input", reason: "invalid_apr_input" });
  }
  if (input.periodsPerYear !== 12) {
    argError("Only monthly unit periods (periodsPerYear = 12) are supported in Stage 1", {
      field: "periodsPerYear",
      reason: "unsupported_periods_per_year",
    });
  }
  const normalized = normalizeAprPayments(input);
  const targetScaled = normalized.pnetCents * INTERNAL_SCALE;
  const zeroDiagnostics: AprDiagnostics = { maxNormalizedBits: 0, maxPreRescaleBits: 0 };
  if (normalized.totalPaymentsCents < normalized.pnetCents) {
    argError("Total scheduled payments are less than amount financed", {
      field: "payments",
      reason: "negative_apr_yield",
    });
  }
  if (normalized.totalPaymentsCents === normalized.pnetCents) {
    return {
      effectivePeriodicRate: ZERO,
      disclosedApr: ZERO,
      iterations: 0,
      certified: true,
      maxPeriodicErrorBound: ZERO,
      diagnostics: zeroDiagnostics,
    };
  }

  let maxNormalizedBits = 0;
  let maxPreRescaleBits = 0;
  const applyDiagnostics = (bounds: PvBounds): void => {
    if (bounds.maxNormalizedBits > maxNormalizedBits) {
      maxNormalizedBits = bounds.maxNormalizedBits;
    }
    if (bounds.maxPreRescaleBits > maxPreRescaleBits) {
      maxPreRescaleBits = bounds.maxPreRescaleBits;
    }
  };

  let lo = 0n;
  let hi = 10n * INTERNAL_SCALE;
  let hiBounds = evaluatePvBounds(hi, normalized.pnetCents, normalized.payments);
  applyDiagnostics(hiBounds);
  while (hiBounds.hi > targetScaled) {
    if (hi >= MAX_PERIODIC_RATE_SCALED) {
      argError("APR bracket could not be established within maximum supported rate", {
        reason: "apr_bracket_exceeded",
      });
    }
    const doubled = hi * 2n;
    hi = doubled > MAX_PERIODIC_RATE_SCALED ? MAX_PERIODIC_RATE_SCALED : doubled;
    hiBounds = evaluatePvBounds(hi, normalized.pnetCents, normalized.payments);
    applyDiagnostics(hiBounds);
  }

  let iterations = 0;
  while (hi - lo > 1n) {
    iterations = iterations + 1;
    const mid = (lo + hi) / 2n;
    const midBounds = evaluatePvBounds(mid, normalized.pnetCents, normalized.payments);
    applyDiagnostics(midBounds);
    if (midBounds.lo >= targetScaled) {
      lo = mid;
    } else if (midBounds.hi <= targetScaled) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  const approximateScaled = (lo + hi) / 2n;
  const outputUnits = divRoundHalfEvenNonNegative(approximateScaled, RESCALE_FACTOR);
  const effectivePeriodicRate = rational(outputUnits, OUTPUT_SCALE);
  const disclosedApr = mul(rational(12n), effectivePeriodicRate);

  const certBaseScaled = outputUnits * RESCALE_FACTOR;
  let certified = true;
  if (certBaseScaled >= CERTIFICATION_EPSILON_SCALED) {
    const lowerBounds = evaluatePvBounds(
      certBaseScaled - CERTIFICATION_EPSILON_SCALED,
      normalized.pnetCents,
      normalized.payments,
    );
    applyDiagnostics(lowerBounds);
    if (lowerBounds.lo < targetScaled) certified = false;
  }
  const upperBounds = evaluatePvBounds(
    certBaseScaled + CERTIFICATION_EPSILON_SCALED,
    normalized.pnetCents,
    normalized.payments,
  );
  applyDiagnostics(upperBounds);
  if (upperBounds.hi > targetScaled) certified = false;
  if (!certified) {
    throw new PfError("E_PF_INTERNAL", "APR bounded-interval certification failed", {
      reason: "apr_certification_failed",
    });
  }

  const diagnostics: AprDiagnostics = { maxNormalizedBits, maxPreRescaleBits };
  return {
    effectivePeriodicRate,
    disclosedApr,
    iterations,
    certified: true,
    maxPeriodicErrorBound: rational(1n, 10n ** 10n),
    diagnostics,
  };
}
