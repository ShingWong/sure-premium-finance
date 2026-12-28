// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — independent exact-rational Appendix J PV reference evaluator.
// This module intentionally does NOT import the package under test.

function gcd(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

export function frac(num, den = 1n) {
  if (den === 0n) throw new Error("zero denominator");
  if (num === 0n) return { num: 0n, den: 1n };
  let n = num;
  let d = den;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  return { num: n / g, den: d / g };
}

export function addF(a, b) {
  return frac(a.num * b.den + b.num * a.den, a.den * b.den);
}

export function subF(a, b) {
  return frac(a.num * b.den - b.num * a.den, a.den * b.den);
}

export function mulF(a, b) {
  return frac(a.num * b.num, a.den * b.den);
}

export function divF(a, b) {
  if (b.num === 0n) throw new Error("division by zero");
  return frac(a.num * b.den, a.den * b.num);
}

export function cmpF(a, b) {
  const lhs = a.num * b.den;
  const rhs = b.num * a.den;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

export function floorF(a) {
  const q = a.num / a.den;
  const r = a.num % a.den;
  return r !== 0n && a.num < 0n ? q - 1n : q;
}

export function powF(base, exponent) {
  let result = frac(1n);
  let factor = base;
  let e = exponent;
  while (e > 0n) {
    if (e % 2n === 1n) result = mulF(result, factor);
    e = e / 2n;
    if (e > 0n) factor = mulF(factor, factor);
  }
  return result;
}

function toLocalFrac(value) {
  if (value.den !== undefined) return value;
  return frac(value.num, value.denom);
}

export function referencePvExact(regZAmountFinanced, payments, periodicRate) {
  const i = toLocalFrac(periodicRate);
  const one = frac(1n);
  const base = addF(one, i);
  let sum = frac(0n);
  for (const payment of payments) {
    const t = toLocalFrac(payment.periodIndex);
    const w = floorF(t);
    const f = subF(t, frac(w));
    const power = powF(base, w);
    const fractionalFactor = addF(one, mulF(f, i));
    const denominator = mulF(fractionalFactor, power);
    const amount = toLocalFrac(payment.amount);
    sum = addF(sum, divF(amount, denominator));
  }
  return sum;
}

export function exactPvBrackets(regZAmountFinanced, payments, periodicRate, delta) {
  const pnet = toLocalFrac(regZAmountFinanced);
  const i = toLocalFrac(periodicRate);
  const step = delta ?? frac(1n, 10n ** 12n);
  const lowRate = subF(i, step);
  const highRate = addF(i, step);
  const pvLow = referencePvExact(regZAmountFinanced, payments, lowRate);
  const pvHigh = referencePvExact(regZAmountFinanced, payments, highRate);
  return {
    pnet,
    lowRate,
    highRate,
    pvLow,
    pvHigh,
    lowSign: cmpF(pvLow, pnet),
    highSign: cmpF(pvHigh, pnet),
  };
}

const REFERENCE_SCALE = 10n ** 24n;

function referencePvScaled(pnetCents, payments, iScaled) {
  const needed = new Set();
  let maxW = 0n;
  for (const payment of payments) {
    const t = frac(payment.periodIndex.num, payment.periodIndex.denom);
    const w = floorF(t);
    needed.add(w);
    if (w > maxW) maxW = w;
  }
  const powers = new Map();
  let currentW = 0n;
  let d = REFERENCE_SCALE;
  if (needed.has(0n)) powers.set(0n, d);
  while (currentW < maxW) {
    d = (d * (REFERENCE_SCALE + iScaled)) / REFERENCE_SCALE;
    currentW += 1n;
    if (needed.has(currentW)) powers.set(currentW, d);
  }
  let total = 0n;
  for (const payment of payments) {
    const t = frac(payment.periodIndex.num, payment.periodIndex.denom);
    const w = floorF(t);
    const f = subF(t, frac(w));
    const amountCents = (payment.amount.num * 100n) / payment.amount.denom;
    const fScaled = REFERENCE_SCALE + (iScaled * f.num) / f.den;
    const denom = (powers.get(w) * fScaled) / REFERENCE_SCALE;
    total += (amountCents * REFERENCE_SCALE * REFERENCE_SCALE) / denom;
  }
  return total;
}

export function referenceRootScaled24(regZAmountFinanced, payments, periodicRate) {
  const pnetCents = (regZAmountFinanced.num * 100n) / regZAmountFinanced.denom;
  const target = pnetCents * REFERENCE_SCALE;
  let lo = 0n;
  let hi = 10n * REFERENCE_SCALE;
  const maxRate = 1000n * REFERENCE_SCALE;
  let hiPv = referencePvScaled(pnetCents, payments, hi);
  while (hiPv > target) {
    if (hi >= maxRate) throw new Error("reference root bracket exceeded");
    const doubled = hi * 2n;
    hi = doubled > maxRate ? maxRate : doubled;
    hiPv = referencePvScaled(pnetCents, payments, hi);
  }
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    const midPv = referencePvScaled(pnetCents, payments, mid);
    if (midPv >= target) lo = mid;
    else hi = mid;
  }
  const rootScaled = (lo + hi) / 2n;
  const iHatScaled = (periodicRate.num * REFERENCE_SCALE) / periodicRate.denom;
  const difference = rootScaled >= iHatScaled ? rootScaled - iHatScaled : iHatScaled - rootScaled;
  return { rootScaled, iHatScaled, errorScaled: difference, scale: REFERENCE_SCALE };
}
