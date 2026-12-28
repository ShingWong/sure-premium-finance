// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — reconciled payment allocation, reversals, payoffs, late fees and carrier disbursements.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  add,
  assertNonNegativeMoney,
  assertPositiveMoney,
  calculateDelinquencyFee,
  calculateStatutoryRefund,
  cmp,
  diffCalendarDays,
  eq,
  max,
  min,
  neg,
  rational,
  serializeCanonicalJson,
  sub,
  type InstallmentRow,
  type JurisdictionRuleSet,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import type { PfExecutionContext } from "./tx-context.js";
import { assertPfExecutionContext } from "./tx-context.js";
import {
  buildBorrowerRefundJournal,
  buildCancellationJournal,
  buildDisbursementPaidJournal,
  buildFundingJournal,
  buildLateFeeJournal,
  buildPaymentJournal,
  buildPaymentReversalJournal,
  buildUpfrontCollectionJournal,
  computeFundingChargeSummary,
  createPfAccountingState,
  dispatchPfJournal,
  loadPfAccountingState,
  recordEventJournalLinkTransactionId,
  updatePfAccountingState,
  type PfContractAccountingState,
} from "./accounting-bridge.js";
import {
  mapContractRow,
  mapInstallmentRow,
  loadContractRow,
  nowIso,
  vaultFor,
} from "./store-core.js";
import {
  argError,
  asRational,
  assertAuthorized,
  assertSoD,
  conflict,
  extractRuleSet,
  insertRow,
  invalidState,
  isoDatePart,
  newId,
  notFound,
  num,
  nullableStr,
  parseJsonColumn,
  rationalParams,
  readRational,
  requireInteger,
  requireIsoDate,
  requireNonEmptyString,
  requireOptionalString,
  reviveRationals,
  scopeDenied,
  sha256Json,
  str,
  updateOptimistic,
  type DbRow,
} from "./util.js";
import type { PfStoreTransaction } from "./driver.js";

const ZERO = rational(0n);
const ONE = rational(1n);

export function mapEventRow(row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    contractId: str(row.contract_id),
    eventType: str(row.event_type),
    sourceEventId: str(row.source_event_id),
    idempotencyKey: str(row.idempotency_key),
    effectiveDate: str(row.effective_date),
    amount: readRational(row, "amount"),
    payload: reviveRationals(parseJsonColumn(row.payload_json)),
    glTxId: row.gl_tx_id === null || row.gl_tx_id === undefined ? null : str(row.gl_tx_id),
    createdBy: row.created_by === null || row.created_by === undefined ? null : str(row.created_by),
    createdAt: str(row.created_at),
  };
}

export function mapDisbursementRow(row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    contractId: str(row.contract_id),
    carrierId: str(row.carrier_id),
    disbursementMethod: str(row.disbursement_method),
    amount: readRational(row, "amount"),
    scheduledDate: str(row.scheduled_date),
    paidAt: row.paid_at === null || row.paid_at === undefined ? null : str(row.paid_at),
    referenceNumber: row.reference_number === null || row.reference_number === undefined ? null : str(row.reference_number),
    status: str(row.status),
    idempotencyKey: row.idempotency_key === null || row.idempotency_key === undefined ? null : str(row.idempotency_key),
    createdBy: row.created_by === null || row.created_by === undefined ? null : str(row.created_by),
    approvedBy: row.approved_by === null || row.approved_by === undefined ? null : str(row.approved_by),
    version: num(row.version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

async function loadCompanyBorrowerType(ctx: PfExecutionContext, borrowerId: string): Promise<string> {
  const rows = await ctx.tx.query(
    "SELECT borrower_type FROM pf_borrowers WHERE id = ? AND company_id = ?",
    [borrowerId, ctx.companyId],
  );
  return str(rows[0]?.borrower_type, "personal");
}

async function loadEventRow(ctx: PfExecutionContext, eventId: string): Promise<DbRow> {
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_servicing_events WHERE id = ? AND company_id = ?",
    [eventId, ctx.companyId],
  );
  const row = rows[0];
  if (!row) notFound("Servicing event not found", { eventId });
  return row;
}

async function findEventByIdempotencyKey(
  ctx: PfExecutionContext,
  idempotencyKey: string,
): Promise<DbRow | null> {
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_servicing_events WHERE company_id = ? AND idempotency_key = ?",
    [ctx.companyId, idempotencyKey],
  );
  return rows[0] ?? null;
}

async function insertEvent(
  ctx: PfExecutionContext,
  input: {
    readonly contractId: string;
    readonly eventType: string;
    readonly sourceEventId: string;
    readonly idempotencyKey: string;
    readonly effectiveDate: string;
    readonly amount: Rational;
    readonly payload: Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  const existingSource = await ctx.tx.query(
    "SELECT id FROM pf_servicing_events WHERE company_id = ? AND source_event_id = ?",
    [ctx.companyId, input.sourceEventId],
  );
  if (existingSource.length > 0) {
    conflict("Duplicate source event id", { reason: "duplicate_source_event_id", sourceEventId: input.sourceEventId });
  }
  const id = newId("evt");
  await insertRow(ctx.tx, "pf_servicing_events", {
    id,
    company_id: ctx.companyId,
    contract_id: input.contractId,
    event_type: input.eventType,
    source_event_id: input.sourceEventId,
    idempotency_key: input.idempotencyKey,
    effective_date: input.effectiveDate,
    ...rationalParams("amount", input.amount),
    payload_json: serializeCanonicalJson(input.payload),
    gl_tx_id: null,
    created_by: ctx.actorId,
    created_at: nowIso(ctx),
  });
  return mapEventRow(await loadEventRow(ctx, id));
}

async function loadEvents(ctx: PfExecutionContext, contractId: string): Promise<DbRow[]> {
  return ctx.tx.query(
    "SELECT * FROM pf_servicing_events WHERE company_id = ? AND contract_id = ? ORDER BY created_at, id",
    [ctx.companyId, contractId],
  );
}

function reversedPaymentEventIds(events: readonly DbRow[]): Set<string> {
  const reversed = new Set<string>();
  for (const event of events) {
    if (str(event.event_type) !== "payment.reversed") continue;
    const payload = reviveRationals(parseJsonColumn(event.payload_json)) as Record<string, unknown>;
    const original = payload?.originalEventId;
    if (typeof original === "string" && original.length > 0) reversed.add(original);
  }
  return reversed;
}

function paidLateFeeMap(events: readonly DbRow[], excluded?: string): Map<number, Rational> {
  const reversed = reversedPaymentEventIds(events);
  const result = new Map<number, Rational>();
  for (const event of events) {
    if (str(event.event_type) !== "payment.received") continue;
    const eventId = str(event.id);
    if (reversed.has(eventId) || (excluded && excluded === eventId)) continue;
    const payload = reviveRationals(parseJsonColumn(event.payload_json)) as Record<string, any>;
    const allocations = Array.isArray(payload?.allocations) ? payload.allocations : [];
    for (const entry of allocations) {
      const no = num(entry.installmentNo);
      const amount = entry.lateFeePaid as Rational | undefined;
      if (!amount) continue;
      result.set(no, add(result.get(no) ?? ZERO, amount));
    }
  }
  return result;
}

async function loadInstallmentRows(ctx: PfExecutionContext, contractId: string): Promise<DbRow[]> {
  return ctx.tx.query(
    "SELECT * FROM pf_installments WHERE company_id = ? AND contract_id = ? ORDER BY installment_no",
    [ctx.companyId, contractId],
  );
}

function buildStage1Schedule(contractRow: DbRow, installmentRows: readonly DbRow[]): InstallmentRow[] {
  const effectiveDate = str(contractRow.effective_date);
  const rows: InstallmentRow[] = [];
  let previousDue = effectiveDate;
  for (const row of installmentRows) {
    const dueDate = str(row.due_date);
    rows.push({
      installmentNo: num(row.installment_no),
      periodStart: previousDue,
      dueDate,
      scheduledPrincipal: readRational(row, "scheduled_principal"),
      scheduledInterest: readRational(row, "scheduled_interest"),
      scheduledTotal: readRational(row, "scheduled_total"),
      remainingPrincipal: sub(
        readRational(row, "scheduled_principal"),
        readRational(row, "paid_principal"),
      ),
    });
    previousDue = dueDate;
  }
  return rows;
}

async function computeUnappliedCashCredits(
  ctx: PfExecutionContext,
  events: readonly DbRow[],
): Promise<Rational> {
  const reversed = reversedPaymentEventIds(events);
  let total = ZERO;
  for (const event of events) {
    if (str(event.event_type) !== "payment.received") continue;
    if (reversed.has(str(event.id))) continue;
    const payload = reviveRationals(parseJsonColumn(event.payload_json)) as Record<string, any>;
    const unapplied = payload?.unappliedCash as Rational | undefined;
    if (unapplied) total = add(total, unapplied);
  }
  return total;
}

async function computeUnpaidLateFees(
  installmentRows: readonly DbRow[],
  paidMap: Map<number, Rational>,
): Promise<Rational> {
  let total = ZERO;
  for (const row of installmentRows) {
    const no = num(row.installment_no);
    const assessed = readRational(row, "late_fee");
    const paid = paidMap.get(no) ?? ZERO;
    const unpaid = max(ZERO, sub(assessed, paid));
    total = add(total, unpaid);
  }
  return total;
}

async function computePayoffForContract(
  ctx: PfExecutionContext,
  contractRow: DbRow,
  input: { readonly payoffDate: string; readonly cancellationFee?: Rational; readonly refundMethodOverride?: string },
): Promise<Record<string, unknown>> {
  const contractId = str(contractRow.id);
  const payoffDate = requireIsoDate(input.payoffDate, "payoffDate");
  const effectiveDate = str(contractRow.effective_date);
  if (payoffDate < effectiveDate) {
    argError("payoffDate must not precede effectiveDate", {
      field: "payoffDate",
      reason: "payoff_before_effective_date",
    });
  }
  const ruleSet: JurisdictionRuleSet = extractRuleSet(contractRow.rule_params_snapshot_json);
  const cancellationFee = input.cancellationFee ?? ZERO;
  assertNonNegativeMoney(cancellationFee, "cancellationFee");
  if (cmp(cancellationFee, ruleSet.cancellationFeeCap) > 0) {
    throw new PfError("E_PF_STATUTORY_CAP_EXCEEDED", "Cancellation fee exceeds statutory cap", {
      field: "cancellationFee",
      reason: "cancellation_fee_cap_exceeded",
    });
  }
  const installments = await loadInstallmentRows(ctx, contractId);
  let unpaidPrincipal = ZERO;
  let unpaidScheduledInterest = ZERO;
  let totalScheduledInterest = ZERO;
  for (const row of installments) {
    totalScheduledInterest = add(totalScheduledInterest, readRational(row, "scheduled_interest"));
    if (str(row.status) === "cancelled") continue;
    const principalDue = sub(
      readRational(row, "scheduled_principal"),
      readRational(row, "paid_principal"),
    );
    const interestDue = sub(
      readRational(row, "scheduled_interest"),
      readRational(row, "paid_interest"),
    );
    unpaidPrincipal = add(unpaidPrincipal, max(ZERO, principalDue));
    unpaidScheduledInterest = add(unpaidScheduledInterest, max(ZERO, interestDue));
  }
  const events = await loadEvents(ctx, contractId);
  const paidMap = paidLateFeeMap(events);
  const unpaidLateFees = await computeUnpaidLateFees(installments, paidMap);
  const unappliedCashCredits = await computeUnappliedCashCredits(ctx, events);
  const schedule = buildStage1Schedule(contractRow, installments);
  let unearnedInterestRefund = ZERO;
  if (schedule.length > 0 && cmp(unpaidScheduledInterest, ZERO) > 0) {
    const refund = calculateStatutoryRefund(ruleSet, {
      schedule,
      effectiveDate,
      payoffDate,
      refundableFinanceCharge: totalScheduledInterest,
      ...(input.refundMethodOverride !== undefined
        ? { refundMethodOverride: input.refundMethodOverride as never }
        : {}),
    });
    unearnedInterestRefund = min(refund.netRefund, unpaidScheduledInterest);
  }
  let rawBalance = add(unpaidPrincipal, unpaidScheduledInterest);
  rawBalance = sub(rawBalance, unearnedInterestRefund);
  rawBalance = add(rawBalance, unpaidLateFees);
  rawBalance = add(rawBalance, cancellationFee);
  rawBalance = sub(rawBalance, unappliedCashCredits);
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
    surplusDeMinimisApplied = cmp(rawSurplus, ruleSet.refundRule.surplusRefundDeMinimis) < 0;
    surplusDueBorrower = surplusDeMinimisApplied ? ZERO : rawSurplus;
  }
  return {
    unpaidPrincipal,
    unpaidScheduledInterest,
    unearnedInterestRefund,
    unpaidLateFees,
    cancellationFee,
    unappliedCashCredits,
    netPayoffAmount,
    rawSurplus,
    surplusDueBorrower,
    surplusDeMinimisApplied,
  };
}

export async function calculateServicingPayoff(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:contract:read");
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const payoffDate = requireIsoDate(input.payoffDate ?? input.payoff_date, "payoffDate");
  const cancellationFee = input.cancellationFee ?? input.cancellation_fee;
  const contractRow = await loadContractRow(ctx, contractId);
  return computePayoffForContract(ctx, contractRow, {
    payoffDate,
    ...(cancellationFee !== undefined && cancellationFee !== null
      ? { cancellationFee: asRational(cancellationFee, "cancellationFee") }
      : {}),
    ...(input.refundMethodOverride ? { refundMethodOverride: String(input.refundMethodOverride) } : {}),
  });
}

export async function fundContract(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:contract:fund", { mfa: true });
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const expectedVersion = requireInteger(input.expectedVersion ?? input.expected_version, "expectedVersion", 1);
  const idempotencyKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  if (!idempotencyKey) {
    argError("Explicit idempotencyKey is required", { field: "idempotencyKey", reason: "missing_idempotency_key" });
  }
  const fundedAt = input.fundedAt ?? input.funded_at ?? nowIso(ctx);
  const disbursementMethod = String(input.disbursementMethod ?? input.disbursement_method ?? "ach");
  if (!["ach", "check", "wire"].includes(disbursementMethod)) {
    argError("Invalid disbursement method", { field: "disbursementMethod", reason: "invalid_disbursement_method" });
  }
  const scheduledDisbursementDate = requireIsoDate(
    input.scheduledDisbursementDate ?? input.scheduled_disbursement_date ?? isoDatePart(String(fundedAt)),
    "scheduledDisbursementDate",
  );
  const requestSha = sha256Json({
    contractId,
    expectedVersion,
    fundedAt,
    disbursementMethod,
    scheduledDisbursementDate,
  });
  const existingEvent = await findEventByIdempotencyKey(ctx, String(idempotencyKey));
  if (existingEvent) {
    const payload = reviveRationals(parseJsonColumn(existingEvent.payload_json)) as Record<string, unknown>;
    if (payload?.requestSha256 !== requestSha) {
      conflict("Idempotency key reused with a different payload", {
        reason: "idempotency_payload_mismatch",
        idempotencyKey,
      });
    }
    const contract = mapContractRow(await loadContractRow(ctx, contractId));
    const disbursementIds = Array.isArray(payload.disbursementIds) ? payload.disbursementIds.map(String) : [];
    const disbRows = await ctx.tx.query(
      "SELECT * FROM pf_carrier_disbursements WHERE company_id = ? AND contract_id = ? ORDER BY id",
      [ctx.companyId, contractId],
    );
    const disbursements = disbRows
      .filter((row) => disbursementIds.length === 0 || disbursementIds.includes(str(row.id)))
      .map(mapDisbursementRow);
    return {
      ...contract,
      contract,
      disbursements,
      event: mapEventRow(existingEvent),
      eventId: str(existingEvent.id),
      replayed: true,
    };
  }
  const contractRow = await loadContractRow(ctx, contractId);
  if (num(contractRow.version, 1) !== expectedVersion) {
    conflict("Contract version conflict", { contractId, reason: "version_conflict" });
  }
  if (str(contractRow.status) !== "pending_funding") {
    invalidState("Contract must be pending_funding before funding", {
      contractId,
      reason: "invalid_contract_status",
    });
  }
  assertSoD(ctx, nullableStr(contractRow.created_by), "premium-finance:contract:fund");
  // Fail closed on any unsupported charge component, negative amount, or
  // unsupported funding mode BEFORE any funding mutation commits.
  const fundingSummary = computeFundingChargeSummary(contractRow);
  const now = nowIso(ctx);
  await updateOptimistic(ctx.tx, "pf_contracts", ctx.companyId, contractId, expectedVersion, {
    status: "active",
    funded_at: String(fundedAt),
    updated_at: now,
  });
  const carrierNet = new Map<string, Rational>();
  const policyRows = await ctx.tx.query(
    "SELECT * FROM pf_policies WHERE company_id = ? AND contract_id = ? ORDER BY id",
    [ctx.companyId, contractId],
  );
  for (const policy of policyRows) {
    const carrierId = str(policy.carrier_id);
    const net = sub(readRational(policy, "gross_premium"), readRational(policy, "down_payment"));
    carrierNet.set(carrierId, add(carrierNet.get(carrierId) ?? ZERO, net));
  }
  // Extra principal_disbursement components (financed or upfront) are part of
  // carrierPayableCredit and must be represented by disbursable rows so paying
  // all generated disbursements resolves account 2100 to zero.
  const extraPrincipal = add(fundingSummary.financedPrincipal, fundingSummary.upfrontPrincipal);
  if (cmp(extraPrincipal, ZERO) > 0) {
    const firstCarrier = carrierNet.keys().next().value;
    if (!firstCarrier) {
      invalidState("Funding requires a policy carrier for principal disbursements", {
        contractId,
        reason: "missing_policy_carrier",
      });
    }
    carrierNet.set(firstCarrier, add(carrierNet.get(firstCarrier) ?? ZERO, extraPrincipal));
  }
  const disbursementIds: string[] = [];
  for (const [carrierId, amount] of carrierNet.entries()) {
    const disbursementId = newId("dsb");
    disbursementIds.push(disbursementId);
    await insertRow(ctx.tx, "pf_carrier_disbursements", {
      id: disbursementId,
      company_id: ctx.companyId,
      contract_id: contractId,
      carrier_id: carrierId,
      disbursement_method: disbursementMethod,
      ...rationalParams("amount", amount),
      scheduled_date: scheduledDisbursementDate,
      paid_at: null,
      reference_number: null,
      status: "pending",
      idempotency_key: null,
      created_by: ctx.actorId,
      approved_by: null,
      version: 1,
      created_at: now,
      updated_at: now,
    });
  }
  const event = await insertEvent(ctx, {
    contractId,
    eventType: "contract.funded",
    sourceEventId: input.sourceEventId ?? `contract:${contractId}:funded`,
    idempotencyKey: String(idempotencyKey),
    effectiveDate: isoDatePart(String(fundedAt)),
    amount: readRational(contractRow, "principal_balance"),
    payload: {
      contractId,
      requestSha256: requestSha,
      fundedAt: String(fundedAt),
      disbursementMethod,
      scheduledDisbursementDate,
      disbursementIds,
    },
  });
  await createPfAccountingState(ctx, contractId, {
    receivable: fundingSummary.totalOfPayments,
    unearnedInterest: fundingSummary.interestCharge,
    lateFees: ZERO,
    upfrontReceivable: fundingSummary.totalUpfront,
    upfrontCollected: ZERO,
    carrierPayable: fundingSummary.carrierPayableCredit,
    creditPayable: ZERO,
  });
  const fundingJournal = buildFundingJournal(ctx, {
    contractRow,
    contractNumber: str(contractRow.contract_number, contractId),
    eventId: str(event.id),
    entryDate: str(event.effectiveDate),
  });
  const fundingReceipt = await dispatchPfJournal(ctx, fundingJournal, contractId);
  await recordEventJournalLinkTransactionId(
    ctx,
    str(event.id),
    typeof fundingReceipt?.transactionId === "string" ? fundingReceipt.transactionId : null,
  );
  const contract = mapContractRow(await loadContractRow(ctx, contractId));
  const disbRows = await ctx.tx.query(
    "SELECT * FROM pf_carrier_disbursements WHERE company_id = ? AND contract_id = ? ORDER BY id",
    [ctx.companyId, contractId],
  );
  const disbursements = disbRows
    .filter((row) => disbursementIds.includes(str(row.id)))
    .map(mapDisbursementRow);
  return {
    ...contract,
    contract,
    disbursements,
    event: mapEventRow(await loadEventRow(ctx, str(event.id))),
    eventId: str(event.id),
    journal: fundingJournal,
    ...(fundingReceipt !== null ? { journalReceipt: fundingReceipt } : {}),
    replayed: false,
  };
}

export async function assessLateFee(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:servicing:write");
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const installmentNo = requireInteger(input.installmentNo ?? input.installment_no, "installmentNo", 1);
  const asOfDate = requireIsoDate(input.asOfDate ?? input.as_of_date, "asOfDate");
  const rawKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  const idempotencyKey = rawKey ? String(rawKey) : newId("idem");
  const requestSha = sha256Json({ contractId, installmentNo, asOfDate });
  if (rawKey) {
    const existingEvent = await findEventByIdempotencyKey(ctx, idempotencyKey);
    if (existingEvent) {
      const payload = reviveRationals(parseJsonColumn(existingEvent.payload_json)) as Record<string, unknown>;
      if (payload?.requestSha256 !== requestSha) {
        conflict("Idempotency key reused with a different payload", { reason: "idempotency_payload_mismatch" });
      }
      const contractRow = await loadContractRow(ctx, contractId);
      const installmentRow = (
        await ctx.tx.query(
          "SELECT * FROM pf_installments WHERE company_id = ? AND contract_id = ? AND installment_no = ?",
          [ctx.companyId, contractId, installmentNo],
        )
      )[0];
      return {
        contract: mapContractRow(contractRow),
        installment: installmentRow ? mapInstallmentRow(installmentRow) : null,
        event: mapEventRow(existingEvent),
        feeAmount: payload.feeAmount,
        replayed: true,
      };
    }
  }
  const contractRow = await loadContractRow(ctx, contractId);
  if (!["active", "delinquent", "notice_of_intent"].includes(str(contractRow.status))) {
    invalidState("Contract status does not permit late-fee assessment", {
      contractId,
      reason: "invalid_contract_status",
    });
  }
  const installmentRow = (
    await ctx.tx.query(
      "SELECT * FROM pf_installments WHERE company_id = ? AND contract_id = ? AND installment_no = ?",
      [ctx.companyId, contractId, installmentNo],
    )
  )[0];
  if (!installmentRow) notFound("Installment not found", { contractId, installmentNo });
  if (!["scheduled", "partial", "late"].includes(str(installmentRow.status))) {
    invalidState("Installment status does not permit late-fee assessment", {
      contractId,
      installmentNo,
      reason: "invalid_installment_status",
    });
  }
  const dueDate = str(installmentRow.due_date);
  const daysPastDue = diffCalendarDays(dueDate, asOfDate);
  if (daysPastDue <= 0) {
    invalidState("Installment is not past due", { installmentNo, reason: "installment_not_past_due" });
  }
  const ruleSet = extractRuleSet(contractRow.rule_params_snapshot_json);
  const borrowerType = await loadCompanyBorrowerType(ctx, str(contractRow.borrower_id));
  const installmentAmount = readRational(installmentRow, "scheduled_total");
  const feeResult = calculateDelinquencyFee(ruleSet, {
    borrowerType: borrowerType === "commercial" ? "commercial" : "personal",
    installmentAmount,
    daysPastDue,
  });
  const previousStatus = str(installmentRow.status);
  const previousLateFee = readRational(installmentRow, "late_fee");
  const nextLateFee = add(previousLateFee, feeResult.feeAmount);
  const now = nowIso(ctx);
  await updateOptimistic(
    ctx.tx,
    "pf_installments",
    ctx.companyId,
    str(installmentRow.id),
    num(installmentRow.version, 1),
    {
      ...rationalParams("late_fee", nextLateFee),
      status: "late",
      updated_at: now,
    },
  );
  if (str(contractRow.status) === "active") {
    await updateOptimistic(
      ctx.tx,
      "pf_contracts",
      ctx.companyId,
      contractId,
      num(contractRow.version, 1),
      { status: "delinquent", updated_at: now },
    );
  }
  const event = await insertEvent(ctx, {
    contractId,
    eventType: "late_fee.assessed",
    sourceEventId: input.sourceEventId ?? `late:${newId("src")}`,
    idempotencyKey,
    effectiveDate: asOfDate,
    amount: feeResult.feeAmount,
    payload: {
      contractId,
      installmentNo,
      asOfDate,
      daysPastDue,
      feeAmount: feeResult.feeAmount,
      installmentAmount,
      previousStatus,
      newStatus: "late",
      lateFeeTotal: nextLateFee,
      requestSha256: requestSha,
    },
  });
  const accountingState = await loadPfAccountingState(ctx, contractId);
  await updatePfAccountingState(ctx, contractId, {
    lateFees: add(accountingState.lateFees, feeResult.feeAmount),
  });
  const lateFeeJournal = buildLateFeeJournal(ctx, {
    contractNumber: str(contractRow.contract_number, contractId),
    eventId: str(event.id),
    entryDate: asOfDate,
    lateFeeAmount: feeResult.feeAmount,
  });
  const lateFeeReceipt = await dispatchPfJournal(ctx, lateFeeJournal, contractId);
  await recordEventJournalLinkTransactionId(
    ctx,
    str(event.id),
    typeof lateFeeReceipt?.transactionId === "string" ? lateFeeReceipt.transactionId : null,
  );
  const updatedInst = (
    await ctx.tx.query("SELECT * FROM pf_installments WHERE id = ? AND company_id = ?", [
      str(installmentRow.id),
      ctx.companyId,
    ])
  )[0];
  const updatedContract = await loadContractRow(ctx, contractId);
  return {
    contract: mapContractRow(updatedContract),
    installment: updatedInst ? mapInstallmentRow(updatedInst) : null,
    event: mapEventRow(await loadEventRow(ctx, str(event.id))),
    feeAmount: feeResult.feeAmount,
    journal: lateFeeJournal,
    ...(lateFeeReceipt !== null ? { journalReceipt: lateFeeReceipt } : {}),
    replayed: false,
  };
}

export async function cancelContract(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:contract:cancel", { mfa: true });
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const expectedVersion = requireInteger(input.expectedVersion ?? input.expected_version, "expectedVersion", 1);
  const cancellationDate = requireIsoDate(input.cancellationDate ?? input.cancellation_date, "cancellationDate");
  const cancellationFee = input.cancellationFee ?? input.cancellation_fee;
  const fee = cancellationFee === undefined || cancellationFee === null ? ZERO : asRational(cancellationFee, "cancellationFee");
  const rawKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  const idempotencyKey = rawKey ? String(rawKey) : newId("idem");
  const requestSha = sha256Json({ contractId, expectedVersion, cancellationDate, cancellationFee: fee });
  if (rawKey) {
    const existingEvent = await findEventByIdempotencyKey(ctx, idempotencyKey);
    if (existingEvent) {
      const payload = reviveRationals(parseJsonColumn(existingEvent.payload_json)) as Record<string, unknown>;
      if (payload?.requestSha256 !== requestSha) {
        conflict("Idempotency key reused with a different payload", { reason: "idempotency_payload_mismatch" });
      }
      const contract = mapContractRow(await loadContractRow(ctx, contractId));
      return {
        ...contract,
        contract,
        payoff: payload.payoff,
        event: mapEventRow(existingEvent),
        replayed: true,
      };
    }
  }
  const contractRow = await loadContractRow(ctx, contractId);
  if (num(contractRow.version, 1) !== expectedVersion) {
    conflict("Contract version conflict", { contractId, reason: "version_conflict" });
  }
  if (!["notice_of_intent", "delinquent", "active"].includes(str(contractRow.status))) {
    invalidState("Contract status does not permit cancellation", {
      contractId,
      reason: "invalid_contract_status",
    });
  }
  const rawPayoff = await computePayoffForContract(ctx, contractRow, {
    payoffDate: cancellationDate,
    cancellationFee: fee,
    ...(input.refundMethodOverride ? { refundMethodOverride: String(input.refundMethodOverride) } : {}),
  });
  // Authoritative persisted pre-event PF subledger state (Clause G).
  const preState = await loadPfAccountingState(ctx, contractId);
  const ruleSet = extractRuleSet(contractRow.rule_params_snapshot_json);
  const unearnedInterestRefund = min(
    rawPayoff.unearnedInterestRefund as Rational,
    preState.unearnedInterest,
  );
  const baseReceivable = add(sub(preState.receivable, unearnedInterestRefund), fee);
  // Apply existing borrower credit first to the contract receivable, then to
  // any unpaid late-fee receivable; remaining credit becomes refundable.
  const creditAppliedTo1200 = min(preState.creditPayable, baseReceivable);
  const post1200 = sub(baseReceivable, creditAppliedTo1200);
  const after1200Credit = sub(preState.creditPayable, creditAppliedTo1200);
  const creditAppliedTo1220 = min(after1200Credit, preState.lateFees);
  const post1220 = sub(preState.lateFees, creditAppliedTo1220);
  const remainingCredit = sub(after1200Credit, creditAppliedTo1220);
  const surplusDeMinimisApplied =
    cmp(remainingCredit, ZERO) > 0 &&
    cmp(remainingCredit, ruleSet.refundRule.surplusRefundDeMinimis) < 0;
  const post2200 = surplusDeMinimisApplied ? ZERO : remainingCredit;
  const netPayoffAmount = add(post1200, post1220);
  const payoff = {
    ...rawPayoff,
    unpaidPrincipal: max(ZERO, sub(preState.receivable, preState.unearnedInterest)),
    unpaidScheduledInterest: preState.unearnedInterest,
    unearnedInterestRefund,
    unpaidLateFees: preState.lateFees,
    unappliedCashCredits: preState.creditPayable,
    cancellationFee: fee,
    netPayoffAmount,
    rawSurplus: remainingCredit,
    surplusDueBorrower: surplusDeMinimisApplied ? ZERO : remainingCredit,
    surplusDeMinimisApplied,
  };
  const accountingBefore = {
    receivable: preState.receivable,
    unearnedInterest: preState.unearnedInterest,
    lateFees: preState.lateFees,
    creditPayable: preState.creditPayable,
  };
  const accountingAfter = {
    receivable: post1200,
    unearnedInterest: ZERO,
    lateFees: post1220,
    creditPayable: post2200,
  };
  const postState: PfContractAccountingState = {
    id: preState.id,
    version: preState.version + 1,
    receivable: post1200,
    unearnedInterest: ZERO,
    lateFees: post1220,
    upfrontReceivable: preState.upfrontReceivable,
    upfrontCollected: preState.upfrontCollected,
    carrierPayable: preState.carrierPayable,
    creditPayable: post2200,
  };
  const now = nowIso(ctx);
  await updateOptimistic(ctx.tx, "pf_contracts", ctx.companyId, contractId, expectedVersion, {
    status: "cancelled",
    updated_at: now,
  });
  const installmentRows = await loadInstallmentRows(ctx, contractId);
  for (const row of installmentRows) {
    if (["scheduled", "partial", "late"].includes(str(row.status))) {
      await updateOptimistic(
        ctx.tx,
        "pf_installments",
        ctx.companyId,
        str(row.id),
        num(row.version, 1),
        { status: "cancelled", updated_at: now },
      );
    }
  }
  const policyRows = await ctx.tx.query(
    "SELECT * FROM pf_policies WHERE company_id = ? AND contract_id = ? ORDER BY id",
    [ctx.companyId, contractId],
  );
  for (const policy of policyRows) {
    if (str(policy.status) !== "cancelled") {
      await updateOptimistic(
        ctx.tx,
        "pf_policies",
        ctx.companyId,
        str(policy.id),
        num(policy.version, 1),
        { status: "cancelled", updated_at: now },
      );
    }
  }
  const event = await insertEvent(ctx, {
    contractId,
    eventType: "cancellation.refund",
    sourceEventId: input.sourceEventId ?? `cancellation:${contractId}`,
    idempotencyKey,
    effectiveDate: cancellationDate,
    amount: payoff.netPayoffAmount as Rational,
    payload: {
      contractId,
      cancellationDate,
      cancellationFee: fee,
      payoff,
      accountingBefore,
      accountingAfter,
      requestSha256: requestSha,
    },
  });
  await updatePfAccountingState(ctx, contractId, {
    receivable: post1200,
    unearnedInterest: ZERO,
    lateFees: post1220,
    creditPayable: post2200,
  });
  const cancellationJournal = buildCancellationJournal(ctx, {
    contractNumber: str(contractRow.contract_number, contractId),
    eventId: str(event.id),
    entryDate: cancellationDate,
    preState,
    postState,
    unearnedInterestRefund,
    cancellationFee: fee,
  });
  const cancellationReceipt = await dispatchPfJournal(ctx, cancellationJournal, contractId);
  await recordEventJournalLinkTransactionId(
    ctx,
    str(event.id),
    typeof cancellationReceipt?.transactionId === "string" ? cancellationReceipt.transactionId : null,
  );
  const contract = mapContractRow(await loadContractRow(ctx, contractId));
  return {
    ...contract,
    contract,
    payoff,
    event: mapEventRow(await loadEventRow(ctx, str(event.id))),
    journal: cancellationJournal,
    ...(cancellationReceipt !== null ? { journalReceipt: cancellationReceipt } : {}),
    replayed: false,
  };
}

export async function postPayment(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:post");
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const amount = asRational(input.amount, "amount");
  assertPositiveMoney(amount, "amount");
  const effectiveDate = requireIsoDate(input.effectiveDate ?? input.effective_date, "effectiveDate");
  const targetInstallmentNo =
    input.targetInstallmentNo !== undefined && input.targetInstallmentNo !== null
      ? requireInteger(input.targetInstallmentNo, "targetInstallmentNo", 1)
      : null;
  const paymentMethod = requireNonEmptyString(input.paymentMethod ?? input.payment_method ?? "ach", "paymentMethod", 64);
  const reference = requireOptionalString(input.reference, "reference", 200);
  const idempotencyKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  if (!idempotencyKey) {
    argError("Explicit idempotencyKey is required", { field: "idempotencyKey", reason: "missing_idempotency_key" });
  }
  const requestSha = sha256Json({
    contractId,
    amount,
    effectiveDate,
    targetInstallmentNo,
    paymentMethod,
    reference,
  });
  const existingEvent = await findEventByIdempotencyKey(ctx, String(idempotencyKey));
  if (existingEvent) {
    const payload = reviveRationals(parseJsonColumn(existingEvent.payload_json)) as Record<string, unknown>;
    if (payload?.requestSha256 !== requestSha) {
      conflict("Idempotency key reused with a different payload", {
        reason: "idempotency_payload_mismatch",
        idempotencyKey,
      });
    }
    return {
      eventId: str(existingEvent.id),
      eventType: "payment.received",
      contractId,
      amount: readRational(existingEvent, "amount"),
      allocations: payload.allocations,
      unappliedCash: payload.unappliedCash,
      event: mapEventRow(existingEvent),
      replayed: true,
    };
  }
  const contractRow = await loadContractRow(ctx, contractId);
  const contractStatus = str(contractRow.status);
  if (!["active", "delinquent", "notice_of_intent"].includes(contractStatus)) {
    invalidState("Contract status does not accept payments", {
      contractId,
      reason: "invalid_contract_status",
    });
  }
  const installmentRows = await loadInstallmentRows(ctx, contractId);
  const events = await loadEvents(ctx, contractId);
  const paidMap = paidLateFeeMap(events);
  const reversed = reversedPaymentEventIds(events);
  let candidates: DbRow[];
  if (targetInstallmentNo !== null) {
    const target = installmentRows.find((row) => num(row.installment_no) === targetInstallmentNo);
    if (!target) notFound("Installment not found", { contractId, targetInstallmentNo });
    if (!["scheduled", "partial", "late"].includes(str(target.status))) {
      invalidState("Target installment is not open", {
        contractId,
        installmentNo: targetInstallmentNo,
        reason: "invalid_installment_status",
      });
    }
    const others = installmentRows
      .filter((row) => num(row.installment_no) !== targetInstallmentNo)
      .filter((row) => ["scheduled", "partial", "late"].includes(str(row.status)))
      .sort((a, b) => num(a.installment_no) - num(b.installment_no));
    candidates = [target, ...others];
  } else {
    candidates = installmentRows
      .filter((row) => ["scheduled", "partial", "late"].includes(str(row.status)))
      .sort((a, b) => num(a.installment_no) - num(b.installment_no));
  }
  let remaining = amount;
  const allocations: Record<string, any>[] = [];
  let totalPrincipalAllocated = ZERO;
  let totalInterestAllocated = ZERO;
  let totalLateFeeAllocated = ZERO;
  const now = nowIso(ctx);
  for (const row of candidates) {
    if (cmp(remaining, ZERO) <= 0) break;
    const installmentNo = num(row.installment_no);
    const previousStatus = str(row.status);
    const previousPaidAt = row.paid_at === null || row.paid_at === undefined ? null : str(row.paid_at);
    const scheduledInterest = readRational(row, "scheduled_interest");
    const scheduledPrincipal = readRational(row, "scheduled_principal");
    const paidInterest = readRational(row, "paid_interest");
    const paidPrincipal = readRational(row, "paid_principal");
    const lateFeeAssessed = readRational(row, "late_fee");
    const paidLateBefore = paidMap.get(installmentNo) ?? ZERO;
    const unpaidLate = max(ZERO, sub(lateFeeAssessed, paidLateBefore));
    const latePaid = min(remaining, unpaidLate);
    remaining = sub(remaining, latePaid);
    const paidLateAfter = add(paidLateBefore, latePaid);
    const unpaidInterest = max(ZERO, sub(scheduledInterest, paidInterest));
    const interestPaid = min(remaining, unpaidInterest);
    remaining = sub(remaining, interestPaid);
    const nextPaidInterest = add(paidInterest, interestPaid);
    const unpaidPrincipal = max(ZERO, sub(scheduledPrincipal, paidPrincipal));
    const principalPaid = min(remaining, unpaidPrincipal);
    remaining = sub(remaining, principalPaid);
    const nextPaidPrincipal = add(paidPrincipal, principalPaid);
    const appliedAny = cmp(latePaid, ZERO) > 0 || cmp(interestPaid, ZERO) > 0 || cmp(principalPaid, ZERO) > 0;
    if (!appliedAny) continue;
    const unpaidLateAfter = max(ZERO, sub(lateFeeAssessed, paidLateAfter));
    const fullyPaid =
      eq(nextPaidPrincipal, scheduledPrincipal) &&
      eq(nextPaidInterest, scheduledInterest) &&
      cmp(unpaidLateAfter, ZERO) <= 0;
    const newStatus = fullyPaid ? "paid" : "partial";
    const newPaidAt = fullyPaid ? effectiveDate : null;
    await updateOptimistic(
      ctx.tx,
      "pf_installments",
      ctx.companyId,
      str(row.id),
      num(row.version, 1),
      {
        ...rationalParams("paid_principal", nextPaidPrincipal),
        ...rationalParams("paid_interest", nextPaidInterest),
        status: newStatus,
        paid_at: newPaidAt,
        updated_at: now,
      },
    );
    paidMap.set(installmentNo, paidLateAfter);
    totalPrincipalAllocated = add(totalPrincipalAllocated, principalPaid);
    totalInterestAllocated = add(totalInterestAllocated, interestPaid);
    totalLateFeeAllocated = add(totalLateFeeAllocated, latePaid);
    allocations.push({
      installmentNo,
      lateFeePaid: latePaid,
      interestPaid,
      principalPaid,
      previousStatus,
      newStatus,
      previousPaidAt,
    });
  }
  const unappliedCash = remaining;
  const updatedInstallments = await loadInstallmentRows(ctx, contractId);
  const totalUnpaidLate = await computeUnpaidLateFees(updatedInstallments, paidMap);
  const currentPrincipalBalance = readRational(contractRow, "principal_balance");
  const currentUnearnedInterest = readRational(contractRow, "unearned_interest");
  const nextPrincipalBalance = max(ZERO, sub(currentPrincipalBalance, totalPrincipalAllocated));
  const nextUnearnedInterest = max(ZERO, sub(currentUnearnedInterest, totalInterestAllocated));
  let nextContractStatus = contractStatus;
  if (
    cmp(nextPrincipalBalance, ZERO) === 0 &&
    cmp(nextUnearnedInterest, ZERO) === 0 &&
    cmp(totalUnpaidLate, ZERO) === 0
  ) {
    nextContractStatus = "paid_off";
  } else if (
    (contractStatus === "delinquent" || contractStatus === "notice_of_intent") &&
    !updatedInstallments.some((row) => str(row.status) === "late") &&
    cmp(totalUnpaidLate, ZERO) === 0
  ) {
    nextContractStatus = "active";
  }
  await updateOptimistic(
    ctx.tx,
    "pf_contracts",
    ctx.companyId,
    contractId,
    num(contractRow.version, 1),
    {
      ...rationalParams("principal_balance", nextPrincipalBalance),
      ...rationalParams("unearned_interest", nextUnearnedInterest),
      status: nextContractStatus,
      updated_at: now,
    },
  );
  const event = await insertEvent(ctx, {
    contractId,
    eventType: "payment.received",
    sourceEventId: input.sourceEventId ?? `payment:${newId("src")}`,
    idempotencyKey: String(idempotencyKey),
    effectiveDate,
    amount,
    payload: {
      amount,
      allocations,
      unappliedCash,
      requestSha256: requestSha,
      paymentMethod,
    },
  });
  const accountingState = await loadPfAccountingState(ctx, contractId);
  await updatePfAccountingState(ctx, contractId, {
    receivable: sub(
      accountingState.receivable,
      add(totalPrincipalAllocated, totalInterestAllocated),
    ),
    unearnedInterest: sub(accountingState.unearnedInterest, totalInterestAllocated),
    lateFees: sub(accountingState.lateFees, totalLateFeeAllocated),
    creditPayable: add(accountingState.creditPayable, unappliedCash),
  });
  const paymentJournal = buildPaymentJournal(ctx, {
    contractNumber: str(contractRow.contract_number, contractId),
    eventId: str(event.id),
    entryDate: effectiveDate,
    amount,
    principalAllocated: totalPrincipalAllocated,
    interestAllocated: totalInterestAllocated,
    lateFeeAllocated: totalLateFeeAllocated,
    unappliedCash,
  });
  const paymentReceipt = await dispatchPfJournal(ctx, paymentJournal, contractId);
  await recordEventJournalLinkTransactionId(
    ctx,
    str(event.id),
    typeof paymentReceipt?.transactionId === "string" ? paymentReceipt.transactionId : null,
  );
  const contract = mapContractRow(await loadContractRow(ctx, contractId));
  return {
    eventId: str(event.id),
    eventType: "payment.received",
    contractId,
    amount,
    allocations,
    unappliedCash,
    contract,
    event: mapEventRow(await loadEventRow(ctx, str(event.id))),
    journal: paymentJournal,
    ...(paymentReceipt !== null ? { journalReceipt: paymentReceipt } : {}),
    replayed: false,
  };
}

export async function reversePayment(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:reverse", { mfa: true });
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const originalEventId = requireNonEmptyString(input.originalEventId ?? input.original_event_id, "originalEventId", 200);
  const effectiveDate = requireIsoDate(input.effectiveDate ?? input.effective_date, "effectiveDate");
  const reason = requireNonEmptyString(input.reason, "reason", 500);
  const idempotencyKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  if (!idempotencyKey) {
    argError("Explicit idempotencyKey is required", { field: "idempotencyKey", reason: "missing_idempotency_key" });
  }
  const requestSha = sha256Json({ contractId, originalEventId, effectiveDate, reason });
  const existingEvent = await findEventByIdempotencyKey(ctx, String(idempotencyKey));
  if (existingEvent) {
    const payload = reviveRationals(parseJsonColumn(existingEvent.payload_json)) as Record<string, unknown>;
    if (payload?.requestSha256 !== requestSha) {
      conflict("Idempotency key reused with a different payload", { reason: "idempotency_payload_mismatch" });
    }
    const contract = mapContractRow(await loadContractRow(ctx, contractId));
    return {
      eventId: str(existingEvent.id),
      eventType: "payment.reversed",
      originalEventId,
      contract,
      event: mapEventRow(existingEvent),
      replayed: true,
    };
  }
  const originalRow = await loadEventRow(ctx, originalEventId);
  if (str(originalRow.contract_id) !== contractId) notFound("Original payment event not found for contract", { originalEventId });
  if (str(originalRow.event_type) !== "payment.received") {
    invalidState("Only payment.received events may be reversed", {
      originalEventId,
      reason: "event_not_reversible",
    });
  }
  const previouslyReversed = await ctx.tx.query(
    "SELECT id FROM pf_servicing_events WHERE company_id = ? AND event_type = 'payment.reversed' AND source_event_id = ?",
    [ctx.companyId, originalEventId],
  );
  if (previouslyReversed.length > 0) {
    invalidState("Payment event has already been reversed", {
      originalEventId,
      reason: "payment_already_reversed",
    });
  }
  assertSoD(ctx, nullableStr(originalRow.created_by), "premium-finance:payment:reverse");
  const originalPayload = reviveRationals(parseJsonColumn(originalRow.payload_json)) as Record<string, any>;
  const originalAllocations = Array.isArray(originalPayload.allocations) ? originalPayload.allocations : [];
  const originalAmount = readRational(originalRow, "amount");
  const originalUnappliedCash =
    originalPayload.unappliedCash !== undefined && originalPayload.unappliedCash !== null
      ? (originalPayload.unappliedCash as Rational)
      : ZERO;
  const events = await loadEvents(ctx, contractId);
  const paidMap = paidLateFeeMap(events, originalEventId);
  let totalPrincipalRestored = ZERO;
  let totalInterestRestored = ZERO;
  let totalLateFeeRestored = ZERO;
  const restoredAllocations: Record<string, unknown>[] = [];
  for (const allocation of originalAllocations) {
    const no = num(allocation.installmentNo);
    const rows = await ctx.tx.query(
      "SELECT * FROM pf_installments WHERE company_id = ? AND contract_id = ? AND installment_no = ?",
      [ctx.companyId, contractId, no],
    );
    const row = rows[0];
    if (!row) notFound("Allocated installment not found", { installmentNo: no });
    const principalPaid = (allocation.principalPaid as Rational) ?? ZERO;
    const interestPaid = (allocation.interestPaid as Rational) ?? ZERO;
    const lateFeePaid = (allocation.lateFeePaid as Rational) ?? ZERO;
    const currentPaidPrincipal = readRational(row, "paid_principal");
    const currentPaidInterest = readRational(row, "paid_interest");
    const restoredPrincipal = max(ZERO, sub(currentPaidPrincipal, principalPaid));
    const restoredInterest = max(ZERO, sub(currentPaidInterest, interestPaid));
    const scheduledPrincipal = readRational(row, "scheduled_principal");
    const scheduledInterest = readRational(row, "scheduled_interest");
    const lateFeeAssessed = readRational(row, "late_fee");
    const paidLateAfter = paidMap.get(no) ?? ZERO;
    const unpaidLateAfter = max(ZERO, sub(lateFeeAssessed, paidLateAfter));
    const fullyPaid =
      cmp(restoredPrincipal, scheduledPrincipal) === 0 &&
      cmp(restoredInterest, scheduledInterest) === 0 &&
      cmp(unpaidLateAfter, ZERO) <= 0;
    const newStatus = fullyPaid
      ? "paid"
      : cmp(unpaidLateAfter, ZERO) > 0
        ? "late"
        : cmp(restoredPrincipal, ZERO) > 0 || cmp(restoredInterest, ZERO) > 0
          ? "partial"
          : "scheduled";
    const previousPaidAt =
      allocation.previousPaidAt === undefined || allocation.previousPaidAt === null
        ? null
        : String(allocation.previousPaidAt);
    const newPaidAt = fullyPaid
      ? (row.paid_at === null || row.paid_at === undefined ? previousPaidAt : String(row.paid_at))
      : null;
    await updateOptimistic(
      ctx.tx,
      "pf_installments",
      ctx.companyId,
      str(row.id),
      num(row.version, 1),
      {
        ...rationalParams("paid_principal", restoredPrincipal),
        ...rationalParams("paid_interest", restoredInterest),
        status: newStatus,
        paid_at: newPaidAt,
        updated_at: nowIso(ctx),
      },
    );
    totalPrincipalRestored = add(totalPrincipalRestored, principalPaid);
    totalInterestRestored = add(totalInterestRestored, interestPaid);
    totalLateFeeRestored = add(totalLateFeeRestored, lateFeePaid);
    restoredAllocations.push({
      installmentNo: no,
      restoredPrincipal,
      restoredInterest,
      restoredStatus: newStatus,
      restoredPaidAt: newPaidAt,
    });
  }
  const contractRow = await loadContractRow(ctx, contractId);
  const nextPrincipalBalance = add(readRational(contractRow, "principal_balance"), totalPrincipalRestored);
  const nextUnearnedInterest = add(readRational(contractRow, "unearned_interest"), totalInterestRestored);
  const installmentsAfter = await loadInstallmentRows(ctx, contractId);
  const unpaidLate = await computeUnpaidLateFees(installmentsAfter, paidMap);
  const hasLate = installmentsAfter.some((row) => str(row.status) === "late");
  let nextStatus = str(contractRow.status);
  if (nextStatus === "paid_off") {
    nextStatus = hasLate || cmp(unpaidLate, ZERO) > 0 ? "delinquent" : "active";
  } else if (nextStatus === "active" && (hasLate || cmp(unpaidLate, ZERO) > 0)) {
    nextStatus = "delinquent";
  }
  await updateOptimistic(
    ctx.tx,
    "pf_contracts",
    ctx.companyId,
    contractId,
    num(contractRow.version, 1),
    {
      ...rationalParams("principal_balance", nextPrincipalBalance),
      ...rationalParams("unearned_interest", nextUnearnedInterest),
      status: nextStatus,
      updated_at: nowIso(ctx),
    },
  );
  const event = await insertEvent(ctx, {
    contractId,
    eventType: "payment.reversed",
    sourceEventId: originalEventId,
    idempotencyKey: String(idempotencyKey),
    effectiveDate,
    amount: originalAmount,
    payload: {
      originalEventId,
      reason,
      requestSha256: requestSha,
      restoredAllocations,
    },
  });
  const accountingState = await loadPfAccountingState(ctx, contractId);
  if (cmp(accountingState.creditPayable, originalUnappliedCash) < 0) {
    invalidState("Borrower credit from the original payment was already applied or refunded", {
      originalEventId,
      reason: "borrower_credit_unavailable",
    });
  }
  await updatePfAccountingState(ctx, contractId, {
    receivable: add(
      accountingState.receivable,
      add(totalPrincipalRestored, totalInterestRestored),
    ),
    unearnedInterest: add(accountingState.unearnedInterest, totalInterestRestored),
    lateFees: add(accountingState.lateFees, totalLateFeeRestored),
    creditPayable: sub(accountingState.creditPayable, originalUnappliedCash),
  });
  const reversalJournal = buildPaymentReversalJournal(ctx, {
    contractNumber: str(contractRow.contract_number, contractId),
    reversalEventId: str(event.id),
    entryDate: effectiveDate,
    amount: originalAmount,
    principalAllocated: totalPrincipalRestored,
    interestAllocated: totalInterestRestored,
    lateFeeAllocated: totalLateFeeRestored,
    unappliedCash: originalUnappliedCash,
  });
  const reversalReceipt = await dispatchPfJournal(ctx, reversalJournal, contractId);
  await recordEventJournalLinkTransactionId(
    ctx,
    str(event.id),
    typeof reversalReceipt?.transactionId === "string" ? reversalReceipt.transactionId : null,
  );
  const contract = mapContractRow(await loadContractRow(ctx, contractId));
  return {
    eventId: str(event.id),
    eventType: "payment.reversed",
    originalEventId,
    restoredAllocations,
    contract,
    event: mapEventRow(await loadEventRow(ctx, str(event.id))),
    journal: reversalJournal,
    ...(reversalReceipt !== null ? { journalReceipt: reversalReceipt } : {}),
    replayed: false,
  };
}

async function loadScopedDisbursement(
  ctx: PfExecutionContext,
  disbursementId: string,
): Promise<{ row: DbRow; contract: DbRow }> {
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_carrier_disbursements WHERE id = ? AND company_id = ?",
    [disbursementId, ctx.companyId],
  );
  const row = rows[0];
  if (!row) notFound("Disbursement not found", { disbursementId });
  const contract = await loadContractRow(ctx, str(row.contract_id));
  return { row, contract };
}

export async function createDisbursement(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:disbursement:pay");
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const carrierId = requireNonEmptyString(input.carrierId ?? input.carrier_id, "carrierId", 200);
  await loadContractRow(ctx, contractId);
  const carrierRows = await ctx.tx.query(
    "SELECT id FROM pf_carriers WHERE id = ? AND company_id = ?",
    [carrierId, ctx.companyId],
  );
  if (!carrierRows[0]) notFound("Carrier not found", { carrierId });
  const method = String(input.disbursementMethod ?? input.disbursement_method ?? "ach");
  if (!["ach", "check", "wire"].includes(method)) {
    argError("Invalid disbursement method", { field: "disbursementMethod" });
  }
  const amount = asRational(input.amount, "amount");
  assertPositiveMoney(amount, "amount");
  const scheduledDate = requireIsoDate(input.scheduledDate ?? input.scheduled_date, "scheduledDate");
  const idempotencyKey =
    input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey ?? null;
  if (idempotencyKey) {
    const existing = await ctx.tx.query(
      "SELECT id FROM pf_carrier_disbursements WHERE company_id = ? AND idempotency_key = ?",
      [ctx.companyId, String(idempotencyKey)],
    );
    if (existing.length > 0) conflict("Disbursement idempotency key already exists", { reason: "duplicate_idempotency_key" });
  }
  const id = newId("dsb");
  const now = nowIso(ctx);
  await insertRow(ctx.tx, "pf_carrier_disbursements", {
    id,
    company_id: ctx.companyId,
    contract_id: contractId,
    carrier_id: carrierId,
    disbursement_method: method,
    ...rationalParams("amount", amount),
    scheduled_date: scheduledDate,
    paid_at: null,
    reference_number: null,
    status: "pending",
    idempotency_key: idempotencyKey ? String(idempotencyKey) : null,
    created_by: ctx.actorId,
    approved_by: null,
    version: 1,
    created_at: now,
    updated_at: now,
  });
  const row = (await ctx.tx.query("SELECT * FROM pf_carrier_disbursements WHERE id = ? AND company_id = ?", [id, ctx.companyId]))[0]!;
  return mapDisbursementRow(row);
}

export async function listDisbursements(
  ctx: PfExecutionContext,
  filters: Record<string, any> = {},
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:disbursement:read");
  const rows = await ctx.tx.query(
    `SELECT d.*, c.agency_id AS contract_agency_id
     FROM pf_carrier_disbursements d
     JOIN pf_contracts c ON c.id = d.contract_id AND c.company_id = d.company_id
     WHERE d.company_id = ?
     ORDER BY d.created_at DESC, d.id`,
    [ctx.companyId],
  );
  const requestedAgency = filters.agencyId ?? filters.agency_id ?? null;
  if (requestedAgency && ctx.agencyScopes !== undefined && !ctx.agencyScopes.includes(String(requestedAgency))) {
    scopeDenied("Requested agency filter is outside the actor scope", { reason: "agency_scope_denied" });
  }
  return rows
    .filter((row) => ctx.agencyScopes === undefined || ctx.agencyScopes.includes(str(row.contract_agency_id)))
    .filter((row) => !requestedAgency || str(row.contract_agency_id) === String(requestedAgency))
    .filter((row) => !filters.contractId || str(row.contract_id) === String(filters.contractId))
    .filter((row) => !filters.status || str(row.status) === String(filters.status))
    .map(mapDisbursementRow);
}

export async function approveDisbursement(
  ctx: PfExecutionContext,
  input: Record<string, any> | string,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:disbursement:pay");
  const payload = typeof input === "string" ? { disbursementId: input } : input;
  const disbursementId = requireNonEmptyString(
    payload.disbursementId ?? payload.disbursement_id ?? payload.id,
    "disbursementId",
    200,
  );
  const { row } = await loadScopedDisbursement(ctx, disbursementId);
  const expected =
    payload.expectedVersion !== undefined || payload.expected_version !== undefined
      ? requireInteger(payload.expectedVersion ?? payload.expected_version, "expectedVersion", 1)
      : num(row.version, 1);
  if (num(row.version, 1) !== expected) conflict("Disbursement version conflict", { disbursementId, reason: "version_conflict" });
  if (str(row.status) !== "pending") {
    invalidState("Only pending disbursements may be approved", { disbursementId, reason: "invalid_disbursement_status" });
  }
  assertSoD(ctx, nullableStr(row.created_by), "premium-finance:disbursement:approve");
  await updateOptimistic(ctx.tx, "pf_carrier_disbursements", ctx.companyId, disbursementId, expected, {
    status: "approved",
    approved_by: ctx.actorId,
    updated_at: nowIso(ctx),
  });
  const updated = await loadScopedDisbursement(ctx, disbursementId);
  return mapDisbursementRow(updated.row);
}

export async function payDisbursement(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:disbursement:pay", { mfa: true });
  const disbursementId = requireNonEmptyString(
    input.disbursementId ?? input.disbursement_id ?? input.id,
    "disbursementId",
    200,
  );
  const idempotencyKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  if (!idempotencyKey) {
    argError("Explicit idempotencyKey is required", { field: "idempotencyKey", reason: "missing_idempotency_key" });
  }
  const paidAt = input.paidAt ?? input.paid_at ?? nowIso(ctx);
  const referenceNumber = requireOptionalString(input.referenceNumber ?? input.reference_number, "referenceNumber", 200);
  const requestSha = sha256Json({
    disbursementId,
    expectedVersion: input.expectedVersion ?? input.expected_version ?? null,
    paidAt,
    referenceNumber,
  });
  const existingEvent = await findEventByIdempotencyKey(ctx, String(idempotencyKey));
  if (existingEvent) {
    const payload = reviveRationals(parseJsonColumn(existingEvent.payload_json)) as Record<string, unknown>;
    if (payload?.requestSha256 !== requestSha) {
      conflict("Idempotency key reused with a different payload", { reason: "idempotency_payload_mismatch" });
    }
    const { row } = await loadScopedDisbursement(ctx, disbursementId);
    const disbursement = mapDisbursementRow(row);
    return {
      ...disbursement,
      disbursement,
      event: mapEventRow(existingEvent),
      eventId: str(existingEvent.id),
      replayed: true,
    };
  }
  const { row, contract: contractRow } = await loadScopedDisbursement(ctx, disbursementId);
  const expected =
    input.expectedVersion !== undefined || input.expected_version !== undefined
      ? requireInteger(input.expectedVersion ?? input.expected_version, "expectedVersion", 1)
      : num(row.version, 1);
  if (num(row.version, 1) !== expected) conflict("Disbursement version conflict", { disbursementId, reason: "version_conflict" });
  if (str(row.status) !== "approved") {
    invalidState("Only approved disbursements may be paid", { disbursementId, reason: "invalid_disbursement_status" });
  }
  await updateOptimistic(ctx.tx, "pf_carrier_disbursements", ctx.companyId, disbursementId, expected, {
    status: "paid",
    paid_at: String(paidAt),
    reference_number: referenceNumber,
    updated_at: nowIso(ctx),
  });
  const amount = readRational(row, "amount");
  const contractId = str(row.contract_id);
  const event = await insertEvent(ctx, {
    contractId,
    eventType: "disbursement.paid",
    sourceEventId: input.sourceEventId ?? `disbursement:${disbursementId}`,
    idempotencyKey: String(idempotencyKey),
    effectiveDate: isoDatePart(String(paidAt)),
    amount,
    payload: {
      disbursementId,
      carrierId: str(row.carrier_id),
      contractId,
      requestSha256: requestSha,
    },
  });
  const accountingState = await loadPfAccountingState(ctx, contractId);
  await updatePfAccountingState(ctx, contractId, {
    carrierPayable: sub(accountingState.carrierPayable, amount),
  });
  const disbursementJournal = buildDisbursementPaidJournal(ctx, {
    contractNumber: str(contractRow.contract_number, contractId),
    eventId: str(event.id),
    entryDate: isoDatePart(String(paidAt)),
    amount,
  });
  const disbursementReceipt = await dispatchPfJournal(ctx, disbursementJournal, contractId);
  await recordEventJournalLinkTransactionId(
    ctx,
    str(event.id),
    typeof disbursementReceipt?.transactionId === "string"
      ? disbursementReceipt.transactionId
      : null,
  );
  const updated = await loadScopedDisbursement(ctx, disbursementId);
  const disbursement = mapDisbursementRow(updated.row);
  return {
    ...disbursement,
    disbursement,
    event: mapEventRow(await loadEventRow(ctx, str(event.id))),
    eventId: str(event.id),
    journal: disbursementJournal,
    ...(disbursementReceipt !== null ? { journalReceipt: disbursementReceipt } : {}),
    replayed: false,
  };
}

export async function voidDisbursement(
  ctx: PfExecutionContext,
  input: Record<string, any> | string,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:disbursement:pay");
  const payload = typeof input === "string" ? { disbursementId: input } : input;
  const disbursementId = requireNonEmptyString(
    payload.disbursementId ?? payload.disbursement_id ?? payload.id,
    "disbursementId",
    200,
  );
  const { row } = await loadScopedDisbursement(ctx, disbursementId);
  const expected =
    payload.expectedVersion !== undefined || payload.expected_version !== undefined
      ? requireInteger(payload.expectedVersion ?? payload.expected_version, "expectedVersion", 1)
      : num(row.version, 1);
  if (num(row.version, 1) !== expected) conflict("Disbursement version conflict", { disbursementId, reason: "version_conflict" });
  if (!["pending", "approved"].includes(str(row.status))) {
    invalidState("Paid disbursements cannot be voided", { disbursementId, reason: "invalid_disbursement_status" });
  }
  await updateOptimistic(ctx.tx, "pf_carrier_disbursements", ctx.companyId, disbursementId, expected, {
    status: "voided",
    updated_at: nowIso(ctx),
  });
  const updated = await loadScopedDisbursement(ctx, disbursementId);
  return mapDisbursementRow(updated.row);
}

export async function recordUpfrontCollection(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:post");
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const effectiveDate = requireIsoDate(
    input.effectiveDate ?? input.effective_date,
    "effectiveDate",
  );
  const rawKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  if (!rawKey) {
    argError("Explicit idempotencyKey is required", {
      field: "idempotencyKey",
      reason: "missing_idempotency_key",
    });
  }
  const idempotencyKey = String(rawKey);
  const requestedAmount =
    input.amount === undefined || input.amount === null
      ? null
      : asRational(input.amount, "amount");
  if (requestedAmount !== null) assertPositiveMoney(requestedAmount, "amount");
  const requestSha = sha256Json({
    contractId,
    amount: requestedAmount,
    effectiveDate,
  });
  const existingEvent = await findEventByIdempotencyKey(ctx, idempotencyKey);
  if (existingEvent) {
    const payload = reviveRationals(parseJsonColumn(existingEvent.payload_json)) as Record<string, unknown>;
    if (payload?.requestSha256 !== requestSha) {
      conflict("Idempotency key reused with a different payload", {
        reason: "idempotency_payload_mismatch",
      });
    }
    const contractRow = await loadContractRow(ctx, contractId);
    const state = await loadPfAccountingState(ctx, contractId);
    return {
      contract: mapContractRow(contractRow),
      event: mapEventRow(existingEvent),
      amount: payload.amount,
      remainingUpfrontReceivable: state.upfrontReceivable,
      replayed: true,
    };
  }
  const contractRow = await loadContractRow(ctx, contractId);
  if (["draft", "pending_funding"].includes(str(contractRow.status))) {
    invalidState("Contract must be funded before collecting upfront fees and taxes", {
      contractId,
      reason: "invalid_contract_status",
    });
  }
  const state = await loadPfAccountingState(ctx, contractId);
  if (cmp(state.upfrontReceivable, ZERO) <= 0) {
    conflict("Upfront fees and taxes receivable is already fully collected", {
      contractId,
      reason: "upfront_already_collected",
    });
  }
  const collectAmount = requestedAmount ?? state.upfrontReceivable;
  assertPositiveMoney(collectAmount, "amount");
  if (cmp(collectAmount, state.upfrontReceivable) > 0) {
    conflict("Upfront collection exceeds the remaining uncollected receivable", {
      contractId,
      reason: "upfront_over_collection",
      remaining: state.upfrontReceivable,
    });
  }
  const event = await insertEvent(ctx, {
    contractId,
    eventType: "upfront.collected",
    sourceEventId:
      input.sourceEventId ?? `upfront:${contractId}:${idempotencyKey}`,
    idempotencyKey,
    effectiveDate,
    amount: collectAmount,
    payload: {
      contractId,
      amount: collectAmount,
      requestSha256: requestSha,
    },
  });
  const nextState = await updatePfAccountingState(ctx, contractId, {
    upfrontReceivable: sub(state.upfrontReceivable, collectAmount),
    upfrontCollected: add(state.upfrontCollected, collectAmount),
  });
  const journal = buildUpfrontCollectionJournal(ctx, {
    contractNumber: str(contractRow.contract_number, contractId),
    eventId: str(event.id),
    entryDate: effectiveDate,
    amount: collectAmount,
  });
  const receipt = await dispatchPfJournal(ctx, journal, contractId);
  await recordEventJournalLinkTransactionId(
    ctx,
    str(event.id),
    typeof receipt?.transactionId === "string" ? receipt.transactionId : null,
  );
  return {
    contract: mapContractRow(await loadContractRow(ctx, contractId)),
    event: mapEventRow(await loadEventRow(ctx, str(event.id))),
    amount: collectAmount,
    remainingUpfrontReceivable: nextState.upfrontReceivable,
    journal,
    ...(receipt !== null ? { journalReceipt: receipt } : {}),
    replayed: false,
  };
}

export async function recordBorrowerRefund(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:post");
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const amount = asRational(input.amount, "amount");
  assertPositiveMoney(amount, "amount");
  const effectiveDate = requireIsoDate(
    input.effectiveDate ?? input.effective_date,
    "effectiveDate",
  );
  const rawKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  if (!rawKey) {
    argError("Explicit idempotencyKey is required", {
      field: "idempotencyKey",
      reason: "missing_idempotency_key",
    });
  }
  const idempotencyKey = String(rawKey);
  const requestSha = sha256Json({ contractId, amount, effectiveDate });
  const existingEvent = await findEventByIdempotencyKey(ctx, idempotencyKey);
  if (existingEvent) {
    const payload = reviveRationals(parseJsonColumn(existingEvent.payload_json)) as Record<string, unknown>;
    if (payload?.requestSha256 !== requestSha) {
      conflict("Idempotency key reused with a different payload", {
        reason: "idempotency_payload_mismatch",
      });
    }
    const state = await loadPfAccountingState(ctx, contractId);
    return {
      contract: mapContractRow(await loadContractRow(ctx, contractId)),
      event: mapEventRow(existingEvent),
      amount: payload.amount,
      remainingCreditPayable: state.creditPayable,
      replayed: true,
    };
  }
  const contractRow = await loadContractRow(ctx, contractId);
  const state = await loadPfAccountingState(ctx, contractId);
  if (cmp(amount, state.creditPayable) > 0) {
    conflict("Borrower refund exceeds the persisted refundable credit balance", {
      contractId,
      reason: "refund_exceeds_credit",
      available: state.creditPayable,
    });
  }
  const event = await insertEvent(ctx, {
    contractId,
    eventType: "borrower.refund",
    sourceEventId:
      input.sourceEventId ?? `refund:${contractId}:${idempotencyKey}`,
    idempotencyKey,
    effectiveDate,
    amount,
    payload: {
      contractId,
      amount,
      requestSha256: requestSha,
    },
  });
  const nextState = await updatePfAccountingState(ctx, contractId, {
    creditPayable: sub(state.creditPayable, amount),
  });
  const journal = buildBorrowerRefundJournal(ctx, {
    contractNumber: str(contractRow.contract_number, contractId),
    eventId: str(event.id),
    entryDate: effectiveDate,
    amount,
  });
  const receipt = await dispatchPfJournal(ctx, journal, contractId);
  await recordEventJournalLinkTransactionId(
    ctx,
    str(event.id),
    typeof receipt?.transactionId === "string" ? receipt.transactionId : null,
  );
  return {
    contract: mapContractRow(await loadContractRow(ctx, contractId)),
    event: mapEventRow(await loadEventRow(ctx, str(event.id))),
    amount,
    remainingCreditPayable: nextState.creditPayable,
    journal,
    ...(receipt !== null ? { journalReceipt: receipt } : {}),
    replayed: false,
  };
}
