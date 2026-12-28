// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — statutory refund, Rule-of-78s and sequential payoff quotes.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  add,
  centsToRational,
  cmp,
  min,
  mul,
  neg,
  normalizeRational,
  rational,
  roundHalfEvenCents,
  sub,
  type Rational,
} from "./rational.js";
import {
  assertIntegerInRange,
  assertMoneyCents,
  assertNonNegativeMoney,
  MAX_INSTALLMENT_COUNT,
} from "./validation.js";
import { diffCalendarDays, parseIsoDate } from "./calendar.js";
import type {
  JurisdictionRuleSet,
  PayoffQuoteInput,
  PayoffQuoteResult,
  RefundMethod,
  RefundResult,
  RuleOf78sRefundInput,
  StatutoryRefundInput,
} from "./types.js";

const ZERO = rational(0n);
const ONE = rational(1n);

function argError(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_CLI_ARGS", message, details);
}

function addAll(values: readonly Rational[]): Rational {
  let total = ZERO;
  for (const value of values) total = add(total, value);
  return total;
}

export function calculateRuleOf78sRefund(input: RuleOf78sRefundInput): Rational {
  assertNonNegativeMoney(input.refundableFinanceCharge, "refundableFinanceCharge");
  assertIntegerInRange(input.installmentCount, 1, MAX_INSTALLMENT_COUNT, "installmentCount");
  assertIntegerInRange(
    input.remainingFullInstallments,
    0,
    input.installmentCount,
    "remainingFullInstallments",
  );
  if (input.remainingFullInstallments === 0) return ZERO;
  const n = BigInt(input.installmentCount);
  const m = BigInt(input.remainingFullInstallments);
  const weight = rational(m * (m + 1n), n * (n + 1n));
  const cents = roundHalfEvenCents(
    mul(normalizeRational(input.refundableFinanceCharge), weight),
  );
  return centsToRational(cents);
}

function validateRefundSchedule(schedule: readonly { readonly periodStart: string; readonly dueDate: string; readonly scheduledInterest: Rational; readonly scheduledPrincipal: Rational; readonly scheduledTotal: Rational }[]): Rational {
  if (!Array.isArray(schedule) || schedule.length === 0) {
    argError("schedule must be a non-empty array", {
      field: "schedule",
      reason: "invalid_schedule",
    });
  }
  if (schedule.length > MAX_INSTALLMENT_COUNT) {
    argError("schedule exceeds maximum installment count", {
      field: "schedule",
      reason: "invalid_schedule",
    });
  }
  const interests: Rational[] = [];
  for (let index = 0; index < schedule.length; index = index + 1) {
    const row = schedule[index];
    if (!row || typeof row !== "object") {
      argError("schedule row is malformed", {
        field: `schedule[${index}]`,
        reason: "invalid_schedule_row",
      });
    }
    parseIsoDate(row.periodStart);
    parseIsoDate(row.dueDate);
    assertNonNegativeMoney(row.scheduledInterest, `schedule[${index}].scheduledInterest`);
    assertNonNegativeMoney(row.scheduledPrincipal, `schedule[${index}].scheduledPrincipal`);
    assertNonNegativeMoney(row.scheduledTotal, `schedule[${index}].scheduledTotal`);
    interests.push(normalizeRational(row.scheduledInterest));
  }
  return addAll(interests);
}

function applyRefundDeMinimis(
  grossRefund: Rational,
  threshold: Rational,
): { netRefund: Rational; deMinimisApplied: boolean } {
  if (cmp(grossRefund, threshold) < 0) {
    return { netRefund: ZERO, deMinimisApplied: true };
  }
  return { netRefund: grossRefund, deMinimisApplied: false };
}

function computeRefundForMethod(
  ruleSet: JurisdictionRuleSet,
  input: StatutoryRefundInput,
  method: RefundMethod,
  remainingFullInstallments: number,
): RefundResult {
  const threshold = normalizeRational(ruleSet.refundRule.refundDeMinimis);
  let grossRefund: Rational;
  if (method === "rule_of_78s") {
    grossRefund = calculateRuleOf78sRefund({
      refundableFinanceCharge: input.refundableFinanceCharge,
      installmentCount: input.schedule.length,
      remainingFullInstallments,
    });
  } else {
    let total = ZERO;
    for (const row of input.schedule) {
      const interest = normalizeRational(row.scheduledInterest);
      let unearned: Rational;
      if (input.payoffDate >= row.dueDate) {
        unearned = ZERO;
      } else if (input.payoffDate <= row.periodStart) {
        unearned = interest;
      } else {
        const elapsedDays = diffCalendarDays(row.periodStart, input.payoffDate);
        const earnedFraction = min(ONE, rational(BigInt(elapsedDays), 30n));
        const earnedCents = roundHalfEvenCents(mul(interest, earnedFraction));
        const difference = sub(interest, centsToRational(earnedCents));
        unearned = cmp(difference, ZERO) < 0 ? ZERO : difference;
      }
      total = add(total, unearned);
    }
    grossRefund = total;
  }
  const minimized = applyRefundDeMinimis(grossRefund, threshold);
  return {
    refundMethod: method,
    remainingFullInstallments,
    grossRefund,
    netRefund: minimized.netRefund,
    deMinimisApplied: minimized.deMinimisApplied,
    deMinimisThreshold: threshold,
  };
}

export function calculateStatutoryRefund(
  ruleSet: JurisdictionRuleSet,
  input: StatutoryRefundInput,
): RefundResult {
  assertNonNegativeMoney(input.refundableFinanceCharge, "refundableFinanceCharge");
  parseIsoDate(input.effectiveDate);
  parseIsoDate(input.payoffDate);
  if (input.payoffDate < input.effectiveDate) {
    argError("payoffDate must not precede effectiveDate", {
      field: "payoffDate",
      reason: "payoff_before_effective_date",
    });
  }
  const totalScheduledInterest = validateRefundSchedule(input.schedule);
  if (cmp(input.refundableFinanceCharge, totalScheduledInterest) > 0) {
    argError("refundableFinanceCharge exceeds scheduled interest", {
      field: "refundableFinanceCharge",
      reason: "refundable_finance_charge_exceeds_interest",
    });
  }
  const defaultMethod = ruleSet.refundRule.defaultMethod;
  let method: RefundMethod = defaultMethod;
  const override = input.refundMethodOverride;
  if (override !== undefined) {
    if (!ruleSet.refundRule.allowedMethods.includes(override)) {
      argError("Refund method override is not allowed for this jurisdiction", {
        field: "refundMethodOverride",
        reason: "refund_method_not_allowed",
      });
    }
    method = override;
  }

  let remainingFullInstallments = 0;
  for (const row of input.schedule) {
    if (input.payoffDate <= row.periodStart) {
      remainingFullInstallments = remainingFullInstallments + 1;
    }
  }

  if (
    ruleSet.refundRule.requireAtLeastAsBeneficialAsDefault &&
    override !== undefined &&
    method !== defaultMethod
  ) {
    const defaultResult = computeRefundForMethod(
      ruleSet,
      input,
      defaultMethod,
      remainingFullInstallments,
    );
    const overrideResult = computeRefundForMethod(
      ruleSet,
      input,
      method,
      remainingFullInstallments,
    );
    if (cmp(overrideResult.netRefund, defaultResult.netRefund) < 0) {
      throw new PfError(
        "E_PF_STATUTORY_CAP_EXCEEDED",
        "Refund override is less beneficial than the statutory default refund method",
        {
          reason: "refund_override_less_beneficial_than_statutory_default",
          defaultNetRefund: defaultResult.netRefund,
          overrideNetRefund: overrideResult.netRefund,
        },
      );
    }
    return overrideResult;
  }
  return computeRefundForMethod(ruleSet, input, method, remainingFullInstallments);
}

/**
 * Calculate a sequential, fully paid Stage 1 payoff quote.
 *
 * Stage 1 restricts this function to `paidInstallmentCount` representing exactly the
 * first N installments paid in full with no partial payments, out-of-order payments,
 * reversals, or unapplied cash allocation. Stage 2 servicing must supply an independently
 * reconciled payment-allocation state for those cases.
 */
export function calculatePayoffQuote(
  ruleSet: JurisdictionRuleSet,
  input: PayoffQuoteInput,
): PayoffQuoteResult {
  if (!Array.isArray(input.schedule) || input.schedule.length === 0) {
    argError("schedule must be a non-empty array", {
      field: "schedule",
      reason: "invalid_schedule",
    });
  }
  if (input.schedule.length > MAX_INSTALLMENT_COUNT) {
    argError("schedule exceeds maximum installment count", {
      field: "schedule",
      reason: "invalid_schedule",
    });
  }
  parseIsoDate(input.effectiveDate);
  const firstRow = input.schedule[0];
  if (!firstRow || firstRow.periodStart !== input.effectiveDate) {
    argError("Schedule first periodStart must match effectiveDate", {
      field: "schedule",
      reason: "schedule_effective_date_mismatch",
    });
  }
  assertIntegerInRange(
    input.paidInstallmentCount,
    0,
    input.schedule.length,
    "paidInstallmentCount",
  );
  let unpaidLateFees: Rational;
  if (input.unpaidLateFees === undefined) {
    unpaidLateFees = ZERO;
  } else {
    assertNonNegativeMoney(input.unpaidLateFees, "unpaidLateFees");
    unpaidLateFees = normalizeRational(input.unpaidLateFees);
  }
  let cancellationFee: Rational;
  if (input.cancellationFee === undefined) {
    cancellationFee = ZERO;
  } else {
    assertNonNegativeMoney(input.cancellationFee, "cancellationFee");
    cancellationFee = normalizeRational(input.cancellationFee);
  }
  let unappliedCredits: Rational;
  if (input.unappliedCredits === undefined) {
    unappliedCredits = ZERO;
  } else {
    assertNonNegativeMoney(input.unappliedCredits, "unappliedCredits");
    unappliedCredits = normalizeRational(input.unappliedCredits);
  }
  if (cmp(cancellationFee, ruleSet.cancellationFeeCap) > 0) {
    throw new PfError(
      "E_PF_STATUTORY_CAP_EXCEEDED",
      "Cancellation fee exceeds the statutory cap",
      {
        field: "cancellationFee",
        reason: "cancellation_fee_cap_exceeded",
        cancellationFee,
        cancellationFeeCap: ruleSet.cancellationFeeCap,
      },
    );
  }

  const unpaidRows = input.schedule.slice(input.paidInstallmentCount);
  let unpaidPrincipal = ZERO;
  let remainingScheduledTotal = ZERO;
  for (let index = 0; index < unpaidRows.length; index = index + 1) {
    const row = unpaidRows[index];
    if (!row || typeof row !== "object") {
      argError("schedule row is malformed", {
        field: `schedule[${input.paidInstallmentCount + index}]`,
        reason: "invalid_schedule_row",
      });
    }
    assertNonNegativeMoney(
      row.scheduledPrincipal,
      `schedule[${input.paidInstallmentCount + index}].scheduledPrincipal`,
    );
    assertNonNegativeMoney(
      row.scheduledTotal,
      `schedule[${input.paidInstallmentCount + index}].scheduledTotal`,
    );
    unpaidPrincipal = add(unpaidPrincipal, normalizeRational(row.scheduledPrincipal));
    remainingScheduledTotal = add(
      remainingScheduledTotal,
      normalizeRational(row.scheduledTotal),
    );
  }

  const refund = calculateStatutoryRefund(ruleSet, {
    schedule: input.schedule,
    effectiveDate: input.effectiveDate,
    payoffDate: input.payoffDate,
    refundableFinanceCharge: input.refundableFinanceCharge,
    ...(input.refundMethodOverride !== undefined
      ? { refundMethodOverride: input.refundMethodOverride }
      : {}),
  });

  let rawBalance = sub(remainingScheduledTotal, refund.netRefund);
  rawBalance = add(rawBalance, unpaidLateFees);
  rawBalance = add(rawBalance, cancellationFee);
  rawBalance = sub(rawBalance, unappliedCredits);

  let netPayoffAmount: Rational;
  let rawSurplus: Rational;
  let surplusDueBorrower: Rational;
  let surplusDeMinimisApplied: boolean;
  if (cmp(rawBalance, ZERO) >= 0) {
    netPayoffAmount = rawBalance;
    rawSurplus = ZERO;
    surplusDueBorrower = ZERO;
    surplusDeMinimisApplied = false;
  } else {
    netPayoffAmount = ZERO;
    rawSurplus = neg(rawBalance);
    surplusDeMinimisApplied =
      cmp(rawSurplus, ruleSet.refundRule.surplusRefundDeMinimis) < 0;
    surplusDueBorrower = surplusDeMinimisApplied ? ZERO : rawSurplus;
  }
  return {
    unpaidPrincipal,
    remainingScheduledTotal,
    refund,
    unpaidLateFees,
    cancellationFee,
    unappliedCredits,
    netPayoffAmount,
    rawSurplus,
    surplusDueBorrower,
    surplusDeMinimisApplied,
  };
}
