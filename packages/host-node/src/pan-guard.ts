// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — defense-in-depth card field and Luhn/IIN PAN detector plus ABA validator.

import { PfError } from "@shing.wong/sure-premium-finance-model";

export const BANNED_CARD_FIELDS = Object.freeze([
  "cardNumber",
  "card_number",
  "pan",
  "cvv",
  "cvc",
  "cvv2",
  "expiry",
  "expMonth",
  "exp_month",
  "expYear",
  "exp_year",
  "track1",
  "track2",
  "cardholderName",
] as const);

const BANNED_NORMALIZED = new Set(
  BANNED_CARD_FIELDS.map((name) => name.toLowerCase().replaceAll("_", "").replaceAll("-", "")),
);

function normalizeFieldName(name: string): string {
  return name.toLowerCase().replaceAll("_", "").replaceAll("-", "");
}

export function luhnCheck(digits: string): boolean {
  if (!/^\d+$/.test(digits) || digits.length === 0) return false;
  let sum = 0;
  let doubleDigit = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = Number(digits[index] ?? "0");
    if (doubleDigit) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 === 0;
}

export function isKnownCardIin(digits: string): boolean {
  if (digits.length < 4) return false;
  const first = Number(digits[0]);
  const firstTwo = Number(digits.slice(0, 2));
  const firstThree = Number(digits.slice(0, 3));
  const firstFour = Number(digits.slice(0, 4));
  if (first === 4) return true;
  if (firstTwo >= 51 && firstTwo <= 55) return true;
  if (firstFour >= 2221 && firstFour <= 2720) return true;
  if (firstTwo === 34 || firstTwo === 37) return true;
  if (firstFour === 6011 || firstTwo === 65 || (firstThree >= 644 && firstThree <= 649)) return true;
  if ((firstThree >= 300 && firstThree <= 305) || firstTwo === 36 || firstTwo === 38) return true;
  if (firstFour >= 3528 && firstFour <= 3589) return true;
  return false;
}

export function isPanCandidate(digits: string): boolean {
  return digits.length >= 13 && digits.length <= 19 && luhnCheck(digits) && isKnownCardIin(digits);
}

export function panicPanDetected(details: Record<string, unknown>): never {
  throw new PfError("E_PF_PAN_DETECTED", "Payment-card-like data is prohibited in this payload", {
    ...details,
    reason: "pan_detected",
  });
}

function scanString(value: string, path: string): void {
  const candidate = /(?<![0-9])(?:[0-9][ -]?){12,18}[0-9](?![0-9])/g;
  let match: RegExpExecArray | null;
  while ((match = candidate.exec(value)) !== null) {
    const digits = match[0].replace(/[^0-9]/g, "");
    if (isPanCandidate(digits)) {
      panicPanDetected({ field: path, reason: "pan_detected" });
    }
  }
}

function walk(value: unknown, path: string, seen: Set<object>): void {
  if (typeof value === "string") {
    scanString(value, path);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((entry, index) => walk(entry, `${path}[${index}]`, seen));
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const fieldPath = path ? `${path}.${key}` : key;
    if (BANNED_NORMALIZED.has(normalizeFieldName(key))) {
      throw new PfError("E_PF_PAN_DETECTED", "Card-data field names are prohibited", {
        field: fieldPath,
        reason: "banned_card_field",
      });
    }
    walk(entry, fieldPath, seen);
  }
}

export function assertNoPan(value: unknown): void {
  walk(value, "", new Set<object>());
}

export const assertPanGuard = assertNoPan;
export const assertPanFreePayload = assertNoPan;

export function isValidAbaRoutingNumber(value: string): boolean {
  if (typeof value !== "string") return false;
  const digits = value.replace(/[ -]/g, "");
  if (!/^\d{9}$/.test(digits) || digits === "000000000") return false;
  const d = [...digits].map((ch) => Number(ch));
  const checksum =
    3 * ((d[0] ?? 0) + (d[3] ?? 0) + (d[6] ?? 0)) +
    7 * ((d[1] ?? 0) + (d[4] ?? 0) + (d[7] ?? 0)) +
    ((d[2] ?? 0) + (d[5] ?? 0) + (d[8] ?? 0));
  return checksum % 10 === 0;
}
