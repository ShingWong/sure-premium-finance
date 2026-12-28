// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — deterministic portfolio, aging and disbursement reports.

import { createHash } from "node:crypto";
import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  add,
  assertBoundedRational,
  formatRationalDecimal,
  normalizeRational,
  parseDecimalToRational,
  rational,
  serializeCanonicalJson,
  sub,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import { renderCsv } from "./csv.js";
import { renderSafeDocument } from "./layout.js";

export const REPORT_TYPES = Object.freeze([
  "premium-finance:portfolio",
  "premium-finance:aging",
  "premium-finance:disbursements",
] as const);

export type ReportType = (typeof REPORT_TYPES)[number];
export type ReportFormat = "json" | "html" | "csv";

export interface ReportRenderResult {
  readonly content: string;
  readonly contentType: string;
  readonly sha256: string;
  readonly reportType: ReportType;
  readonly format: ReportFormat;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function asArray(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map((entry) => asRecord(entry)) : [];
}

function toRat(value: unknown): Rational {
  if (value && typeof value === "object") {
    const record = value as { num?: unknown; denom?: unknown };
    if (
      (typeof record.num === "bigint" || typeof record.num === "string") &&
      (typeof record.denom === "bigint" || typeof record.denom === "string")
    ) {
      const raw = {
        num: typeof record.num === "bigint" ? record.num : BigInt(String(record.num)),
        denom: typeof record.denom === "bigint" ? record.denom : BigInt(String(record.denom)),
      };
      assertBoundedRational(raw, "reportRational");
      return normalizeRational(raw);
    }
  }
  if (typeof value === "string" && value.trim().length > 0) {
    try {
      return parseDecimalToRational(value);
    } catch {
      return rational(0n);
    }
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    try {
      return parseDecimalToRational(String(value));
    } catch {
      return rational(0n);
    }
  }
  return rational(0n);
}

function money(value: unknown): string {
  return formatRationalDecimal(toRat(value), 2);
}

function dateDiff(startIso: string, endIso: string): number {
  const start = Date.parse(`${startIso}T00:00:00Z`);
  const end = Date.parse(`${endIso}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.round((end - start) / 86_400_000);
}

interface ReportComputation {
  readonly json: JsonRecord;
  readonly rows: readonly (readonly unknown[])[];
}

function computePortfolio(input: JsonRecord): ReportComputation {
  const contracts = asArray(input.contracts);
  const agencies = new Map(asArray(input.agencies).map((row) => [String(row.id ?? ""), row]));
  const carriers = new Map(asArray(input.carriers).map((row) => [String(row.id ?? ""), row]));
  const policies = asArray(input.policies);
  const statusCounts: Record<string, number> = {};
  const byAgency = new Map<string, { agencyId: string; agencyName: string; contractCount: number; principalBalance: Rational; unearnedInterest: Rational }>();
  const byCarrier = new Map<string, { carrierId: string; carrierName: string; policyCount: number; grossPremium: Rational; downPayment: Rational; principalBalance: Rational; unearnedInterest: Rational; contractIds: Set<string> }>();
  for (const contract of contracts) {
    const status = String(contract.status ?? "unknown");
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;
    const agencyId = String(contract.agencyId ?? "");
    const agency = agencies.get(agencyId) ?? {};
    const current = byAgency.get(agencyId) ?? {
      agencyId,
      agencyName: String(agency.name ?? ""),
      contractCount: 0,
      principalBalance: rational(0n),
      unearnedInterest: rational(0n),
    };
    current.contractCount += 1;
    current.principalBalance = add(current.principalBalance, toRat(contract.principalBalance));
    current.unearnedInterest = add(current.unearnedInterest, toRat(contract.unearnedInterest));
    byAgency.set(agencyId, current);
  }
  for (const policy of policies) {
    const contractId = String(policy.contractId ?? "");
    const contract = contracts.find((entry) => String(entry.id ?? "") === contractId) ?? {};
    const carrierId = String(policy.carrierId ?? "");
    const carrier = carriers.get(carrierId) ?? {};
    const current = byCarrier.get(carrierId) ?? {
      carrierId,
      carrierName: String(carrier.name ?? ""),
      policyCount: 0,
      grossPremium: rational(0n),
      downPayment: rational(0n),
      principalBalance: rational(0n),
      unearnedInterest: rational(0n),
      contractIds: new Set<string>(),
    };
    current.policyCount += 1;
    current.grossPremium = add(current.grossPremium, toRat(policy.grossPremium));
    current.downPayment = add(current.downPayment, toRat(policy.downPayment));
    if (contractId && !current.contractIds.has(contractId)) {
      current.contractIds.add(contractId);
      current.principalBalance = add(current.principalBalance, toRat(contract.principalBalance));
      current.unearnedInterest = add(current.unearnedInterest, toRat(contract.unearnedInterest));
    }
    byCarrier.set(carrierId, current);
  }
  const byAgencyRows = [...byAgency.values()].sort((a, b) => a.agencyId.localeCompare(b.agencyId));
  const byCarrierRows = [...byCarrier.values()]
    .sort((a, b) => a.carrierId.localeCompare(b.carrierId))
    .map(({ contractIds: _contractIds, ...rest }) => rest);
  const json: JsonRecord = {
    reportType: "premium-finance:portfolio",
    companyId: String(input.companyId ?? ""),
    generatedAt: String(input.generatedAt ?? ""),
    statusCounts,
    byAgency: byAgencyRows.map((row) => ({
      agencyId: row.agencyId,
      agencyName: row.agencyName,
      contractCount: row.contractCount,
      principalBalance: money(row.principalBalance),
      unearnedInterest: money(row.unearnedInterest),
    })),
    byCarrier: byCarrierRows.map((row) => ({
      carrierId: row.carrierId,
      carrierName: row.carrierName,
      policyCount: row.policyCount,
      grossPremium: money(row.grossPremium),
      downPayment: money(row.downPayment),
      principalBalance: money(row.principalBalance),
      unearnedInterest: money(row.unearnedInterest),
    })),
  };
  const csvRows: unknown[][] = [["group", "id", "name", "metric", "value"]];
  for (const [status, count] of Object.entries(statusCounts).sort(([a], [b]) => a.localeCompare(b))) {
    csvRows.push(["status", status, "", "contractCount", count]);
  }
  for (const row of byAgencyRows) {
    csvRows.push(["agency", row.agencyId, row.agencyName, "contractCount", row.contractCount]);
    csvRows.push(["agency", row.agencyId, row.agencyName, "principalBalance", money(row.principalBalance)]);
    csvRows.push(["agency", row.agencyId, row.agencyName, "unearnedInterest", money(row.unearnedInterest)]);
  }
  for (const row of byCarrierRows) {
    csvRows.push(["carrier", row.carrierId, row.carrierName, "policyCount", row.policyCount]);
    csvRows.push(["carrier", row.carrierId, row.carrierName, "grossPremium", money(row.grossPremium)]);
    csvRows.push(["carrier", row.carrierId, row.carrierName, "principalBalance", money(row.principalBalance)]);
    csvRows.push(["carrier", row.carrierId, row.carrierName, "unearnedInterest", money(row.unearnedInterest)]);
  }
  return { json, rows: csvRows };
}

function computeAging(input: JsonRecord): ReportComputation {
  const asOfDate = String(input.asOfDate ?? input.generatedAt ?? "").slice(0, 10);
  const installments = asArray(input.installments);
  const contracts = new Map(asArray(input.contracts).map((row) => [String(row.id ?? ""), row]));
  const bucketNames = ["current", "1-30", "31-60", "61-90", "90+"] as const;
  const buckets = new Map<string, { bucket: string; count: number; amount: Rational }>();
  for (const name of bucketNames) {
    buckets.set(name, { bucket: name, count: 0, amount: rational(0n) });
  }
  const byAgency = new Map<string, { agencyId: string; bucket: string; count: number; amount: Rational }>();
  for (const installment of installments) {
    const status = String(installment.status ?? "");
    if (["paid", "waived", "cancelled"].includes(status)) continue;
    const dueDate = String(installment.dueDate ?? "");
    const days = dateDiff(dueDate, asOfDate);
    let bucket: string;
    if (days <= 0) bucket = "current";
    else if (days <= 30) bucket = "1-30";
    else if (days <= 60) bucket = "31-60";
    else if (days <= 90) bucket = "61-90";
    else bucket = "90+";
    const unpaid = sub(
      sub(toRat(installment.scheduledTotal), toRat(installment.paidPrincipal)),
      toRat(installment.paidInterest),
    );
    const current = buckets.get(bucket)!;
    current.count += 1;
    current.amount = add(current.amount, unpaid);
    const contract = contracts.get(String(installment.contractId ?? "")) ?? {};
    const agencyId = String(contract.agencyId ?? "");
    const key = `${agencyId}:${bucket}`;
    const agencyRow = byAgency.get(key) ?? {
      agencyId,
      bucket,
      count: 0,
      amount: rational(0n),
    };
    agencyRow.count += 1;
    agencyRow.amount = add(agencyRow.amount, unpaid);
    byAgency.set(key, agencyRow);
  }
  const bucketRows = bucketNames.map((name) => buckets.get(name)!);
  const agencyRows = [...byAgency.values()].sort(
    (a, b) => a.agencyId.localeCompare(b.agencyId) || a.bucket.localeCompare(b.bucket),
  );
  const json: JsonRecord = {
    reportType: "premium-finance:aging",
    companyId: String(input.companyId ?? ""),
    asOfDate,
    generatedAt: String(input.generatedAt ?? ""),
    buckets: bucketRows.map((row) => ({
      bucket: row.bucket,
      count: row.count,
      amount: money(row.amount),
    })),
    byAgency: agencyRows.map((row) => ({
      agencyId: row.agencyId,
      bucket: row.bucket,
      count: row.count,
      amount: money(row.amount),
    })),
  };
  const csvRows: unknown[][] = [["agencyId", "bucket", "count", "amount"]];
  for (const row of agencyRows) {
    csvRows.push([row.agencyId, row.bucket, row.count, money(row.amount)]);
  }
  for (const row of bucketRows) {
    csvRows.push(["", row.bucket, row.count, money(row.amount)]);
  }
  return { json, rows: csvRows };
}

function computeDisbursements(input: JsonRecord): ReportComputation {
  const disbursements = asArray(input.disbursements);
  const carriers = new Map(asArray(input.carriers).map((row) => [String(row.id ?? ""), row]));
  const byStatus = new Map<string, { status: string; count: number; amount: Rational }>();
  const byCarrier = new Map<string, { carrierId: string; carrierName: string; count: number; amount: Rational }>();
  const rows: unknown[][] = [["id", "contractId", "carrierId", "carrierName", "status", "method", "scheduledDate", "amount"]];
  for (const entry of disbursements) {
    const status = String(entry.status ?? "");
    const amount = toRat(entry.amount);
    const statusRow = byStatus.get(status) ?? { status, count: 0, amount: rational(0n) };
    statusRow.count += 1;
    statusRow.amount = add(statusRow.amount, amount);
    byStatus.set(status, statusRow);
    const carrierId = String(entry.carrierId ?? "");
    const carrier = carriers.get(carrierId) ?? {};
    const carrierRow = byCarrier.get(carrierId) ?? {
      carrierId,
      carrierName: String(carrier.name ?? ""),
      count: 0,
      amount: rational(0n),
    };
    carrierRow.count += 1;
    carrierRow.amount = add(carrierRow.amount, amount);
    byCarrier.set(carrierId, carrierRow);
    rows.push([
      entry.id ?? "",
      entry.contractId ?? "",
      carrierId,
      carrierRow.carrierName,
      status,
      entry.disbursementMethod ?? entry.method ?? "",
      entry.scheduledDate ?? "",
      money(amount),
    ]);
  }
  const statusRows = [...byStatus.values()].sort((a, b) => a.status.localeCompare(b.status));
  const carrierRows = [...byCarrier.values()].sort((a, b) => a.carrierId.localeCompare(b.carrierId));
  const json: JsonRecord = {
    reportType: "premium-finance:disbursements",
    companyId: String(input.companyId ?? ""),
    generatedAt: String(input.generatedAt ?? ""),
    byStatus: statusRows.map((row) => ({
      status: row.status,
      count: row.count,
      amount: money(row.amount),
    })),
    byCarrier: carrierRows.map((row) => ({
      carrierId: row.carrierId,
      carrierName: row.carrierName,
      count: row.count,
      amount: money(row.amount),
    })),
  };
  return { json, rows };
}

function reportTitle(reportType: ReportType): string {
  if (reportType === "premium-finance:portfolio") return "Premium Finance Portfolio";
  if (reportType === "premium-finance:aging") return "Premium Finance Aging";
  return "Carrier Disbursements";
}

function computeReport(reportType: ReportType, input: JsonRecord): ReportComputation {
  if (reportType === "premium-finance:portfolio") return computePortfolio(input);
  if (reportType === "premium-finance:aging") return computeAging(input);
  return computeDisbursements(input);
}

export function renderReport(
  reportType: ReportType | string,
  format: ReportFormat | string,
  input: unknown,
): ReportRenderResult {
  if (!(REPORT_TYPES as readonly string[]).includes(reportType)) {
    throw new PfError("E_PF_CLI_ARGS", "Unknown report type", {
      field: "reportType",
      reason: "unknown_report_type",
    });
  }
  if (format !== "json" && format !== "html" && format !== "csv") {
    throw new PfError("E_PF_CLI_ARGS", "Unsupported report format", {
      field: "format",
      reason: "unsupported_report_format",
    });
  }
  const type = reportType as ReportType;
  const reportFormat = format as ReportFormat;
  const payload = asRecord(input);
  const computed = computeReport(type, payload);
  let content: string;
  let contentType: string;
  if (reportFormat === "json") {
    content = serializeCanonicalJson(computed.json);
    contentType = "application/json";
  } else if (reportFormat === "csv") {
    content = renderCsv(computed.rows);
    contentType = "text/csv; charset=utf-8";
  } else {
    const header = computed.rows[0] ?? [];
    const body = computed.rows.slice(1);
    const columns = header.map((label, index) => ({
      label: String(label),
      field: `c${index}`,
    }));
    const rows = body.map((row) => {
      const out: Record<string, unknown> = {};
      row.forEach((cell, index) => {
        out[`c${index}`] = cell;
      });
      return out;
    });
    const rendered = renderSafeDocument({
      title: reportTitle(type),
      subtitle: `Company ${String(payload.companyId ?? "")} · generated ${String(payload.generatedAt ?? "")}`,
      lines: [],
      table: { columns, rows },
    });
    content = rendered.html;
    contentType = "text/html; charset=utf-8";
  }
  const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
  return { content, contentType, sha256, reportType: type, format: reportFormat };
}
