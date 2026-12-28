// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — versioned statutory notice templates and immutable re-render.

import { createHash } from "node:crypto";
import { PfError } from "@shing.wong/sure-premium-finance-model";
import { renderSafeDocument, type DocumentLine, type DocumentTable } from "./layout.js";

export const TEMPLATE_VERSION = "1.0.0" as const;

export const NOTICE_TYPES = Object.freeze([
  "agreement",
  "notice_of_acceptance",
  "coupon_sheet",
  "intent_to_cancel",
  "cancellation",
  "reinstatement_request",
] as const);

export type NoticeType = (typeof NOTICE_TYPES)[number];

export interface NoticeRenderResult {
  readonly html: string;
  readonly sha256: string;
  readonly templateVersion: string;
  readonly noticeType: NoticeType;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown, fallback = "—"): string {
  if (value === null || value === undefined || value === "") return fallback;
  return String(value);
}

function intText(value: unknown, fallback = "0"): string {
  return typeof value === "number" ? String(value) : text(value, fallback);
}

function chunkLines(prefix: string, value: unknown): DocumentLine[] {
  const raw = text(value, "");
  if (!raw) return [];
  const chunks: string[] = [];
  for (let index = 0; index < raw.length; index += 95) {
    chunks.push(raw.slice(index, index + 95));
  }
  return chunks.map((chunk, index) => ({
    ...(index === 0 && prefix ? { label: prefix } : {}),
    value: chunk,
  }));
}

function scheduleTable(snapshot: JsonRecord): DocumentTable {
  const rows = asArray(snapshot.installments).map((entry) => {
    const row = asRecord(entry);
    return {
      n: intText(row.installmentNo ?? row.n),
      dueDate: text(row.dueDate),
      principal: text(row.scheduledPrincipal ?? row.principal),
      interest: text(row.scheduledInterest ?? row.interest),
      total: text(row.scheduledTotal ?? row.total),
    };
  });
  return {
    columns: [
      { label: "#", field: "n", align: "right" },
      { label: "Due date", field: "dueDate" },
      { label: "Principal", field: "principal", align: "right" },
      { label: "Interest", field: "interest", align: "right" },
      { label: "Total", field: "total", align: "right" },
    ],
    rows,
  };
}

function policyTable(snapshot: JsonRecord): DocumentTable {
  const rows = asArray(snapshot.policies).map((entry) => {
    const policy = asRecord(entry);
    return {
      policy: text(policy.policyNumber),
      carrier: text(policy.carrierName ?? policy.carrierCode),
      line: text(policy.lineOfBusiness),
      effective: text(policy.effectiveDate),
      expiration: text(policy.expirationDate),
      premium: text(policy.grossPremium),
    };
  });
  return {
    columns: [
      { label: "Policy", field: "policy" },
      { label: "Carrier", field: "carrier" },
      { label: "Line", field: "line" },
      { label: "Effective", field: "effective" },
      { label: "Expiration", field: "expiration" },
      { label: "Premium", field: "premium", align: "right" },
    ],
    rows,
  };
}

function commonLines(snapshot: JsonRecord): DocumentLine[] {
  const contract = asRecord(snapshot.contract);
  const agency = asRecord(snapshot.agency);
  const borrower = asRecord(snapshot.borrower);
  return [
    { label: "Company", value: text(snapshot.companyId) },
    { label: "Contract", value: text(contract.contractNumber ?? contract.id) },
    { label: "Jurisdiction", value: text(contract.jurisdictionCode) },
    { label: "Agency", value: `${text(agency.name)} (${text(agency.agencyCode)})` },
    { label: "Borrower", value: `${text(borrower.legalName)} (${text(borrower.borrowerCode)})` },
  ];
}

function agreement(snapshot: JsonRecord): { lines: DocumentLine[]; table?: DocumentTable } {
  const contract = asRecord(snapshot.contract);
  const lines: DocumentLine[] = [
    ...commonLines(snapshot),
    { label: "Reg Z Amount Financed", value: text(contract.amountFinanced) },
    { label: "Reg Z Finance Charge", value: text(contract.financeCharge) },
    { label: "Reg Z Total of Payments", value: text(contract.totalOfPayments) },
    { label: "Reg Z APR", value: text(contract.apr) },
    { label: "Gross Premium", value: text(contract.grossPremium) },
    { label: "Down Payment", value: text(contract.downPayment) },
    { label: "Documentary Stamp Tax", value: text(contract.docStampTax) },
    { label: "Origination Fee", value: text(contract.originationFee) },
    { label: "Installments", value: text(contract.installmentCount) },
    { label: "First Due Date", value: text(contract.firstDueDate) },
    ...chunkLines("Judicial / Statutory Notice", snapshot.jurisdictionNotice),
    {
      label: "Power of Attorney",
      value:
        text(snapshot.powerOfAttorney) === "—"
          ? "Borrower irrevocably appoints the premium finance company as attorney-in-fact for statutory cancellation and return-premium administration."
          : text(snapshot.powerOfAttorney),
    },
  ];
  return { lines, table: scheduleTable(snapshot) };
}

function noticeOfAcceptance(snapshot: JsonRecord): { lines: DocumentLine[]; table?: DocumentTable } {
  const contract = asRecord(snapshot.contract);
  return {
    lines: [
      ...commonLines(snapshot),
      { label: "Funding Status", value: text(contract.status, "accepted") },
      { label: "Funded At", value: text(contract.fundedAt) },
      { label: "Scheduled Disbursement", value: text(contract.scheduledDisbursementDate) },
      { label: "Carrier Notification", value: "Carriers listed below are notified of premium financing." },
    ],
    table: policyTable(snapshot),
  };
}

function couponSheet(snapshot: JsonRecord): { lines: DocumentLine[]; table?: DocumentTable } {
  const contract = asRecord(snapshot.contract);
  return {
    lines: [
      ...commonLines(snapshot),
      { label: "Total of Payments", value: text(contract.totalOfPayments) },
      { label: "Installment Count", value: text(contract.installmentCount) },
      { label: "First Due Date", value: text(contract.firstDueDate) },
    ],
    table: scheduleTable(snapshot),
  };
}

function intentToCancel(snapshot: JsonRecord): { lines: DocumentLine[] } {
  const cure = asRecord(snapshot.cure);
  const contract = asRecord(snapshot.contract);
  return {
    lines: [
      ...commonLines(snapshot),
      { label: "Notice Type", value: "Notice of Intent to Cancel" },
      { label: "Notice Mailed Date", value: text(cure.noticeMailedDate) },
      { label: "Cure Window Days", value: text(cure.effectiveNoticeDays) },
      { label: "Cure Deadline Date", value: text(cure.cureDeadlineDate) },
      { label: "Earliest Cancellation Effective Date", value: text(cure.earliestCancellationEffectiveDate) },
      { label: "Cure-Day Citation", value: text(cure.citation, text(contract.jurisdictionCode)) },
      { label: "Outstanding Payoff", value: text(contract.outstandingAmount) },
      ...chunkLines("Statutory Notice", snapshot.jurisdictionNotice),
    ],
  };
}

function cancellation(snapshot: JsonRecord): { lines: DocumentLine[]; table?: DocumentTable } {
  const contract = asRecord(snapshot.contract);
  const forwarding = asRecord(snapshot.forwarding);
  const cancellationInfo = asRecord(snapshot.cancellation);
  const lines: DocumentLine[] = [
    ...commonLines(snapshot),
    { label: "Notice Type", value: "Notice of Cancellation" },
    { label: "Cancellation Effective Date", value: text(cancellationInfo.cancellationDate ?? contract.cancelledAt) },
    { label: "Unearned Interest Refund", value: text(cancellationInfo.unearnedInterestRefund) },
    { label: "Net Payoff", value: text(cancellationInfo.netPayoffAmount) },
    { label: "Cancellation Fee", value: text(cancellationInfo.cancellationFee) },
  ];
  if (contract.jurisdictionCode === "US-LA" || Object.keys(forwarding).length > 0) {
    lines.push(
      { label: "LA Carrier Forwarding Certification", value: "Certified forwarding to carrier within statutory business-day window." },
      { label: "Carrier Forward Business Days", value: text(forwarding.businessDaysCount, "5") },
      { label: "Latest Carrier Forward Date", value: text(forwarding.latestForwardDate) },
    );
  }
  lines.push(...chunkLines("Statutory Notice", snapshot.jurisdictionNotice));
  return { lines, table: policyTable(snapshot) };
}

function reinstatementRequest(snapshot: JsonRecord): { lines: DocumentLine[]; table?: DocumentTable } {
  return {
    lines: [
      ...commonLines(snapshot),
      { label: "Request", value: "Carrier / MGA reinstatement request for cancelled premium-finance policies." },
      { label: "Reinstatement Effective Date", value: text(asRecord(snapshot.reinstatement).effectiveDate) },
      ...chunkLines("Statutory Notice", snapshot.jurisdictionNotice),
    ],
    table: policyTable(snapshot),
  };
}

function templateTitle(noticeType: NoticeType): string {
  switch (noticeType) {
    case "agreement":
      return "Premium Finance Agreement and Reg Z Disclosure";
    case "notice_of_acceptance":
      return "Notice of Acceptance and Carrier Notification";
    case "coupon_sheet":
      return "Installment Payment Coupon Sheet";
    case "intent_to_cancel":
      return "Notice of Intent to Cancel";
    case "cancellation":
      return "Notice of Cancellation";
    case "reinstatement_request":
      return "Reinstatement Request";
  }
}

export function renderNoticeFromSnapshot(
  noticeType: NoticeType | string,
  templateVersion: string,
  snapshotInput: unknown,
): NoticeRenderResult {
  if (!(NOTICE_TYPES as readonly string[]).includes(noticeType)) {
    throw new PfError("E_PF_CLI_ARGS", "Unknown notice type", {
      field: "noticeType",
      reason: "unknown_notice_type",
    });
  }
  if (templateVersion !== TEMPLATE_VERSION) {
    throw new PfError("E_PF_CLI_ARGS", "Unsupported notice template version", {
      field: "templateVersion",
      reason: "unsupported_template_version",
    });
  }
  if (!snapshotInput || typeof snapshotInput !== "object" || Array.isArray(snapshotInput)) {
    throw new PfError("E_PF_CLI_ARGS", "Notice snapshot must be an object", {
      field: "snapshot",
      reason: "invalid_notice_snapshot",
    });
  }
  const snapshot = asRecord(snapshotInput);
  const type = noticeType as NoticeType;
  let body: { lines: DocumentLine[]; table?: DocumentTable };
  switch (type) {
    case "agreement":
      body = agreement(snapshot);
      break;
    case "notice_of_acceptance":
      body = noticeOfAcceptance(snapshot);
      break;
    case "coupon_sheet":
      body = couponSheet(snapshot);
      break;
    case "intent_to_cancel":
      body = intentToCancel(snapshot);
      break;
    case "cancellation":
      body = cancellation(snapshot);
      break;
    case "reinstatement_request":
      body = reinstatementRequest(snapshot);
      break;
  }
  const rendered = renderSafeDocument({
    title: templateTitle(type),
    subtitle: `${type} · template ${templateVersion} · issued ${text(snapshot.issuedAt)}`,
    lines: body.lines,
    ...(body.table ? { table: body.table } : {}),
  });
  const sha256 = createHash("sha256").update(rendered.html, "utf8").digest("hex");
  return {
    html: rendered.html,
    sha256,
    templateVersion,
    noticeType: type,
  };
}

export function templateVersionFor(_noticeType: NoticeType): string {
  return TEMPLATE_VERSION;
}
