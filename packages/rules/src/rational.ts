// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — canonical exact-rational arithmetic primitives.
// Pure BigInt arithmetic; no floating-point literals or APIs exist here.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import { isSafeJsInteger } from "./db-codec.js";

export interface Rational {
  readonly num: bigint;
  readonly denom: bigint;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x;
}

export function normalizeRational(r: Rational): Rational {
  if (typeof r.num !== "bigint" || typeof r.denom !== "bigint") {
    throw new PfError("E_PF_CLI_ARGS", "Rational operands must be bigint pairs", {
      reason: "invalid_rational",
    });
  }
  if (r.denom === 0n) {
    throw new PfError("E_PF_CLI_ARGS", "Rational denominator must not be zero", {
      reason: "zero_denominator",
    });
  }
  if (r.num === 0n) return { num: 0n, denom: 1n };
  let num = r.num;
  let denom = r.denom;
  if (denom < 0n) {
    num = -num;
    denom = -denom;
  }
  const g = gcdBigInt(num, denom);
  return { num: num / g, denom: denom / g };
}

export function rational(num: bigint, denom: bigint = 1n): Rational {
  return normalizeRational({ num, denom });
}

export function isZero(r: Rational): boolean {
  return normalizeRational(r).num === 0n;
}

export function isNegative(r: Rational): boolean {
  return normalizeRational(r).num < 0n;
}

export function isPositive(r: Rational): boolean {
  return normalizeRational(r).num > 0n;
}

export function add(a: Rational, b: Rational): Rational {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  return normalizeRational({
    num: left.num * right.denom + right.num * left.denom,
    denom: left.denom * right.denom,
  });
}

export function sub(a: Rational, b: Rational): Rational {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  return normalizeRational({
    num: left.num * right.denom - right.num * left.denom,
    denom: left.denom * right.denom,
  });
}

export function mul(a: Rational, b: Rational): Rational {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  return normalizeRational({
    num: left.num * right.num,
    denom: left.denom * right.denom,
  });
}

export function div(a: Rational, b: Rational): Rational {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  if (right.num === 0n) {
    throw new PfError("E_PF_CLI_ARGS", "Division by zero rational", {
      reason: "division_by_zero",
    });
  }
  return normalizeRational({
    num: left.num * right.denom,
    denom: left.denom * right.num,
  });
}

export function neg(r: Rational): Rational {
  const value = normalizeRational(r);
  return { num: -value.num, denom: value.denom };
}

export function abs(r: Rational): Rational {
  const value = normalizeRational(r);
  return { num: value.num < 0n ? -value.num : value.num, denom: value.denom };
}

export function cmp(a: Rational, b: Rational): number {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  const lhs = left.num * right.denom;
  const rhs = right.num * left.denom;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

export function eq(a: Rational, b: Rational): boolean {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  return left.num === right.num && left.denom === right.denom;
}

export function min(a: Rational, b: Rational): Rational {
  return cmp(a, b) <= 0 ? normalizeRational(a) : normalizeRational(b);
}

export function max(a: Rational, b: Rational): Rational {
  return cmp(a, b) >= 0 ? normalizeRational(a) : normalizeRational(b);
}

export function powInt(base: Rational, exp: number): Rational {
  if (typeof exp !== "number" || exp !== exp || exp % 1 !== 0 || exp < 0 || exp > 1200) {
    throw new PfError("E_PF_CLI_ARGS", "Exponent must be an integer in [0, 1200]", {
      field: "exp",
      reason: "invalid_exponent",
    });
  }
  let result = rational(1n);
  let factor = normalizeRational(base);
  let remaining = exp;
  while (remaining > 0) {
    if (remaining % 2 === 1) result = mul(result, factor);
    remaining = (remaining - (remaining % 2)) / 2;
    if (remaining > 0) factor = mul(factor, factor);
  }
  return result;
}

export function floorDivBigInt(a: bigint, b: bigint): bigint {
  if (b <= 0n) {
    throw new PfError("E_PF_CLI_ARGS", "Divisor must be positive", {
      field: "b",
      reason: "non_positive_divisor",
    });
  }
  const q = a / b;
  const r = a % b;
  return r !== 0n && a < 0n ? q - 1n : q;
}

export function ceilDivBigInt(a: bigint, b: bigint): bigint {
  if (b <= 0n) {
    throw new PfError("E_PF_CLI_ARGS", "Divisor must be positive", {
      field: "b",
      reason: "non_positive_divisor",
    });
  }
  const q = a / b;
  const r = a % b;
  return r !== 0n && a > 0n ? q + 1n : q;
}

export function ceilRational(r: Rational): bigint {
  const value = normalizeRational(r);
  return ceilDivBigInt(value.num, value.denom);
}

export function floorRational(r: Rational): bigint {
  const value = normalizeRational(r);
  return floorDivBigInt(value.num, value.denom);
}

function roundRatioHalfEven(num: bigint, den: bigint): bigint {
  if (den <= 0n) {
    throw new PfError("E_PF_CLI_ARGS", "Rounding denominator must be positive", {
      reason: "non_positive_divisor",
    });
  }
  const negative = num < 0n;
  const magnitude = negative ? -num : num;
  const q = magnitude / den;
  const remainder = magnitude % den;
  const twice = remainder * 2n;
  let rounded = q;
  if (twice > den) {
    rounded = q + 1n;
  } else if (twice === den && q % 2n !== 0n) {
    rounded = q + 1n;
  }
  return negative ? -rounded : rounded;
}

function roundRatioHalfUp(num: bigint, den: bigint): bigint {
  if (den <= 0n) {
    throw new PfError("E_PF_CLI_ARGS", "Rounding denominator must be positive", {
      reason: "non_positive_divisor",
    });
  }
  const negative = num < 0n;
  const magnitude = negative ? -num : num;
  const q = magnitude / den;
  const remainder = magnitude % den;
  const rounded = remainder * 2n >= den ? q + 1n : q;
  return negative ? -rounded : rounded;
}

export function roundHalfEvenCents(r: Rational): bigint {
  const value = normalizeRational(r);
  return roundRatioHalfEven(value.num * 100n, value.denom);
}

export function roundHalfUpCents(r: Rational): bigint {
  const value = normalizeRational(r);
  return roundRatioHalfUp(value.num * 100n, value.denom);
}

export function centsToRational(cents: bigint): Rational {
  return normalizeRational({ num: cents, denom: 100n });
}

export function parseDecimalToRational(text: string): Rational {
  const invalid = (reason: string): never => {
    throw new PfError("E_PF_CLI_ARGS", "Invalid decimal literal", {
      field: "text",
      reason,
    });
  };
  if (typeof text !== "string" || text.length > 64) invalid("invalid_decimal");
  const decimalPattern = /^[+-]?\d{1,30}(?:\.\d{1,18})?$/;
  if (!decimalPattern.test(text)) invalid("invalid_decimal");
  let sign = 1n;
  let body = text;
  if (body[0] === "+") {
    body = body.slice(1);
  } else if (body[0] === "-") {
    sign = -1n;
    body = body.slice(1);
  }
  const dot = body.indexOf(".");
  const whole = dot >= 0 ? body.slice(0, dot) : body;
  const fraction = dot >= 0 ? body.slice(dot + 1) : "";
  const rawDigits = whole + fraction;
  const trimmed = rawDigits.replace(/^0+(?=\d)/, "");
  const magnitude = BigInt(trimmed);
  const denom = 10n ** BigInt(fraction.length);
  return normalizeRational({ num: magnitude * sign, denom });
}

export function formatRationalDecimal(
  r: Rational,
  scaleDigits: number,
  rounding: "half_even" | "half_up" = "half_even",
): string {
  if (
    typeof scaleDigits !== "number" ||
    scaleDigits !== scaleDigits ||
    scaleDigits % 1 !== 0 ||
    scaleDigits < 0 ||
    scaleDigits > 18
  ) {
    throw new PfError("E_PF_CLI_ARGS", "scaleDigits must be an integer in [0, 18]", {
      field: "scaleDigits",
      reason: "invalid_scale_digits",
    });
  }
  if (rounding !== "half_even" && rounding !== "half_up") {
    throw new PfError("E_PF_CLI_ARGS", "Unsupported rounding mode", {
      field: "rounding",
      reason: "invalid_rounding_mode",
    });
  }
  const value = normalizeRational(r);
  const factor = 10n ** BigInt(scaleDigits);
  const negative = value.num < 0n;
  const magnitude = negative ? -value.num : value.num;
  const rounded =
    rounding === "half_up"
      ? roundRatioHalfUp(magnitude * factor, value.denom)
      : roundRatioHalfEven(magnitude * factor, value.denom);
  if (rounded === 0n) {
    return scaleDigits === 0 ? "0" : `0.${"0".repeat(scaleDigits)}`;
  }
  const digits = rounded.toString();
  const signText = negative ? "-" : "";
  if (scaleDigits === 0) return `${signText}${digits}`;
  const padded = digits.padStart(scaleDigits + 1, "0");
  const split = padded.length - scaleDigits;
  return `${signText}${padded.slice(0, split)}.${padded.slice(split)}`;
}

function serializeValue(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "number") {
    if (!isSafeJsInteger(value)) {
      let reason = "unsafe_integer";
      if (value !== value || value === Infinity || value === -Infinity) {
        reason = "non_finite_number";
      }
      throw new PfError("E_PF_CLI_ARGS", "Canonical JSON rejects non-safe numbers", {
        reason,
      });
    }
    return String(value);
  }
  if (typeof value === "undefined") {
    throw new PfError("E_PF_CLI_ARGS", "Canonical JSON rejects undefined values", {
      reason: "unsupported_undefined",
    });
  }
  if (typeof value === "function") {
    throw new PfError("E_PF_CLI_ARGS", "Canonical JSON rejects functions", {
      reason: "unsupported_function",
    });
  }
  if (typeof value === "symbol") {
    throw new PfError("E_PF_CLI_ARGS", "Canonical JSON rejects symbols", {
      reason: "unsupported_symbol",
    });
  }
  if (typeof value !== "object") {
    throw new PfError("E_PF_CLI_ARGS", "Canonical JSON rejects unsupported values", {
      reason: "unsupported_type",
    });
  }
  if (seen.has(value)) {
    throw new PfError("E_PF_CLI_ARGS", "Canonical JSON rejects circular references", {
      reason: "circular_reference",
    });
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (const item of value) {
        if (item === undefined) {
          throw new PfError("E_PF_CLI_ARGS", "Canonical JSON rejects undefined array items", {
            reason: "unsupported_undefined",
          });
        }
        items.push(serializeValue(item, seen));
      }
      return `[${items.join(",")}]`;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new PfError("E_PF_CLI_ARGS", "Canonical JSON rejects non-plain objects", {
        reason: "unsupported_object",
      });
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new PfError("E_PF_CLI_ARGS", "Canonical JSON rejects symbol keys", {
        reason: "unsupported_symbol",
      });
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${serializeValue(entry, seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

export function serializeCanonicalJson(value: unknown): string {
  return serializeValue(value, new Set<object>());
}
