// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — reference data, configuration, quotes and contract origination store.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  addCalendarMonthsAnchored,
  calculateQuote,
  rational,
  serializeCanonicalJson,
  validateGenericConfig,
  type GenericJurisdictionConfig,
  type QuoteInput,
  type QuoteCalculationResult,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import type { PfExecutionContext } from "./tx-context.js";
import { assertPfExecutionContext } from "./tx-context.js";
import type { PfStoreTransaction } from "./driver.js";
import { getDefaultPfPiiVault, type PfPiiVault } from "./pii-vault.js";
import {
  argError,
  assertAgencyAllowed,
  assertAuthorized,
  assertRequestedAgencyFilter,
  conflict,
  insertRow,
  invalidState,
  newId,
  notFound,
  num,
  parseJsonColumn,
  parseFrozenSnapshot,
  rationalParams,
  readRational,
  requireInteger,
  requireIsoDate,
  requireNonEmptyString,
  requireOptionalString,
  scopeDenied,
  scopedAgencyIds,
  sha256Json,
  str,
  updateOptimistic,
  type DbRow,
} from "./util.js";

export function vaultFor(ctx: PfExecutionContext): PfPiiVault {
  return ctx.vault ?? getDefaultPfPiiVault();
}

export function nowIso(ctx: PfExecutionContext): string {
  return ctx.now.toISOString();
}

export function sealText(
  ctx: PfExecutionContext,
  table: string,
  column: string,
  value: unknown,
): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length === 0) return null;
  if (text.length > 4000) argError("PII field exceeds bounded length", { field: column });
  return vaultFor(ctx).seal(ctx.companyId, table, column, text);
}

export function unsealText(
  ctx: PfExecutionContext,
  table: string,
  column: string,
  value: unknown,
): string | null {
  if (value === undefined || value === null) return null;
  return vaultFor(ctx).unseal(ctx.companyId, table, column, String(value));
}

function updateEncryptedFields(
  ctx: PfExecutionContext,
  table: string,
  existingRow: DbRow,
  columns: readonly string[],
  incoming: Record<string, unknown>,
): { fields: Record<string, unknown>; piiKeyId: string | null } {
  const vault = vaultFor(ctx);
  const currentKeyId = vault.getPrimaryKeyId();
  const fields: Record<string, unknown> = {};
  const touched = columns.some((column) => incoming[column] !== undefined);
  for (const column of columns) {
    if (incoming[column] !== undefined) {
      fields[column] = sealText(ctx, table, column, incoming[column]);
    }
  }
  if (touched && (existingRow.pii_key_id ?? null) !== currentKeyId) {
    for (const column of columns) {
      if (incoming[column] !== undefined) continue;
      const existingEncrypted = existingRow[column];
      if (existingEncrypted === null || existingEncrypted === undefined) continue;
      const plaintext = vault.unseal(ctx.companyId, table, column, String(existingEncrypted));
      fields[column] = vault.sealWithKey(currentKeyId, ctx.companyId, table, column, plaintext);
    }
  }
  let piiKeyId: string | null;
  if (!touched) {
    piiKeyId = existingRow.pii_key_id === null || existingRow.pii_key_id === undefined ? null : String(existingRow.pii_key_id);
  } else {
    const hasAnyEncrypted = columns.some((column) => {
      if (fields[column] !== undefined) return fields[column] !== null;
      const existingEncrypted = existingRow[column];
      return existingEncrypted !== null && existingEncrypted !== undefined;
    });
    piiKeyId = hasAnyEncrypted ? currentKeyId : null;
  }
  return { fields, piiKeyId };
}

export function openMaybeJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function mapAgency(ctx: PfExecutionContext, row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    agencyCode: str(row.agency_code),
    name: str(row.name),
    licenseNumber: row.license_number === null || row.license_number === undefined ? null : str(row.license_number),
    stateCode: str(row.state_code),
    email: unsealText(ctx, "pf_agencies", "email_enc", row.email_enc),
    phone: unsealText(ctx, "pf_agencies", "phone_enc", row.phone_enc),
    address: openMaybeJson(unsealText(ctx, "pf_agencies", "address_json_enc", row.address_json_enc)),
    piiKeyId: row.pii_key_id === null || row.pii_key_id === undefined ? null : str(row.pii_key_id),
    status: str(row.status),
    version: num(row.version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function mapBorrower(ctx: PfExecutionContext, row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    agencyId: str(row.agency_id),
    borrowerCode: str(row.borrower_code),
    legalName: str(row.legal_name),
    borrowerType: str(row.borrower_type),
    stateCode: str(row.state_code),
    tin: unsealText(ctx, "pf_borrowers", "tin_enc", row.tin_enc),
    email: unsealText(ctx, "pf_borrowers", "email_enc", row.email_enc),
    phone: unsealText(ctx, "pf_borrowers", "phone_enc", row.phone_enc),
    address: openMaybeJson(unsealText(ctx, "pf_borrowers", "address_json_enc", row.address_json_enc)),
    piiKeyId: row.pii_key_id === null || row.pii_key_id === undefined ? null : str(row.pii_key_id),
    status: str(row.status),
    version: num(row.version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function mapCarrier(row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    carrierCode: str(row.carrier_code),
    name: str(row.name),
    carrierType: str(row.carrier_type),
    naicCode: row.naic_code === null || row.naic_code === undefined ? null : str(row.naic_code),
    stateCode: row.state_code === null || row.state_code === undefined ? null : str(row.state_code),
    status: str(row.status),
    version: num(row.version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function validateStatus(value: unknown, allowed: readonly string[], field: string): string {
  const status = value === undefined ? allowed[0]! : String(value);
  if (!allowed.includes(status)) argError("Invalid status", { field, reason: "invalid_status" });
  return status;
}

export async function createAgency(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:agency:write");
  const agencyCode = requireNonEmptyString(input.agencyCode ?? input.agency_code, "agencyCode", 120);
  const name = requireNonEmptyString(input.name, "name", 240);
  const stateCode = requireNonEmptyString(input.stateCode ?? input.state_code, "stateCode", 32);
  const existing = await ctx.tx.query(
    "SELECT id FROM pf_agencies WHERE company_id = ? AND agency_code = ?",
    [ctx.companyId, agencyCode],
  );
  if (existing.length > 0) conflict("Agency code already exists", { reason: "duplicate_agency_code" });
  const id = newId("ag");
  const now = nowIso(ctx);
  const emailEnc = sealText(ctx, "pf_agencies", "email_enc", input.email ?? null);
  const phoneEnc = sealText(ctx, "pf_agencies", "phone_enc", input.phone ?? null);
  const addressEnc = sealText(ctx, "pf_agencies", "address_json_enc", input.address ?? null);
  const hasPii = Boolean(emailEnc || phoneEnc || addressEnc);
  await insertRow(ctx.tx, "pf_agencies", {
    id,
    company_id: ctx.companyId,
    agency_code: agencyCode,
    name,
    license_number: requireOptionalString(input.licenseNumber ?? input.license_number, "licenseNumber", 120),
    state_code: stateCode,
    email_enc: emailEnc,
    phone_enc: phoneEnc,
    address_json_enc: addressEnc,
    pii_key_id: hasPii ? vaultFor(ctx).getPrimaryKeyId() : null,
    status: validateStatus(input.status, ["active", "suspended", "inactive"], "status"),
    version: 1,
    created_at: now,
    updated_at: now,
  });
  return getAgency(ctx, id);
}

export async function getAgency(ctx: PfExecutionContext, agencyId: string): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:agency:read");
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_agencies WHERE id = ? AND company_id = ?",
    [agencyId, ctx.companyId],
  );
  const row = rows[0];
  if (!row) notFound("Agency not found", { agencyId });
  assertAgencyAllowed(ctx, str(row.id));
  return mapAgency(ctx, row);
}

export async function listAgencies(
  ctx: PfExecutionContext,
  filters: Record<string, any> = {},
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:agency:read");
  const requested = filters.agencyId ?? filters.agency_id ?? null;
  assertRequestedAgencyFilter(ctx, requested ? String(requested) : null);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_agencies WHERE company_id = ? ORDER BY agency_code",
    [ctx.companyId],
  );
  return rows
    .filter((row) => ctx.agencyScopes === undefined || ctx.agencyScopes.includes(str(row.id)))
    .filter((row) => !requested || str(row.id) === String(requested))
    .map((row) => mapAgency(ctx, row));
}

export async function updateAgency(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:agency:write");
  const id = requireNonEmptyString(input.id, "id", 200);
  const expectedVersion = requireInteger(input.expectedVersion ?? input.expected_version, "expectedVersion", 1);
  const rows = await ctx.tx.query("SELECT * FROM pf_agencies WHERE id = ? AND company_id = ?", [id, ctx.companyId]);
  const existing = rows[0];
  if (!existing) notFound("Agency not found", { agencyId: id });
  assertAgencyAllowed(ctx, id);
  const fields: Record<string, unknown> = { updated_at: nowIso(ctx) };
  if (input.name !== undefined) fields.name = requireNonEmptyString(input.name, "name", 240);
  if (input.licenseNumber !== undefined || input.license_number !== undefined) {
    fields.license_number = requireOptionalString(input.licenseNumber ?? input.license_number, "licenseNumber", 120);
  }
  if (input.stateCode !== undefined || input.state_code !== undefined) {
    fields.state_code = requireNonEmptyString(input.stateCode ?? input.state_code, "stateCode", 32);
  }
  if (input.status !== undefined) fields.status = validateStatus(input.status, ["active", "suspended", "inactive"], "status");
  const piiIncoming: Record<string, unknown> = {};
  if (input.email !== undefined) piiIncoming.email_enc = input.email;
  if (input.phone !== undefined) piiIncoming.phone_enc = input.phone;
  if (input.address !== undefined) piiIncoming.address_json_enc = input.address;
  const updatedPii = updateEncryptedFields(
    ctx,
    "pf_agencies",
    existing,
    ["email_enc", "phone_enc", "address_json_enc"],
    piiIncoming,
  );
  Object.assign(fields, updatedPii.fields);
  fields.pii_key_id = updatedPii.piiKeyId;
  await updateOptimistic(ctx.tx, "pf_agencies", ctx.companyId, id, expectedVersion, fields);
  return getAgency(ctx, id);
}

export async function createCarrier(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:policy:write");
  const carrierCode = requireNonEmptyString(input.carrierCode ?? input.carrier_code, "carrierCode", 120);
  const name = requireNonEmptyString(input.name, "name", 240);
  const carrierType = String(input.carrierType ?? input.carrier_type ?? "carrier");
  if (!["carrier", "mga", "general_agent"].includes(carrierType)) {
    argError("Invalid carrier type", { field: "carrierType", reason: "invalid_carrier_type" });
  }
  const existing = await ctx.tx.query(
    "SELECT id FROM pf_carriers WHERE company_id = ? AND carrier_code = ?",
    [ctx.companyId, carrierCode],
  );
  if (existing.length > 0) conflict("Carrier code already exists", { reason: "duplicate_carrier_code" });
  const id = newId("car");
  const now = nowIso(ctx);
  await insertRow(ctx.tx, "pf_carriers", {
    id,
    company_id: ctx.companyId,
    carrier_code: carrierCode,
    name,
    carrier_type: carrierType,
    naic_code: requireOptionalString(input.naicCode ?? input.naic_code, "naicCode", 64),
    state_code: requireOptionalString(input.stateCode ?? input.state_code, "stateCode", 32),
    status: validateStatus(input.status, ["active", "inactive"], "status"),
    version: 1,
    created_at: now,
    updated_at: now,
  });
  return getCarrier(ctx, id);
}

export async function getCarrier(ctx: PfExecutionContext, carrierId: string): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:policy:read");
  const rows = await ctx.tx.query("SELECT * FROM pf_carriers WHERE id = ? AND company_id = ?", [carrierId, ctx.companyId]);
  const row = rows[0];
  if (!row) notFound("Carrier not found", { carrierId });
  return mapCarrier(row);
}

export async function listCarriers(
  ctx: PfExecutionContext,
  _filters: Record<string, any> = {},
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:policy:read");
  const rows = await ctx.tx.query("SELECT * FROM pf_carriers WHERE company_id = ? ORDER BY carrier_code", [ctx.companyId]);
  return rows.map((row) => mapCarrier(row));
}

export async function updateCarrier(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:policy:write");
  const id = requireNonEmptyString(input.id, "id", 200);
  const expectedVersion = requireInteger(input.expectedVersion ?? input.expected_version, "expectedVersion", 1);
  const rows = await ctx.tx.query("SELECT * FROM pf_carriers WHERE id = ? AND company_id = ?", [id, ctx.companyId]);
  if (!rows[0]) notFound("Carrier not found", { carrierId: id });
  const fields: Record<string, unknown> = { updated_at: nowIso(ctx) };
  if (input.name !== undefined) fields.name = requireNonEmptyString(input.name, "name", 240);
  if (input.status !== undefined) fields.status = validateStatus(input.status, ["active", "inactive"], "status");
  if (input.naicCode !== undefined || input.naic_code !== undefined) {
    fields.naic_code = requireOptionalString(input.naicCode ?? input.naic_code, "naicCode", 64);
  }
  if (input.stateCode !== undefined || input.state_code !== undefined) {
    fields.state_code = requireOptionalString(input.stateCode ?? input.state_code, "stateCode", 32);
  }
  await updateOptimistic(ctx.tx, "pf_carriers", ctx.companyId, id, expectedVersion, fields);
  return getCarrier(ctx, id);
}

async function loadScopedBorrowerRow(ctx: PfExecutionContext, borrowerId: string): Promise<DbRow> {
  const rows = await ctx.tx.query("SELECT * FROM pf_borrowers WHERE id = ? AND company_id = ?", [borrowerId, ctx.companyId]);
  const row = rows[0];
  if (!row) notFound("Borrower not found", { borrowerId });
  assertAgencyAllowed(ctx, str(row.agency_id));
  return row;
}

async function loadCompanyAgency(ctx: PfExecutionContext, agencyId: string): Promise<DbRow> {
  assertAgencyAllowed(ctx, agencyId);
  const rows = await ctx.tx.query("SELECT * FROM pf_agencies WHERE id = ? AND company_id = ?", [agencyId, ctx.companyId]);
  const row = rows[0];
  if (!row) notFound("Agency not found", { agencyId });
  return row;
}

export async function createBorrower(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:quote:write");
  const agencyId = requireNonEmptyString(input.agencyId ?? input.agency_id, "agencyId", 200);
  await loadCompanyAgency(ctx, agencyId);
  const borrowerCode = requireNonEmptyString(input.borrowerCode ?? input.borrower_code, "borrowerCode", 120);
  const legalName = requireNonEmptyString(input.legalName ?? input.legal_name, "legalName", 240);
  const borrowerType = String(input.borrowerType ?? input.borrower_type ?? "personal");
  if (!["commercial", "personal"].includes(borrowerType)) {
    argError("Invalid borrower type", { field: "borrowerType", reason: "invalid_borrower_type" });
  }
  const stateCode = requireNonEmptyString(input.stateCode ?? input.state_code, "stateCode", 32);
  const existing = await ctx.tx.query(
    "SELECT id FROM pf_borrowers WHERE company_id = ? AND borrower_code = ?",
    [ctx.companyId, borrowerCode],
  );
  if (existing.length > 0) conflict("Borrower code already exists", { reason: "duplicate_borrower_code" });
  const id = newId("br");
  const now = nowIso(ctx);
  const tinEnc = sealText(ctx, "pf_borrowers", "tin_enc", input.tin ?? null);
  const emailEnc = sealText(ctx, "pf_borrowers", "email_enc", input.email ?? null);
  const phoneEnc = sealText(ctx, "pf_borrowers", "phone_enc", input.phone ?? null);
  const addressEnc = sealText(ctx, "pf_borrowers", "address_json_enc", input.address ?? null);
  const hasPii = Boolean(tinEnc || emailEnc || phoneEnc || addressEnc);
  await insertRow(ctx.tx, "pf_borrowers", {
    id,
    company_id: ctx.companyId,
    agency_id: agencyId,
    borrower_code: borrowerCode,
    legal_name: legalName,
    borrower_type: borrowerType,
    state_code: stateCode,
    tin_enc: tinEnc,
    email_enc: emailEnc,
    phone_enc: phoneEnc,
    address_json_enc: addressEnc,
    pii_key_id: hasPii ? vaultFor(ctx).getPrimaryKeyId() : null,
    status: validateStatus(input.status, ["active", "inactive"], "status"),
    version: 1,
    created_at: now,
    updated_at: now,
  });
  return getBorrower(ctx, id);
}

export async function getBorrower(ctx: PfExecutionContext, borrowerId: string): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:quote:read");
  const row = await loadScopedBorrowerRow(ctx, borrowerId);
  return mapBorrower(ctx, row);
}

export async function listBorrowers(
  ctx: PfExecutionContext,
  filters: Record<string, any> = {},
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:quote:read");
  const requestedAgency = filters.agencyId ?? filters.agency_id ?? null;
  const agencyIds = scopedAgencyIds(ctx, requestedAgency ? String(requestedAgency) : null);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_borrowers WHERE company_id = ? ORDER BY borrower_code",
    [ctx.companyId],
  );
  return rows
    .filter((row) => agencyIds === null || agencyIds.includes(str(row.agency_id)))
    .map((row) => mapBorrower(ctx, row));
}

export async function updateBorrower(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:quote:write");
  const id = requireNonEmptyString(input.id, "id", 200);
  const expectedVersion = requireInteger(input.expectedVersion ?? input.expected_version, "expectedVersion", 1);
  const existing = await loadScopedBorrowerRow(ctx, id);
  const fields: Record<string, unknown> = { updated_at: nowIso(ctx) };
  if (input.agencyId !== undefined || input.agency_id !== undefined) {
    const agencyId = requireNonEmptyString(input.agencyId ?? input.agency_id, "agencyId", 200);
    await loadCompanyAgency(ctx, agencyId);
    fields.agency_id = agencyId;
  }
  if (input.legalName !== undefined || input.legal_name !== undefined) {
    fields.legal_name = requireNonEmptyString(input.legalName ?? input.legal_name, "legalName", 240);
  }
  if (input.stateCode !== undefined || input.state_code !== undefined) {
    fields.state_code = requireNonEmptyString(input.stateCode ?? input.state_code, "stateCode", 32);
  }
  if (input.borrowerType !== undefined || input.borrower_type !== undefined) {
    const type = String(input.borrowerType ?? input.borrower_type);
    if (!["commercial", "personal"].includes(type)) argError("Invalid borrower type", { field: "borrowerType" });
    fields.borrower_type = type;
  }
  if (input.status !== undefined) fields.status = validateStatus(input.status, ["active", "inactive"], "status");
  const piiIncoming: Record<string, unknown> = {};
  if (input.tin !== undefined) piiIncoming.tin_enc = input.tin;
  if (input.email !== undefined) piiIncoming.email_enc = input.email;
  if (input.phone !== undefined) piiIncoming.phone_enc = input.phone;
  if (input.address !== undefined) piiIncoming.address_json_enc = input.address;
  const updatedPii = updateEncryptedFields(
    ctx,
    "pf_borrowers",
    existing,
    ["tin_enc", "email_enc", "phone_enc", "address_json_enc"],
    piiIncoming,
  );
  Object.assign(fields, updatedPii.fields);
  fields.pii_key_id = updatedPii.piiKeyId;
  await updateOptimistic(ctx.tx, "pf_borrowers", ctx.companyId, id, expectedVersion, fields);
  return getBorrower(ctx, id);
}

export async function upsertJurisdictionConfig(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:config:approve", { mfa: true });
  const jurisdictionCode = requireNonEmptyString(input.jurisdictionCode ?? input.jurisdiction_code, "jurisdictionCode", 32);
  if (!["US-LA", "US-MS", "US-TX", "US-FL", "US-GENERIC"].includes(jurisdictionCode)) {
    throw new PfError("E_PF_UNSUPPORTED_JURISDICTION", "Unsupported jurisdiction", { jurisdictionCode });
  }
  const effectiveYear = requireInteger(input.effectiveYear ?? input.effective_year, "effectiveYear", 2026, 2027);
  const configInput = input.config ?? input.config_json ?? null;
  let configJson: string;
  let acknowledged = Boolean(input.approvedConfigAcknowledged ?? input.approved_config_acknowledged ?? false);
  if (jurisdictionCode === "US-GENERIC") {
    if (!configInput || typeof configInput !== "object") {
      argError("US-GENERIC config is required", { field: "config", reason: "missing_generic_config" });
    }
    const generic = configInput as GenericJurisdictionConfig;
    validateGenericConfig(generic);
    acknowledged = generic.approvedConfigAcknowledged === true;
    configJson = serializeCanonicalJson(generic);
  } else {
    configJson = typeof configInput === "string" ? configInput : serializeCanonicalJson(configInput ?? {});
  }
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
  const existingRows = await ctx.tx.query(
    "SELECT * FROM pf_jurisdiction_configs WHERE company_id = ? AND jurisdiction_code = ? AND effective_year = ?",
    [ctx.companyId, jurisdictionCode, effectiveYear],
  );
  const now = nowIso(ctx);
  if (existingRows[0]) {
    const existing = existingRows[0];
    const version = num(existing.version, 1);
    await updateOptimistic(ctx.tx, "pf_jurisdiction_configs", ctx.companyId, str(existing.id), version, {
      approved_config_acknowledged: acknowledged ? 1 : 0,
      config_json: configJson,
      enabled: enabled ? 1 : 0,
      updated_at: now,
    });
    return getJurisdictionConfig(ctx, jurisdictionCode, effectiveYear);
  }
  const id = newId("cfg");
  await insertRow(ctx.tx, "pf_jurisdiction_configs", {
    id,
    company_id: ctx.companyId,
    jurisdiction_code: jurisdictionCode,
    effective_year: effectiveYear,
    approved_config_acknowledged: acknowledged ? 1 : 0,
    config_json: configJson,
    enabled: enabled ? 1 : 0,
    version: 1,
    created_at: now,
    updated_at: now,
  });
  return getJurisdictionConfig(ctx, jurisdictionCode, effectiveYear);
}

function mapConfigRow(row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    jurisdictionCode: str(row.jurisdiction_code),
    effectiveYear: num(row.effective_year),
    approvedConfigAcknowledged: num(row.approved_config_acknowledged) === 1,
    config: parseJsonColumn(row.config_json),
    enabled: num(row.enabled) === 1,
    version: num(row.version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export async function getJurisdictionConfig(
  ctx: PfExecutionContext,
  jurisdictionCode: string,
  effectiveYear: number,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:config:read");
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_jurisdiction_configs WHERE company_id = ? AND jurisdiction_code = ? AND effective_year = ?",
    [ctx.companyId, jurisdictionCode, requireInteger(effectiveYear, "effectiveYear")],
  );
  const row = rows[0];
  if (!row) notFound("Jurisdiction config not found", { jurisdictionCode, effectiveYear });
  return mapConfigRow(row);
}

export async function listJurisdictionConfigs(
  ctx: PfExecutionContext,
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:config:read");
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_jurisdiction_configs WHERE company_id = ? ORDER BY jurisdiction_code, effective_year",
    [ctx.companyId],
  );
  return rows.map(mapConfigRow);
}

export function normalizeQuoteInput(input: Record<string, any>): QuoteInput {
  if (input.quoteInput && typeof input.quoteInput === "object") {
    return input.quoteInput as QuoteInput;
  }
  const quoteKeys = [
    "jurisdictionCode",
    "effectiveYear",
    "effectiveDate",
    "firstDueDate",
    "borrowerType",
    "grossPremium",
    "downPayment",
    "policies",
    "installmentCount",
    "requestedAnnualRate",
    "originationFee",
    "originationFeeMode",
    "instrumentClassification",
    "taxableObligation",
    "docStampTaxMode",
    "docStampItemizedAndDisclosed",
    "extraComponents",
    "refundMethodOverride",
    "executionMode",
    "allowProvisionalRules",
    "genericConfig",
    "companyOverrides",
  ] as const;
  const out: Record<string, unknown> = {};
  for (const key of quoteKeys) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  return out as unknown as QuoteInput;
}

function buildFrozenSnapshot(
  quoteInput: QuoteInput,
  result: QuoteCalculationResult,
  extra: Record<string, unknown> = {},
): string {
  const ruleSet = JSON.parse(result.ruleParamsSnapshotJson) as unknown;
  return serializeCanonicalJson({
    ruleSet,
    quoteInput,
    quoteResult: result,
    ...extra,
  });
}

function quoteColumns(
  result: QuoteCalculationResult,
  quoteInput: QuoteInput,
): Record<string, unknown> {
  const instrumentClassification =
    quoteInput.instrumentClassification ??
    (result.jurisdictionCode === "US-FL" ? "exempt_instrument" : "exempt_instrument");
  return {
    jurisdiction_code: result.jurisdictionCode,
    effective_year: result.effectiveYear,
    rule_version: result.ruleVersion,
    rule_params_snapshot_json: buildFrozenSnapshot(quoteInput, result),
    instrument_classification: instrumentClassification,
    ...rationalParams("gross_premium", result.grossPremium),
    ...rationalParams("down_payment", result.downPayment),
    ...rationalParams("amount_financed", result.regZAmountFinanced),
    ...rationalParams("taxable_obligation", result.taxableObligation),
    ...rationalParams("doc_stamp_tax", result.docStampTax.taxAmount),
    ...rationalParams("origination_fee", result.originationFee),
    ...rationalParams("finance_charge", result.totalFinanceCharge),
    ...rationalParams("total_of_payments", result.totalScheduledPayments),
    ...rationalParams("apr", result.disclosedApr),
    installment_count: quoteInput.installmentCount,
    first_due_date: result.installmentSchedule[0]?.dueDate ?? quoteInput.firstDueDate ?? addCalendarMonthsAnchored(quoteInput.effectiveDate, 1),
  };
}

export function mapQuoteRow(row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    agencyId: str(row.agency_id),
    borrowerId: row.borrower_id === null || row.borrower_id === undefined ? null : str(row.borrower_id),
    quoteNumber: str(row.quote_number),
    jurisdictionCode: str(row.jurisdiction_code),
    effectiveYear: num(row.effective_year),
    ruleVersion: str(row.rule_version),
    ruleParamsSnapshotJson: typeof row.rule_params_snapshot_json === "string" ? row.rule_params_snapshot_json : serializeCanonicalJson(parseJsonColumn(row.rule_params_snapshot_json)),
    instrumentClassification: str(row.instrument_classification),
    grossPremium: readRational(row, "gross_premium"),
    downPayment: readRational(row, "down_payment"),
    amountFinanced: readRational(row, "amount_financed"),
    taxableObligation: readRational(row, "taxable_obligation"),
    docStampTax: readRational(row, "doc_stamp_tax"),
    originationFee: readRational(row, "origination_fee"),
    financeCharge: readRational(row, "finance_charge"),
    totalOfPayments: readRational(row, "total_of_payments"),
    apr: readRational(row, "apr"),
    installmentCount: num(row.installment_count),
    firstDueDate: str(row.first_due_date),
    status: str(row.status),
    createdBy: row.created_by === null || row.created_by === undefined ? null : str(row.created_by),
    version: num(row.version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export async function createQuote(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:quote:write");
  const quoteInput = normalizeQuoteInput(input);
  const result = calculateQuote(quoteInput);
  let agencyId = input.agencyId ?? input.agency_id ?? null;
  let borrowerId = input.borrowerId ?? input.borrower_id ?? null;
  const agencyIdFromInput = agencyId ? String(agencyId) : null;
  const borrowerIdString = borrowerId ? String(borrowerId) : null;
  if (borrowerIdString) {
    const borrower = await loadScopedBorrowerRow(ctx, borrowerIdString);
    const borrowerAgency = str(borrower.agency_id);
    if (agencyIdFromInput && agencyIdFromInput !== borrowerAgency) {
      argError("Borrower does not belong to specified agency", { field: "agencyId", reason: "agency_mismatch" });
    }
    agencyId = borrowerAgency;
  }
  if (!agencyId) argError("agencyId or borrowerId is required for a quote", { field: "agencyId" });
  await loadCompanyAgency(ctx, String(agencyId));
  const quoteNumber = input.quoteNumber ?? input.quote_number ?? newId("Q");
  const existing = await ctx.tx.query(
    "SELECT id FROM pf_quotes WHERE company_id = ? AND quote_number = ?",
    [ctx.companyId, quoteNumber],
  );
  if (existing.length > 0) conflict("Quote number already exists", { reason: "duplicate_quote_number" });
  const id = newId("qt");
  const now = nowIso(ctx);
  const snapshot = buildFrozenSnapshot(quoteInput, result, {
    storage: { agencyId: String(agencyId), borrowerId: borrowerIdString, quoteNumber },
  });
  const cols = quoteColumns(result, quoteInput);
  await insertRow(ctx.tx, "pf_quotes", {
    id,
    company_id: ctx.companyId,
    agency_id: String(agencyId),
    borrower_id: borrowerIdString,
    quote_number: quoteNumber,
    jurisdiction_code: cols.jurisdiction_code,
    effective_year: cols.effective_year,
    rule_version: cols.rule_version,
    rule_params_snapshot_json: snapshot,
    instrument_classification: cols.instrument_classification,
    ...Object.fromEntries(Object.entries(cols).filter(([key]) => key.includes("_num") || key.includes("_denom"))),
    installment_count: cols.installment_count,
    first_due_date: cols.first_due_date,
    status: "quoted",
    created_by: ctx.actorId,
    version: 1,
    created_at: now,
    updated_at: now,
  });
  const quote = await getQuote(ctx, id);
  return { ...quote, calculation: result };
}

export async function getQuote(ctx: PfExecutionContext, quoteId: string): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:quote:read");
  const rows = await ctx.tx.query("SELECT * FROM pf_quotes WHERE id = ? AND company_id = ?", [quoteId, ctx.companyId]);
  const row = rows[0];
  if (!row) notFound("Quote not found", { quoteId });
  assertAgencyAllowed(ctx, str(row.agency_id));
  return mapQuoteRow(row);
}

export async function listQuotes(
  ctx: PfExecutionContext,
  filters: Record<string, any> = {},
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:quote:read");
  const requestedAgency = filters.agencyId ?? filters.agency_id ?? null;
  const agencyIds = scopedAgencyIds(ctx, requestedAgency ? String(requestedAgency) : null);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_quotes WHERE company_id = ? ORDER BY created_at DESC, id",
    [ctx.companyId],
  );
  return rows
    .filter((row) => agencyIds === null || agencyIds.includes(str(row.agency_id)))
    .filter((row) => !filters.borrowerId || str(row.borrower_id) === String(filters.borrowerId))
    .map(mapQuoteRow);
}

export function mapContractRow(row: DbRow): Record<string, unknown> {
  const snapshot = typeof row.rule_params_snapshot_json === "string" ? row.rule_params_snapshot_json : serializeCanonicalJson(parseJsonColumn(row.rule_params_snapshot_json));
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    agencyId: str(row.agency_id),
    borrowerId: str(row.borrower_id),
    quoteId: row.quote_id === null || row.quote_id === undefined ? null : str(row.quote_id),
    contractNumber: str(row.contract_number),
    jurisdictionCode: str(row.jurisdiction_code),
    effectiveYear: num(row.effective_year),
    ruleVersion: str(row.rule_version),
    ruleParamsSnapshotJson: snapshot,
    instrumentClassification: str(row.instrument_classification),
    grossPremium: readRational(row, "gross_premium"),
    downPayment: readRational(row, "down_payment"),
    amountFinanced: readRational(row, "amount_financed"),
    docStampTax: readRational(row, "doc_stamp_tax"),
    originationFee: readRational(row, "origination_fee"),
    financeCharge: readRational(row, "finance_charge"),
    totalOfPayments: readRational(row, "total_of_payments"),
    apr: readRational(row, "apr"),
    principalBalance: readRational(row, "principal_balance"),
    unearnedInterest: readRational(row, "unearned_interest"),
    installmentCount: num(row.installment_count),
    firstDueDate: str(row.first_due_date),
    effectiveDate: str(row.effective_date),
    fundedAt: row.funded_at === null || row.funded_at === undefined ? null : str(row.funded_at),
    status: str(row.status),
    idempotencyKey: row.idempotency_key === null || row.idempotency_key === undefined ? null : str(row.idempotency_key),
    createdBy: row.created_by === null || row.created_by === undefined ? null : str(row.created_by),
    version: num(row.version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function mapPolicyRow(row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    contractId: str(row.contract_id),
    carrierId: str(row.carrier_id),
    mgaCarrierId: row.mga_carrier_id === null || row.mga_carrier_id === undefined ? null : str(row.mga_carrier_id),
    policyNumber: str(row.policy_number),
    lineOfBusiness: str(row.line_of_business),
    effectiveDate: str(row.effective_date),
    expirationDate: str(row.expiration_date),
    grossPremium: readRational(row, "gross_premium"),
    downPayment: readRational(row, "down_payment"),
    minimumEarnedPct: readRational(row, "minimum_earned_pct"),
    status: str(row.status),
    version: num(row.version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export function mapInstallmentRow(row: DbRow): Record<string, unknown> {
  return {
    id: str(row.id),
    companyId: str(row.company_id),
    contractId: str(row.contract_id),
    installmentNo: num(row.installment_no),
    dueDate: str(row.due_date),
    scheduledPrincipal: readRational(row, "scheduled_principal"),
    scheduledInterest: readRational(row, "scheduled_interest"),
    scheduledTotal: readRational(row, "scheduled_total"),
    paidPrincipal: readRational(row, "paid_principal"),
    paidInterest: readRational(row, "paid_interest"),
    lateFee: readRational(row, "late_fee"),
    status: str(row.status),
    paidAt: row.paid_at === null || row.paid_at === undefined ? null : str(row.paid_at),
    version: num(row.version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export async function loadContractRow(ctx: PfExecutionContext, contractId: string): Promise<DbRow> {
  assertPfExecutionContext(ctx);
  const rows = await ctx.tx.query("SELECT * FROM pf_contracts WHERE id = ? AND company_id = ?", [contractId, ctx.companyId]);
  const row = rows[0];
  if (!row) notFound("Contract not found", { contractId });
  assertAgencyAllowed(ctx, str(row.agency_id));
  return row;
}

export async function getContract(ctx: PfExecutionContext, contractId: string): Promise<Record<string, unknown>> {
  assertAuthorized(ctx, "premium-finance:contract:read");
  const row = await loadContractRow(ctx, contractId);
  return mapContractRow(row);
}

export async function listContracts(
  ctx: PfExecutionContext,
  filters: Record<string, any> = {},
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:contract:read");
  const requestedAgency = filters.agencyId ?? filters.agency_id ?? null;
  const agencyIds = scopedAgencyIds(ctx, requestedAgency ? String(requestedAgency) : null);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_contracts WHERE company_id = ? ORDER BY created_at DESC, id",
    [ctx.companyId],
  );
  return rows
    .filter((row) => agencyIds === null || agencyIds.includes(str(row.agency_id)))
    .filter((row) => !filters.status || str(row.status) === String(filters.status))
    .filter((row) => !filters.borrowerId || str(row.borrower_id) === String(filters.borrowerId))
    .map(mapContractRow);
}

function validatePolicyInput(input: Record<string, any>, index: number): Record<string, any> {
  if (!input || typeof input !== "object") argError("Policy input must be an object", { field: `policies[${index}]` });
  const carrierId = requireNonEmptyString(input.carrierId ?? input.carrier_id, `policies[${index}].carrierId`, 200);
  return {
    carrierId,
    mgaCarrierId: requireOptionalString(input.mgaCarrierId ?? input.mga_carrier_id, `policies[${index}].mgaCarrierId`, 200),
    policyNumber: requireNonEmptyString(input.policyNumber ?? input.policy_number, `policies[${index}].policyNumber`, 200),
    lineOfBusiness: requireNonEmptyString(input.lineOfBusiness ?? input.line_of_business, `policies[${index}].lineOfBusiness`, 120),
    effectiveDate: requireIsoDate(input.effectiveDate ?? input.effective_date, `policies[${index}].effectiveDate`),
    expirationDate: requireIsoDate(input.expirationDate ?? input.expiration_date, `policies[${index}].expirationDate`),
    grossPremium: input.grossPremium ?? input.gross_premium,
    downPayment: input.downPayment ?? input.down_payment ?? rational(0n),
    minimumEarnedPct: input.minimumEarnedPct ?? input.minimum_earned_pct ?? rational(0n),
  };
}

async function assertCarrierExists(ctx: PfExecutionContext, carrierId: string): Promise<void> {
  const rows = await ctx.tx.query("SELECT id FROM pf_carriers WHERE id = ? AND company_id = ?", [carrierId, ctx.companyId]);
  if (!rows[0]) notFound("Carrier not found", { carrierId });
}

async function insertPoliciesAndInstallments(
  ctx: PfExecutionContext,
  contractId: string,
  policiesInput: unknown[],
  quoteResult: QuoteCalculationResult,
  now: string,
): Promise<void> {
  if (!Array.isArray(policiesInput) || policiesInput.length === 0) {
    argError("At least one policy is required", { field: "policies", reason: "policies_required" });
  }
  const prepared = policiesInput.map((entry, index) => validatePolicyInput(entry as Record<string, any>, index));
  let grossSum = rational(0n);
  let downSum = rational(0n);
  const { add } = await import("@shing.wong/sure-premium-finance-rules");
  for (let index = 0; index < prepared.length; index += 1) {
    const policy = prepared[index]!;
    await assertCarrierExists(ctx, policy.carrierId);
    if (policy.mgaCarrierId) await assertCarrierExists(ctx, policy.mgaCarrierId);
    const gross = policy.grossPremium as Rational;
    const down = policy.downPayment as Rational;
    if (!gross || typeof gross !== "object") argError("Policy grossPremium is required", { field: `policies[${index}].grossPremium` });
    grossSum = add(grossSum, gross);
    downSum = add(downSum, down);
    const policyId = newId("pol");
    await insertRow(ctx.tx, "pf_policies", {
      id: policyId,
      company_id: ctx.companyId,
      contract_id: contractId,
      carrier_id: policy.carrierId,
      mga_carrier_id: policy.mgaCarrierId,
      policy_number: policy.policyNumber,
      line_of_business: policy.lineOfBusiness,
      effective_date: policy.effectiveDate,
      expiration_date: policy.expirationDate,
      ...rationalParams("gross_premium", gross),
      ...rationalParams("down_payment", down),
      ...rationalParams("minimum_earned_pct", policy.minimumEarnedPct as Rational),
      status: "active",
      version: 1,
      created_at: now,
      updated_at: now,
    });
  }
  const { eq } = await import("@shing.wong/sure-premium-finance-rules");
  if (!eq(grossSum, quoteResult.grossPremium) || !eq(downSum, quoteResult.downPayment)) {
    argError("Policy premium totals must reconcile to the quote", {
      reason: "policy_premium_reconciliation_failed",
    });
  }
  for (const row of quoteResult.installmentSchedule) {
    await insertRow(ctx.tx, "pf_installments", {
      id: newId("ins"),
      company_id: ctx.companyId,
      contract_id: contractId,
      installment_no: row.installmentNo,
      due_date: row.dueDate,
      ...rationalParams("scheduled_principal", row.scheduledPrincipal),
      ...rationalParams("scheduled_interest", row.scheduledInterest),
      ...rationalParams("scheduled_total", row.scheduledTotal),
      ...rationalParams("paid_principal", rational(0n)),
      ...rationalParams("paid_interest", rational(0n)),
      ...rationalParams("late_fee", rational(0n)),
      status: "scheduled",
      paid_at: null,
      version: 1,
      created_at: now,
      updated_at: now,
    });
  }
}

async function insertContractFromQuote(
  ctx: PfExecutionContext,
  args: {
    readonly quoteInput: QuoteInput;
    readonly quoteResult: QuoteCalculationResult;
    readonly agencyId: string;
    readonly borrowerId: string;
    readonly quoteId: string | null;
    readonly contractNumber: string;
    readonly idempotencyKey: string | null;
    readonly policies: unknown[];
    readonly requestSha256: string;
  },
): Promise<Record<string, unknown>> {
  const now = nowIso(ctx);
  const id = newId("ct");
  const snapshot = buildFrozenSnapshot(args.quoteInput, args.quoteResult, {
    contractRequestSha256: args.requestSha256,
    storage: {
      agencyId: args.agencyId,
      borrowerId: args.borrowerId,
      contractNumber: args.contractNumber,
      quoteId: args.quoteId,
    },
  });
  const cols = quoteColumns(args.quoteResult, args.quoteInput);
  await insertRow(ctx.tx, "pf_contracts", {
    id,
    company_id: ctx.companyId,
    agency_id: args.agencyId,
    borrower_id: args.borrowerId,
    quote_id: args.quoteId,
    contract_number: args.contractNumber,
    jurisdiction_code: cols.jurisdiction_code,
    effective_year: cols.effective_year,
    rule_version: cols.rule_version,
    rule_params_snapshot_json: snapshot,
    instrument_classification: cols.instrument_classification,
    ...Object.fromEntries(
      Object.entries(cols).filter(
        ([key]) =>
          (key.includes("_num") || key.includes("_denom")) &&
          !key.startsWith("taxable_obligation_"),
      ),
    ),
    ...rationalParams("principal_balance", args.quoteResult.contractPrincipal),
    ...rationalParams("unearned_interest", args.quoteResult.interestCharge),
    installment_count: cols.installment_count,
    first_due_date: cols.first_due_date,
    effective_date: args.quoteInput.effectiveDate,
    funded_at: null,
    status: "draft",
    idempotency_key: args.idempotencyKey,
    created_by: ctx.actorId,
    version: 1,
    created_at: now,
    updated_at: now,
  });
  await insertPoliciesAndInstallments(
    ctx,
    id,
    args.policies,
    args.quoteResult,
    now,
  );
  return mapContractRow((await loadContractRow(ctx, id)) as DbRow);
}

function stripKey(input: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "idempotencyKey" || key === "idempotency_key") continue;
    if (value !== undefined) out[key] = value;
  }
  return out;
}

async function contractReplayByKey(
  ctx: PfExecutionContext,
  idempotencyKey: string,
  requestSha: string,
): Promise<Record<string, unknown> | null> {
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_contracts WHERE company_id = ? AND idempotency_key = ?",
    [ctx.companyId, idempotencyKey],
  );
  const row = rows[0];
  if (!row) return null;
  const mapped = mapContractRow(row);
  const frozen = parseFrozenSnapshot(mapped.ruleParamsSnapshotJson);
  if (frozen.contractRequestSha256 && frozen.contractRequestSha256 !== requestSha) {
    conflict("Idempotency key reused with a different payload", {
      reason: "idempotency_payload_mismatch",
      idempotencyKey,
    });
  }
  const shallow: Record<string, unknown> = { ...mapped, replayed: true };
  delete shallow.quoteInput;
  return shallow;
}

export async function createContract(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:contract:write");
  const idempotencyKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  if (!idempotencyKey || typeof idempotencyKey !== "string") {
    argError("Explicit idempotencyKey is required", { field: "idempotencyKey", reason: "missing_idempotency_key" });
  }
  if (input.quoteId || input.quote_id) {
    return convertQuoteToContract(ctx, {
      ...input,
      quoteId: input.quoteId ?? input.quote_id,
      idempotencyKey,
    });
  }
  const requestSha = sha256Json(stripKey(input));
  const replay = await contractReplayByKey(ctx, idempotencyKey, requestSha);
  if (replay) return replay;
  const quoteInput = normalizeQuoteInput(input);
  const quoteResult = calculateQuote(quoteInput);
  const borrowerId = input.borrowerId ?? input.borrower_id;
  if (!borrowerId) argError("borrowerId is required", { field: "borrowerId" });
  const borrower = await loadScopedBorrowerRow(ctx, String(borrowerId));
  const agencyId = str(borrower.agency_id);
  if (input.agencyId || input.agency_id) {
    const requested = String(input.agencyId ?? input.agency_id);
    if (requested !== agencyId) argError("Borrower does not belong to specified agency", { field: "agencyId" });
    await loadCompanyAgency(ctx, requested);
  }
  const contractNumber = input.contractNumber ?? input.contract_number ?? newId("C");
  const existing = await ctx.tx.query(
    "SELECT id FROM pf_contracts WHERE company_id = ? AND contract_number = ?",
    [ctx.companyId, contractNumber],
  );
  if (existing.length > 0) conflict("Contract number already exists", { reason: "duplicate_contract_number" });
  const contract = await insertContractFromQuote(ctx, {
    quoteInput,
    quoteResult,
    agencyId,
    borrowerId: String(borrowerId),
    quoteId: null,
    contractNumber,
    idempotencyKey,
    policies: input.policies,
    requestSha256: requestSha,
  });
  return { ...contract, replayed: false };
}

export async function convertQuoteToContract(
  ctx: PfExecutionContext,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:contract:write");
  const quoteId = requireNonEmptyString(input.quoteId ?? input.quote_id, "quoteId", 200);
  const rawKey = input.idempotencyKey ?? input.idempotency_key ?? ctx.idempotencyKey;
  const idempotencyKey = rawKey === undefined || rawKey === null || rawKey === "" ? null : String(rawKey);
  if (idempotencyKey === "") argError("idempotencyKey must be non-empty", { field: "idempotencyKey" });
  const requestSha = sha256Json(stripKey({ ...input, quoteId }));
  if (idempotencyKey) {
    const replay = await contractReplayByKey(ctx, idempotencyKey, requestSha);
    if (replay) return replay;
  }
  const quoteRows = await ctx.tx.query("SELECT * FROM pf_quotes WHERE id = ? AND company_id = ?", [quoteId, ctx.companyId]);
  const quoteRow = quoteRows[0];
  if (!quoteRow) notFound("Quote not found", { quoteId });
  assertAgencyAllowed(ctx, str(quoteRow.agency_id));
  if (str(quoteRow.status) !== "quoted") {
    invalidState("Quote is not in quoted status", { quoteId, reason: "quote_not_quoted" });
  }
  const snapshotRaw =
    typeof quoteRow.rule_params_snapshot_json === "string"
      ? quoteRow.rule_params_snapshot_json
      : serializeCanonicalJson(parseJsonColumn(quoteRow.rule_params_snapshot_json));
  const frozen = parseFrozenSnapshot(snapshotRaw);
  if (!frozen.quoteResult || !frozen.quoteInput) {
    throw new PfError("E_PF_INTERNAL", "Quote frozen snapshot is incomplete", {
      reason: "invalid_quote_snapshot",
    });
  }
  const quoteInput = frozen.quoteInput as unknown as QuoteInput;
  const quoteResult = frozen.quoteResult as unknown as QuoteCalculationResult;
  const quoteVersion = num(quoteRow.version, 1);
  const now = nowIso(ctx);
  const updateResult = await ctx.tx.execute(
    "UPDATE pf_quotes SET status = ?, version = ?, updated_at = ? WHERE id = ? AND company_id = ? AND status = 'quoted' AND version = ?",
    ["converted", quoteVersion + 1, now, quoteId, ctx.companyId, quoteVersion],
  );
  if (updateResult.rowCount !== 1) {
    conflict("Quote was modified concurrently", { quoteId, reason: "version_conflict" });
  }
  const contractNumber = input.contractNumber ?? input.contract_number ?? newId("C");
  const existingNumber = await ctx.tx.query(
    "SELECT id FROM pf_contracts WHERE company_id = ? AND contract_number = ?",
    [ctx.companyId, contractNumber],
  );
  if (existingNumber.length > 0) conflict("Contract number already exists", { reason: "duplicate_contract_number" });
  const contract = await insertContractFromQuote(ctx, {
    quoteInput,
    quoteResult,
    agencyId: str(quoteRow.agency_id),
    borrowerId: str(quoteRow.borrower_id),
    quoteId,
    contractNumber,
    idempotencyKey,
    policies: input.policies,
    requestSha256: requestSha,
  });
  return { ...contract, replayed: false };
}

export async function submitContractForFunding(
  ctx: PfExecutionContext,
  contractId: string,
  expectedVersion: number,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:contract:write");
  const expected = requireInteger(expectedVersion, "expectedVersion", 1);
  const row = await loadContractRow(ctx, contractId);
  if (str(row.status) !== "draft") {
    invalidState("Only draft contracts may be submitted for funding", {
      contractId,
      reason: "invalid_contract_status",
    });
  }
  if (num(row.version, 1) !== expected) conflict("Contract version conflict", { contractId, reason: "version_conflict" });
  await updateOptimistic(ctx.tx, "pf_contracts", ctx.companyId, contractId, expected, {
    status: "pending_funding",
    updated_at: nowIso(ctx),
  });
  return getContract(ctx, contractId);
}

export async function listContractPolicies(
  ctx: PfExecutionContext,
  contractId: string,
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:policy:read");
  await loadContractRow(ctx, contractId);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_policies WHERE contract_id = ? AND company_id = ? ORDER BY policy_number, id",
    [contractId, ctx.companyId],
  );
  return rows.map(mapPolicyRow);
}

export async function addContractPolicy(
  ctx: PfExecutionContext,
  contractId: string,
  input: Record<string, any>,
): Promise<Record<string, unknown>> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:policy:write");
  await loadContractRow(ctx, contractId);
  const policy = validatePolicyInput(input, 0);
  await assertCarrierExists(ctx, policy.carrierId);
  if (policy.mgaCarrierId) await assertCarrierExists(ctx, policy.mgaCarrierId);
  const id = newId("pol");
  const now = nowIso(ctx);
  await insertRow(ctx.tx, "pf_policies", {
    id,
    company_id: ctx.companyId,
    contract_id: contractId,
    carrier_id: policy.carrierId,
    mga_carrier_id: policy.mgaCarrierId,
    policy_number: policy.policyNumber,
    line_of_business: policy.lineOfBusiness,
    effective_date: policy.effectiveDate,
    expiration_date: policy.expirationDate,
    ...rationalParams("gross_premium", policy.grossPremium as Rational),
    ...rationalParams("down_payment", policy.downPayment as Rational),
    ...rationalParams("minimum_earned_pct", policy.minimumEarnedPct as Rational),
    status: "active",
    version: 1,
    created_at: now,
    updated_at: now,
  });
  const rows = await ctx.tx.query("SELECT * FROM pf_policies WHERE id = ? AND company_id = ?", [id, ctx.companyId]);
  return mapPolicyRow(rows[0]!);
}

export async function listContractInstallments(
  ctx: PfExecutionContext,
  contractId: string,
): Promise<Record<string, unknown>[]> {
  assertPfExecutionContext(ctx);
  assertAuthorized(ctx, "premium-finance:contract:read");
  await loadContractRow(ctx, contractId);
  const rows = await ctx.tx.query(
    "SELECT * FROM pf_installments WHERE contract_id = ? AND company_id = ? ORDER BY installment_no",
    [contractId, ctx.companyId],
  );
  return rows.map(mapInstallmentRow);
}
