// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — frozen public types for the premium finance rules package.

import type { Rational } from "./rational.js";

export type JurisdictionCode = "US-LA" | "US-MS" | "US-TX" | "US-FL" | "US-GENERIC";
export type SupportedEffectiveYear = 2026 | 2027;
export type BorrowerType = "personal" | "commercial";
export type InstrumentClassification =
  | "taxable_written_obligation"
  | "exempt_instrument"
  | "non_fl_execution";
export type CalculationMethod = "actuarial" | "add_on" | "step_rate";
export type RefundMethod = "actuarial" | "rule_of_78s";
export type StatutoryApprovalStatus = "verified" | "provisional" | "requires_review";
export type RuleExecutionMode = "controlled_preview" | "production";

export interface StatutoryRuleMetadata {
  readonly jurisdictionCode: JurisdictionCode;
  readonly ruleVersion: string;
  readonly effectiveFrom: string;
  readonly effectiveThrough: string | null;
  readonly verifiedAsOf: string;
  readonly reviewRequiredAfter?: string;
  readonly sourceUrls: readonly string[];
  readonly sourceRevision: string;
  readonly approvalStatus: StatutoryApprovalStatus;
}

export interface RuleSetLookupInput {
  readonly jurisdictionCode: string;
  readonly effectiveYear: number;
  readonly effectiveDate?: string;
  readonly executionMode?: RuleExecutionMode;
  readonly allowProvisionalRules?: boolean;
  readonly genericConfig?: GenericJurisdictionConfig;
  readonly companyOverrides?: CompanyRuleOverrides;
}

export type FeeFundingMode = "upfront" | "financed";
export type ChargeClassification =
  | "finance_charge"
  | "excluded_tax"
  | "principal_disbursement";

export interface PolicyPremiumItem {
  readonly policyNumber?: string;
  readonly grossPremium: Rational;
  readonly downPayment: Rational;
}

export interface TaxExclusionEligibility {
  readonly itemizedAndDisclosed: boolean;
  readonly prescribedByLaw: boolean;
  readonly payableToPublicOfficial: boolean;
}

export interface ChargeComponent {
  readonly id: string;
  readonly label: string;
  readonly amount: Rational;
  readonly classification: ChargeClassification;
  readonly fundingMode: FeeFundingMode;
  readonly taxExclusionEligibility?: TaxExclusionEligibility;
}

export interface RateTier {
  readonly upToAmount: Rational | null;
  readonly annualRate: Rational;
}

export interface OriginationFeeCapRule {
  readonly mode: "flat" | "tiered_by_principal";
  readonly flatCap?: Rational;
  readonly personalThreshold?: Rational;
  readonly personalBelowOrEqualCap?: Rational;
  readonly personalAboveCap?: Rational;
  readonly commercialCap?: Rational;
  readonly nonRefundable: boolean;
}

export interface DelinquencyRule {
  readonly graceDays: number;
  readonly percentRate: Rational;
  readonly minFlat: Rational | null;
  readonly personalMaxFlat: Rational | null;
  readonly commercialMaxFlat: Rational | null;
}

export interface NoticeRule {
  readonly intentToCancelDays: number;
  readonly outOfStateIntentToCancelDays: number | null;
  readonly carrierForwardBusinessDays: number | null;
}

export interface RefundRule {
  readonly defaultMethod: RefundMethod;
  readonly allowedMethods: readonly RefundMethod[];
  readonly requireAtLeastAsBeneficialAsDefault: boolean;
  readonly refundDeMinimis: Rational;
  readonly surplusRefundDeMinimis: Rational;
}

export interface DocStampRule {
  readonly enabled: boolean;
  readonly ratePerHundred: Rational;
  readonly maxTaxCap: Rational;
  readonly statuteCitation: string | null;
}

export interface RateCapRule {
  readonly personalMethod: CalculationMethod;
  readonly commercialMethod: CalculationMethod;
  readonly personalTiers?: readonly RateTier[];
  readonly personalFlatCap?: Rational;
  readonly commercialDefaultCap: Rational;
  readonly contractualCommercialAllowed: boolean;
  readonly commercialRateOverrideApplied: boolean;
  readonly principalCapThreshold?: Rational;
  readonly belowOrEqualThresholdCap?: Rational;
  readonly interestBasePolicy: "contract_principal" | "net_premium_only";
}

export interface JurisdictionRuleSet {
  readonly metadata: StatutoryRuleMetadata;
  readonly rateCap: RateCapRule;
  readonly originationFeeCap: OriginationFeeCapRule;
  readonly delinquencyRule: DelinquencyRule;
  readonly cancellationFeeCap: Rational;
  readonly nsfFeeCap: Rational;
  readonly noticeRule: NoticeRule;
  readonly refundRule: RefundRule;
  readonly docStampRule: DocStampRule;
}

export interface GenericJurisdictionConfig {
  readonly approvedConfigAcknowledged: boolean;
  readonly calculationMethod: "actuarial" | "add_on";
  readonly maxAnnualRate: Rational;
  readonly originationFeeCap: Rational;
  readonly delinquencyGraceDays: number;
  readonly delinquencyPercentRate: Rational;
  readonly delinquencyMinFlat: Rational | null;
  readonly delinquencyPersonalMaxFlat: Rational | null;
  readonly delinquencyCommercialMaxFlat: Rational | null;
  readonly cancellationFeeCap: Rational;
  readonly nsfFeeCap: Rational;
  readonly intentToCancelDays: number;
  readonly refundMethod: RefundMethod;
  readonly refundDeMinimis: Rational;
  readonly surplusRefundDeMinimis?: Rational;
}

export interface CompanyRuleOverrides {
  readonly commercialMaxAnnualRate?: Rational;
}

export interface QuoteInput {
  readonly jurisdictionCode: string;
  readonly effectiveYear: number;
  readonly effectiveDate: string;
  readonly firstDueDate?: string;
  readonly borrowerType: BorrowerType;
  readonly grossPremium?: Rational;
  readonly downPayment?: Rational;
  readonly policies?: readonly PolicyPremiumItem[];
  readonly installmentCount: number;
  readonly requestedAnnualRate: Rational;
  readonly originationFee?: Rational;
  readonly originationFeeMode?: FeeFundingMode;
  readonly instrumentClassification?: InstrumentClassification;
  readonly taxableObligation?: Rational;
  readonly docStampTaxMode?: FeeFundingMode;
  readonly docStampItemizedAndDisclosed?: boolean;
  readonly extraComponents?: readonly ChargeComponent[];
  readonly refundMethodOverride?: RefundMethod;
  readonly executionMode?: RuleExecutionMode;
  readonly allowProvisionalRules?: boolean;
  readonly genericConfig?: GenericJurisdictionConfig;
  readonly companyOverrides?: CompanyRuleOverrides;
}

export interface InstallmentRow {
  readonly installmentNo: number;
  readonly periodStart: string;
  readonly dueDate: string;
  readonly scheduledPrincipal: Rational;
  readonly scheduledInterest: Rational;
  readonly scheduledTotal: Rational;
  readonly remainingPrincipal: Rational;
}

export interface DocStampTaxInput {
  readonly jurisdictionCode: JurisdictionCode;
  readonly instrumentClassification: InstrumentClassification;
  readonly taxableObligation: Rational;
}

export interface DocStampTaxResult {
  readonly taxAmount: Rational;
  readonly uncappedTaxAmount: Rational;
  readonly capApplied: boolean;
  readonly hundredDollarUnits: bigint;
  readonly statuteCitation: string | null;
}

export interface CashFlowLedger {
  readonly disbursements: readonly {
    readonly id: string;
    readonly label: string;
    readonly amount: Rational;
  }[];
  readonly upfrontBorrowerCash: readonly {
    readonly id: string;
    readonly label: string;
    readonly amount: Rational;
  }[];
  readonly totalDisbursed: Rational;
  readonly totalUpfrontBorrowerCash: Rational;
  readonly totalScheduledPayments: Rational;
  readonly regZReconciliationDelta: Rational;
}

export interface AprPayment {
  readonly periodIndex: Rational;
  readonly amount: Rational;
}

export interface AprInput {
  readonly regZAmountFinanced: Rational;
  readonly payments: readonly AprPayment[];
  readonly periodsPerYear: number;
}

export interface AprDiagnostics {
  readonly maxNormalizedBits: number;
  readonly maxPreRescaleBits: number;
}

export interface AprResult {
  readonly effectivePeriodicRate: Rational;
  readonly disclosedApr: Rational;
  readonly iterations: number;
  readonly certified: boolean;
  readonly maxPeriodicErrorBound: Rational;
  readonly diagnostics: AprDiagnostics;
}

export interface QuoteCalculationResult {
  readonly jurisdictionCode: JurisdictionCode;
  readonly effectiveYear: SupportedEffectiveYear;
  readonly ruleVersion: string;
  readonly executionMode: RuleExecutionMode;
  readonly statutoryMetadata: StatutoryRuleMetadata;
  readonly ruleParamsSnapshotJson: string;
  readonly calculationMethod: CalculationMethod;
  readonly grossPremium: Rational;
  readonly downPayment: Rational;
  readonly netPremiumFinanced: Rational;
  readonly statutoryInterestBase: Rational;
  readonly contractPrincipal: Rational;
  readonly taxableObligation: Rational;
  readonly docStampTax: DocStampTaxResult;
  readonly originationFee: Rational;
  readonly components: readonly ChargeComponent[];
  readonly prepaidFinanceCharges: Rational;
  readonly regZAmountFinanced: Rational;
  readonly interestCharge: Rational;
  readonly totalFinanceCharge: Rational;
  readonly totalScheduledPayments: Rational;
  readonly dueAtSigning: Rational;
  readonly nominalContractRate: Rational;
  readonly applicableRateCap: Rational;
  readonly effectivePeriodicRate: Rational;
  readonly disclosedApr: Rational;
  readonly aprCertification: AprResult;
  readonly installmentSchedule: readonly InstallmentRow[];
  readonly cashFlowLedger: CashFlowLedger;
}

export interface RuleOf78sRefundInput {
  readonly refundableFinanceCharge: Rational;
  readonly installmentCount: number;
  readonly remainingFullInstallments: number;
}

export interface StatutoryRefundInput {
  readonly schedule: readonly InstallmentRow[];
  readonly effectiveDate: string;
  readonly payoffDate: string;
  readonly refundableFinanceCharge: Rational;
  readonly refundMethodOverride?: RefundMethod;
}

export interface RefundResult {
  readonly refundMethod: RefundMethod;
  readonly remainingFullInstallments: number;
  readonly grossRefund: Rational;
  readonly netRefund: Rational;
  readonly deMinimisApplied: boolean;
  readonly deMinimisThreshold: Rational;
}

export interface PayoffQuoteInput {
  readonly schedule: readonly InstallmentRow[];
  readonly effectiveDate: string;
  readonly payoffDate: string;
  readonly paidInstallmentCount: number;
  readonly refundableFinanceCharge: Rational;
  readonly unpaidLateFees?: Rational;
  readonly cancellationFee?: Rational;
  readonly unappliedCredits?: Rational;
  readonly refundMethodOverride?: RefundMethod;
}

export interface PayoffQuoteResult {
  readonly unpaidPrincipal: Rational;
  readonly remainingScheduledTotal: Rational;
  readonly refund: RefundResult;
  readonly unpaidLateFees: Rational;
  readonly cancellationFee: Rational;
  readonly unappliedCredits: Rational;
  readonly netPayoffAmount: Rational;
  readonly rawSurplus: Rational;
  readonly surplusDueBorrower: Rational;
  readonly surplusDeMinimisApplied: boolean;
}

export interface DelinquencyFeeInput {
  readonly borrowerType: BorrowerType;
  readonly installmentAmount: Rational;
  readonly daysPastDue: number;
}

export interface DelinquencyFeeResult {
  readonly feeAmount: Rational;
  readonly capApplied: boolean;
  readonly withinGracePeriod: boolean;
}

export interface CancellationScheduleInput {
  readonly noticeMailedDate: string;
  readonly outOfStateNotice?: boolean;
  readonly holidays?: ReadonlySet<string>;
}

export interface CancellationScheduleResult {
  readonly effectiveNoticeDays: number;
  readonly cureDeadlineDate: string;
  readonly earliestCancellationEffectiveDate: string;
  readonly carrierForwardDeadline: {
    readonly businessDaysCount: number;
    readonly latestForwardDate: string;
  } | null;
}

export interface PremiumBalanceResult {
  readonly grossPremium: Rational;
  readonly downPayment: Rational;
  readonly netPremiumFinanced: Rational;
}

export interface PermittedFeesResult {
  readonly originationFee: Rational;
  readonly applicableOriginationFeeCap: Rational;
  readonly taxableObligation: Rational;
  readonly docStampTax: DocStampTaxResult;
  readonly components: readonly ChargeComponent[];
}

export interface InstallmentScheduleResult {
  readonly calculationMethod: CalculationMethod;
  readonly applicableRateCap: Rational;
  readonly interestCharge: Rational;
  readonly totalScheduledPayments: Rational;
  readonly installmentSchedule: readonly InstallmentRow[];
}

export interface RegZCashFlowsResult {
  readonly contractPrincipal: Rational;
  readonly prepaidFinanceCharges: Rational;
  readonly regZAmountFinanced: Rational;
  readonly totalFinanceCharge: Rational;
  readonly totalScheduledPayments: Rational;
  readonly dueAtSigning: Rational;
  readonly cashFlowLedger: CashFlowLedger;
}
