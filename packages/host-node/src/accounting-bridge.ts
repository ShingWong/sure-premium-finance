// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — exact double-entry accounting bridge for premium finance.
// Builds canonical, deterministic, exact-rational, zero-sum journals and
// writes them to the host GL (Mode A) or transactional outbox (Mode B) inside
// the same transaction as the PF domain mutation.

import { createHash } from "node:crypto";
import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  add,
  cmp,
  eq,
  neg,
  rational,
  sub,
  toDbRational,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import type { PfExecutionContext } from "./tx-context.js";
import {
  rawHostTransaction,
  type PfStoreTransaction,
} from "./driver.js";
import {
  asRational,
  insertRow,
  newId,
  num,
  parseFrozenSnapshot,
  readRational,
  str,
  updateOptimistic,
  type DbRow,
} from "./util.js";

export const PF_VERTICAL_ACCOUNTING_ID = "premium-finance" as const;
export const PF_ACCOUNTING_CONTROL_CODES = Object.freeze([
  "1200",
  "1210",
  "1220",
  "1230",
  "2100",
  "2200",
] as const);

export type PfChargeClassification =
  | "finance_charge"
  | "excluded_tax"
  | "principal_disbursement";
export type PfChargeFundingMode = "financed" | "upfront";

export interface PfParsedChargeComponent {
  readonly id: string;
  readonly amount: Rational;
  readonly classification: PfChargeClassification;
  readonly fundingMode: PfChargeFundingMode;
}

export interface PfAccountingSplit {
  readonly accountCode: string;
  readonly direction: "debit" | "credit";
  readonly amount: string;
  readonly memo?: string;
}

export interface PfJournalInput {
  readonly companyId: string;
  readonly bookId: string;
  readonly verticalId: typeof PF_VERTICAL_ACCOUNTING_ID;
  readonly sourceEventId: string;
  readonly idempotencyKey: string;
  readonly entryDate: string;
  readonly currency: "USD";
  readonly description: string;
  readonly splits: readonly PfAccountingSplit[];
}

export interface PfFundingChargeSummary {
  readonly components: readonly PfParsedChargeComponent[];
  readonly netPremiumFinanced: Rational;
  readonly interestCharge: Rational;
  readonly totalOfPayments: Rational;
  readonly financedPrincipal: Rational;
  readonly financedFinanceCharge: Rational;
  readonly financedExcludedTax: Rational;
  readonly upfrontPrincipal: Rational;
  readonly upfrontFinanceCharge: Rational;
  readonly upfrontExcludedTax: Rational;
  readonly totalUpfront: Rational;
  readonly carrierPayableCredit: Rational;
}

export interface PfContractAccountingState {
  readonly id: string;
  readonly version: number;
  readonly receivable: Rational;
  readonly unearnedInterest: Rational;
  readonly lateFees: Rational;
  readonly upfrontReceivable: Rational;
  readonly upfrontCollected: Rational;
  readonly carrierPayable: Rational;
  readonly creditPayable: Rational;
}

export interface PfControlAccountExpectations {
  readonly "1200": Rational;
  readonly "1210": Rational;
  readonly "1220": Rational;
  readonly "1230": Rational;
  readonly "2100": Rational;
  readonly "2200": Rational;
}

const ZERO = rational(0n);

function nowIso(ctx: PfExecutionContext): string {
  return ctx.now.toISOString();
}

const ALLOWED_CLASSIFICATIONS = new Set<string>([
  "finance_charge",
  "excluded_tax",
  "principal_disbursement",
]);
const ALLOWED_FUNDING_MODES = new Set<string>(["financed", "upfront"]);

function unsupportedCharge(details: Record<string, unknown>): never {
  throw new PfError("E_PF_CLI_ARGS", "Unsupported premium-finance charge component", {
    reason: "unsupported_charge_component",
    ...details,
  });
}

function assertNonNegative(value: Rational, field: string): void {
  if (cmp(value, ZERO) < 0) {
    throw new PfError("E_PF_INTERNAL", "Computed journal amount is negative", {
      field,
      reason: "negative_journal_amount",
    });
  }
}

function snapshotQuoteResult(contractRow: DbRow): Record<string, any> {
  const snapshot = parseFrozenSnapshot(contractRow.rule_params_snapshot_json) as Record<string, any>;
  const quoteResult = snapshot.quoteResult;
  return quoteResult && typeof quoteResult === "object" ? (quoteResult as Record<string, any>) : {};
}

function asOptionalRational(value: unknown, field: string): Rational | null {
  if (value === undefined || value === null) return null;
  return asRational(value, field);
}

export function validateFundingChargeComponents(contractRow: DbRow): PfParsedChargeComponent[] {
  const quoteResult = snapshotQuoteResult(contractRow);
  const rawComponents = quoteResult.components;
  if (rawComponents === undefined || rawComponents === null) return [];
  if (!Array.isArray(rawComponents)) {
    unsupportedCharge({ field: "components", reasonDetail: "components_not_array" });
  }
  const parsed: PfParsedChargeComponent[] = [];
  for (let index = 0; index < rawComponents.length; index += 1) {
    const raw = rawComponents[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      unsupportedCharge({ field: `components[${index}]`, reasonDetail: "malformed_component" });
    }
    const component = raw as Record<string, unknown>;
    const id = typeof component.id === "string" ? component.id : String(component.id ?? "");
    if (!id.trim()) {
      unsupportedCharge({ field: `components[${index}].id`, reasonDetail: "missing_component_id" });
    }
    const classification = String(component.classification ?? "");
    if (!ALLOWED_CLASSIFICATIONS.has(classification)) {
      unsupportedCharge({
        field: `components[${index}].classification`,
        componentId: id,
        classification,
      });
    }
    const fundingMode = String(component.fundingMode ?? "");
    if (!ALLOWED_FUNDING_MODES.has(fundingMode)) {
      unsupportedCharge({
        field: `components[${index}].fundingMode`,
        componentId: id,
        fundingMode,
      });
    }
    let amount: Rational;
    try {
      amount = asRational(component.amount, `components[${index}].amount`);
    } catch {
      unsupportedCharge({
        field: `components[${index}].amount`,
        componentId: id,
        reasonDetail: "invalid_component_amount",
      });
    }
    if (cmp(amount, ZERO) < 0) {
      unsupportedCharge({
        field: `components[${index}].amount`,
        componentId: id,
        reasonDetail: "negative_component_amount",
      });
    }
    parsed.push(
      Object.freeze({
        id,
        amount,
        classification: classification as PfChargeClassification,
        fundingMode: fundingMode as PfChargeFundingMode,
      }),
    );
  }
  return parsed;
}

export function computeFundingChargeSummary(contractRow: DbRow): PfFundingChargeSummary {
  const components = validateFundingChargeComponents(contractRow);
  const quoteResult = snapshotQuoteResult(contractRow);
  const netPremiumFinanced =
    asOptionalRational(quoteResult.netPremiumFinanced, "quoteResult.netPremiumFinanced") ??
    sub(readRational(contractRow, "gross_premium"), readRational(contractRow, "down_payment"));
  const interestCharge =
    asOptionalRational(quoteResult.interestCharge, "quoteResult.interestCharge") ??
    readRational(contractRow, "unearned_interest");
  const totalOfPayments =
    asOptionalRational(quoteResult.totalScheduledPayments, "quoteResult.totalScheduledPayments") ??
    readRational(contractRow, "total_of_payments");

  let financedPrincipal = ZERO;
  let financedFinanceCharge = ZERO;
  let financedExcludedTax = ZERO;
  let upfrontPrincipal = ZERO;
  let upfrontFinanceCharge = ZERO;
  let upfrontExcludedTax = ZERO;
  for (const component of components) {
    if (component.fundingMode === "financed") {
      if (component.classification === "principal_disbursement") {
        financedPrincipal = add(financedPrincipal, component.amount);
      } else if (component.classification === "finance_charge") {
        financedFinanceCharge = add(financedFinanceCharge, component.amount);
      } else {
        financedExcludedTax = add(financedExcludedTax, component.amount);
      }
    } else if (component.classification === "principal_disbursement") {
      upfrontPrincipal = add(upfrontPrincipal, component.amount);
    } else if (component.classification === "finance_charge") {
      upfrontFinanceCharge = add(upfrontFinanceCharge, component.amount);
    } else {
      upfrontExcludedTax = add(upfrontExcludedTax, component.amount);
    }
  }
  const totalUpfront = add(add(upfrontPrincipal, upfrontFinanceCharge), upfrontExcludedTax);
  const carrierPayableCredit = add(add(netPremiumFinanced, financedPrincipal), upfrontPrincipal);
  return Object.freeze({
    components,
    netPremiumFinanced,
    interestCharge,
    totalOfPayments,
    financedPrincipal,
    financedFinanceCharge,
    financedExcludedTax,
    upfrontPrincipal,
    upfrontFinanceCharge,
    upfrontExcludedTax,
    totalUpfront,
    carrierPayableCredit,
  });
}

export function idempotencyKeyForEvent(eventType: string, sourceEventId: string): string {
  return `pf:${eventType.replaceAll(".", "_")}:${sourceEventId}`;
}

export function formatPfRational(value: Rational): string {
  const normalized = rational(value.num, value.denom);
  return normalized.denom === 1n
    ? normalized.num.toString()
    : `${normalized.num.toString()}/${normalized.denom.toString()}`;
}

function contractDescription(contractNumber: string, eventType: string): string {
  return `Contract ${contractNumber}: ${eventType}`;
}

interface RawSplit {
  readonly accountCode: string;
  readonly direction: "debit" | "credit";
  readonly amount: Rational;
  readonly memo?: string;
}

function addRawSplit(
  splits: RawSplit[],
  accountCode: string,
  direction: "debit" | "credit",
  amount: Rational,
  memo: string,
): void {
  assertNonNegative(amount, `split.${accountCode}`);
  if (cmp(amount, ZERO) === 0) return;
  splits.push({ accountCode, direction, amount, memo });
}

function finalizeJournal(
  base: {
    readonly companyId: string;
    readonly bookId: string;
    readonly sourceEventId: string;
    readonly idempotencyKey: string;
    readonly entryDate: string;
    readonly description: string;
  },
  rawSplits: readonly RawSplit[],
): PfJournalInput {
  let debitTotal = ZERO;
  let creditTotal = ZERO;
  const splits: PfAccountingSplit[] = [];
  for (const split of rawSplits) {
    const amount = rational(split.amount.num, split.amount.denom);
    if (cmp(amount, ZERO) === 0) continue;
    if (cmp(amount, ZERO) < 0) {
      throw new PfError("E_PF_INTERNAL", "Journal split cannot be negative", {
        accountCode: split.accountCode,
        reason: "negative_split",
      });
    }
    if (split.direction === "debit") debitTotal = add(debitTotal, amount);
    else creditTotal = add(creditTotal, amount);
    splits.push({
      accountCode: split.accountCode,
      direction: split.direction,
      amount: formatPfRational(amount),
      ...(split.memo !== undefined ? { memo: split.memo } : {}),
    });
  }
  if (splits.length === 0) {
    throw new PfError("E_PF_INTERNAL", "Journal requires at least one non-zero split", {
      reason: "empty_journal",
    });
  }
  if (!eq(debitTotal, creditTotal)) {
    throw new PfError("E_PF_INTERNAL", "Journal is not zero-sum in exact rational arithmetic", {
      reason: "unbalanced_journal",
      debitTotal: formatPfRational(debitTotal),
      creditTotal: formatPfRational(creditTotal),
    });
  }
  return Object.freeze({
    companyId: base.companyId,
    bookId: base.bookId,
    verticalId: PF_VERTICAL_ACCOUNTING_ID,
    sourceEventId: base.sourceEventId,
    idempotencyKey: base.idempotencyKey,
    entryDate: base.entryDate,
    currency: "USD" as const,
    description: base.description,
    splits: Object.freeze(splits),
  });
}

function journalBase(
  ctx: PfExecutionContext,
  args: {
    readonly contractNumber: string;
    readonly eventType: string;
    readonly eventId: string;
    readonly entryDate: string;
    readonly idempotencyKey?: string;
  },
): {
  readonly companyId: string;
  readonly bookId: string;
  readonly sourceEventId: string;
  readonly idempotencyKey: string;
  readonly entryDate: string;
  readonly description: string;
} {
  const sourceEventId = args.eventId;
  return {
    companyId: ctx.companyId,
    bookId: ctx.bookId,
    sourceEventId,
    idempotencyKey: args.idempotencyKey ?? idempotencyKeyForEvent(args.eventType, sourceEventId),
    entryDate: args.entryDate,
    description: contractDescription(args.contractNumber, args.eventType),
  };
}

export function buildFundingJournal(
  ctx: PfExecutionContext,
  args: {
    readonly contractRow: DbRow;
    readonly contractNumber: string;
    readonly eventId: string;
    readonly entryDate: string;
    readonly idempotencyKey?: string;
  },
): PfJournalInput {
  const summary = computeFundingChargeSummary(args.contractRow);
  const splits: RawSplit[] = [];
  addRawSplit(splits, "1200", "debit", summary.totalOfPayments, "gross contract receivable");
  addRawSplit(
    splits,
    "2100",
    "credit",
    add(summary.netPremiumFinanced, summary.financedPrincipal),
    "carrier premium disbursements payable",
  );
  addRawSplit(splits, "1210", "credit", summary.interestCharge, "unearned finance charge");
  addRawSplit(
    splits,
    "4110",
    "credit",
    summary.financedFinanceCharge,
    "financed origination and service fees",
  );
  addRawSplit(
    splits,
    "2210",
    "credit",
    summary.financedExcludedTax,
    "financed documentary stamp tax",
  );
  addRawSplit(splits, "1230", "debit", summary.totalUpfront, "upfront fees and taxes receivable");
  addRawSplit(
    splits,
    "4110",
    "credit",
    summary.upfrontFinanceCharge,
    "upfront origination and service fees",
  );
  addRawSplit(
    splits,
    "2210",
    "credit",
    summary.upfrontExcludedTax,
    "upfront documentary stamp tax",
  );
  addRawSplit(splits, "2100", "credit", summary.upfrontPrincipal, "upfront principal disbursement");
  return finalizeJournal(
    journalBase(ctx, {
      contractNumber: args.contractNumber,
      eventType: "contract.funded",
      eventId: args.eventId,
      entryDate: args.entryDate,
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    }),
    splits,
  );
}

export function buildUpfrontCollectionJournal(
  ctx: PfExecutionContext,
  args: {
    readonly contractNumber: string;
    readonly eventId: string;
    readonly entryDate: string;
    readonly amount: Rational;
    readonly idempotencyKey?: string;
  },
): PfJournalInput {
  const splits: RawSplit[] = [];
  addRawSplit(splits, "1010", "debit", args.amount, "operating bank upfront collection");
  addRawSplit(splits, "1230", "credit", args.amount, "upfront fees and taxes receivable collected");
  return finalizeJournal(
    journalBase(ctx, {
      contractNumber: args.contractNumber,
      eventType: "upfront.collected",
      eventId: args.eventId,
      entryDate: args.entryDate,
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    }),
    splits,
  );
}

export function buildLateFeeJournal(
  ctx: PfExecutionContext,
  args: {
    readonly contractNumber: string;
    readonly eventId: string;
    readonly entryDate: string;
    readonly lateFeeAmount: Rational;
    readonly idempotencyKey?: string;
  },
): PfJournalInput {
  const splits: RawSplit[] = [];
  addRawSplit(splits, "1220", "debit", args.lateFeeAmount, "accrued late fee receivable");
  addRawSplit(splits, "4120", "credit", args.lateFeeAmount, "late fee income");
  return finalizeJournal(
    journalBase(ctx, {
      contractNumber: args.contractNumber,
      eventType: "late_fee.assessed",
      eventId: args.eventId,
      entryDate: args.entryDate,
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    }),
    splits,
  );
}

export function buildPaymentJournal(
  ctx: PfExecutionContext,
  args: {
    readonly contractNumber: string;
    readonly eventId: string;
    readonly entryDate: string;
    readonly amount: Rational;
    readonly principalAllocated: Rational;
    readonly interestAllocated: Rational;
    readonly lateFeeAllocated: Rational;
    readonly unappliedCash: Rational;
    readonly idempotencyKey?: string;
  },
): PfJournalInput {
  const splits: RawSplit[] = [];
  addRawSplit(splits, "1010", "debit", args.amount, "operating bank borrower payment");
  addRawSplit(
    splits,
    "1200",
    "credit",
    add(args.principalAllocated, args.interestAllocated),
    "contract receivable collection",
  );
  addRawSplit(splits, "1220", "credit", args.lateFeeAllocated, "accrued late fee collection");
  addRawSplit(splits, "2200", "credit", args.unappliedCash, "borrower unapplied cash credit");
  addRawSplit(splits, "1210", "debit", args.interestAllocated, "unearned finance charge earned");
  addRawSplit(splits, "4100", "credit", args.interestAllocated, "earned finance charge income");
  return finalizeJournal(
    journalBase(ctx, {
      contractNumber: args.contractNumber,
      eventType: "payment.received",
      eventId: args.eventId,
      entryDate: args.entryDate,
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    }),
    splits,
  );
}

export function buildPaymentReversalJournal(
  ctx: PfExecutionContext,
  args: {
    readonly contractNumber: string;
    readonly reversalEventId: string;
    readonly entryDate: string;
    readonly amount: Rational;
    readonly principalAllocated: Rational;
    readonly interestAllocated: Rational;
    readonly lateFeeAllocated: Rational;
    readonly unappliedCash: Rational;
  },
): PfJournalInput {
  const splits: RawSplit[] = [];
  addRawSplit(splits, "1010", "credit", args.amount, "operating bank payment reversal");
  addRawSplit(
    splits,
    "1200",
    "debit",
    add(args.principalAllocated, args.interestAllocated),
    "contract receivable restored",
  );
  addRawSplit(splits, "1220", "debit", args.lateFeeAllocated, "accrued late fee restored");
  addRawSplit(splits, "2200", "debit", args.unappliedCash, "borrower unapplied cash credit reversed");
  addRawSplit(splits, "1210", "credit", args.interestAllocated, "unearned finance charge restored");
  addRawSplit(splits, "4100", "debit", args.interestAllocated, "earned finance charge reversed");
  return finalizeJournal(
    journalBase(ctx, {
      contractNumber: args.contractNumber,
      eventType: "payment.reversed",
      eventId: args.reversalEventId,
      entryDate: args.entryDate,
      idempotencyKey: `pf:payment_reversed:${args.reversalEventId}`,
    }),
    splits,
  );
}

export function buildDisbursementPaidJournal(
  ctx: PfExecutionContext,
  args: {
    readonly contractNumber: string;
    readonly eventId: string;
    readonly entryDate: string;
    readonly amount: Rational;
    readonly idempotencyKey?: string;
  },
): PfJournalInput {
  const splits: RawSplit[] = [];
  addRawSplit(splits, "2100", "debit", args.amount, "carrier premiums payable settlement");
  addRawSplit(splits, "1010", "credit", args.amount, "operating bank carrier disbursement");
  return finalizeJournal(
    journalBase(ctx, {
      contractNumber: args.contractNumber,
      eventType: "disbursement.paid",
      eventId: args.eventId,
      entryDate: args.entryDate,
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    }),
    splits,
  );
}

export function buildCancellationJournal(
  ctx: PfExecutionContext,
  args: {
    readonly contractNumber: string;
    readonly eventId: string;
    readonly entryDate: string;
    readonly preState: PfContractAccountingState;
    readonly postState: PfContractAccountingState;
    readonly unearnedInterestRefund: Rational;
    readonly cancellationFee: Rational;
    readonly idempotencyKey?: string;
  },
): PfJournalInput {
  const pre = args.preState;
  const post = args.postState;
  const unearnedInterestRefund = args.unearnedInterestRefund;
  const cancellationFee = args.cancellationFee;
  const delta1210 = sub(pre.unearnedInterest, post.unearnedInterest);
  const retainedEarnedInterest = sub(delta1210, unearnedInterestRefund);
  if (cmp(delta1210, ZERO) < 0 || cmp(retainedEarnedInterest, ZERO) < 0) {
    throw new PfError("E_PF_INTERNAL", "Cancellation unearned interest refund exceeds persisted contra-asset", {
      reason: "invalid_cancellation_rebate",
    });
  }
  const creditAppliedTo1200 = sub(
    add(sub(pre.receivable, unearnedInterestRefund), cancellationFee),
    post.receivable,
  );
  const creditAppliedTo1220 = sub(pre.lateFees, post.lateFees);
  const deMinimisRemainder = sub(
    sub(sub(pre.creditPayable, post.creditPayable), creditAppliedTo1200),
    creditAppliedTo1220,
  );
  for (const [label, value] of [
    ["creditAppliedTo1200", creditAppliedTo1200],
    ["creditAppliedTo1220", creditAppliedTo1220],
    ["deMinimisRemainder", deMinimisRemainder],
  ] as const) {
    if (cmp(value, ZERO) < 0) {
      throw new PfError("E_PF_INTERNAL", "Cancellation state delta is inconsistent", {
        reason: "invalid_cancellation_state_delta",
        field: label,
      });
    }
  }
  const splits: RawSplit[] = [];
  addRawSplit(splits, "1210", "debit", delta1210, "unearned finance charge cleared on cancellation");
  addRawSplit(splits, "1200", "credit", unearnedInterestRefund, "statutory unearned interest rebate");
  addRawSplit(splits, "4100", "credit", retainedEarnedInterest, "retained earned finance charge");
  addRawSplit(splits, "1200", "debit", cancellationFee, "statutory cancellation fee billed");
  addRawSplit(splits, "4130", "credit", cancellationFee, "cancellation fee income");
  addRawSplit(splits, "2200", "debit", creditAppliedTo1200, "borrower credit applied to contract receivable");
  addRawSplit(splits, "1200", "credit", creditAppliedTo1200, "borrower credit applied to contract receivable");
  addRawSplit(splits, "2200", "debit", creditAppliedTo1220, "borrower credit applied to late fees");
  addRawSplit(splits, "1220", "credit", creditAppliedTo1220, "borrower credit applied to late fees");
  addRawSplit(splits, "2200", "debit", deMinimisRemainder, "de minimis borrower surplus retained");
  addRawSplit(splits, "4130", "credit", deMinimisRemainder, "de minimis borrower surplus income");
  return finalizeJournal(
    journalBase(ctx, {
      contractNumber: args.contractNumber,
      eventType: "cancellation.refund",
      eventId: args.eventId,
      entryDate: args.entryDate,
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    }),
    splits,
  );
}

export function buildBorrowerRefundJournal(
  ctx: PfExecutionContext,
  args: {
    readonly contractNumber: string;
    readonly eventId: string;
    readonly entryDate: string;
    readonly amount: Rational;
    readonly idempotencyKey?: string;
  },
): PfJournalInput {
  const splits: RawSplit[] = [];
  addRawSplit(splits, "2200", "debit", args.amount, "borrower credit and surplus refund payable");
  addRawSplit(splits, "1010", "credit", args.amount, "operating bank borrower cash refund");
  return finalizeJournal(
    journalBase(ctx, {
      contractNumber: args.contractNumber,
      eventType: "borrower.refund",
      eventId: args.eventId,
      entryDate: args.entryDate,
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    }),
    splits,
  );
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child !== undefined) out[key] = canonicalJsonValue(child);
    }
    return out;
  }
  return value;
}

function parseJournalAmount(value: unknown): Rational {
  if (typeof value === "string") {
    const text = value.trim();
    const slash = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(text);
    if (slash) return rational(BigInt(slash[1]!), BigInt(slash[2]!));
  }
  return asRational(value, "split.amount");
}

function canonicalJournalSplit(split: PfAccountingSplit): {
  readonly accountCode: string;
  readonly denom: string;
  readonly direction: "debit" | "credit";
  readonly memo: string;
  readonly num: string;
} {
  const amount = parseJournalAmount(split.amount);
  return {
    accountCode: split.accountCode.trim(),
    denom: amount.denom.toString(),
    direction: split.direction,
    memo: (split.memo ?? "").trim(),
    num: amount.num.toString(),
  };
}

/** Exact byte-compatible payload hash matching sure-accounting's canonical journal hash. */
export function computePfJournalPayloadSha256(journal: PfJournalInput): string {
  const canonicalSplits = journal.splits
    .map(canonicalJournalSplit)
    .sort((left, right) => {
      const a = `${left.accountCode}\u0000${left.direction}\u0000${left.num}\u0000${left.denom}\u0000${left.memo}`;
      const b = `${right.accountCode}\u0000${right.direction}\u0000${right.num}\u0000${right.denom}\u0000${right.memo}`;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  const canonical = canonicalJsonValue({
    bookId: journal.bookId,
    companyId: journal.companyId,
    currency: journal.currency.toUpperCase(),
    description: journal.description.trim(),
    entryDate: journal.entryDate,
    sourceEventId: journal.sourceEventId,
    splits: canonicalSplits,
    verticalId: journal.verticalId,
  });
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

function mapAccountingState(row: DbRow): PfContractAccountingState {
  return Object.freeze({
    id: str(row.id),
    version: num(row.version, 1),
    receivable: readRational(row, "receivable"),
    unearnedInterest: readRational(row, "unearned_interest"),
    lateFees: readRational(row, "late_fees"),
    upfrontReceivable: readRational(row, "upfront_receivable"),
    upfrontCollected: readRational(row, "upfront_collected"),
    carrierPayable: readRational(row, "carrier_payable"),
    creditPayable: readRational(row, "credit_payable"),
  });
}

export async function readPfAccountingState(
  tx: PfStoreTransaction,
  companyId: string,
  bookId: string,
  contractId: string,
): Promise<PfContractAccountingState | null> {
  const rows = await tx.query(
    "SELECT * FROM pf_contract_accounting_state WHERE company_id = ? AND book_id = ? AND contract_id = ?",
    [companyId, bookId, contractId],
  );
  const row = rows[0];
  return row ? mapAccountingState(row) : null;
}

export async function loadPfAccountingState(
  ctx: PfExecutionContext,
  contractId: string,
): Promise<PfContractAccountingState> {
  const state = await readPfAccountingState(ctx.tx, ctx.companyId, ctx.bookId, contractId);
  if (!state) {
    throw new PfError("E_PF_INVALID_STATE", "Contract accounting state is missing", {
      contractId,
      reason: "accounting_state_missing",
    });
  }
  return state;
}

export async function createPfAccountingState(
  ctx: PfExecutionContext,
  contractId: string,
  initial: {
    readonly receivable: Rational;
    readonly unearnedInterest: Rational;
    readonly lateFees?: Rational;
    readonly upfrontReceivable: Rational;
    readonly upfrontCollected?: Rational;
    readonly carrierPayable: Rational;
    readonly creditPayable: Rational;
  },
): Promise<PfContractAccountingState> {
  const existing = await readPfAccountingState(ctx.tx, ctx.companyId, ctx.bookId, contractId);
  if (existing) {
    throw new PfError("E_PF_CONFLICT", "Contract accounting state already exists", {
      contractId,
      reason: "accounting_state_exists",
    });
  }
  const id = newId("pfacct");
  const now = nowIso(ctx);
  const rationalColumns = (prefix: string, value: Rational) => {
    const db = toDbRational(value);
    return { [`${prefix}_num`]: db.num, [`${prefix}_denom`]: db.denom };
  };
  await insertRow(ctx.tx, "pf_contract_accounting_state", {
    id,
    company_id: ctx.companyId,
    book_id: ctx.bookId,
    contract_id: contractId,
    ...rationalColumns("receivable", initial.receivable),
    ...rationalColumns("unearned_interest", initial.unearnedInterest),
    ...rationalColumns("late_fees", initial.lateFees ?? ZERO),
    ...rationalColumns("upfront_receivable", initial.upfrontReceivable),
    ...rationalColumns("upfront_collected", initial.upfrontCollected ?? ZERO),
    ...rationalColumns("carrier_payable", initial.carrierPayable),
    ...rationalColumns("credit_payable", initial.creditPayable),
    version: 1,
    created_at: now,
    updated_at: now,
  });
  return loadPfAccountingState(ctx, contractId);
}

export async function updatePfAccountingState(
  ctx: PfExecutionContext,
  contractId: string,
  patch: Partial<{
    readonly receivable: Rational;
    readonly unearnedInterest: Rational;
    readonly lateFees: Rational;
    readonly upfrontReceivable: Rational;
    readonly upfrontCollected: Rational;
    readonly carrierPayable: Rational;
    readonly creditPayable: Rational;
  }>,
): Promise<PfContractAccountingState> {
  const current = await loadPfAccountingState(ctx, contractId);
  const next = {
    receivable: patch.receivable ?? current.receivable,
    unearnedInterest: patch.unearnedInterest ?? current.unearnedInterest,
    lateFees: patch.lateFees ?? current.lateFees,
    upfrontReceivable: patch.upfrontReceivable ?? current.upfrontReceivable,
    upfrontCollected: patch.upfrontCollected ?? current.upfrontCollected,
    carrierPayable: patch.carrierPayable ?? current.carrierPayable,
    creditPayable: patch.creditPayable ?? current.creditPayable,
  };
  const fields: Record<string, unknown> = { updated_at: nowIso(ctx) };
  for (const [key, prefix] of [
    [next.receivable, "receivable"],
    [next.unearnedInterest, "unearned_interest"],
    [next.lateFees, "late_fees"],
    [next.upfrontReceivable, "upfront_receivable"],
    [next.upfrontCollected, "upfront_collected"],
    [next.carrierPayable, "carrier_payable"],
    [next.creditPayable, "credit_payable"],
  ] as const) {
    const db = toDbRational(key);
    fields[`${prefix}_num`] = db.num;
    fields[`${prefix}_denom`] = db.denom;
  }
  await updateOptimistic(
    ctx.tx,
    "pf_contract_accounting_state",
    ctx.companyId,
    current.id,
    current.version,
    fields,
  );
  return loadPfAccountingState(ctx, contractId);
}

function placeholderForExecutor(executor: unknown, index: number): string {
  const bindingName =
    executor && typeof executor === "object" && typeof (executor as any).bindingName === "string"
      ? String((executor as any).bindingName)
      : "";
  return bindingName === "pg" ? `$${index}` : "?";
}

export async function computePfControlAccountExpectations(
  tx: PfStoreTransaction | { query(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]> },
  companyId: string,
  bookId?: string,
): Promise<PfControlAccountExpectations> {
  const p = (index: number) => placeholderForExecutor(tx, index);
  const params: unknown[] = [companyId];
  let sql = `SELECT * FROM pf_contract_accounting_state WHERE company_id = ${p(1)}`;
  if (bookId) {
    params.push(bookId);
    sql += ` AND book_id = ${p(2)}`;
  }
  const rows = await tx.query(sql, params);
  let receivable = ZERO;
  let unearnedInterest = ZERO;
  let lateFees = ZERO;
  let upfrontReceivable = ZERO;
  let carrierPayable = ZERO;
  let creditPayable = ZERO;
  for (const row of rows) {
    receivable = add(receivable, readRational(row, "receivable"));
    unearnedInterest = add(unearnedInterest, readRational(row, "unearned_interest"));
    lateFees = add(lateFees, readRational(row, "late_fees"));
    upfrontReceivable = add(upfrontReceivable, readRational(row, "upfront_receivable"));
    carrierPayable = add(carrierPayable, readRational(row, "carrier_payable"));
    creditPayable = add(creditPayable, readRational(row, "credit_payable"));
  }
  return Object.freeze({
    "1200": receivable,
    "1210": neg(unearnedInterest),
    "1220": lateFees,
    "1230": upfrontReceivable,
    "2100": neg(carrierPayable),
    "2200": neg(creditPayable),
  });
}

export function pfControlAccountsForReconcile(
  expectations: PfControlAccountExpectations,
): readonly { readonly accountCode: string; readonly expected: string }[] {
  return PF_ACCOUNTING_CONTROL_CODES.map((code) => ({
    accountCode: code,
    expected: formatPfRational(expectations[code]),
  }));
}

async function allocatePfJournalSequence(
  ctx: PfExecutionContext,
  contractId: string,
): Promise<number> {
  const now = nowIso(ctx);
  await ctx.tx.execute(
    "INSERT INTO pf_contract_outbox_counters (id, company_id, book_id, contract_id, last_seq, updated_at) VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT (company_id, book_id, contract_id) DO NOTHING",
    [newId("pfctr"), ctx.companyId, ctx.bookId, contractId, now],
  );
  const updated = await ctx.tx.execute(
    "UPDATE pf_contract_outbox_counters SET last_seq = last_seq + 1, updated_at = ? WHERE company_id = ? AND book_id = ? AND contract_id = ?",
    [now, ctx.companyId, ctx.bookId, contractId],
  );
  if (updated.rowCount !== 1) {
    throw new PfError("E_PF_INTERNAL", "Failed to allocate per-contract journal sequence", {
      contractId,
      reason: "sequence_allocation_failed",
    });
  }
  const rows = await ctx.tx.query(
    "SELECT last_seq FROM pf_contract_outbox_counters WHERE company_id = ? AND book_id = ? AND contract_id = ?",
    [ctx.companyId, ctx.bookId, contractId],
  );
  const seq = num(rows[0]?.last_seq);
  if (!Number.isInteger(seq) || seq < 1) {
    throw new PfError("E_PF_INTERNAL", "Per-contract journal sequence is invalid", {
      contractId,
      reason: "sequence_invalid",
    });
  }
  return seq;
}

export async function allocatePfJournalSequenceForTest(
  ctx: PfExecutionContext,
  contractId: string,
): Promise<number> {
  return allocatePfJournalSequence(ctx, contractId);
}

export async function dispatchPfJournal(
  ctx: PfExecutionContext,
  journal: PfJournalInput,
  contractId: string,
): Promise<any | null> {
  const ports = ctx.accountingPorts;
  if (!ports) return null;
  const ledgerPost = ports.ledgerPost;
  const outbox = ports.enqueueOutboxJournal;
  if (!ledgerPost && !outbox) return null;
  const rawTx = rawHostTransaction(ctx.tx);
  const hostCtx = {
    tx: rawTx,
    companyId: ctx.companyId,
    bookId: ctx.bookId,
    actorId: ctx.actorId,
    ...(ctx.idempotencyKey !== undefined ? { idempotencyKey: ctx.idempotencyKey } : {}),
    operationId: ctx.operationId,
    now: ctx.now,
  };
  let receipt: any;
  if (ledgerPost && typeof ledgerPost.postJournalInTransaction === "function") {
    receipt = await ledgerPost.postJournalInTransaction(
      hostCtx,
      journal as unknown as Record<string, unknown>,
    );
  } else if (outbox) {
    const fn =
      typeof outbox === "function"
        ? outbox
        : typeof (outbox as any).enqueue === "function"
          ? (outbox as any).enqueue.bind(outbox)
          : null;
    if (!fn) {
      throw new PfError("E_PF_INTERNAL", "enqueueOutboxJournal port is not callable", {
        reason: "invalid_outbox_port",
      });
    }
    receipt = await fn(hostCtx, journal as unknown as Record<string, unknown>);
  } else {
    return null;
  }

  // Link the journal to its deterministic per-contract sequence inside the
  // same transaction. Replays reuse the existing link without allocating a
  // second sequence or link row.
  const existingBySource = await ctx.tx.query(
    "SELECT * FROM pf_accounting_journal_links WHERE company_id = ? AND book_id = ? AND vertical_id = ? AND source_event_id = ?",
    [ctx.companyId, ctx.bookId, PF_VERTICAL_ACCOUNTING_ID, journal.sourceEventId],
  );
  if (existingBySource.length > 0) {
    return receipt;
  }
  const existingByKey = await ctx.tx.query(
    "SELECT * FROM pf_accounting_journal_links WHERE company_id = ? AND book_id = ? AND idempotency_key = ?",
    [ctx.companyId, ctx.bookId, journal.idempotencyKey],
  );
  if (existingByKey.length > 0) {
    throw new PfError("E_PF_CONFLICT", "Journal idempotency key is already linked to a different event", {
      idempotencyKey: journal.idempotencyKey,
      reason: "journal_link_conflict",
    });
  }
  const contractSeq = await allocatePfJournalSequence(ctx, contractId);
  const payloadSha256 =
    typeof receipt?.payloadSha256 === "string" && receipt.payloadSha256.length > 0
      ? receipt.payloadSha256
      : computePfJournalPayloadSha256(journal);
  const transactionId =
    typeof receipt?.transactionId === "string" && receipt.transactionId.length > 0
      ? receipt.transactionId
      : null;
  await insertRow(ctx.tx, "pf_accounting_journal_links", {
    id: newId("pflink"),
    company_id: ctx.companyId,
    book_id: ctx.bookId,
    vertical_id: PF_VERTICAL_ACCOUNTING_ID,
    source_event_id: journal.sourceEventId,
    idempotency_key: journal.idempotencyKey,
    payload_sha256: payloadSha256,
    contract_id: contractId,
    contract_seq: contractSeq,
    transaction_id: transactionId,
    created_at: nowIso(ctx),
  });
  return receipt;
}

export async function recordEventJournalLinkTransactionId(
  ctx: PfExecutionContext,
  sourceEventId: string,
  transactionId: string | null,
): Promise<void> {
  if (!transactionId) return;
  await ctx.tx.execute(
    "UPDATE pf_accounting_journal_links SET transaction_id = ? WHERE company_id = ? AND book_id = ? AND vertical_id = ? AND source_event_id = ?",
    [transactionId, ctx.companyId, ctx.bookId, PF_VERTICAL_ACCOUNTING_ID, sourceEventId],
  );
  await ctx.tx.execute(
    "UPDATE pf_servicing_events SET gl_tx_id = ? WHERE company_id = ? AND id = ?",
    [transactionId, ctx.companyId, sourceEventId],
  );
}
