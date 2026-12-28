// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — pure Gregorian ISO date and business-day helpers.
// All arithmetic uses integer year/month/day operations (zero Date timezone drift).

import { PfError } from "@shing.wong/sure-premium-finance-model";
import { isSafeJsInteger } from "./db-codec.js";

export interface ParsedIsoDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function invalidDate(iso: unknown, reason: string): never {
  throw new PfError("E_PF_CLI_ARGS", "Invalid ISO calendar date", {
    field: "date",
    value: typeof iso === "string" ? iso : String(iso),
    reason,
  });
}

function isIntegerNumber(value: unknown): value is number {
  return isSafeJsInteger(value);
}

function integerError(field: string, reason: string): never {
  throw new PfError("E_PF_CLI_ARGS", "Value must be an integer", { field, reason });
}

export function isLeapYear(year: number): boolean {
  if (!isIntegerNumber(year)) integerError("year", "invalid_year");
  if (year % 400 === 0) return true;
  if (year % 100 === 0) return false;
  return year % 4 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (!isIntegerNumber(year) || !isIntegerNumber(month) || month < 1 || month > 12) {
    invalidDate(`${year}-${month}`, "invalid_month");
  }
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

export function parseIsoDate(iso: string): ParsedIsoDate {
  if (typeof iso !== "string") invalidDate(iso, "invalid_date_format");
  const pattern = /^(\d{4})-(\d{2})-(\d{2})$/;
  const match = pattern.exec(iso);
  if (!match) invalidDate(iso, "invalid_date_format");
  const yearText = match[1];
  const monthText = match[2];
  const dayText = match[3];
  if (yearText === undefined || monthText === undefined || dayText === undefined) {
    invalidDate(iso, "invalid_date_format");
  }
  const year = parseIntDigits(yearText);
  const month = parseIntDigits(monthText);
  const day = parseIntDigits(dayText);
  if (year < 1 || year > 9999) invalidDate(iso, "invalid_year");
  if (month < 1 || month > 12) invalidDate(iso, "invalid_month");
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) invalidDate(iso, "invalid_day");
  return { year, month, day };
}

function parseIntDigits(text: string): number {
  let value = 0;
  for (let index = 0; index < text.length; index = index + 1) {
    const code = text.charCodeAt(index) - 48;
    value = value * 10 + code;
  }
  return value;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

function pad4(value: number): string {
  if (value >= 1000) return `${value}`;
  if (value >= 100) return `0${value}`;
  if (value >= 10) return `00${value}`;
  return `000${value}`;
}

export function formatIsoDate(year: number, month: number, day: number): string {
  if (!isIntegerNumber(year) || year < 1 || year > 9999) {
    invalidDate(`${year}-${month}-${day}`, "invalid_year");
  }
  if (!isIntegerNumber(month) || month < 1 || month > 12) {
    invalidDate(`${year}-${month}-${day}`, "invalid_month");
  }
  const maxDay = daysInMonth(year, month);
  if (!isIntegerNumber(day) || day < 1 || day > maxDay) {
    invalidDate(`${year}-${month}-${day}`, "invalid_day");
  }
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

function floorDivInt(a: number, b: number): number {
  const remainder = a % b;
  let quotient = (a - remainder) / b;
  if (remainder !== 0 && a < 0) quotient = quotient - 1;
  return quotient;
}

function daysFromCivil(year: number, month: number, day: number): number {
  const adjustedYear = year - (month <= 2 ? 1 : 0);
  const era = floorDivInt(adjustedYear, 400);
  const yearOfEra = adjustedYear - era * 400;
  const adjustedMonth = month + (month > 2 ? -3 : 9);
  const dayOfYear = floorDivInt(153 * adjustedMonth + 2, 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 +
    floorDivInt(yearOfEra, 4) -
    floorDivInt(yearOfEra, 100) +
    dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

function civilFromDays(serialDay: number): ParsedIsoDate {
  const shifted = serialDay + 719468;
  const era = floorDivInt(shifted, 146097);
  const dayOfEra = shifted - era * 146097;
  const yearOfEra = floorDivInt(
    dayOfEra -
      floorDivInt(dayOfEra, 1460) +
      floorDivInt(dayOfEra, 36524) -
      floorDivInt(dayOfEra, 146096),
    365,
  );
  let year = yearOfEra + era * 400;
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + floorDivInt(yearOfEra, 4) - floorDivInt(yearOfEra, 100));
  const monthPrime = floorDivInt(5 * dayOfYear + 2, 153);
  const day = dayOfYear - floorDivInt(153 * monthPrime + 2, 5) + 1;
  const month = monthPrime + (monthPrime < 10 ? 3 : -9);
  year = year + (month <= 2 ? 1 : 0);
  if (year < 1 || year > 9999) invalidDate(`${year}-${month}-${day}`, "date_out_of_bounds");
  return { year, month, day };
}

export function addCalendarDays(iso: string, days: number): string {
  if (!isIntegerNumber(days)) integerError("days", "invalid_day_count");
  const parsed = parseIsoDate(iso);
  const serial = daysFromCivil(parsed.year, parsed.month, parsed.day) + days;
  const result = civilFromDays(serial);
  return formatIsoDate(result.year, result.month, result.day);
}

export function diffCalendarDays(startIso: string, endIso: string): number {
  const start = parseIsoDate(startIso);
  const end = parseIsoDate(endIso);
  return (
    daysFromCivil(end.year, end.month, end.day) -
    daysFromCivil(start.year, start.month, start.day)
  );
}

export function addCalendarMonthsAnchored(anchorIso: string, monthsToAdd: number): string {
  if (!isIntegerNumber(monthsToAdd)) integerError("monthsToAdd", "invalid_month_count");
  const anchor = parseIsoDate(anchorIso);
  const totalMonths = anchor.year * 12 + (anchor.month - 1) + monthsToAdd;
  const targetYear = floorDivInt(totalMonths, 12);
  const targetMonth = totalMonths - targetYear * 12 + 1;
  if (targetYear < 1 || targetYear > 9999) {
    invalidDate(anchorIso, "date_out_of_bounds");
  }
  const maxDay = daysInMonth(targetYear, targetMonth);
  const targetDay = anchor.day <= maxDay ? anchor.day : maxDay;
  return formatIsoDate(targetYear, targetMonth, targetDay);
}

function isWeekday(iso: string): boolean {
  const parsed = parseIsoDate(iso);
  const serial = daysFromCivil(parsed.year, parsed.month, parsed.day);
  const dayOfWeek = ((serial + 4) % 7 + 7) % 7;
  return dayOfWeek >= 1 && dayOfWeek <= 5;
}

export function addBusinessDays(
  iso: string,
  businessDays: number,
  holidays?: ReadonlySet<string>,
): string {
  if (!isIntegerNumber(businessDays)) integerError("businessDays", "invalid_business_day_count");
  parseIsoDate(iso);
  const holidaySet = holidays ?? new Set<string>();
  const step = businessDays < 0 ? -1 : 1;
  let remaining = businessDays < 0 ? -businessDays : businessDays;
  let current = iso;
  while (remaining > 0) {
    current = addCalendarDays(current, step);
    if (isWeekday(current) && !holidaySet.has(current)) {
      remaining = remaining - 1;
    }
  }
  return current;
}
