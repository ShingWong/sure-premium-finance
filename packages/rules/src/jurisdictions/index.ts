// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — statutory source registry and jurisdiction rule packs.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import { cmp, normalizeRational, rational, type Rational } from "../rational.js";
import {
  assertBoundedRational,
  assertIntegerInRange,
  assertMoneyCents,
  assertRateWithinBounds,
} from "../validation.js";
import { parseIsoDate } from "../calendar.js";
import type {
  BorrowerType,
  CalculationMethod,
  CompanyRuleOverrides,
  DocStampRule,
  GenericJurisdictionConfig,
  JurisdictionCode,
  JurisdictionRuleSet,
  RateCapRule,
  RuleExecutionMode,
  RuleSetLookupInput,
  StatutoryRuleMetadata,
  SupportedEffectiveYear,
} from "../types.js";

export const SUPPORTED_YEARS = Object.freeze([2026, 2027] as const);
export const SUPPORTED_JURISDICTIONS = Object.freeze([
  "US-LA",
  "US-MS",
  "US-TX",
  "US-FL",
  "US-GENERIC",
] as const);

const SOURCE_REVISION = "sure-premium-finance-stage1-rev1.2.6";
const VERIFIED_AS_OF = "2026-12-28";

const LA_SOURCE_URLS = [
  "https://www.legis.la.gov/Legis/Laws_Toc.aspx?folder=75&level=Parent",
];
const MS_SOURCE_URLS = ["https://www.dbcf.ms.gov/", "https://www.legislature.ms.gov/"];
const TX_SOURCE_URLS = [
  "https://statutes.capitol.texas.gov/Docs/IN/htm/IN.651.htm",
  "https://statutes.capitol.texas.gov/Docs/FI/htm/FI.342.htm",
  "https://occc.texas.gov/publications/interest-rates",
];
const FL_SOURCE_URLS = [
  "https://www.leg.state.fl.us/statutes/",
  "https://www.flsenate.gov/Laws/Statutes",
  "https://floridarevenue.com/taxes/taxesfees/Pages/doc_stamp.aspx",
];
const GENERIC_SOURCE_URLS = [
  "https://www.ecfr.gov/current/title-12/chapter-X/part-1026",
  "https://www.consumerfinance.gov/rules-policy/regulations/1026/",
];

function r(num: bigint, denom: bigint = 1n): Rational {
  return rational(num, denom);
}

function unsupportedJurisdiction(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_UNSUPPORTED_JURISDICTION", message, details);
}

function invalidArg(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_CLI_ARGS", message, details);
}

function metadata(
  jurisdictionCode: JurisdictionCode,
  ruleVersion: string,
  effectiveFrom: string,
  effectiveThrough: string,
  approvalStatus: StatutoryRuleMetadata["approvalStatus"],
  sourceUrls: readonly string[],
  reviewRequiredAfter?: string,
): StatutoryRuleMetadata {
  return {
    jurisdictionCode,
    ruleVersion,
    effectiveFrom,
    effectiveThrough,
    verifiedAsOf: VERIFIED_AS_OF,
    ...(reviewRequiredAfter !== undefined ? { reviewRequiredAfter } : {}),
    sourceUrls,
    sourceRevision: SOURCE_REVISION,
    approvalStatus,
  };
}

function disabledDocStamp(): DocStampRule {
  return {
    enabled: false,
    ratePerHundred: r(0n),
    maxTaxCap: r(0n),
    statuteCitation: null,
  };
}

function floridaDocStamp(): DocStampRule {
  return {
    enabled: true,
    ratePerHundred: r(35n, 100n),
    maxTaxCap: r(2450n),
    statuteCitation: "Fla. Stat. § 201.08(1)(a)",
  };
}

function makeLa(year: SupportedEffectiveYear): JurisdictionRuleSet {
  const suffix = year === 2026 ? "2026" : "2027";
  return {
    metadata: metadata(
      "US-LA",
      `US-LA-${suffix}.1`,
      `${suffix}-01-01`,
      `${suffix}-12-31`,
      "verified",
      LA_SOURCE_URLS,
    ),
    rateCap: {
      personalMethod: "step_rate",
      commercialMethod: "actuarial",
      personalTiers: [
        { upToAmount: r(1400n), annualRate: r(36n, 100n) },
        { upToAmount: r(4000n), annualRate: r(27n, 100n) },
        { upToAmount: r(7000n), annualRate: r(24n, 100n) },
        { upToAmount: null, annualRate: r(21n, 100n) },
      ],
      commercialDefaultCap: r(36n, 100n),
      contractualCommercialAllowed: true,
      commercialRateOverrideApplied: false,
      interestBasePolicy: "contract_principal",
    },
    originationFeeCap: {
      mode: "flat",
      flatCap: r(50n),
      nonRefundable: true,
    },
    delinquencyRule: {
      graceDays: 10,
      percentRate: r(5n, 100n),
      minFlat: r(10n),
      personalMaxFlat: null,
      commercialMaxFlat: null,
    },
    cancellationFeeCap: r(25n),
    nsfFeeCap: r(25n),
    noticeRule: {
      intentToCancelDays: 10,
      outOfStateIntentToCancelDays: 14,
      carrierForwardBusinessDays: 5,
    },
    refundRule: {
      defaultMethod: "actuarial",
      allowedMethods: ["actuarial", "rule_of_78s"],
      requireAtLeastAsBeneficialAsDefault: false,
      refundDeMinimis: r(0n),
      surplusRefundDeMinimis: r(0n),
    },
    docStampRule: disabledDocStamp(),
  };
}

function makeMs(year: SupportedEffectiveYear): JurisdictionRuleSet {
  const suffix = year === 2026 ? "2026" : "2027";
  return {
    metadata: metadata(
      "US-MS",
      `US-MS-${suffix}.1`,
      `${suffix}-01-01`,
      `${suffix}-12-31`,
      "verified",
      MS_SOURCE_URLS,
    ),
    rateCap: {
      personalMethod: "actuarial",
      commercialMethod: "actuarial",
      personalFlatCap: r(36n, 100n),
      commercialDefaultCap: r(36n, 100n),
      contractualCommercialAllowed: true,
      commercialRateOverrideApplied: false,
      principalCapThreshold: r(10000n),
      belowOrEqualThresholdCap: r(24n, 100n),
      interestBasePolicy: "contract_principal",
    },
    originationFeeCap: {
      mode: "flat",
      flatCap: r(0n),
      nonRefundable: false,
    },
    delinquencyRule: {
      graceDays: 5,
      percentRate: r(5n, 100n),
      minFlat: null,
      personalMaxFlat: r(15n),
      commercialMaxFlat: null,
    },
    cancellationFeeCap: r(15n),
    nsfFeeCap: r(15n),
    noticeRule: {
      intentToCancelDays: 10,
      outOfStateIntentToCancelDays: null,
      carrierForwardBusinessDays: null,
    },
    refundRule: {
      defaultMethod: "rule_of_78s",
      allowedMethods: ["rule_of_78s"],
      requireAtLeastAsBeneficialAsDefault: false,
      refundDeMinimis: r(3n),
      surplusRefundDeMinimis: r(0n),
    },
    docStampRule: disabledDocStamp(),
  };
}

function makeTx(
  variant: "H1_2026" | "H2_2026_2027" | "H2_2027",
): JurisdictionRuleSet {
  const h1 = variant === "H1_2026";
  const firstTier = h1 ? r(4500n) : r(4600n);
  const secondTier = h1 ? r(9450n) : r(9660n);
  const effectiveFrom = h1 ? "2026-01-01" : variant === "H2_2026_2027" ? "2026-07-01" : "2027-07-01";
  const effectiveThrough = h1 ? "2026-06-30" : variant === "H2_2026_2027" ? "2027-06-30" : "2027-12-31";
  const ruleVersion = h1
    ? "US-TX-2026H1.1"
    : variant === "H2_2026_2027"
      ? "US-TX-2026H2.1"
      : "US-TX-2027H2.1";
  const approvalStatus = variant === "H2_2027" ? "provisional" : "verified";
  const reviewRequiredAfter = h1 ? undefined : "2027-06-30";
  return {
    metadata: metadata(
      "US-TX",
      ruleVersion,
      effectiveFrom,
      effectiveThrough,
      approvalStatus,
      TX_SOURCE_URLS,
      reviewRequiredAfter,
    ),
    rateCap: {
      personalMethod: "step_rate",
      commercialMethod: "actuarial",
      personalTiers: [
        { upToAmount: firstTier, annualRate: r(30n, 100n) },
        { upToAmount: secondTier, annualRate: r(24n, 100n) },
        { upToAmount: null, annualRate: r(18n, 100n) },
      ],
      commercialDefaultCap: r(36n, 100n),
      contractualCommercialAllowed: true,
      commercialRateOverrideApplied: false,
      interestBasePolicy: "contract_principal",
    },
    originationFeeCap: {
      mode: "tiered_by_principal",
      personalThreshold: r(1000n),
      personalBelowOrEqualCap: r(25n),
      personalAboveCap: r(100n),
      commercialCap: r(100n),
      nonRefundable: false,
    },
    delinquencyRule: {
      graceDays: 10,
      percentRate: r(5n, 100n),
      minFlat: null,
      personalMaxFlat: null,
      commercialMaxFlat: null,
    },
    cancellationFeeCap: r(15n),
    nsfFeeCap: r(30n),
    noticeRule: {
      intentToCancelDays: 10,
      outOfStateIntentToCancelDays: null,
      carrierForwardBusinessDays: null,
    },
    refundRule: {
      defaultMethod: "actuarial",
      allowedMethods: ["actuarial"],
      requireAtLeastAsBeneficialAsDefault: false,
      refundDeMinimis: r(5n),
      surplusRefundDeMinimis: r(5n),
    },
    docStampRule: disabledDocStamp(),
  };
}

function makeFl(year: SupportedEffectiveYear): JurisdictionRuleSet {
  const suffix = year === 2026 ? "2026" : "2027";
  return {
    metadata: metadata(
      "US-FL",
      `US-FL-${suffix}.1`,
      `${suffix}-01-01`,
      `${suffix}-12-31`,
      "verified",
      FL_SOURCE_URLS,
    ),
    rateCap: {
      personalMethod: "add_on",
      commercialMethod: "add_on",
      personalFlatCap: r(12n, 100n),
      commercialDefaultCap: r(12n, 100n),
      contractualCommercialAllowed: false,
      commercialRateOverrideApplied: false,
      interestBasePolicy: "net_premium_only",
    },
    originationFeeCap: {
      mode: "flat",
      flatCap: r(20n),
      nonRefundable: true,
    },
    delinquencyRule: {
      graceDays: 5,
      percentRate: r(5n, 100n),
      minFlat: r(10n),
      personalMaxFlat: r(10n),
      commercialMaxFlat: null,
    },
    cancellationFeeCap: r(15n),
    nsfFeeCap: r(15n),
    noticeRule: {
      intentToCancelDays: 10,
      outOfStateIntentToCancelDays: null,
      carrierForwardBusinessDays: null,
    },
    refundRule: {
      defaultMethod: "rule_of_78s",
      allowedMethods: ["rule_of_78s", "actuarial"],
      requireAtLeastAsBeneficialAsDefault: true,
      refundDeMinimis: r(1n),
      surplusRefundDeMinimis: r(0n),
    },
    docStampRule: floridaDocStamp(),
  };
}

function assertMoneyWithin(
  value: Rational,
  minimum: Rational,
  maximum: Rational,
  fieldName: string,
): void {
  assertMoneyCents(value, fieldName);
  if (cmp(value, minimum) < 0 || cmp(value, maximum) > 0) {
    invalidArg("Money value is outside the permitted configuration bounds", {
      field: fieldName,
      reason: "config_money_out_of_bounds",
    });
  }
}

function assertNullableMoneyWithin(
  value: Rational | null,
  minimum: Rational,
  maximum: Rational,
  fieldName: string,
): void {
  if (value === null) return;
  assertMoneyWithin(value, minimum, maximum, fieldName);
}

export function validateGenericConfig(config: GenericJurisdictionConfig): void {
  if (!config || typeof config !== "object") {
    invalidArg("Generic jurisdiction config is required", {
      field: "genericConfig",
      reason: "missing_generic_config",
    });
  }
  if (config.approvedConfigAcknowledged !== true) {
    throw new PfError(
      "E_PF_UNAPPROVED_GENERIC_CONFIG",
      "US-GENERIC configuration requires explicit approvedConfigAcknowledged: true",
      { reason: "generic_config_not_acknowledged" },
    );
  }
  if (
    config.calculationMethod !== "actuarial" &&
    config.calculationMethod !== "add_on"
  ) {
    invalidArg("Unsupported generic calculation method", {
      field: "genericConfig.calculationMethod",
      reason: "invalid_calculation_method",
    });
  }
  if (config.refundMethod !== "actuarial" && config.refundMethod !== "rule_of_78s") {
    invalidArg("Unsupported generic refund method", {
      field: "genericConfig.refundMethod",
      reason: "invalid_refund_method",
    });
  }
  assertRateWithinBounds(config.maxAnnualRate, r(0n), r(1n), "genericConfig.maxAnnualRate");
  assertRateWithinBounds(
    config.delinquencyPercentRate,
    r(0n),
    r(25n, 100n),
    "genericConfig.delinquencyPercentRate",
  );
  assertMoneyWithin(config.originationFeeCap, r(0n), r(1000n), "genericConfig.originationFeeCap");
  assertIntegerInRange(
    config.delinquencyGraceDays,
    0,
    60,
    "genericConfig.delinquencyGraceDays",
  );
  assertNullableMoneyWithin(
    config.delinquencyMinFlat,
    r(0n),
    r(250n),
    "genericConfig.delinquencyMinFlat",
  );
  assertNullableMoneyWithin(
    config.delinquencyPersonalMaxFlat,
    r(0n),
    r(250n),
    "genericConfig.delinquencyPersonalMaxFlat",
  );
  assertNullableMoneyWithin(
    config.delinquencyCommercialMaxFlat,
    r(0n),
    r(250n),
    "genericConfig.delinquencyCommercialMaxFlat",
  );
  assertMoneyWithin(
    config.cancellationFeeCap,
    r(0n),
    r(250n),
    "genericConfig.cancellationFeeCap",
  );
  assertMoneyWithin(config.nsfFeeCap, r(0n), r(250n), "genericConfig.nsfFeeCap");
  assertIntegerInRange(config.intentToCancelDays, 1, 90, "genericConfig.intentToCancelDays");
  assertMoneyWithin(config.refundDeMinimis, r(0n), r(50n), "genericConfig.refundDeMinimis");
  if (config.surplusRefundDeMinimis !== undefined) {
    assertMoneyWithin(
      config.surplusRefundDeMinimis,
      r(0n),
      r(50n),
      "genericConfig.surplusRefundDeMinimis",
    );
  }
}

function makeGeneric(
  config: GenericJurisdictionConfig,
  year: SupportedEffectiveYear,
): JurisdictionRuleSet {
  const suffix = year === 2026 ? "2026" : "2027";
  return {
    metadata: metadata(
      "US-GENERIC",
      `US-GENERIC-${suffix}.1`,
      `${suffix}-01-01`,
      `${suffix}-12-31`,
      "requires_review",
      GENERIC_SOURCE_URLS,
    ),
    rateCap: {
      personalMethod: config.calculationMethod,
      commercialMethod: config.calculationMethod,
      personalFlatCap: normalizeRational(config.maxAnnualRate),
      commercialDefaultCap: normalizeRational(config.maxAnnualRate),
      contractualCommercialAllowed: false,
      commercialRateOverrideApplied: false,
      interestBasePolicy: "contract_principal",
    },
    originationFeeCap: {
      mode: "flat",
      flatCap: normalizeRational(config.originationFeeCap),
      nonRefundable: false,
    },
    delinquencyRule: {
      graceDays: config.delinquencyGraceDays,
      percentRate: normalizeRational(config.delinquencyPercentRate),
      minFlat:
        config.delinquencyMinFlat === null ? null : normalizeRational(config.delinquencyMinFlat),
      personalMaxFlat:
        config.delinquencyPersonalMaxFlat === null
          ? null
          : normalizeRational(config.delinquencyPersonalMaxFlat),
      commercialMaxFlat:
        config.delinquencyCommercialMaxFlat === null
          ? null
          : normalizeRational(config.delinquencyCommercialMaxFlat),
    },
    cancellationFeeCap: normalizeRational(config.cancellationFeeCap),
    nsfFeeCap: normalizeRational(config.nsfFeeCap),
    noticeRule: {
      intentToCancelDays: config.intentToCancelDays,
      outOfStateIntentToCancelDays: null,
      carrierForwardBusinessDays: null,
    },
    refundRule: {
      defaultMethod: config.refundMethod,
      allowedMethods: [config.refundMethod],
      requireAtLeastAsBeneficialAsDefault: false,
      refundDeMinimis: normalizeRational(config.refundDeMinimis),
      surplusRefundDeMinimis:
        config.surplusRefundDeMinimis === undefined
          ? r(0n)
          : normalizeRational(config.surplusRefundDeMinimis),
    },
    docStampRule: disabledDocStamp(),
  };
}

function validateCompanyOverrides(overrides: CompanyRuleOverrides): CompanyRuleOverrides | undefined {
  if (!overrides || typeof overrides !== "object") {
    invalidArg("Company overrides must be an object", {
      field: "companyOverrides",
      reason: "invalid_company_overrides",
    });
  }
  if (overrides.commercialMaxAnnualRate === undefined) return undefined;
  assertRateWithinBounds(
    overrides.commercialMaxAnnualRate,
    r(0n),
    r(1n),
    "companyOverrides.commercialMaxAnnualRate",
  );
  return { commercialMaxAnnualRate: normalizeRational(overrides.commercialMaxAnnualRate) };
}

export function getJurisdictionRuleSet(input: RuleSetLookupInput): JurisdictionRuleSet {
  if (!input || typeof input !== "object") {
    invalidArg("Rule set lookup input is required", {
      field: "input",
      reason: "invalid_lookup_input",
    });
  }
  const jurisdiction = input.jurisdictionCode;
  if (
    typeof jurisdiction !== "string" ||
    !(SUPPORTED_JURISDICTIONS as readonly string[]).includes(jurisdiction)
  ) {
    unsupportedJurisdiction("Unsupported premium-finance jurisdiction", {
      reason: "unknown_jurisdiction",
      jurisdictionCode: String(jurisdiction),
    });
  }
  const effectiveYear = input.effectiveYear;
  if (effectiveYear !== 2026 && effectiveYear !== 2027) {
    unsupportedJurisdiction("Unsupported effective year", {
      reason: "unsupported_effective_year",
      effectiveYear: typeof effectiveYear === "number" ? effectiveYear : String(effectiveYear),
    });
  }
  const year = effectiveYear as SupportedEffectiveYear;

  if (
    jurisdiction === "US-GENERIC" &&
    (!input.genericConfig || input.genericConfig.approvedConfigAcknowledged !== true)
  ) {
    throw new PfError(
      "E_PF_UNAPPROVED_GENERIC_CONFIG",
      "US-GENERIC configuration requires explicit approvedConfigAcknowledged: true",
      { reason: "generic_config_not_acknowledged" },
    );
  }

  const executionMode: RuleExecutionMode = input.executionMode ?? "production";
  if (executionMode !== "production" && executionMode !== "controlled_preview") {
    invalidArg("Unsupported execution mode", {
      field: "executionMode",
      reason: "invalid_execution_mode",
    });
  }
  const allowProvisionalRules = input.allowProvisionalRules ?? false;
  if (typeof allowProvisionalRules !== "boolean") {
    invalidArg("allowProvisionalRules must be a boolean", {
      field: "allowProvisionalRules",
      reason: "invalid_boolean",
    });
  }

  let effectiveDate: string | undefined;
  if (input.effectiveDate !== undefined) {
    const parsed = parseIsoDate(input.effectiveDate);
    if (parsed.year !== year) {
      invalidArg("effectiveDate year must match effectiveYear", {
        field: "effectiveDate",
        reason: "effective_date_year_mismatch",
      });
    }
    effectiveDate = input.effectiveDate;
  }

  const overrides =
    input.companyOverrides === undefined ? undefined : validateCompanyOverrides(input.companyOverrides);

  let ruleSet: JurisdictionRuleSet;
  if (jurisdiction === "US-GENERIC") {
    if (executionMode === "production") {
      unsupportedJurisdiction("US-GENERIC is not approved for production execution", {
        reason: "generic_config_blocked_in_production",
      });
    }
    const genericConfig = input.genericConfig;
    if (!genericConfig) {
      throw new PfError(
        "E_PF_UNAPPROVED_GENERIC_CONFIG",
        "US-GENERIC configuration requires explicit approvedConfigAcknowledged: true",
        { reason: "generic_config_not_acknowledged" },
      );
    }
    validateGenericConfig(genericConfig);
    ruleSet = makeGeneric(genericConfig, year);
  } else {
    const code = jurisdiction as Exclude<JurisdictionCode, "US-GENERIC">;
    if (code === "US-LA") ruleSet = makeLa(year);
    else if (code === "US-MS") ruleSet = makeMs(year);
    else if (code === "US-FL") ruleSet = makeFl(year);
    else {
      if (effectiveDate === undefined) {
        ruleSet = makeTx("H2_2026_2027");
      } else if (effectiveDate <= "2026-06-30") {
        ruleSet = makeTx("H1_2026");
      } else if (effectiveDate <= "2027-06-30") {
        ruleSet = makeTx("H2_2026_2027");
      } else {
        ruleSet = makeTx("H2_2027");
      }
    }
  }

  if (overrides?.commercialMaxAnnualRate !== undefined) {
    if (!ruleSet.rateCap.contractualCommercialAllowed) {
      invalidArg("Commercial rate override is not applicable to this jurisdiction", {
        field: "companyOverrides.commercialMaxAnnualRate",
        reason: "inapplicable_commercial_rate_override",
      });
    }
    const rateCap: RateCapRule = {
      ...ruleSet.rateCap,
      commercialDefaultCap: overrides.commercialMaxAnnualRate,
      commercialRateOverrideApplied: true,
    };
    ruleSet = { ...ruleSet, rateCap };
  }

  const approvalStatus = ruleSet.metadata.approvalStatus;
  if (approvalStatus === "provisional") {
    if (executionMode === "production") {
      unsupportedJurisdiction("Provisional rule pack is blocked in production execution", {
        reason: "provisional_rule_blocked_in_production",
        ruleVersion: ruleSet.metadata.ruleVersion,
        reviewRequiredAfter: ruleSet.metadata.reviewRequiredAfter ?? null,
      });
    }
    if (!allowProvisionalRules) {
      unsupportedJurisdiction("Provisional rule pack requires controlled preview acknowledgement", {
        reason: "provisional_rule_requires_acknowledgement",
        ruleVersion: ruleSet.metadata.ruleVersion,
        reviewRequiredAfter: ruleSet.metadata.reviewRequiredAfter ?? null,
      });
    }
  }

  return ruleSet;
}
