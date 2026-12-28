// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — modular exact-rational premium finance calculation engine.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  add,
  centsToRational,
  cmp,
  div,
  eq,
  floorDivBigInt,
  isZero,
  max,
  min,
  mul,
  neg,
  normalizeRational,
  powInt,
  rational,
  roundHalfEvenCents,
  serializeCanonicalJson,
  sub,
  type Rational,
} from "./rational.js";
import {
  assertBoundedRational,
  assertIntegerInRange,
  assertMoneyCents,
  assertNonNegativeMoney,
  assertPositiveMoney,
  MAX_INSTALLMENT_COUNT,
} from "./validation.js";
import {
  addCalendarMonthsAnchored,
  parseIsoDate,
} from "./calendar.js";
import { calculateDocStampTax } from "./doc-stamp.js";
import { calculateDisclosedApr, computeUnitPeriods } from "./apr.js";
import { getJurisdictionRuleSet } from "./jurisdictions/index.js";
import type {
  AprPayment,
  BorrowerType,
  CalculationMethod,
  ChargeComponent,
  ChargeClassification,
  InstallmentRow,
  InstallmentScheduleResult,
  JurisdictionRuleSet,
  OriginationFeeCapRule,
  PermittedFeesResult,
  PolicyPremiumItem,
  PremiumBalanceResult,
  QuoteCalculationResult,
  QuoteInput,
  RegZCashFlowsResult,
  RuleSetLookupInput,
  SupportedEffectiveYear,
} from "./types.js";

const ZERO = rational(0n);
const ONE = rational(1n);

function argError(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_CLI_ARGS", message, details);
}

function internalError(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_INTERNAL", message, details);
}

function moneyCents(value: Rational, fieldName: string): bigint {
  assertMoneyCents(value, fieldName);
  const normalized = normalizeRational(value);
  return (normalized.num * 100n) / normalized.denom;
}

function validateBorrowerType(value: BorrowerType): void {
  if (value !== "personal" && value !== "commercial") {
    argError("Unsupported borrower type", {
      field: "borrowerType",
      reason: "invalid_borrower_type",
    });
  }
}

function validateFundingMode(value: string, fieldName: string): void {
  if (value !== "upfront" && value !== "financed") {
    argError("Unsupported fee funding mode", {
      field: fieldName,
      reason: "invalid_funding_mode",
    });
  }
}

function validateInstrumentClassification(value: string): void {
  if (
    value !== "taxable_written_obligation" &&
    value !== "exempt_instrument" &&
    value !== "non_fl_execution"
  ) {
    argError("Unsupported instrument classification", {
      field: "instrumentClassification",
      reason: "invalid_instrument_classification",
    });
  }
}

function validateClassification(value: string, fieldName: string): void {
  if (
    value !== "finance_charge" &&
    value !== "excluded_tax" &&
    value !== "principal_disbursement"
  ) {
    argError("Unsupported charge classification", {
      field: fieldName,
      reason: "invalid_charge_classification",
    });
  }
}

function normalizeChargeComponent(
  component: ChargeComponent,
  fieldName: string,
): ChargeComponent {
  if (!component || typeof component !== "object") {
    argError("Charge component must be an object", {
      field: fieldName,
      reason: "invalid_charge_component",
    });
  }
  if (typeof component.id !== "string" || component.id.length === 0) {
    argError("Charge component id must be a non-empty string", {
      field: `${fieldName}.id`,
      reason: "invalid_component_id",
    });
  }
  if (typeof component.label !== "string" || component.label.length === 0) {
    argError("Charge component label must be a non-empty string", {
      field: `${fieldName}.label`,
      reason: "invalid_component_label",
    });
  }
  validateClassification(component.classification, `${fieldName}.classification`);
  validateFundingMode(component.fundingMode, `${fieldName}.fundingMode`);
  assertNonNegativeMoney(component.amount, `${fieldName}.amount`);
  if (component.classification === "excluded_tax") {
    validateTaxExclusionEligibility(component);
  }
  const normalized: ChargeComponent = {
    id: component.id,
    label: component.label,
    amount: normalizeRational(component.amount),
    classification: component.classification,
    fundingMode: component.fundingMode,
    ...(component.taxExclusionEligibility !== undefined
      ? { taxExclusionEligibility: component.taxExclusionEligibility }
      : {}),
  };
  return normalized;
}

export function validateTaxExclusionEligibility(component: ChargeComponent): void {
  if (!component || typeof component !== "object") {
    argError("Charge component is malformed", {
      field: "component",
      reason: "ineligible_tax_exclusion",
    });
  }
  if (component.classification !== "excluded_tax") return;
  const eligibility = component.taxExclusionEligibility;
  if (
    eligibility === undefined ||
    eligibility.itemizedAndDisclosed !== true ||
    eligibility.prescribedByLaw !== true ||
    eligibility.payableToPublicOfficial !== true
  ) {
    throw new PfError(
      "E_PF_CLI_ARGS",
      "Excluded tax classification requires 12 CFR § 1026.4(e)(1) eligibility",
      {
        field: "taxExclusionEligibility",
        reason: "ineligible_tax_exclusion",
        componentId: component.id,
      },
    );
  }
}

export function calculatePremiumBalance(input: {
  readonly grossPremium?: Rational;
  readonly downPayment?: Rational;
  readonly policies?: readonly PolicyPremiumItem[];
}): PremiumBalanceResult {
  let grossPremium: Rational;
  let downPayment: Rational;
  if (input.policies !== undefined) {
    if (!Array.isArray(input.policies) || input.policies.length === 0) {
      argError("policies must be a non-empty array when supplied", {
        field: "policies",
        reason: "empty_policies",
      });
    }
    let grossSum = ZERO;
    let downSum = ZERO;
    for (let index = 0; index < input.policies.length; index = index + 1) {
      const item = input.policies[index];
      if (!item || typeof item !== "object") {
        argError("Policy premium item is malformed", {
          field: `policies[${index}]`,
          reason: "invalid_policy_item",
        });
      }
      assertPositiveMoney(item.grossPremium, `policies[${index}].grossPremium`);
      assertNonNegativeMoney(item.downPayment, `policies[${index}].downPayment`);
      if (cmp(item.downPayment, item.grossPremium) > 0) {
        argError("Policy down payment exceeds gross premium", {
          field: `policies[${index}].downPayment`,
          reason: "down_payment_exceeds_gross_premium",
        });
      }
      grossSum = add(grossSum, normalizeRational(item.grossPremium));
      downSum = add(downSum, normalizeRational(item.downPayment));
    }
    if (input.grossPremium !== undefined) {
      assertPositiveMoney(input.grossPremium, "grossPremium");
      if (!eq(input.grossPremium, grossSum)) {
        argError("grossPremium does not match policies sum", {
          field: "grossPremium",
          reason: "gross_premium_sum_mismatch",
        });
      }
    }
    if (input.downPayment !== undefined) {
      assertNonNegativeMoney(input.downPayment, "downPayment");
      if (!eq(input.downPayment, downSum)) {
        argError("downPayment does not match policies sum", {
          field: "downPayment",
          reason: "down_payment_sum_mismatch",
        });
      }
    }
    grossPremium = grossSum;
    downPayment = downSum;
  } else {
    if (input.grossPremium === undefined) {
      argError("grossPremium or policies is required", {
        field: "grossPremium",
        reason: "missing_premium_input",
      });
    }
    assertPositiveMoney(input.grossPremium, "grossPremium");
    grossPremium = normalizeRational(input.grossPremium);
    if (input.downPayment !== undefined) {
      assertNonNegativeMoney(input.downPayment, "downPayment");
      downPayment = normalizeRational(input.downPayment);
    } else {
      downPayment = ZERO;
    }
  }
  const netPremiumFinanced = sub(grossPremium, downPayment);
  if (cmp(netPremiumFinanced, ZERO) <= 0) {
    argError("Net premium financed must be positive", {
      field: "netPremiumFinanced",
      reason: "non_positive_net_premium",
    });
  }
  return { grossPremium, downPayment, netPremiumFinanced };
}

export function resolveOriginationFeeCap(
  rule: OriginationFeeCapRule,
  input: { readonly borrowerType: BorrowerType; readonly principalReference: Rational },
): Rational {
  validateBorrowerType(input.borrowerType);
  assertNonNegativeMoney(input.principalReference, "principalReference");
  if (rule.mode === "flat") {
    if (rule.flatCap === undefined) {
      internalError("Flat origination fee cap is missing", { reason: "missing_flat_cap" });
    }
    assertNonNegativeMoney(rule.flatCap, "originationFeeCap.flatCap");
    return normalizeRational(rule.flatCap);
  }
  if (rule.mode === "tiered_by_principal") {
    if (input.borrowerType === "commercial") {
      if (rule.commercialCap === undefined) {
        internalError("Commercial origination fee cap is missing", {
          reason: "missing_commercial_cap",
        });
      }
      assertNonNegativeMoney(rule.commercialCap, "originationFeeCap.commercialCap");
      return normalizeRational(rule.commercialCap);
    }
    if (
      rule.personalThreshold === undefined ||
      rule.personalBelowOrEqualCap === undefined ||
      rule.personalAboveCap === undefined
    ) {
      internalError("Tiered personal origination fee caps are incomplete", {
        reason: "missing_tiered_cap",
      });
    }
    assertMoneyCents(rule.personalThreshold, "originationFeeCap.personalThreshold");
    assertNonNegativeMoney(
      rule.personalBelowOrEqualCap,
      "originationFeeCap.personalBelowOrEqualCap",
    );
    assertNonNegativeMoney(rule.personalAboveCap, "originationFeeCap.personalAboveCap");
    if (cmp(input.principalReference, rule.personalThreshold) <= 0) {
      return normalizeRational(rule.personalBelowOrEqualCap);
    }
    return normalizeRational(rule.personalAboveCap);
  }
  argError("Unsupported origination fee cap mode", {
    field: "originationFeeCap.mode",
    reason: "invalid_cap_mode",
  });
}

export function calculatePermittedFees(
  ruleSet: JurisdictionRuleSet,
  input: {
    readonly borrowerType: BorrowerType;
    readonly netPremiumFinanced: Rational;
    readonly originationFee?: Rational;
    readonly originationFeeMode?: "upfront" | "financed";
    readonly instrumentClassification?:
      | "taxable_written_obligation"
      | "exempt_instrument"
      | "non_fl_execution";
    readonly taxableObligation?: Rational;
    readonly docStampTaxMode?: "upfront" | "financed";
    readonly docStampItemizedAndDisclosed?: boolean;
    readonly extraComponents?: readonly ChargeComponent[];
  },
): PermittedFeesResult {
  validateBorrowerType(input.borrowerType);
  assertPositiveMoney(input.netPremiumFinanced, "netPremiumFinanced");
  let originationFee: Rational;
  if (input.originationFee === undefined) {
    originationFee = ZERO;
  } else {
    assertNonNegativeMoney(input.originationFee, "originationFee");
    originationFee = normalizeRational(input.originationFee);
  }
  const originationFeeMode = input.originationFeeMode ?? "upfront";
  validateFundingMode(originationFeeMode, "originationFeeMode");
  const docStampTaxMode = input.docStampTaxMode ?? "upfront";
  validateFundingMode(docStampTaxMode, "docStampTaxMode");
  const docStampItemizedAndDisclosed = input.docStampItemizedAndDisclosed ?? true;
  if (typeof docStampItemizedAndDisclosed !== "boolean") {
    argError("docStampItemizedAndDisclosed must be a boolean", {
      field: "docStampItemizedAndDisclosed",
      reason: "invalid_boolean",
    });
  }

  const jurisdictionCode = ruleSet.metadata.jurisdictionCode;
  const isFlorida = jurisdictionCode === "US-FL";
  let instrumentClassification = input.instrumentClassification;
  if (instrumentClassification === undefined) {
    if (isFlorida) {
      argError("instrumentClassification is required for US-FL", {
        field: "instrumentClassification",
        reason: "instrument_classification_required",
      });
    }
    instrumentClassification = "exempt_instrument";
  }
  validateInstrumentClassification(instrumentClassification);

  let taxableObligation: Rational;
  if (input.taxableObligation === undefined) {
    taxableObligation = normalizeRational(input.netPremiumFinanced);
    assertBoundedRational(taxableObligation, "taxableObligation");
  } else {
    assertBoundedRational(input.taxableObligation, "taxableObligation");
    if (cmp(input.taxableObligation, ZERO) < 0) {
      argError("taxableObligation must be non-negative", {
        field: "taxableObligation",
        reason: "negative_taxable_obligation",
      });
    }
    taxableObligation = normalizeRational(input.taxableObligation);
  }

  const applicableOriginationFeeCap = resolveOriginationFeeCap(ruleSet.originationFeeCap, {
    borrowerType: input.borrowerType,
    principalReference: normalizeRational(input.netPremiumFinanced),
  });
  if (cmp(originationFee, applicableOriginationFeeCap) > 0) {
    throw new PfError(
      "E_PF_STATUTORY_CAP_EXCEEDED",
      "Origination fee exceeds the statutory cap",
      {
        field: "originationFee",
        reason: "origination_fee_cap_exceeded",
        originationFee,
        applicableOriginationFeeCap,
      },
    );
  }

  const docStampTax = calculateDocStampTax({
    jurisdictionCode,
    instrumentClassification,
    taxableObligation,
  });
  const components: ChargeComponent[] = [];
  const usedIds = new Set<string>();

  if (cmp(originationFee, ZERO) > 0) {
    components.push({
      id: "origination_fee",
      label: "Origination fee",
      amount: originationFee,
      classification: "finance_charge",
      fundingMode: originationFeeMode,
    });
    usedIds.add("origination_fee");
  }

  if (cmp(docStampTax.taxAmount, ZERO) > 0) {
    if (docStampItemizedAndDisclosed) {
      const stampComponent: ChargeComponent = {
        id: "doc_stamp_tax",
        label: "Documentary stamp tax",
        amount: normalizeRational(docStampTax.taxAmount),
        classification: "excluded_tax",
        fundingMode: docStampTaxMode,
        taxExclusionEligibility: {
          itemizedAndDisclosed: true,
          prescribedByLaw: true,
          payableToPublicOfficial: true,
        },
      };
      validateTaxExclusionEligibility(stampComponent);
      components.push(stampComponent);
    } else {
      components.push({
        id: "doc_stamp_tax",
        label: "Documentary stamp tax",
        amount: normalizeRational(docStampTax.taxAmount),
        classification: "finance_charge",
        fundingMode: docStampTaxMode,
      });
    }
    usedIds.add("doc_stamp_tax");
  }

  if (input.extraComponents !== undefined) {
    if (!Array.isArray(input.extraComponents)) {
      argError("extraComponents must be an array", {
        field: "extraComponents",
        reason: "invalid_extra_components",
      });
    }
    const reserved = new Set(["net_premium_financed", "origination_fee", "doc_stamp_tax"]);
    for (let index = 0; index < input.extraComponents.length; index = index + 1) {
      const raw = input.extraComponents[index];
      if (!raw || typeof raw !== "object") {
        argError("Extra component is malformed", {
          field: `extraComponents[${index}]`,
          reason: "invalid_charge_component",
        });
      }
      if (reserved.has(raw.id)) {
        argError("Extra component uses a reserved identifier", {
          field: `extraComponents[${index}].id`,
          id: raw.id,
          reason: "reserved_component_id",
        });
      }
      if (usedIds.has(raw.id)) {
        argError("Duplicate charge component identifier", {
          field: `extraComponents[${index}].id`,
          id: raw.id,
          reason: "duplicate_component_id",
        });
      }
      const normalized = normalizeChargeComponent(raw, `extraComponents[${index}]`);
      components.push(normalized);
      usedIds.add(normalized.id);
    }
  }

  return {
    originationFee,
    applicableOriginationFeeCap,
    taxableObligation,
    docStampTax,
    components,
  };
}

export function calculateContractPrincipal(input: {
  readonly netPremiumFinanced: Rational;
  readonly components: readonly ChargeComponent[];
}): Rational {
  assertPositiveMoney(input.netPremiumFinanced, "netPremiumFinanced");
  if (!Array.isArray(input.components)) {
    argError("components must be an array", {
      field: "components",
      reason: "invalid_components",
    });
  }
  let financedTotal = ZERO;
  for (let index = 0; index < input.components.length; index = index + 1) {
    const component = input.components[index];
    if (!component || typeof component !== "object") {
      argError("Charge component is malformed", {
        field: `components[${index}]`,
        reason: "invalid_charge_component",
      });
    }
    assertNonNegativeMoney(component.amount, `components[${index}].amount`);
    if (component.fundingMode === "financed") {
      financedTotal = add(financedTotal, normalizeRational(component.amount));
    }
  }
  return add(normalizeRational(input.netPremiumFinanced), financedTotal);
}

export function calculateStatutoryInterestBase(
  ruleSet: JurisdictionRuleSet,
  input: { readonly netPremiumFinanced: Rational; readonly contractPrincipal: Rational },
): Rational {
  assertPositiveMoney(input.netPremiumFinanced, "netPremiumFinanced");
  assertPositiveMoney(input.contractPrincipal, "contractPrincipal");
  if (ruleSet.rateCap.interestBasePolicy === "net_premium_only") {
    return normalizeRational(input.netPremiumFinanced);
  }
  return normalizeRational(input.contractPrincipal);
}

function resolveScheduleRateCap(
  ruleSet: JurisdictionRuleSet,
  input: {
    readonly contractPrincipal: Rational;
    readonly statutoryInterestBase: Rational;
    readonly requestedAnnualRate: Rational;
    readonly borrowerType: BorrowerType;
  },
): { readonly method: CalculationMethod; readonly applicableRateCap: Rational } {
  const rateCap = ruleSet.rateCap;
  const method =
    input.borrowerType === "personal" ? rateCap.personalMethod : rateCap.commercialMethod;

  if (method === "step_rate") {
    const tiers = rateCap.personalTiers;
    if (!tiers || tiers.length === 0) {
      internalError("Step-rate rule pack is missing personal tiers", {
        reason: "missing_rate_tiers",
      });
    }
    const base = normalizeRational(input.statutoryInterestBase);
    let maxAnnualInterest = ZERO;
    let previousTop = ZERO;
    for (let index = 0; index < tiers.length; index = index + 1) {
      const tier = tiers[index];
      if (!tier) {
        internalError("Step-rate tier is malformed", { reason: "invalid_rate_tier" });
      }
      const tierTop = tier.upToAmount === null ? base : min(base, tier.upToAmount);
      const tierWidth = max(ZERO, sub(tierTop, previousTop));
      maxAnnualInterest = add(maxAnnualInterest, mul(tierWidth, tier.annualRate));
      previousTop = tier.upToAmount ?? base;
    }
    const applicableRateCap = div(maxAnnualInterest, base);
    if (cmp(mul(input.requestedAnnualRate, base), maxAnnualInterest) > 0) {
      throw new PfError(
        "E_PF_STATUTORY_CAP_EXCEEDED",
        "Requested annual rate exceeds the statutory stepped cap",
        {
          field: "requestedAnnualRate",
          reason: "rate_cap_exceeded",
          requestedAnnualRate: input.requestedAnnualRate,
          applicableRateCap,
        },
      );
    }
    return { method, applicableRateCap };
  }

  let applicableRateCap: Rational;
  if (
    rateCap.principalCapThreshold !== undefined &&
    rateCap.belowOrEqualThresholdCap !== undefined &&
    cmp(input.contractPrincipal, rateCap.principalCapThreshold) <= 0
  ) {
    applicableRateCap = normalizeRational(rateCap.belowOrEqualThresholdCap);
  } else if (input.borrowerType === "commercial") {
    applicableRateCap = normalizeRational(rateCap.commercialDefaultCap);
  } else {
    if (rateCap.personalFlatCap === undefined) {
      internalError("Personal flat rate cap is missing for rule pack", {
        reason: "missing_personal_rate_cap",
      });
    }
    applicableRateCap = normalizeRational(rateCap.personalFlatCap);
  }
  if (cmp(input.requestedAnnualRate, applicableRateCap) > 0) {
    throw new PfError(
      "E_PF_STATUTORY_CAP_EXCEEDED",
      "Requested annual rate exceeds the statutory cap",
      {
        field: "requestedAnnualRate",
        reason: "rate_cap_exceeded",
        requestedAnnualRate: input.requestedAnnualRate,
        applicableRateCap,
      },
    );
  }
  return { method, applicableRateCap };
}

function assertOverrideApplicability(
  ruleSet: JurisdictionRuleSet,
  input: { readonly borrowerType: BorrowerType; readonly contractPrincipal: Rational },
): void {
  if (!ruleSet.rateCap.commercialRateOverrideApplied) return;
  const jurisdictionCode = ruleSet.metadata.jurisdictionCode;
  const threshold = ruleSet.rateCap.principalCapThreshold;
  const atOrBelowMsThreshold =
    jurisdictionCode === "US-MS" &&
    threshold !== undefined &&
    cmp(input.contractPrincipal, threshold) <= 0;
  if (
    !ruleSet.rateCap.contractualCommercialAllowed ||
    input.borrowerType !== "commercial" ||
    atOrBelowMsThreshold
  ) {
    argError("Commercial rate override is not applicable to this quote", {
      field: "companyOverrides.commercialMaxAnnualRate",
      reason: "inapplicable_commercial_rate_override",
    });
  }
}

function makeRow(
  installmentNo: number,
  periodStart: string,
  dueDate: string,
  principalCents: bigint,
  interestCents: bigint,
  remainingPrincipalCents: bigint,
): InstallmentRow {
  return {
    installmentNo,
    periodStart,
    dueDate,
    scheduledPrincipal: centsToRational(principalCents),
    scheduledInterest: centsToRational(interestCents),
    scheduledTotal: centsToRational(principalCents + interestCents),
    remainingPrincipal: centsToRational(remainingPrincipalCents),
  };
}

function assertScheduleInvariants(
  rows: readonly InstallmentRow[],
  contractPrincipalCents: bigint,
  interestChargeCents: bigint,
): void {
  let principalSum = 0n;
  let interestSum = 0n;
  let totalSum = 0n;
  for (const row of rows) {
    const principal = moneyCents(row.scheduledPrincipal, "scheduledPrincipal");
    const interest = moneyCents(row.scheduledInterest, "scheduledInterest");
    const total = moneyCents(row.scheduledTotal, "scheduledTotal");
    if (principal < 0n || interest < 0n || total <= 0n) {
      internalError("Installment schedule produced an invalid row", {
        reason: "schedule_row_invariant_failed",
        installmentNo: row.installmentNo,
      });
    }
    if (principal + interest !== total) {
      internalError("Installment total does not reconcile", {
        reason: "schedule_total_mismatch",
        installmentNo: row.installmentNo,
      });
    }
    principalSum = principalSum + principal;
    interestSum = interestSum + interest;
    totalSum = totalSum + total;
  }
  const finalRow = rows[rows.length - 1];
  if (!finalRow || moneyCents(finalRow.remainingPrincipal, "remainingPrincipal") !== 0n) {
    internalError("Final installment must leave zero remaining principal", {
      reason: "final_remaining_principal_nonzero",
    });
  }
  if (principalSum !== contractPrincipalCents) {
    internalError("Installment principal does not sum to contract principal", {
      reason: "principal_sum_mismatch",
    });
  }
  if (interestSum !== interestChargeCents) {
    internalError("Installment interest does not sum to finance interest", {
      reason: "interest_sum_mismatch",
    });
  }
  if (totalSum !== contractPrincipalCents + interestChargeCents) {
    internalError("Installment totals do not reconcile", {
      reason: "total_sum_mismatch",
    });
  }
}

export function calculateInstallmentSchedule(
  ruleSet: JurisdictionRuleSet,
  input: {
    readonly contractPrincipal: Rational;
    readonly statutoryInterestBase: Rational;
    readonly installmentCount: number;
    readonly requestedAnnualRate: Rational;
    readonly effectiveDate: string;
    readonly firstDueDate: string;
    readonly borrowerType: BorrowerType;
  },
): InstallmentScheduleResult {
  validateBorrowerType(input.borrowerType);
  assertPositiveMoney(input.contractPrincipal, "contractPrincipal");
  assertPositiveMoney(input.statutoryInterestBase, "statutoryInterestBase");
  assertIntegerInRange(
    input.installmentCount,
    1,
    MAX_INSTALLMENT_COUNT,
    "installmentCount",
  );
  assertBoundedRational(input.requestedAnnualRate, "requestedAnnualRate");
  if (cmp(input.requestedAnnualRate, ZERO) < 0) {
    argError("requestedAnnualRate must be non-negative", {
      field: "requestedAnnualRate",
      reason: "negative_rate",
    });
  }
  const requestedAnnualRate = normalizeRational(input.requestedAnnualRate);
  const effectiveDate = input.effectiveDate;
  const firstDueDate = input.firstDueDate;
  parseIsoDate(effectiveDate);
  parseIsoDate(firstDueDate);
  if (firstDueDate <= effectiveDate) {
    argError("firstDueDate must be strictly after effectiveDate", {
      field: "firstDueDate",
      reason: "invalid_first_due_date",
    });
  }

  assertOverrideApplicability(ruleSet, {
    borrowerType: input.borrowerType,
    contractPrincipal: normalizeRational(input.contractPrincipal),
  });

  const resolved = resolveScheduleRateCap(ruleSet, {
    contractPrincipal: normalizeRational(input.contractPrincipal),
    statutoryInterestBase: normalizeRational(input.statutoryInterestBase),
    requestedAnnualRate,
    borrowerType: input.borrowerType,
  });
  const method = resolved.method;
  const applicableRateCap = resolved.applicableRateCap;
  const contractPrincipalCents = moneyCents(input.contractPrincipal, "contractPrincipal");
  const fixedCount = BigInt(input.installmentCount);

  const rows: InstallmentRow[] = [];
  let interestChargeCents: bigint;

  if (method === "actuarial" || method === "step_rate") {
    if (contractPrincipalCents < fixedCount) {
      argError("Contract principal is too small for the requested installment count", {
        field: "contractPrincipal",
        reason: "installment_below_one_cent",
      });
    }
    const monthlyRate = div(requestedAnnualRate, rational(12n));
    let basePaymentCents: bigint;
    if (isZero(monthlyRate)) {
      basePaymentCents = roundHalfEvenCents(
        div(normalizeRational(input.contractPrincipal), rational(fixedCount)),
      );
    } else {
      const growth = powInt(add(ONE, monthlyRate), input.installmentCount);
      const numerator = mul(mul(normalizeRational(input.contractPrincipal), monthlyRate), growth);
      const denominator = sub(growth, ONE);
      basePaymentCents = roundHalfEvenCents(div(numerator, denominator));
    }
    let remainingPrincipalCents = contractPrincipalCents;
    let interestTotalCents = 0n;
    for (let installmentNo = 1; installmentNo <= input.installmentCount; installmentNo = installmentNo + 1) {
      const dueDate = addCalendarMonthsAnchored(firstDueDate, installmentNo - 1);
      const periodStart =
        installmentNo === 1
          ? effectiveDate
          : addCalendarMonthsAnchored(firstDueDate, installmentNo - 2);
      let interestCents: bigint;
      let principalCents: bigint;
      if (installmentNo < input.installmentCount) {
        interestCents = roundHalfEvenCents(
          mul(centsToRational(remainingPrincipalCents), monthlyRate),
        );
        if (interestCents > basePaymentCents) {
          argError("Requested schedule would negatively amortize", {
            reason: "negative_amortization",
            installmentNo,
          });
        }
        principalCents = basePaymentCents - interestCents;
        if (principalCents > remainingPrincipalCents) {
          principalCents = remainingPrincipalCents;
        }
        remainingPrincipalCents = remainingPrincipalCents - principalCents;
      } else {
        interestCents = roundHalfEvenCents(
          mul(centsToRational(remainingPrincipalCents), monthlyRate),
        );
        principalCents = remainingPrincipalCents;
        remainingPrincipalCents = 0n;
      }
      interestTotalCents = interestTotalCents + interestCents;
      rows.push(
        makeRow(
          installmentNo,
          periodStart,
          dueDate,
          principalCents,
          interestCents,
          remainingPrincipalCents,
        ),
      );
    }
    interestChargeCents = interestTotalCents;
  } else {
    const amortizationFactor = mul(
      mul(normalizeRational(input.statutoryInterestBase), requestedAnnualRate),
      rational(fixedCount, 12n),
    );
    interestChargeCents = roundHalfEvenCents(amortizationFactor);
    const totalOfPaymentsCents = contractPrincipalCents + interestChargeCents;
    if (totalOfPaymentsCents < fixedCount) {
      argError("Total payments are too small for the requested installment count", {
        field: "installmentCount",
        reason: "installment_below_one_cent",
      });
    }
    const sumOfDigits = (fixedCount * (fixedCount + 1n)) / 2n;
    let baseTotalCents = roundHalfEvenCents(
      div(centsToRational(totalOfPaymentsCents), rational(fixedCount)),
    );
    if (baseTotalCents * (fixedCount - 1n) >= totalOfPaymentsCents) {
      baseTotalCents = floorDivBigInt(totalOfPaymentsCents, fixedCount);
    }
    let remainingPrincipalCents = contractPrincipalCents;
    let remainingInterestCents = interestChargeCents;
    for (let installmentNo = 1; installmentNo < input.installmentCount; installmentNo = installmentNo + 1) {
      const dueDate = addCalendarMonthsAnchored(firstDueDate, installmentNo - 1);
      const periodStart =
        installmentNo === 1
          ? effectiveDate
          : addCalendarMonthsAnchored(firstDueDate, installmentNo - 2);
      const rawInterestCents = roundHalfEvenCents(
        rational(
          interestChargeCents * BigInt(input.installmentCount - installmentNo + 1),
          100n * sumOfDigits,
        ),
      );
      let interestCents = rawInterestCents;
      if (interestCents > remainingInterestCents) interestCents = remainingInterestCents;
      if (interestCents > baseTotalCents) interestCents = baseTotalCents;
      let principalCents = baseTotalCents - interestCents;
      if (principalCents > remainingPrincipalCents) principalCents = remainingPrincipalCents;
      const totalCents = principalCents + interestCents;
      if (totalCents <= 0n) {
        internalError("Add-on installment row must have positive total", {
          reason: "schedule_row_invariant_failed",
          installmentNo,
        });
      }
      remainingPrincipalCents = remainingPrincipalCents - principalCents;
      remainingInterestCents = remainingInterestCents - interestCents;
      rows.push(
        makeRow(
          installmentNo,
          periodStart,
          dueDate,
          principalCents,
          interestCents,
          remainingPrincipalCents,
        ),
      );
    }
    const finalDueDate = addCalendarMonthsAnchored(firstDueDate, input.installmentCount - 1);
    const finalPeriodStart =
      input.installmentCount === 1
        ? effectiveDate
        : addCalendarMonthsAnchored(firstDueDate, input.installmentCount - 2);
    const finalPrincipalCents = remainingPrincipalCents;
    const finalInterestCents = remainingInterestCents;
    rows.push(
      makeRow(
        input.installmentCount,
        finalPeriodStart,
        finalDueDate,
        finalPrincipalCents,
        finalInterestCents,
        0n,
      ),
    );
  }

  assertScheduleInvariants(rows, contractPrincipalCents, interestChargeCents);
  const interestCharge = centsToRational(interestChargeCents);
  const totalScheduledPayments = centsToRational(contractPrincipalCents + interestChargeCents);
  return {
    calculationMethod: method,
    applicableRateCap,
    interestCharge,
    totalScheduledPayments,
    installmentSchedule: rows,
  };
}

export function calculateRegZCashFlows(input: {
  readonly downPayment: Rational;
  readonly netPremiumFinanced: Rational;
  readonly interestCharge: Rational;
  readonly components: readonly ChargeComponent[];
  readonly schedule: readonly InstallmentRow[];
}): RegZCashFlowsResult {
  assertNonNegativeMoney(input.downPayment, "downPayment");
  assertPositiveMoney(input.netPremiumFinanced, "netPremiumFinanced");
  assertNonNegativeMoney(input.interestCharge, "interestCharge");
  if (!Array.isArray(input.components)) {
    argError("components must be an array", {
      field: "components",
      reason: "invalid_components",
    });
  }
  if (!Array.isArray(input.schedule) || input.schedule.length === 0) {
    argError("schedule must be a non-empty array", {
      field: "schedule",
      reason: "invalid_schedule",
    });
  }
  let financedComponentsTotal = ZERO;
  let upfrontComponentsTotal = ZERO;
  let prepaidFinanceCharges = ZERO;
  const disbursements: { id: string; label: string; amount: Rational }[] = [
    {
      id: "net_premium_financed",
      label: "Net Premium Financed",
      amount: normalizeRational(input.netPremiumFinanced),
    },
  ];
  const upfrontBorrowerCash: { id: string; label: string; amount: Rational }[] = [];
  if (cmp(input.downPayment, ZERO) > 0) {
    upfrontBorrowerCash.push({
      id: "down_payment",
      label: "Down Payment",
      amount: normalizeRational(input.downPayment),
    });
  }
  for (let index = 0; index < input.components.length; index = index + 1) {
    const component = input.components[index];
    if (!component || typeof component !== "object") {
      argError("Charge component is malformed", {
        field: `components[${index}]`,
        reason: "invalid_charge_component",
      });
    }
    assertNonNegativeMoney(component.amount, `components[${index}].amount`);
    const amount = normalizeRational(component.amount);
    if (component.fundingMode === "financed") {
      financedComponentsTotal = add(financedComponentsTotal, amount);
      if (component.classification !== "finance_charge") {
        disbursements.push({ id: component.id, label: component.label, amount });
      }
    } else if (component.fundingMode === "upfront") {
      upfrontComponentsTotal = add(upfrontComponentsTotal, amount);
      if (cmp(amount, ZERO) > 0) {
        upfrontBorrowerCash.push({ id: component.id, label: component.label, amount });
      }
    } else {
      argError("Unsupported fee funding mode", {
        field: `components[${index}].fundingMode`,
        reason: "invalid_funding_mode",
      });
    }
    if (component.classification === "finance_charge") {
      prepaidFinanceCharges = add(prepaidFinanceCharges, amount);
    }
  }
  let totalDisbursed = ZERO;
  for (const item of disbursements) {
    totalDisbursed = add(totalDisbursed, item.amount);
  }
  const contractPrincipal = add(normalizeRational(input.netPremiumFinanced), financedComponentsTotal);
  const regZAmountFinanced = sub(contractPrincipal, prepaidFinanceCharges);
  if (cmp(regZAmountFinanced, ZERO) <= 0) {
    argError("Reg Z amount financed must be positive", {
      field: "regZAmountFinanced",
      reason: "non_positive_amount_financed",
    });
  }
  const totalFinanceCharge = add(normalizeRational(input.interestCharge), prepaidFinanceCharges);
  const totalScheduledPayments = add(contractPrincipal, normalizeRational(input.interestCharge));
  let scheduleTotal = ZERO;
  for (let index = 0; index < input.schedule.length; index = index + 1) {
    const row = input.schedule[index];
    if (!row || typeof row !== "object") {
      argError("Installment row is malformed", {
        field: `schedule[${index}]`,
        reason: "invalid_schedule_row",
      });
    }
    assertPositiveMoney(row.scheduledTotal, `schedule[${index}].scheduledTotal`);
    scheduleTotal = add(scheduleTotal, normalizeRational(row.scheduledTotal));
  }
  if (!eq(totalScheduledPayments, scheduleTotal)) {
    argError("Scheduled payment total does not reconcile with schedule", {
      reason: "schedule_total_mismatch",
    });
  }
  const dueAtSigning = add(normalizeRational(input.downPayment), upfrontComponentsTotal);
  const regZReconciliationDelta = sub(
    add(regZAmountFinanced, totalFinanceCharge),
    totalScheduledPayments,
  );
  if (!eq(regZReconciliationDelta, ZERO)) {
    internalError("Reg Z cash flow reconciliation failed", {
      reason: "reg_z_reconciliation_failed",
    });
  }
  return {
    contractPrincipal,
    prepaidFinanceCharges,
    regZAmountFinanced,
    totalFinanceCharge,
    totalScheduledPayments,
    dueAtSigning,
    cashFlowLedger: {
      disbursements,
      upfrontBorrowerCash,
      totalDisbursed,
      totalUpfrontBorrowerCash: dueAtSigning,
      totalScheduledPayments,
      regZReconciliationDelta,
    },
  };
}

export function calculateQuote(input: QuoteInput): QuoteCalculationResult {
  if (!input || typeof input !== "object") {
    argError("Quote input is required", { field: "input", reason: "invalid_quote_input" });
  }
  const executionMode = input.executionMode ?? "production";
  const allowProvisionalRules = input.allowProvisionalRules ?? false;
  const lookupInput: RuleSetLookupInput = {
    jurisdictionCode: input.jurisdictionCode,
    effectiveYear: input.effectiveYear,
    effectiveDate: input.effectiveDate,
    executionMode,
    allowProvisionalRules,
    ...(input.genericConfig !== undefined ? { genericConfig: input.genericConfig } : {}),
    ...(input.companyOverrides !== undefined ? { companyOverrides: input.companyOverrides } : {}),
  };
  const ruleSet = getJurisdictionRuleSet(lookupInput);
  if (
    input.refundMethodOverride !== undefined &&
    !ruleSet.refundRule.allowedMethods.includes(input.refundMethodOverride)
  ) {
    argError("Refund method override is not allowed for this jurisdiction", {
      field: "refundMethodOverride",
      reason: "refund_method_not_allowed",
    });
  }
  validateBorrowerType(input.borrowerType);

  const premiumBalance = calculatePremiumBalance({
    ...(input.grossPremium !== undefined ? { grossPremium: input.grossPremium } : {}),
    ...(input.downPayment !== undefined ? { downPayment: input.downPayment } : {}),
    ...(input.policies !== undefined ? { policies: input.policies } : {}),
  });

  const fees = calculatePermittedFees(ruleSet, {
    borrowerType: input.borrowerType,
    netPremiumFinanced: premiumBalance.netPremiumFinanced,
    ...(input.originationFee !== undefined ? { originationFee: input.originationFee } : {}),
    ...(input.originationFeeMode !== undefined
      ? { originationFeeMode: input.originationFeeMode }
      : {}),
    ...(input.instrumentClassification !== undefined
      ? { instrumentClassification: input.instrumentClassification }
      : {}),
    ...(input.taxableObligation !== undefined
      ? { taxableObligation: input.taxableObligation }
      : {}),
    ...(input.docStampTaxMode !== undefined ? { docStampTaxMode: input.docStampTaxMode } : {}),
    ...(input.docStampItemizedAndDisclosed !== undefined
      ? { docStampItemizedAndDisclosed: input.docStampItemizedAndDisclosed }
      : {}),
    ...(input.extraComponents !== undefined
      ? { extraComponents: input.extraComponents }
      : {}),
  });

  const contractPrincipal = calculateContractPrincipal({
    netPremiumFinanced: premiumBalance.netPremiumFinanced,
    components: fees.components,
  });
  const statutoryInterestBase = calculateStatutoryInterestBase(ruleSet, {
    netPremiumFinanced: premiumBalance.netPremiumFinanced,
    contractPrincipal,
  });
  const firstDueDate =
    input.firstDueDate ?? addCalendarMonthsAnchored(input.effectiveDate, 1);
  const scheduleResult = calculateInstallmentSchedule(ruleSet, {
    contractPrincipal,
    statutoryInterestBase,
    installmentCount: input.installmentCount,
    requestedAnnualRate: input.requestedAnnualRate,
    effectiveDate: input.effectiveDate,
    firstDueDate,
    borrowerType: input.borrowerType,
  });
  const regZ = calculateRegZCashFlows({
    downPayment: premiumBalance.downPayment,
    netPremiumFinanced: premiumBalance.netPremiumFinanced,
    interestCharge: scheduleResult.interestCharge,
    components: fees.components,
    schedule: scheduleResult.installmentSchedule,
  });
  const dueDates = scheduleResult.installmentSchedule.map((row) => row.dueDate);
  const periodIndices = computeUnitPeriods({
    effectiveDate: input.effectiveDate,
    dueDates,
    periodsPerYear: 12,
  });
  const payments: AprPayment[] = scheduleResult.installmentSchedule.map((row, index) => ({
    periodIndex: periodIndices[index] as Rational,
    amount: row.scheduledTotal,
  }));
  const apr = calculateDisclosedApr({
    regZAmountFinanced: regZ.regZAmountFinanced,
    payments,
    periodsPerYear: 12,
  });
  const effectiveYear = input.effectiveYear as SupportedEffectiveYear;
  const ruleParamsSnapshotJson = serializeCanonicalJson(ruleSet);
  return {
    jurisdictionCode: ruleSet.metadata.jurisdictionCode,
    effectiveYear,
    ruleVersion: ruleSet.metadata.ruleVersion,
    executionMode,
    statutoryMetadata: ruleSet.metadata,
    ruleParamsSnapshotJson,
    calculationMethod: scheduleResult.calculationMethod,
    grossPremium: premiumBalance.grossPremium,
    downPayment: premiumBalance.downPayment,
    netPremiumFinanced: premiumBalance.netPremiumFinanced,
    statutoryInterestBase,
    contractPrincipal,
    taxableObligation: fees.taxableObligation,
    docStampTax: fees.docStampTax,
    originationFee: fees.originationFee,
    components: fees.components,
    prepaidFinanceCharges: regZ.prepaidFinanceCharges,
    regZAmountFinanced: regZ.regZAmountFinanced,
    interestCharge: scheduleResult.interestCharge,
    totalFinanceCharge: regZ.totalFinanceCharge,
    totalScheduledPayments: scheduleResult.totalScheduledPayments,
    dueAtSigning: regZ.dueAtSigning,
    nominalContractRate: normalizeRational(input.requestedAnnualRate),
    applicableRateCap: scheduleResult.applicableRateCap,
    effectivePeriodicRate: apr.effectivePeriodicRate,
    disclosedApr: apr.disclosedApr,
    aprCertification: apr,
    installmentSchedule: scheduleResult.installmentSchedule,
    cashFlowLedger: regZ.cashFlowLedger,
  };
}
