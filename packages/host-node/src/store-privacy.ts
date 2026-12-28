// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — ACH authorizations, sealed payment notices, contact inquiries,
// retention redaction, PII key rotation and immutable notice issuance.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  assertPositiveMoney,
  calculateCancellationSchedule,
  formatRationalDecimal,
  serializeCanonicalJson,
  type JurisdictionRuleSet,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import {
  NOTICE_TYPES,
  TEMPLATE_VERSION,
  renderNoticeFromSnapshot,
  type NoticeType,
} from "@shing.wong/sure-premium-finance-documents";
import type { PfExecutionContext } from "./tx-context.js";
import { assertPfExecutionContext } from "./tx-context.js";
import {
  loadContractRow,
  mapInstallmentRow,
  mapPolicyRow,
  nowIso,
  sealText,
  unsealText,
  vaultFor,
} from "./store-core.js";
import {
  addDaysIso,
  argError,
  asRational,
  assertAuthorized,
  conflict,
  insertRow,
  invalidState,
  isoDatePart,
  newId,
  scopeDenied,
  notFound,
  num,
  parseJsonColumn,
  rationalParams,
  readRational,
  requireIsoDate,
  requireNonEmptyString,
  requireOptionalString,
  sha256Text,
  str,
  type DbRow,
} from "./util.js";
import { assertNoPan, isValidAbaRoutingNumber } from "./pan-guard.js";

function vaultKeyId(ctx: PfExecutionContext): string {
  return vaultFor(ctx).getPrimaryKeyId();
}

function hashClientIp(clientIp: string | null | undefined): string {
  return sha256Text(`sure-pf-client-ip:${clientIp ?? "anonymous"}`);
}

function assertTextLengths(value: unknown, maxLength = 2000, path = ""): void {
  if (typeof value === "string") {
    if (value.length > maxLength) {
      argError("Text field exceeds maximum length", { field: path, reason: "text_too_long", maxLength });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertTextLengths(entry, maxLength, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      assertTextLengths(entry, maxLength, path ? `${path}.${key}` : key);
    }
  }
}

function assertAllowedFields(input: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const set = new Set(allowed);
  for (const key of Object.keys(input)) {
    if (!set.has(key)) {
      argError("Unknown field in submission payload", {
        field: key,
        reason: "unknown_field",
        payload: label,
      });
    }
  }
}

function stripIdempotency(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "idempotencyKey" || key === "idempotency_key") continue;
    if (value !== undefined) out[key] = value;
  }
  return out;
}

async function findPaymentNoticeByKey(
  ctx: PfExecutionContext,
  key: string,
): Promise<DbRow | null> {
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_payment_notices WHERE company_id = ? AND idempotency_key = ?",
    [ctx.companyId, key],
  );
  return rows[0] ?? null;
}

async function findNoticeRequestSha(
  ctx: PfExecutionContext,
  noticeId: string,
): Promise<string | null> {
  const rows = await ctx.tx.query(
    "SELECT redacted_summary_json FROM pf_submission_audit_log WHERE company_id = ? AND submission_type = 'payment_notice' AND submission_id = ? ORDER BY created_at",
    [ctx.companyId, noticeId],
  );
  for (const row of rows) {
    const summary = parseJsonColumn(row.redacted_summary_json) as Record<string, unknown>;
    if (typeof summary?.requestSha256 === "string") return summary.requestSha256;
  }
  return null;
}

export function mapPaymentNoticeRow(row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    contractId: row.contract_id === null || row.contract_id === undefined ? null : str(row.contract_id),
    achAuthorizationId: row.ach_authorization_id === null || row.ach_authorization_id === undefined ? null : str(row.ach_authorization_id),
    dataClassification: str(row.data_classification),
    amount: readRational(row, "amount"),
    accountLast4: row.account_last4 === null || row.account_last4 === undefined ? null : str(row.account_last4),
    accountLookupTokenHash: str(row.account_lookup_token_hash),
    piiKeyId: row.pii_key_id === null || row.pii_key_id === undefined ? null : str(row.pii_key_id),
    retentionExpiresAt: str(row.retention_expires_at),
    redactedAt: row.redacted_at === null || row.redacted_at === undefined ? null : str(row.redacted_at),
    status: str(row.status),
    idempotencyKey: str(row.idempotency_key),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapAchAuthRow(row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    contractId: str(row.contract_id),
    borrowerId: str(row.borrower_id),
    authorizationMethod: str(row.authorization_method),
    consentVersion: str(row.consent_version),
    consentTextSha256: str(row.consent_text_sha256),
    authorizedAt: str(row.authorized_at),
    clientIpHash: row.client_ip_hash === null || row.client_ip_hash === undefined ? null : str(row.client_ip_hash),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : str(row.revoked_at),
    createdAt: str(row.created_at),
  };
}

function mapContactInquiryRow(ctx: PfExecutionContext, row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    inquiryType: str(row.inquiry_type),
    contactName: unsealText(ctx, "pf_contact_inquiries", "contact_name_enc", row.contact_name_enc),
    email: unsealText(ctx, "pf_contact_inquiries", "email_enc", row.email_enc),
    phone: unsealText(ctx, "pf_contact_inquiries", "phone_enc", row.phone_enc),
    message: unsealText(ctx, "pf_contact_inquiries", "message_enc", row.message_enc),
    piiKeyId: row.pii_key_id === null || row.pii_key_id === undefined ? null : str(row.pii_key_id),
    retentionExpiresAt: str(row.retention_expires_at),
    redactedAt: row.redacted_at === null || row.redacted_at === undefined ? null : str(row.redacted_at),
    status: str(row.status),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export async function recordAchAuthorization(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:post");
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const contractRow = await loadContractRow(ctx, contractId);
  const borrowerId = String(input.borrowerId ?? input.borrower_id ?? contractRow.borrower_id);
  const method = String(input.authorizationMethod ?? input.authorization_method ?? "web_portal");
  if (!["web_portal", "public_notice", "signed_form"].includes(method)) {
    argError("Invalid ACH authorization method", { field: "authorizationMethod" });
  }
  const consentVersion = requireOptionalString(input.consentVersion ?? input.consent_version, "consentVersion", 64) ?? "1.0";
  const consentText = requireOptionalString(input.consentText ?? input.consent_text, "consentText", 2000) ?? "";
  const clientIp = requireOptionalString(input.clientIp ?? input.client_ip, "clientIp", 200);
  const id = newId("ach");
  const now = nowIso(ctx);
  await insertRow(ctx.tx, "pf_ach_authorizations", {
    id,
    company_id: ctx.companyId,
    contract_id: contractId,
    borrower_id: borrowerId,
    authorization_method: method,
    consent_version: consentVersion,
    consent_text_sha256: sha256Text(consentText || consentVersion),
    authorized_at: String(input.authorizedAt ?? input.authorized_at ?? now),
    client_ip_hash: hashClientIp(clientIp),
    revoked_at: null,
    created_at: now,
  });
  const row = (await ctx.tx.query("SELECT * FROM pf_ach_authorizations WHERE id = ? AND company_id = ?", [id, ctx.companyId]))[0]!;
  return mapAchAuthRow(row);
}

export async function revokeAchAuthorization(
  ctx: PfExecutionContext,
  authId: string,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:post");
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_ach_authorizations WHERE id = ? AND company_id = ?",
    [authId, ctx.companyId],
  );
  const row = rows[0];
  if (!row) notFound("ACH authorization not found", { authId });
  await loadContractRow(ctx, str(row.contract_id));
  const revokedAt = row.revoked_at === null || row.revoked_at === undefined ? nowIso(ctx) : String(row.revoked_at);
  await ctx.tx.execute(
    "UPDATE pf_ach_authorizations SET revoked_at = ? WHERE id = ? AND company_id = ?",
    [revokedAt, authId, ctx.companyId],
  );
  const updated = (await ctx.tx.query("SELECT * FROM pf_ach_authorizations WHERE id = ? AND company_id = ?", [authId, ctx.companyId]))[0]!;
  return mapAchAuthRow(updated);
}

export async function listAchAuthorizations(
  ctx: PfExecutionContext,
  contractId: string,
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:read");
  await loadContractRow(ctx, contractId);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_ach_authorizations WHERE company_id = ? AND contract_id = ? ORDER BY created_at, id",
    [ctx.companyId, contractId],
  );
  return rows.map(mapAchAuthRow);
}

const PAYMENT_NOTICE_FIELDS = [
  "idempotencyKey",
  "idempotency_key",
  "contractId",
  "contract_id",
  "achAuthorizationId",
  "ach_authorization_id",
  "dataClassification",
  "data_classification",
  "amount",
  "routingNumber",
  "routing_number",
  "accountNumber",
  "account_number",
  "payerName",
  "payer_name",
  "authorizationMethod",
  "authorization_method",
  "consentVersion",
  "consent_version",
  "consentText",
  "consent_text",
  "clientIp",
  "client_ip",
  "retentionExpiresAt",
  "retention_expires_at",
] as const;

export async function submitPaymentNotice(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertNoPan(input);
  assertAllowedFields(input, PAYMENT_NOTICE_FIELDS, "payment_notice");
  assertTextLengths(input, 2000);
  const idempotencyKey = input.idempotencyKey ?? input.idempotency_key;
  if (!idempotencyKey || typeof idempotencyKey !== "string") {
    argError("Explicit idempotencyKey is required", { field: "idempotencyKey", reason: "missing_idempotency_key" });
  }
  const requestSha = sha256Text(serializeCanonicalJson(stripIdempotency(input)));
  const existing = await findPaymentNoticeByKey(ctx, idempotencyKey);
  if (existing) {
    const storedSha = await findNoticeRequestSha(ctx, str(existing.id));
    if (storedSha && storedSha !== requestSha) {
      conflict("Idempotency key reused with a different payload", { reason: "idempotency_payload_mismatch" });
    }
    return { ...mapPaymentNoticeRow(existing), replayed: true };
  }
  const dataClassification = String(input.dataClassification ?? input.data_classification ?? "ach_payment_notice");
  if (!["ach_payment_notice", "check_notice"].includes(dataClassification)) {
    argError("Invalid data classification", { field: "dataClassification" });
  }
  const contractIdRaw = input.contractId ?? input.contract_id ?? null;
  let contractRow: DbRow | null = null;
  if (contractIdRaw !== null) {
    contractRow = await loadContractRow(ctx, String(contractIdRaw));
  }
  if (dataClassification === "ach_payment_notice" && !contractRow) {
    argError("contractId is required for an ACH payment notice", { field: "contractId" });
  }
  if (input.amount === undefined || input.amount === null) argError("amount is required", { field: "amount" });
  const amount = asRational(input.amount, "amount");
  assertPositiveMoney(amount, "amount");
  const routingNumber = requireOptionalString(input.routingNumber ?? input.routing_number, "routingNumber", 32);
  const accountNumber = requireOptionalString(input.accountNumber ?? input.account_number, "accountNumber", 32);
  const payerName = requireOptionalString(input.payerName ?? input.payer_name, "payerName", 200);
  let achAuthorizationId: string | null =
    input.achAuthorizationId ?? input.ach_authorization_id ?? null;
  if (achAuthorizationId !== null) achAuthorizationId = String(achAuthorizationId);
  const clientIp = requireOptionalString(input.clientIp ?? input.client_ip, "clientIp", 200);
  if (dataClassification === "ach_payment_notice") {
    if (!routingNumber || !accountNumber || !payerName) {
      argError("ACH payment notice requires routingNumber, accountNumber and payerName", {
        reason: "missing_ach_fields",
      });
    }
    if (!isValidAbaRoutingNumber(routingNumber)) {
      argError("Invalid ABA routing number", { field: "routingNumber", reason: "invalid_aba_routing_number" });
    }
    if (!/^\d{4,20}$/.test(accountNumber)) {
      argError("Invalid account number", { field: "accountNumber", reason: "invalid_account_number" });
    }
    if (achAuthorizationId) {
      const authRows = await ctx.tx.query(
        "SELECT * FROM pf_ach_authorizations WHERE id = ? AND company_id = ?",
        [achAuthorizationId, ctx.companyId],
      );
      const auth = authRows[0];
      if (!auth || auth.revoked_at !== null) {
        throw new PfError("E_PF_ACH_AUTH_REQUIRED", "Active ACH authorization is required", {
          reason: "ach_authorization_required",
        });
      }
      if (contractRow && str(auth.contract_id) !== str(contractRow.id)) {
        throw new PfError("E_PF_ACH_AUTH_REQUIRED", "ACH authorization does not match contract", {
          reason: "ach_authorization_required",
        });
      }
      if (!contractRow) contractRow = await loadContractRow(ctx, str(auth.contract_id));
    } else {
      const consentVersion = requireOptionalString(input.consentVersion ?? input.consent_version, "consentVersion", 64);
      const consentText = requireOptionalString(input.consentText ?? input.consent_text, "consentText", 2000);
      if (!consentVersion || !consentText) {
        throw new PfError("E_PF_ACH_AUTH_REQUIRED", "Active ACH authorization or inline consent is required", {
          reason: "ach_authorization_required",
        });
      }
      const authId = newId("ach");
      const now = nowIso(ctx);
      await insertRow(ctx.tx, "pf_ach_authorizations", {
        id: authId,
        company_id: ctx.companyId,
        contract_id: str(contractRow!.id),
        borrower_id: str(contractRow!.borrower_id),
        authorization_method: String(input.authorizationMethod ?? input.authorization_method ?? "web_portal"),
        consent_version: consentVersion,
        consent_text_sha256: sha256Text(consentText),
        authorized_at: now,
        client_ip_hash: hashClientIp(clientIp),
        revoked_at: null,
        created_at: now,
      });
      achAuthorizationId = authId;
    }
  } else if (achAuthorizationId) {
    const authRows = await ctx.tx.query(
      "SELECT * FROM pf_ach_authorizations WHERE id = ? AND company_id = ?",
      [achAuthorizationId, ctx.companyId],
    );
    if (!authRows[0]) notFound("ACH authorization not found", { achAuthorizationId });
  }
  const routingEnc = routingNumber ? sealText(ctx, "pf_payment_notices", "routing_enc", routingNumber) : null;
  const accountEnc = accountNumber ? sealText(ctx, "pf_payment_notices", "account_enc", accountNumber) : null;
  const payerNameEnc = payerName ? sealText(ctx, "pf_payment_notices", "payer_name_enc", payerName) : null;
  const hasPii = Boolean(routingEnc || accountEnc || payerNameEnc);
  const noticeId = newId("pn");
  const now = nowIso(ctx);
  const retentionRaw = input.retentionExpiresAt ?? input.retention_expires_at;
  const retentionExpiresAt =
    retentionRaw === undefined || retentionRaw === null
      ? addDaysIso(ctx.now, 90)
      : requireNonEmptyString(retentionRaw, "retentionExpiresAt", 64);
  const accountLookupTokenHash = accountNumber
    ? sha256Text(`sure-pf-account:${ctx.companyId}:${accountNumber}`)
    : sha256Text(`${str(contractRow?.id ?? "none")}:${idempotencyKey}`);
  const clientIpHash = hashClientIp(clientIp);
  await insertRow(ctx.tx, "pf_payment_notices", {
    id: noticeId,
    company_id: ctx.companyId,
    contract_id: contractRow ? str(contractRow.id) : null,
    account_lookup_token_hash: accountLookupTokenHash,
    ach_authorization_id: achAuthorizationId,
    data_classification: dataClassification,
    ...rationalParams("amount", amount),
    routing_enc: routingEnc,
    account_enc: accountEnc,
    account_last4: accountNumber ? accountNumber.slice(-4) : null,
    payer_name_enc: payerNameEnc,
    pii_key_id: hasPii ? vaultKeyId(ctx) : null,
    retention_expires_at: retentionExpiresAt,
    redacted_at: null,
    status: "received",
    idempotency_key: idempotencyKey,
    created_at: now,
    updated_at: now,
  });
  await insertRow(ctx.tx, "pf_submission_audit_log", {
    id: newId("aud"),
    company_id: ctx.companyId,
    submission_type: "payment_notice",
    submission_id: noticeId,
    client_ip_hash: clientIpHash,
    event_type: "payment_notice.received",
    redacted_summary_json: serializeCanonicalJson({
      requestSha256: requestSha,
      dataClassification,
      status: "received",
      amount,
    }),
    created_at: now,
  });
  const row = (
    await ctx.tx.query("SELECT * FROM pf_payment_notices WHERE id = ? AND company_id = ?", [noticeId, ctx.companyId])
  )[0]!;
  return { ...mapPaymentNoticeRow(row), replayed: false };
}

const CONTACT_FIELDS = [
  "inquiryType",
  "inquiry_type",
  "contactName",
  "contact_name",
  "email",
  "phone",
  "message",
  "clientIp",
  "client_ip",
  "retentionExpiresAt",
  "retention_expires_at",
] as const;

export async function submitContactInquiry(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertNoPan(input);
  assertAllowedFields(input, CONTACT_FIELDS, "contact_inquiry");
  assertTextLengths(input, 2000);
  const inquiryType = String(input.inquiryType ?? input.inquiry_type ?? "general");
  if (!["general", "quote_request", "agency_onboarding", "billing"].includes(inquiryType)) {
    argError("Invalid inquiry type", { field: "inquiryType" });
  }
  const contactName = requireNonEmptyString(input.contactName ?? input.contact_name, "contactName", 200);
  const email = requireNonEmptyString(input.email, "email", 320);
  const phone = requireOptionalString(input.phone, "phone", 64);
  const message = requireNonEmptyString(input.message, "message", 2000);
  const clientIp = requireOptionalString(input.clientIp ?? input.client_ip, "clientIp", 200);
  const id = newId("ci");
  const now = nowIso(ctx);
  const contactEnc = sealText(ctx, "pf_contact_inquiries", "contact_name_enc", contactName);
  const emailEnc = sealText(ctx, "pf_contact_inquiries", "email_enc", email);
  const phoneEnc = phone ? sealText(ctx, "pf_contact_inquiries", "phone_enc", phone) : null;
  const messageEnc = sealText(ctx, "pf_contact_inquiries", "message_enc", message);
  const retentionRaw = input.retentionExpiresAt ?? input.retention_expires_at;
  const retentionExpiresAt =
    retentionRaw === undefined || retentionRaw === null
      ? addDaysIso(ctx.now, 180)
      : requireNonEmptyString(retentionRaw, "retentionExpiresAt", 64);
  await insertRow(ctx.tx, "pf_contact_inquiries", {
    id,
    company_id: ctx.companyId,
    inquiry_type: inquiryType,
    contact_name_enc: contactEnc,
    email_enc: emailEnc,
    phone_enc: phoneEnc,
    message_enc: messageEnc,
    pii_key_id: vaultKeyId(ctx),
    retention_expires_at: retentionExpiresAt,
    redacted_at: null,
    status: "new",
    created_at: now,
    updated_at: now,
  });
  await insertRow(ctx.tx, "pf_submission_audit_log", {
    id: newId("aud"),
    company_id: ctx.companyId,
    submission_type: "contact_inquiry",
    submission_id: id,
    client_ip_hash: hashClientIp(clientIp),
    event_type: "contact_inquiry.received",
    redacted_summary_json: serializeCanonicalJson({ inquiryType, status: "new" }),
    created_at: now,
  });
  const row = (
    await ctx.tx.query("SELECT * FROM pf_contact_inquiries WHERE id = ? AND company_id = ?", [id, ctx.companyId])
  )[0]!;
  return mapContactInquiryRow(ctx, row);
}

export async function listContactInquiries(
  ctx: PfExecutionContext,
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:report:read");
  const roles = ctx.actorRoles ?? [];
  if (roles.length > 0 && roles.every((role) => role === "pf_agent")) {
    throw new PfError("E_PF_AUTH_DENIED", "Contact inquiries are internal only", {
      reason: "portal_report_forbidden",
    });
  }
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_contact_inquiries WHERE company_id = ? ORDER BY created_at DESC, id",
    [ctx.companyId],
  );
  return rows.map((row) => mapContactInquiryRow(ctx, row));
}

export async function redactExpiredSubmissions(
  ctx: PfExecutionContext,
  input: string | Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:admin:manage", { mfa: true });
  const asOfIso =
    typeof input === "string"
      ? input
      : String(input?.asOfIso ?? input?.asOf ?? input?.as_of ?? nowIso(ctx));
  const now = nowIso(ctx);
  const paymentRows = await ctx.tx.query(
    "SELECT * FROM pf_payment_notices WHERE company_id = ? AND status <> 'redacted' AND retention_expires_at <= ? ORDER BY id",
    [ctx.companyId, asOfIso],
  );
  for (const row of paymentRows) {
    await ctx.tx.execute(
      `UPDATE pf_payment_notices
       SET routing_enc = NULL, account_enc = NULL, payer_name_enc = NULL, pii_key_id = NULL,
           redacted_at = ?, status = 'redacted', updated_at = ?
       WHERE id = ? AND company_id = ?`,
      [asOfIso, now, str(row.id), ctx.companyId],
    );
    await insertRow(ctx.tx, "pf_submission_audit_log", {
      id: newId("aud"),
      company_id: ctx.companyId,
      submission_type: "payment_notice",
      submission_id: str(row.id),
      client_ip_hash: hashClientIp(null),
      event_type: "retention.redacted",
      redacted_summary_json: serializeCanonicalJson({ submissionId: str(row.id), redactedAt: asOfIso }),
      created_at: now,
    });
  }
  const contactRows = await ctx.tx.query(
    "SELECT * FROM pf_contact_inquiries WHERE company_id = ? AND status <> 'redacted' AND retention_expires_at <= ? ORDER BY id",
    [ctx.companyId, asOfIso],
  );
  for (const row of contactRows) {
    await ctx.tx.execute(
      `UPDATE pf_contact_inquiries
       SET contact_name_enc = NULL, email_enc = NULL, phone_enc = NULL, message_enc = NULL,
           pii_key_id = NULL, redacted_at = ?, status = 'redacted', updated_at = ?
       WHERE id = ? AND company_id = ?`,
      [asOfIso, now, str(row.id), ctx.companyId],
    );
    await insertRow(ctx.tx, "pf_submission_audit_log", {
      id: newId("aud"),
      company_id: ctx.companyId,
      submission_type: "contact_inquiry",
      submission_id: str(row.id),
      client_ip_hash: hashClientIp(null),
      event_type: "retention.redacted",
      redacted_summary_json: serializeCanonicalJson({ submissionId: str(row.id), redactedAt: asOfIso }),
      created_at: now,
    });
  }
  return {
    asOfIso,
    paymentNoticesRedacted: paymentRows.length,
    contactInquiriesRedacted: contactRows.length,
  };
}

const PII_TABLES: readonly {
  readonly table: string;
  readonly columns: readonly string[];
  readonly hasVersion: boolean;
  readonly nonRedacted: boolean;
}[] = [
  { table: "pf_agencies", columns: ["email_enc", "phone_enc", "address_json_enc"], hasVersion: true, nonRedacted: false },
  { table: "pf_borrowers", columns: ["tin_enc", "email_enc", "phone_enc", "address_json_enc"], hasVersion: true, nonRedacted: false },
  { table: "pf_payment_notices", columns: ["routing_enc", "account_enc", "payer_name_enc"], hasVersion: false, nonRedacted: true },
  { table: "pf_contact_inquiries", columns: ["contact_name_enc", "email_enc", "phone_enc", "message_enc"], hasVersion: false, nonRedacted: true },
];

export async function canRetirePiiKey(
  ctx: PfExecutionContext,
  keyId: string,
): Promise<{ readonly canRetire: boolean; readonly activeRowCount: number }> {
  let activeRowCount = 0;
  for (const spec of PII_TABLES) {
    const rows = await ctx.tx.query(
      spec.nonRedacted
        ? `SELECT id FROM ${spec.table} WHERE pii_key_id = ? AND status <> 'redacted'`
        : `SELECT id FROM ${spec.table} WHERE pii_key_id = ?`,
      [keyId],
    );
    activeRowCount += rows.length;
  }
  return { canRetire: activeRowCount === 0, activeRowCount };
}

export async function retirePiiKey(
  ctx: PfExecutionContext,
  keyId: string,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:admin:manage", { mfa: true });
  const status = await canRetirePiiKey(ctx, keyId);
  if (!status.canRetire) {
    conflict("PII key still has active encrypted rows", {
      reason: "active_pii_rows_remain",
      keyId,
      activeRowCount: status.activeRowCount,
    });
  }
  vaultFor(ctx).removeKey(keyId);
  return { retired: true, keyId };
}

export async function rotatePiiKeys(
  ctx: PfExecutionContext,
  input: { readonly targetKeyId?: string } | string,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:admin:manage", { mfa: true });
  const targetKeyId = typeof input === "string" ? input : input.targetKeyId;
  if (!targetKeyId) argError("targetKeyId is required", { field: "targetKeyId" });
  const vault = vaultFor(ctx);
  if (!vault.hasKey(targetKeyId)) {
    argError("Target PII key is not in the keyring", { field: "targetKeyId", reason: "unknown_pii_key" });
  }
  const now = nowIso(ctx);
  const counts: Record<string, number> = {};
  for (const spec of PII_TABLES) {
    const rows = await ctx.tx.query(
      spec.nonRedacted
        ? `SELECT * FROM ${spec.table} WHERE company_id = ? AND pii_key_id IS NOT NULL AND pii_key_id <> ? AND status <> 'redacted' ORDER BY id`
        : `SELECT * FROM ${spec.table} WHERE company_id = ? AND pii_key_id IS NOT NULL AND pii_key_id <> ? ORDER BY id`,
      [ctx.companyId, targetKeyId],
    );
    let count = 0;
    for (const row of rows) {
      const updates: Record<string, unknown> = { pii_key_id: targetKeyId };
      for (const column of spec.columns) {
        const encrypted = row[column];
        if (encrypted === null || encrypted === undefined) continue;
        const plaintext = vault.unseal(ctx.companyId, spec.table, column, String(encrypted));
        updates[column] = vault.sealWithKey(targetKeyId, ctx.companyId, spec.table, column, plaintext);
      }
      if (spec.hasVersion) {
        const version = num(row.version, 1);
        const keys = Object.keys(updates);
        const sets = keys.map((key) => `${key} = ?`).join(", ");
        const result = await ctx.tx.execute(
          `UPDATE ${spec.table} SET ${sets}, version = ?, updated_at = ? WHERE id = ? AND company_id = ? AND version = ?`,
          [...keys.map((key) => updates[key]), version + 1, now, str(row.id), ctx.companyId, version],
        );
        if (result.rowCount !== 1) conflict("PII rotation version conflict", { table: spec.table, id: str(row.id) });
      } else {
        const keys = Object.keys(updates);
        const sets = keys.map((key) => `${key} = ?`).join(", ");
        await ctx.tx.execute(
          `UPDATE ${spec.table} SET ${sets}, updated_at = ? WHERE id = ? AND company_id = ?`,
          [...keys.map((key) => updates[key]), now, str(row.id), ctx.companyId],
        );
      }
      count += 1;
    }
    counts[spec.table] = count;
  }
  vault.setPrimaryKey(targetKeyId);
  return {
    targetKeyId,
    rotated: counts,
    totalRows: Object.values(counts).reduce((sum, value) => sum + value, 0),
  };
}

function jurisdictionNoticeText(jurisdictionCode: string): string {
  switch (jurisdictionCode) {
    case "US-LA":
      return "Louisiana premium finance disclosure under La. R.S. 9:3509, 9:3519, 9:3527, 9:3530, and 9:3550. Consumer notices and cancellation rights apply.";
    case "US-MS":
      return "Mississippi premium finance disclosure under Miss. Code Ann. Titles 81-21-15 through 81-21-21. Refund and cancellation rights apply.";
    case "US-TX":
      return "Texas premium finance disclosure under Tex. Fin. Code Chapter 342 and Tex. Ins. Code Chapter 651. Regulated rates and cancellation notice rights apply.";
    case "US-FL":
      return "Florida premium finance disclosure under Fla. Stat. §§ 627.840, 627.841, 627.848, and § 201.08(1)(a). Statutory interest base and cancellation rights apply.";
    default:
      return "Generic controlled-preview premium finance disclosure modeled on Regulation Z (12 CFR Part 1026) and Appendix J. Not for production use without legal approval.";
  }
}

function cancellationCitation(jurisdictionCode: string): string {
  switch (jurisdictionCode) {
    case "US-LA":
      return "La. R.S. 9:3550(G)";
    case "US-MS":
      return "Miss. Code Ann. § 81-21-19";
    case "US-TX":
      return "Tex. Ins. Code § 651.161";
    case "US-FL":
      return "Fla. Stat. § 627.848";
    default:
      return "Regulation Z / JSON controlled-preview policy";
  }
}

function money(r: Rational): string {
  return formatRationalDecimal(r, 2);
}

export function mapNoticeRow(row: DbRow): Record<string, unknown> {
  const snapshotRaw = typeof row.snapshot_json === "string" ? row.snapshot_json : serializeCanonicalJson(parseJsonColumn(row.snapshot_json));
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    contractId: str(row.contract_id),
    noticeType: str(row.notice_type),
    templateVersion: str(row.template_version),
    jurisdictionCode: str(row.jurisdiction_code),
    snapshot: parseJsonColumn(row.snapshot_json),
    snapshotJson: snapshotRaw,
    renderedSha256: str(row.rendered_sha256),
    issuedAt: str(row.issued_at),
    sentAt: row.sent_at === null || row.sent_at === undefined ? null : str(row.sent_at),
    createdBy: row.created_by === null || row.created_by === undefined ? null : str(row.created_by),
    createdAt: str(row.created_at),
  };
}

async function issueNoticeSnapshot(
  ctx: PfExecutionContext,
  contractRow: DbRow,
  noticeType: NoticeType,
  issuedAt: string,
): Promise<Record<string, unknown>> {
  const contractId = str(contractRow.id);
  const jurisdictionCode = str(contractRow.jurisdiction_code);
  const agencyRows = await ctx.tx.query(
    "SELECT id, agency_code, name, state_code, license_number FROM pf_agencies WHERE id = ? AND company_id = ?",
    [str(contractRow.agency_id), ctx.companyId],
  );
  const agency = agencyRows[0] ?? {};
  const borrowerRows = await ctx.tx.query(
    "SELECT id, borrower_code, legal_name, borrower_type, state_code FROM pf_borrowers WHERE id = ? AND company_id = ?",
    [str(contractRow.borrower_id), ctx.companyId],
  );
  const borrower = borrowerRows[0] ?? {};
  const policyRows = await ctx.tx.query(
    `SELECT p.*, c.name AS carrier_name, c.carrier_code AS carrier_code
     FROM pf_policies p
     LEFT JOIN pf_carriers c ON c.id = p.carrier_id AND c.company_id = p.company_id
     WHERE p.company_id = ? AND p.contract_id = ? ORDER BY p.policy_number, p.id`,
    [ctx.companyId, contractId],
  );
  const installmentRows = await ctx.tx.query(
    "SELECT * FROM pf_installments WHERE company_id = ? AND contract_id = ? ORDER BY installment_no",
    [ctx.companyId, contractId],
  );
  const ruleSet: JurisdictionRuleSet = (() => {
    try {
      const parsed = JSON.parse(str(contractRow.rule_params_snapshot_json));
      return parsed;
    } catch {
      return undefined as unknown as JurisdictionRuleSet;
    }
  })();
  const snapshot: Record<string, unknown> = {
    companyId: ctx.companyId,
    issuedAt,
    noticeType,
    templateVersion: TEMPLATE_VERSION,
    jurisdictionNotice: jurisdictionNoticeText(jurisdictionCode),
    contract: {
      id: contractId,
      contractNumber: str(contractRow.contract_number),
      jurisdictionCode,
      effectiveDate: str(contractRow.effective_date),
      firstDueDate: str(contractRow.first_due_date),
      fundedAt: contractRow.funded_at === null || contractRow.funded_at === undefined ? null : str(contractRow.funded_at),
      status: str(contractRow.status),
      installmentCount: num(contractRow.installment_count),
      grossPremium: money(readRational(contractRow, "gross_premium")),
      downPayment: money(readRational(contractRow, "down_payment")),
      amountFinanced: money(readRational(contractRow, "amount_financed")),
      docStampTax: money(readRational(contractRow, "doc_stamp_tax")),
      originationFee: money(readRational(contractRow, "origination_fee")),
      financeCharge: money(readRational(contractRow, "finance_charge")),
      totalOfPayments: money(readRational(contractRow, "total_of_payments")),
      apr: money(readRational(contractRow, "apr")),
      principalBalance: money(readRational(contractRow, "principal_balance")),
      unearnedInterest: money(readRational(contractRow, "unearned_interest")),
    },
    agency: {
      id: str(agency.id),
      agencyCode: str(agency.agency_code),
      name: str(agency.name),
      stateCode: str(agency.state_code),
      licenseNumber: agency.license_number === null || agency.license_number === undefined ? null : str(agency.license_number),
    },
    borrower: {
      id: str(borrower.id),
      borrowerCode: str(borrower.borrower_code),
      legalName: str(borrower.legal_name),
      borrowerType: str(borrower.borrower_type),
      stateCode: str(borrower.state_code),
    },
    policies: policyRows.map((row) => ({
      policyNumber: str(row.policy_number),
      carrierName: str(row.carrier_name),
      carrierCode: str(row.carrier_code),
      lineOfBusiness: str(row.line_of_business),
      effectiveDate: str(row.effective_date),
      expirationDate: str(row.expiration_date),
      grossPremium: money(readRational(row, "gross_premium")),
      downPayment: money(readRational(row, "down_payment")),
    })),
    installments: installmentRows.map((row) => ({
      installmentNo: num(row.installment_no),
      dueDate: str(row.due_date),
      scheduledPrincipal: money(readRational(row, "scheduled_principal")),
      scheduledInterest: money(readRational(row, "scheduled_interest")),
      scheduledTotal: money(readRational(row, "scheduled_total")),
    })),
  };
  if (noticeType === "intent_to_cancel" || noticeType === "cancellation") {
    const effective = extractRuleSetForNotice(contractRow);
    const noticeMailedDate = isoDatePart(issuedAt);
    const schedule = calculateCancellationSchedule(effective, { noticeMailedDate });
    snapshot.cure = {
      noticeMailedDate,
      effectiveNoticeDays: schedule.effectiveNoticeDays,
      cureDeadlineDate: schedule.cureDeadlineDate,
      earliestCancellationEffectiveDate: schedule.earliestCancellationEffectiveDate,
      citation: cancellationCitation(jurisdictionCode),
    };
    if (noticeType === "cancellation") {
      snapshot.cancellation = { cancellationDate: noticeMailedDate };
      if (schedule.carrierForwardDeadline) {
        snapshot.forwarding = {
          businessDaysCount: schedule.carrierForwardDeadline.businessDaysCount,
          latestForwardDate: schedule.carrierForwardDeadline.latestForwardDate,
        };
      }
    }
  }
  return snapshot;
}

function extractRuleSetForNotice(contractRow: DbRow): JurisdictionRuleSet {
  const parsed = parseJsonColumn(contractRow.rule_params_snapshot_json) as Record<string, unknown>;
  const rawRuleSet = parsed?.ruleSet ?? parsed;
  return reviveRuleSetValue(rawRuleSet) as unknown as JurisdictionRuleSet;
}

function reviveRuleSetValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reviveRuleSetValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).length === 2 &&
      typeof record.num === "string" &&
      typeof record.denom === "string"
    ) {
      try {
        return { num: BigInt(record.num), denom: BigInt(record.denom) };
      } catch {
        return value;
      }
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) out[key] = reviveRuleSetValue(entry);
    return out;
  }
  return value;
}

export async function issueNotice(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:notice:issue");
  const contractId = requireNonEmptyString(input.contractId ?? input.contract_id, "contractId", 200);
  const noticeType = String(input.noticeType ?? input.notice_type ?? "");
  if (!(NOTICE_TYPES as readonly string[]).includes(noticeType)) {
    argError("Unknown notice type", { field: "noticeType", reason: "unknown_notice_type" });
  }
  const contractRow = await loadContractRow(ctx, contractId);
  const now = nowIso(ctx);
  const snapshot = await issueNoticeSnapshot(ctx, contractRow, noticeType as NoticeType, now);
  const rendered = renderNoticeFromSnapshot(noticeType, TEMPLATE_VERSION, snapshot);
  const id = newId("ntc");
  const snapshotJson = serializeCanonicalJson(snapshot);
  await insertRow(ctx.tx, "pf_notices", {
    id,
    company_id: ctx.companyId,
    contract_id: contractId,
    notice_type: noticeType,
    template_version: TEMPLATE_VERSION,
    jurisdiction_code: str(contractRow.jurisdiction_code),
    snapshot_json: snapshotJson,
    rendered_sha256: rendered.sha256,
    issued_at: now,
    sent_at: null,
    created_by: ctx.actorId,
    created_at: now,
  });
  const row = (await ctx.tx.query("SELECT * FROM pf_notices WHERE id = ? AND company_id = ?", [id, ctx.companyId]))[0]!;
  return mapNoticeRow(row);
}

export async function renderStoredNotice(
  ctx: PfExecutionContext,
  noticeId: string,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:notice:read");
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_notices WHERE id = ? AND company_id = ?",
    [noticeId, ctx.companyId],
  );
  const row = rows[0];
  if (!row) notFound("Notice not found", { noticeId });
  await loadContractRow(ctx, str(row.contract_id));
  const snapshot = parseJsonColumn(row.snapshot_json);
  const rendered = renderNoticeFromSnapshot(
    str(row.notice_type),
    str(row.template_version),
    snapshot,
  );
  if (rendered.sha256 !== str(row.rendered_sha256)) {
    throw new PfError("E_PF_INTERNAL", "Stored notice re-render hash mismatch", {
      reason: "notice_hash_mismatch",
      noticeId,
    });
  }
  return {
    id: str(row.id),
    contractId: str(row.contract_id),
    noticeType: str(row.notice_type),
    templateVersion: str(row.template_version),
    html: rendered.html,
    sha256: rendered.sha256,
    renderedSha256: str(row.rendered_sha256),
    verified: true,
  };
}

export async function listContractNotices(
  ctx: PfExecutionContext,
  contractId: string,
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:notice:read");
  await loadContractRow(ctx, contractId);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_notices WHERE company_id = ? AND contract_id = ? ORDER BY created_at, id",
    [ctx.companyId, contractId],
  );
  return rows.map(mapNoticeRow);
}

export async function listPaymentNotices(
  ctx: PfExecutionContext,
  filters: Record<string, any> = {},
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:read");
  const rows = await ctx.tx.query(
    `SELECT n.*, c.agency_id AS contract_agency_id,
            a.consent_version AS ach_consent_version,
            a.consent_text_sha256 AS ach_consent_text_sha256,
            a.authorized_at AS ach_authorized_at
     FROM pf_payment_notices n
     LEFT JOIN pf_contracts c ON c.id = n.contract_id AND c.company_id = n.company_id
     LEFT JOIN pf_ach_authorizations a ON a.id = n.ach_authorization_id AND a.company_id = n.company_id
     WHERE n.company_id = ?
     ORDER BY n.created_at DESC, n.id`,
    [ctx.companyId],
  );
  const requestedAgency = filters.agencyId ?? filters.agency_id ?? null;
  if (requestedAgency && ctx.agencyScopes !== undefined && !ctx.agencyScopes.includes(String(requestedAgency))) {
    scopeDenied("Requested agency filter is outside the actor scope", { reason: "agency_scope_denied" });
  }
  return rows
    .filter((row) => {
      if (ctx.agencyScopes === undefined) return true;
      return row.contract_agency_id !== null && row.contract_agency_id !== undefined && ctx.agencyScopes.includes(str(row.contract_agency_id));
    })
    .filter((row) => !requestedAgency || str(row.contract_agency_id) === String(requestedAgency))
    .filter((row) => !filters.contractId || str(row.contract_id) === String(filters.contractId))
    .filter((row) => !filters.status || str(row.status) === String(filters.status))
    .map((row) => ({
      ...mapPaymentNoticeRow(row),
      consentVersion:
        row.ach_consent_version === null || row.ach_consent_version === undefined
          ? null
          : str(row.ach_consent_version),
      consentTextSha256:
        row.ach_consent_text_sha256 === null || row.ach_consent_text_sha256 === undefined
          ? null
          : str(row.ach_consent_text_sha256),
      authorizedAt:
        row.ach_authorized_at === null || row.ach_authorized_at === undefined
          ? null
          : str(row.ach_authorized_at),
    }));
}

export async function applyPaymentNotice(
  ctx: PfExecutionContext,
  noticeIdInput: string,
  input: Record<string, any> = {},
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:post");
  const noticeId = requireNonEmptyString(noticeIdInput, "noticeId", 200);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_payment_notices WHERE id = ? AND company_id = ?",
    [noticeId, ctx.companyId],
  );
  const row = rows[0];
  if (!row) notFound("Payment notice not found", { noticeId });
  if (!row.contract_id) argError("Payment notice has no linked contract", { field: "contractId" });
  const contractRow = await loadContractRow(ctx, str(row.contract_id));
  const now = nowIso(ctx);
  const claim = await ctx.tx.execute(
    "UPDATE pf_payment_notices SET status = 'applied', updated_at = ? WHERE id = ? AND company_id = ? AND status IN ('received', 'verified')",
    [now, noticeId, ctx.companyId],
  );
  if (claim.rowCount !== 1) {
    invalidState("Payment notice is not open for application", {
      noticeId,
      reason: "invalid_payment_notice_status",
    });
  }
  const effectiveDate = input.effectiveDate ?? input.effective_date ?? isoDatePart(nowIso(ctx));
  const idempotencyKey =
    input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey ?? `apply:${noticeId}`;
  const payment = await (await import("./store-servicing.js")).postPayment(ctx, {
    contractId: str(contractRow.id),
    amount: readRational(row, "amount"),
    effectiveDate,
    paymentMethod: str(row.data_classification) === "ach_payment_notice" ? "ach" : "check",
    reference: noticeId,
    idempotencyKey,
  });
  await insertRow(ctx.tx, "pf_submission_audit_log", {
    id: newId("aud"),
    company_id: ctx.companyId,
    submission_type: "payment_notice",
    submission_id: noticeId,
    client_ip_hash: hashClientIp(null),
    event_type: "payment_notice.applied",
    redacted_summary_json: serializeCanonicalJson({ submissionId: noticeId, status: "applied", effectiveDate }),
    created_at: now,
  });
  const updated = (await ctx.tx.query("SELECT * FROM pf_payment_notices WHERE id = ? AND company_id = ?", [noticeId, ctx.companyId]))[0]!;
  return { notice: mapPaymentNoticeRow(updated), payment };
}

export async function rejectPaymentNotice(
  ctx: PfExecutionContext,
  noticeIdInput: string,
  input: Record<string, any> = {},
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:payment:post");
  const noticeId = requireNonEmptyString(noticeIdInput, "noticeId", 200);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_payment_notices WHERE id = ? AND company_id = ?",
    [noticeId, ctx.companyId],
  );
  const row = rows[0];
  if (!row) notFound("Payment notice not found", { noticeId });
  if (row.contract_id) await loadContractRow(ctx, str(row.contract_id));
  else if (ctx.agencyScopes !== undefined) scopeDenied("Payment notice is outside agency scope", { reason: "agency_scope_denied" });
  const now = nowIso(ctx);
  const claim = await ctx.tx.execute(
    "UPDATE pf_payment_notices SET status = 'rejected', updated_at = ? WHERE id = ? AND company_id = ? AND status IN ('received', 'verified')",
    [now, noticeId, ctx.companyId],
  );
  if (claim.rowCount !== 1) {
    invalidState("Payment notice is not open for rejection", {
      noticeId,
      reason: "invalid_payment_notice_status",
    });
  }
  await insertRow(ctx.tx, "pf_submission_audit_log", {
    id: newId("aud"),
    company_id: ctx.companyId,
    submission_type: "payment_notice",
    submission_id: noticeId,
    client_ip_hash: hashClientIp(null),
    event_type: "payment_notice.rejected",
    redacted_summary_json: serializeCanonicalJson({ submissionId: noticeId, status: "rejected" }),
    created_at: now,
  });
  const updated = (await ctx.tx.query("SELECT * FROM pf_payment_notices WHERE id = ? AND company_id = ?", [noticeId, ctx.companyId]))[0]!;
  return mapPaymentNoticeRow(updated);
}
