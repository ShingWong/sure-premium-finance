// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — bounded input-domain validators for exact-rational calculations.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import { abs, cmp, normalizeRational, type Rational } from "./rational.js";

export const MAX_MONEY_CENTS = 10n ** 13n;
export const MAX_INPUT_RATIONAL_BITS = 128;
export const MAX_INSTALLMENT_COUNT = 60;

function bitLength(value: bigint): number {
  if (value === 0n) return 0;
  const magnitude = value < 0n ? -value : value;
  return magnitude.toString(2).length;
}

function argError(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_CLI_ARGS", message, details);
}

export function assertBoundedRational(value: Rational, fieldName: string): void {
  if (!value || typeof value !== "object" || typeof value.num !== "bigint" || typeof value.denom !== "bigint") {
    argError("Rational value is malformed", { field: fieldName, reason: "invalid_rational" });
  }
  if (value.denom <= 0n) {
    argError("Rational denominator must be positive", {
      field: fieldName,
      reason: "non_positive_denominator",
    });
  }
  const numBits = bitLength(value.num);
  const denomBits = bitLength(value.denom);
  if (numBits > MAX_INPUT_RATIONAL_BITS || denomBits > MAX_INPUT_RATIONAL_BITS) {
    argError("Rational operand exceeds bounded bit length", {
      field: fieldName,
      reason: "rational_too_large",
      maxBits: MAX_INPUT_RATIONAL_BITS,
    });
  }
}

export function assertMoneyCents(value: Rational, fieldName: string): void {
  assertBoundedRational(value, fieldName);
  const scaled = value.num * 100n;
  if (scaled % value.denom !== 0n) {
    argError("Money value must align to exact integer cents", {
      field: fieldName,
      reason: "not_integer_cents",
    });
  }
  const cents = scaled / value.denom;
  const magnitude = cents < 0n ? -cents : cents;
  if (magnitude > MAX_MONEY_CENTS) {
    argError("Money value exceeds maximum supported bound", {
      field: fieldName,
      reason: "money_out_of_bounds",
    });
  }
}

export function assertNonNegativeMoney(value: Rational, fieldName: string): void {
  assertMoneyCents(value, fieldName);
  if (value.num < 0n) {
    argError("Money value must be non-negative", {
      field: fieldName,
      reason: "negative_money",
    });
  }
}

export function assertPositiveMoney(value: Rational, fieldName: string): void {
  assertMoneyCents(value, fieldName);
  if (value.num <= 0n) {
    argError("Money value must be positive", {
      field: fieldName,
      reason: "non_positive_money",
    });
  }
}

export function assertRateWithinBounds(
  value: Rational,
  minimum: Rational,
  maximum: Rational,
  fieldName: string,
): void {
  assertBoundedRational(value, fieldName);
  if (cmp(value, minimum) < 0 || cmp(value, maximum) > 0) {
    argError("Rate is outside the permitted bounds", {
      field: fieldName,
      reason: "rate_out_of_bounds",
    });
  }
}

export function assertIntegerInRange(
  value: number,
  minimum: number,
  maximum: number,
  fieldName: string,
): void {
  if (
    typeof value !== "number" ||
    value !== value ||
    value % 1 !== 0 ||
    value < minimum ||
    value > maximum
  ) {
    argError("Integer value is outside the permitted bounds", {
      field: fieldName,
      reason: "invalid_integer",
    });
  }
}

export function assertNonNegativeInteger(value: number, fieldName: string): void {
  if (
    typeof value !== "number" ||
    value !== value ||
    value % 1 !== 0 ||
    value < 0
  ) {
    argError("Value must be a non-negative integer", {
      field: fieldName,
      reason: "invalid_integer",
    });
  }
}

export function rationalNonNegative(value: Rational, fieldName: string): void {
  assertBoundedRational(value, fieldName);
  if (normalizeRational(value).num < 0n) {
    argError("Value must be non-negative", { field: fieldName, reason: "negative_value" });
  }
}

export function rationalAbsCmp(a: Rational, b: Rational): number {
  return cmp(abs(a), abs(b));
}
