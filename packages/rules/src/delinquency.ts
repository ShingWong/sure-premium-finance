// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — delinquency fee precedence and statutory cancellation timing.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  addCalendarDays,
  addBusinessDays,
  parseIsoDate,
} from "./calendar.js";
import {
  centsToRational,
  cmp,
  mul,
  normalizeRational,
  rational,
  roundHalfEvenCents,
  type Rational,
} from "./rational.js";
import { assertNonNegativeMoney, assertPositiveMoney } from "./validation.js";
import type {
  CancellationScheduleInput,
  CancellationScheduleResult,
  DelinquencyFeeInput,
  DelinquencyFeeResult,
  JurisdictionRuleSet,
} from "./types.js";

const ZERO = rational(0n);

function argError(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_CLI_ARGS", message, details);
}

function internalError(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_INTERNAL", message, details);
}

export function calculateDelinquencyFee(
  ruleSet: JurisdictionRuleSet,
  input: DelinquencyFeeInput,
): DelinquencyFeeResult {
  if (input.borrowerType !== "personal" && input.borrowerType !== "commercial") {
    argError("Unsupported borrower type", {
      field: "borrowerType",
      reason: "invalid_borrower_type",
    });
  }
  assertPositiveMoney(input.installmentAmount, "installmentAmount");
  if (
    typeof input.daysPastDue !== "number" ||
    input.daysPastDue !== input.daysPastDue ||
    input.daysPastDue % 1 !== 0
  ) {
    argError("daysPastDue must be an integer", {
      field: "daysPastDue",
      reason: "invalid_days_past_due",
    });
  }
  const rule = ruleSet.delinquencyRule;
  if (input.daysPastDue <= rule.graceDays) {
    return {
      feeAmount: ZERO,
      capApplied: false,
      withinGracePeriod: true,
    };
  }
  const percentCents = roundHalfEvenCents(
    mul(normalizeRational(input.installmentAmount), rule.percentRate),
  );
  let fee: Rational = centsToRational(percentCents);
  if (rule.minFlat !== null) {
    const minimum = normalizeRational(rule.minFlat);
    if (cmp(fee, minimum) < 0) fee = minimum;
  }
  const cap =
    input.borrowerType === "personal" ? rule.personalMaxFlat : rule.commercialMaxFlat;
  let capApplied = false;
  if (cap !== null) {
    const maximum = normalizeRational(cap);
    if (cmp(fee, maximum) > 0) {
      fee = maximum;
      capApplied = true;
    }
  }
  return {
    feeAmount: fee,
    capApplied,
    withinGracePeriod: false,
  };
}

export function calculateCancellationSchedule(
  ruleSet: JurisdictionRuleSet,
  input: CancellationScheduleInput,
): CancellationScheduleResult {
  parseIsoDate(input.noticeMailedDate);
  const outOfStateNotice = input.outOfStateNotice ?? false;
  if (typeof outOfStateNotice !== "boolean") {
    argError("outOfStateNotice must be a boolean", {
      field: "outOfStateNotice",
      reason: "invalid_boolean",
    });
  }
  const noticeRule = ruleSet.noticeRule;
  const effectiveNoticeDays =
    outOfStateNotice && noticeRule.outOfStateIntentToCancelDays !== null
      ? noticeRule.outOfStateIntentToCancelDays
      : noticeRule.intentToCancelDays;
  if (
    typeof effectiveNoticeDays !== "number" ||
    effectiveNoticeDays !== effectiveNoticeDays ||
    effectiveNoticeDays % 1 !== 0 ||
    effectiveNoticeDays < 0
  ) {
    internalError("Rule set has invalid intent-to-cancel notice days", {
      reason: "invalid_notice_days",
    });
  }
  const cureDeadlineDate = addCalendarDays(input.noticeMailedDate, effectiveNoticeDays);
  const earliestCancellationEffectiveDate = addCalendarDays(cureDeadlineDate, 1);
  const forwardDays = noticeRule.carrierForwardBusinessDays;
  let carrierForwardDeadline: {
    readonly businessDaysCount: number;
    readonly latestForwardDate: string;
  } | null = null;
  if (forwardDays !== null) {
    if (
      typeof forwardDays !== "number" ||
      forwardDays !== forwardDays ||
      forwardDays % 1 !== 0 ||
      forwardDays < 1
    ) {
      internalError("Rule set has invalid carrier forward business days", {
        reason: "invalid_carrier_forward_days",
      });
    }
    carrierForwardDeadline = {
      businessDaysCount: forwardDays,
      latestForwardDate: addBusinessDays(
        earliestCancellationEffectiveDate,
        forwardDays,
        input.holidays,
      ),
    };
  }
  return {
    effectiveNoticeDays,
    cureDeadlineDate,
    earliestCancellationEffectiveDate,
    carrierForwardDeadline,
  };
}
