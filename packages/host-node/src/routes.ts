// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — authenticated and public route tables for premium finance.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import { PF_RBAC } from "@shing.wong/sure-premium-finance-model";
import {
  assertBoundedRational,
  calculateQuote,
  normalizeRational,
  parseDecimalToRational,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import { renderReport, type ReportFormat, type ReportType } from "@shing.wong/sure-premium-finance-documents";
import { createPfExecutionContext, type PfAccountingPorts, type PfExecutionContext } from "./tx-context.js";
import { wrapHostTransaction } from "./driver.js";
import {
  addContractPolicy,
  convertQuoteToContract,
  createAgency,
  createBorrower,
  createCarrier,
  createContract,
  createQuote,
  getAgency,
  getBorrower,
  getCarrier,
  getContract,
  getJurisdictionConfig,
  getQuote,
  listAgencies,
  listBorrowers,
  listCarriers,
  listContracts,
  listContractInstallments,
  listContractPolicies,
  listJurisdictionConfigs,
  listQuotes,
  mapCarrier,
  mapInstallmentRow,
  mapPolicyRow,
  submitContractForFunding,
  updateAgency,
  updateBorrower,
  updateCarrier,
  upsertJurisdictionConfig,
} from "./store-core.js";
import {
  approveDisbursement,
  assessLateFee,
  cancelContract,
  calculateServicingPayoff,
  createDisbursement,
  fundContract,
  listDisbursements,
  mapDisbursementRow,
  payDisbursement,
  postPayment,
  recordBorrowerRefund,
  recordUpfrontCollection,
  reversePayment,
  voidDisbursement,
} from "./store-servicing.js";
import {
  applyPaymentNotice,
  issueNotice,
  listAchAuthorizations,
  listContactInquiries,
  listContractNotices,
  listPaymentNotices,
  recordAchAuthorization,
  redactExpiredSubmissions,
  rejectPaymentNotice,
  renderStoredNotice,
  revokeAchAuthorization,
  rotatePiiKeys,
  submitContactInquiry,
  submitPaymentNotice,
} from "./store-privacy.js";
import {
  argError,
  hasRoleAction,
  isoDatePart,
  readRational,
  str,
  type DbRow,
} from "./util.js";

type Handler = ((req: any, ports?: any) => Promise<any>) & {
  action?: string;
  ssoMode?: string;
  requireMfa?: boolean;
  resourceScope?: (args: {
    readonly body?: Record<string, unknown>;
    readonly query?: Record<string, unknown>;
    readonly session?: { readonly scopes?: Record<string, unknown> };
  }) => Record<string, unknown>;
};

const PF_INTERNAL_ROLES = new Set(["pf_admin", "pf_underwriter", "pf_servicer"]);

function isPortalOnlyRoles(roles: readonly string[]): boolean {
  // Premium-finance portal isolation is determined strictly from PF roles.
  // A pf_agent that also holds a core role (for example auditor) remains
  // portal-scoped unless they also hold one of the internal PF roles.
  return (
    roles.includes("pf_agent") &&
    !roles.some((role) => PF_INTERNAL_ROLES.has(role))
  );
}

function scopeValues(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return [...new Set(value.map((entry) => String(entry ?? "").trim()).filter(Boolean))];
  }
  if (value instanceof Set) return scopeValues([...value]);
  return [String(value)];
}

function readHostAgencyScopes(
  req: any,
  exec: any,
  roles: readonly string[],
): string[] | undefined {
  for (const candidate of [
    req.agencyScopes,
    req.scopes?.agency_id,
    req.session?.agencyScopes,
    req.session?.scopes?.agency_id,
    req.scopes?.agencyScopes,
    exec?.agencyScopes,
  ]) {
    const parsed = scopeValues(candidate);
    if (parsed !== undefined) return parsed;
  }
  // A present standalone session scopes map without agency_id means the
  // authenticated portal user holds no agency scope (fail closed).
  if (
    req.session?.scopes &&
    typeof req.session.scopes === "object" &&
    !Array.isArray(req.session.scopes) &&
    isPortalOnlyRoles(roles)
  ) {
    return [];
  }
  return undefined;
}

async function queryPortalAgencyScopes(
  tx: PfExecutionContext["tx"],
  companyId: string,
  userId: string,
): Promise<string[]> {
  try {
    const rows = await tx.query(
      `SELECT DISTINCT urs.scope_value AS value
       FROM user_role_scopes urs
       JOIN company_memberships cm ON cm.id = urs.membership_id
       WHERE urs.company_id = ? AND urs.user_id = ? AND urs.vertical_id = 'premium-finance'
         AND cm.company_id = ? AND cm.user_id = ? AND cm.vertical_id = 'premium-finance'
         AND cm.revoked_at IS NULL AND urs.scope_key = 'agency_id'
       ORDER BY urs.scope_value`,
      [companyId, userId, companyId, userId],
    );
    return rows.map((row) => str(row.value)).filter(Boolean);
  } catch {
    return [];
  }
}

function resolveMfaVerifiedAt(req: any, exec: any, mfaState: any): string | null {
  if (typeof req.mfaVerifiedAt === "string" && req.mfaVerifiedAt.length > 0) return req.mfaVerifiedAt;
  const verifiedState =
    req.mfaVerified === true ||
    req.session?.mfaVerified === true ||
    mfaState?.verified === true ||
    mfaState?.mfaVerified === true ||
    mfaState?.mfaAuthenticated === true;
  if (!verifiedState) return null;
  const rawVerifiedAt =
    mfaState?.verifiedAt ??
    mfaState?.mfaVerifiedAt ??
    req.session?.mfaVerifiedAt ??
    null;
  if (typeof rawVerifiedAt === "number" && Number.isFinite(rawVerifiedAt)) {
    const ms = rawVerifiedAt > 1e12 ? rawVerifiedAt : rawVerifiedAt * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof rawVerifiedAt === "string" && rawVerifiedAt.length > 0) return rawVerifiedAt;
  const now = exec?.now instanceof Date ? exec.now : req.now instanceof Date ? req.now : new Date();
  return now.toISOString();
}

function accountingPortsFrom(ports: any, req: any, exec: any): PfAccountingPorts | undefined {
  const ledgerPost = ports?.ledgerPost ?? exec?.accountingPorts?.ledgerPost;
  const enqueueOutboxJournal =
    ports?.enqueueOutboxJournal ?? exec?.accountingPorts?.enqueueOutboxJournal;
  const auditAppend = ports?.auditAppend ?? exec?.auditAppend;
  const vaultSeal = ports?.vaultSeal ?? exec?.vaultSeal;
  if (!ledgerPost && !enqueueOutboxJournal && !auditAppend && !vaultSeal) return undefined;
  return {
    ...(ledgerPost ? { ledgerPost } : {}),
    ...(enqueueOutboxJournal ? { enqueueOutboxJournal } : {}),
    ...(auditAppend ? { auditAppend } : {}),
    ...(vaultSeal ? { vaultSeal } : {}),
  };
}

async function routeCtx(req: any, ports: any): Promise<PfExecutionContext> {
  const exec = req.executionContext;
  if (
    exec &&
    exec.tx &&
    typeof exec.operationId === "string" &&
    typeof exec.bookId === "string" &&
    typeof exec.engine === "string" &&
    exec.companyId
  ) {
    // Already a PF execution context (in-process/preview invocation).
    return exec as PfExecutionContext;
  }
  const rawTx = exec?.tx ?? req.tx;
  if (!rawTx || typeof rawTx.query !== "function" || typeof rawTx.execute !== "function") {
    argError("Route requires a transaction-scoped execution context", {
      field: "executionContext",
      reason: "transaction_scope_required",
    });
  }
  const tx = wrapHostTransaction(rawTx as Record<string, unknown>);
  const companyId = req.companyId ?? exec?.companyId ?? ports?.companyId;
  if (!companyId) argError("Route requires companyId", { field: "companyId" });
  const bookIdRaw = req.bookId ?? exec?.bookId ?? ports?.bookId ?? "default";
  const bookId = typeof bookIdRaw === "string" && bookIdRaw.trim() ? bookIdRaw.trim() : "default";
  const rolesRaw = req.roles ?? req.actorRoles ?? req.session?.roles ?? exec?.actorRoles ?? [];
  const roles = Array.isArray(rolesRaw) ? rolesRaw.map(String) : [];
  const actorRaw = req.actorId ?? req.userId ?? req.session?.userId ?? exec?.actorId ?? null;
  const actorId = actorRaw === null || actorRaw === undefined || actorRaw === "" ? null : String(actorRaw);
  let agencyScopes = readHostAgencyScopes(req, exec, roles);
  if (agencyScopes === undefined && actorId && isPortalOnlyRoles(roles)) {
    agencyScopes = await queryPortalAgencyScopes(tx, String(companyId), actorId);
  } else if (agencyScopes === undefined && isPortalOnlyRoles(roles)) {
    agencyScopes = [];
  }
  const mfaState = req.mfaState ?? exec?.mfaState;
  const accountingPorts = accountingPortsFrom(ports, req, exec);
  const idempotencyValue =
    req.idempotencyKey !== undefined
      ? String(req.idempotencyKey)
      : req.headers?.["x-idempotency-key"]
        ? String(req.headers["x-idempotency-key"])
        : exec?.idempotencyKey !== undefined
          ? String(exec.idempotencyKey)
          : undefined;
  const now =
    req.now instanceof Date
      ? req.now
      : exec?.now instanceof Date
        ? exec.now
        : new Date();
  return createPfExecutionContext(tx, {
    companyId: String(companyId),
    bookId,
    actorId,
    ...(roles.length > 0 || actorId !== null ? { actorRoles: roles } : {}),
    ...(agencyScopes !== undefined ? { agencyScopes } : {}),
    mfaVerifiedAt: resolveMfaVerifiedAt(req, exec, mfaState),
    ...(idempotencyValue !== undefined ? { idempotencyKey: idempotencyValue } : {}),
    operationId: String(
      req.operationId ??
        exec?.operationId ??
        `route:${req.method ?? ""}:${req.subPath ?? req.path ?? ""}`,
    ),
    now,
    ...(exec?.vault || req.vault ? { vault: exec?.vault ?? req.vault } : {}),
    ...(accountingPorts !== undefined ? { accountingPorts } : {}),
    ...(ports?.auditAppend ? { auditAppend: ports.auditAppend } : {}),
    ...(ports?.vaultSeal ? { vaultSeal: ports.vaultSeal } : {}),
  });
}

function assertRouteAuth(
  req: any,
  ctx: PfExecutionContext,
  action: string,
  requireMfa: boolean,
  ports: any,
): void {
  const localTrusted = ctx.actorId === null && ctx.actorRoles === undefined;
  if (localTrusted) return;
  if (!ctx.actorId) {
    throw new PfError("E_PF_AUTH_UNAUTHENTICATED", "Authentication is required", {
      action,
      reason: "unauthenticated",
    });
  }
  const roles = ctx.actorRoles ?? [];
  if (!hasRoleAction(roles, action)) {
    throw new PfError("E_PF_AUTH_DENIED", "Actor lacks required capability", {
      action,
      reason: "insufficient_role",
    });
  }
  if (requireMfa && !ctx.mfaVerifiedAt) {
    throw new PfError("E_PF_MFA_REQUIRED", "Fresh MFA verification is required", {
      action,
      reason: "mfa_required",
    });
  }
}

function extractParams(pattern: string, req: any): Record<string, string> {
  if (req.params && typeof req.params === "object") return req.params;
  let path = String(req.subPath ?? req.path ?? "");
  const prefix = "/api/v/premium-finance";
  if (path.startsWith(prefix)) path = path.slice(prefix.length) || "/";
  path = path.split("?")[0] ?? path;
  const patternParts = pattern.split("/").filter(Boolean);
  const pathParts = path.split("/").filter(Boolean);
  const out: Record<string, string> = {};
  if (patternParts.length !== pathParts.length) return out;
  for (let index = 0; index < patternParts.length; index += 1) {
    const patternPart = patternParts[index]!;
    if (patternPart.startsWith(":")) out[patternPart.slice(1)] = decodeURIComponent(pathParts[index]!);
  }
  return out;
}

async function agencyFromTx(
  ctx: PfExecutionContext,
  sql: string,
  params: readonly unknown[],
): Promise<string | null> {
  try {
    const rows = await ctx.tx.query(sql, params);
    const value = rows[0]?.agency_id;
    return value === null || value === undefined ? null : str(value);
  } catch {
    return null;
  }
}

async function resolveRouteResourceScope(
  pattern: string,
  req: any,
  ctx: PfExecutionContext,
  params: Record<string, string>,
): Promise<Record<string, unknown>> {
  const query = queryOf(req);
  const body = bodyOf(req);
  let agencyId: string | null = null;
  for (const candidate of [
    query.agencyId,
    query.agency_id,
    body.agencyId,
    body.agency_id,
    params.agencyId,
    params.agency_id,
  ]) {
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== "") {
      agencyId = String(candidate).trim();
      break;
    }
  }
  if (!agencyId && pattern === "/agencies/:id" && params.id) {
    agencyId = params.id;
  }
  if (!agencyId && params.id) {
    if (pattern.startsWith("/borrowers/")) {
      agencyId = await agencyFromTx(
        ctx,
        "SELECT agency_id FROM pf_borrowers WHERE id = ? AND company_id = ?",
        [params.id, ctx.companyId],
      );
    } else if (pattern.startsWith("/quotes/")) {
      agencyId = await agencyFromTx(
        ctx,
        "SELECT agency_id FROM pf_quotes WHERE id = ? AND company_id = ?",
        [params.id, ctx.companyId],
      );
    } else if (pattern.startsWith("/contracts/")) {
      agencyId = await agencyFromTx(
        ctx,
        "SELECT agency_id FROM pf_contracts WHERE id = ? AND company_id = ?",
        [params.id, ctx.companyId],
      );
    } else if (pattern.startsWith("/disbursements/")) {
      agencyId = await agencyFromTx(
        ctx,
        `SELECT c.agency_id AS agency_id
         FROM pf_carrier_disbursements d
         JOIN pf_contracts c ON c.id = d.contract_id AND c.company_id = d.company_id
         WHERE d.id = ? AND d.company_id = ?`,
        [params.id, ctx.companyId],
      );
    } else if (pattern.startsWith("/ach-authorizations/")) {
      agencyId = await agencyFromTx(
        ctx,
        `SELECT c.agency_id AS agency_id
         FROM pf_ach_authorizations a
         JOIN pf_contracts c ON c.id = a.contract_id AND c.company_id = a.company_id
         WHERE a.id = ? AND a.company_id = ?`,
        [params.id, ctx.companyId],
      );
    } else if (pattern.startsWith("/payment-notices/")) {
      agencyId = await agencyFromTx(
        ctx,
        `SELECT c.agency_id AS agency_id
         FROM pf_payment_notices p
         JOIN pf_contracts c ON c.id = p.contract_id AND c.company_id = p.company_id
         WHERE p.id = ? AND p.company_id = ?`,
        [params.id, ctx.companyId],
      );
    } else if (pattern.startsWith("/notices/")) {
      agencyId = await agencyFromTx(
        ctx,
        `SELECT c.agency_id AS agency_id
         FROM pf_notices n
         JOIN pf_contracts c ON c.id = n.contract_id AND c.company_id = n.company_id
         WHERE n.id = ? AND n.company_id = ?`,
        [params.id, ctx.companyId],
      );
    }
  }
  if (agencyId) return { agency_id: agencyId };
  if (ctx.agencyScopes !== undefined) {
    return ctx.agencyScopes.length > 0
      ? { agency_id: [...ctx.agencyScopes] }
      : { agency_id: [] };
  }
  return {};
}

function isModeBHttpInvocation(req: any, ports: any): boolean {
  return Boolean(
    req &&
      req.res &&
      typeof ports?.authorize === "function" &&
      typeof ports?.enqueueOutboxJournal === "function" &&
      typeof ports?.ledgerPost !== "function",
  );
}

function pfErrorResponse(error: PfError): { readonly status: number; readonly body: Record<string, unknown> } {
  return {
    status: error.httpStatus,
    body: {
      ok: false,
      code: error.code,
      error: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  };
}

function makeRoute(
  pattern: string,
  meta: { readonly action: string; readonly requireMfa?: boolean; readonly strict?: boolean },
  fn: (args: { req: any; ctx: PfExecutionContext; params: Record<string, string>; ports: any }) => Promise<any>,
): Handler {
  const handler = (async (reqInput: any = {}, ports: any = {}) => {
    let req = reqInput;
    try {
      req =
        reqInput?.body && typeof reqInput.body === "object" && !Array.isArray(reqInput.body)
          ? { ...reqInput, body: hydrateBodyRationals(reqInput.body) }
          : reqInput;
      const params = extractParams(pattern, req);
      const ctx = await routeCtx(req, ports);
      assertRouteAuth(req, ctx, meta.action, Boolean(meta.requireMfa), ports);
      const localTrusted = ctx.actorId === null && ctx.actorRoles === undefined;
      if (typeof ports?.authorize === "function" && !localTrusted) {
        const resourceScope = await resolveRouteResourceScope(pattern, req, ctx, params);
        await ports.authorize(req, {
          action: meta.action,
          resourceScope,
          requireMfa: Boolean(meta.requireMfa),
        });
      }
      return await fn({ req, ctx, params, ports });
    } catch (error) {
      if (error instanceof PfError && isModeBHttpInvocation(req ?? reqInput, ports)) {
        return pfErrorResponse(error);
      }
      throw error;
    }
  }) as Handler;
  handler.action = meta.action;
  handler.ssoMode = meta.strict || meta.requireMfa ? "strict" : "standard";
  handler.requireMfa = Boolean(meta.requireMfa);
  handler.resourceScope = (args: {
    readonly body?: Record<string, unknown>;
    readonly query?: Record<string, unknown>;
    readonly session?: { readonly scopes?: Record<string, unknown> };
  }) => {
    const body = args?.body ?? {};
    const query = args?.query ?? {};
    const explicit =
      body.agencyId ?? body.agency_id ?? query.agencyId ?? query.agency_id;
    if (explicit !== undefined && explicit !== null && String(explicit).trim() !== "") {
      return { agency_id: String(explicit).trim() };
    }
    const scoped = args?.session?.scopes?.agency_id;
    if (Array.isArray(scoped) && scoped.length > 0) {
      return { agency_id: scoped.map(String) };
    }
    return {};
  };
  return handler;
}

function single(kind: string, row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, [kind]: row };
}

const RATIONAL_BODY_KEYS = new Set([
  "grossPremium",
  "downPayment",
  "requestedAnnualRate",
  "originationFee",
  "taxableObligation",
  "amount",
  "cancellationFee",
  "refundDeMinimis",
  "surplusRefundDeMinimis",
  "maxAnnualRate",
  "originationFeeCap",
  "delinquencyPercentRate",
  "delinquencyMinFlat",
  "delinquencyPersonalMaxFlat",
  "delinquencyCommercialMaxFlat",
  "cancellationFeeCap",
  "nsfFeeCap",
  "commercialMaxAnnualRate",
  "minimumEarnedPct",
]);

function rationalFromBodyValue(value: unknown): Rational {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.num !== undefined && record.denom !== undefined) {
      let raw: { num: bigint; denom: bigint };
      try {
        raw = {
          num: BigInt(String(record.num)),
          denom: BigInt(String(record.denom)),
        };
      } catch {
        argError("Expected exact Rational value", { reason: "invalid_rational" });
      }
      assertBoundedRational(raw, "rational");
      return normalizeRational(raw);
    }
  }
  if (typeof value === "string") {
    try {
      return parseDecimalToRational(value.trim());
    } catch {
      argError("Expected exact Rational value", { reason: "invalid_rational" });
    }
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    try {
      return parseDecimalToRational(String(value));
    } catch {
      argError("Expected exact Rational value", { reason: "invalid_rational" });
    }
  }
  argError("Expected exact Rational value", { reason: "invalid_rational" });
}

function hydrateBodyRationals(value: unknown, key?: string): unknown {
  if (key && RATIONAL_BODY_KEYS.has(key) && value !== null && value !== undefined) {
    return rationalFromBodyValue(value);
  }
  if (Array.isArray(value)) return value.map((entry) => hydrateBodyRationals(entry));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
      out[entryKey] = hydrateBodyRationals(entryValue, entryKey);
    }
    return out;
  }
  return value;
}

function bodyOf(req: any): Record<string, any> {
  return req?.body && typeof req.body === "object" ? req.body : {};
}

function queryOf(req: any): Record<string, any> {
  return req?.query && typeof req.query === "object" ? req.query : {};
}

function ok(data: unknown, status = 200) {
  return { status, data };
}

async function reportDataForRoute(
  ctx: PfExecutionContext,
  reportType: ReportType,
  query: Record<string, any>,
  roles: readonly string[],
): Promise<Record<string, unknown>> {
  const isPortal = isPortalOnlyRoles(roles);
  if (isPortal && reportType === "premium-finance:disbursements") {
    throw new PfError("E_PF_AUTH_DENIED", "Disbursements report is internal only", {
      reason: "portal_report_forbidden",
    });
  }
  const contracts = await listContracts(ctx, {
    ...(query.agencyId ? { agencyId: query.agencyId } : {}),
  });
  const contractIds = contracts.map((row) => String(row.id));
  const agencyRows = await ctx.tx.query(
    "SELECT id, name, agency_code FROM pf_agencies WHERE company_id = ? ORDER BY id",
    [ctx.companyId],
  );
  const agencies = agencyRows
    .filter((row) => !isPortal || ctx.agencyScopes === undefined || ctx.agencyScopes.includes(str(row.id)))
    .map((row) => ({ id: str(row.id), name: str(row.name), agencyCode: str(row.agency_code) }));
  const carrierRows = await ctx.tx.query(
    "SELECT * FROM pf_carriers WHERE company_id = ? ORDER BY carrier_code",
    [ctx.companyId],
  );
  const carriers = carrierRows.map(mapCarrier);
  const policyRows = await ctx.tx.query(
    "SELECT * FROM pf_policies WHERE company_id = ? ORDER BY id",
    [ctx.companyId],
  );
  const policies = policyRows
    .filter((row) => contractIds.includes(str(row.contract_id)))
    .map(mapPolicyRow);
  const installmentRows = await ctx.tx.query(
    "SELECT * FROM pf_installments WHERE company_id = ? ORDER BY contract_id, installment_no",
    [ctx.companyId],
  );
  const installments = installmentRows
    .filter((row) => contractIds.includes(str(row.contract_id)))
    .map(mapInstallmentRow);
  const disbursementRows = await ctx.tx.query(
    "SELECT * FROM pf_carrier_disbursements WHERE company_id = ? ORDER BY id",
    [ctx.companyId],
  );
  const scopedContractForDisb = new Map(
    (await ctx.tx.query("SELECT id, agency_id FROM pf_contracts WHERE company_id = ?", [ctx.companyId])).map(
      (row) => [str(row.id), str(row.agency_id)],
    ),
  );
  const disbursements = disbursementRows
    .filter((row) => {
      const agencyId = scopedContractForDisb.get(str(row.contract_id)) ?? "";
      if (!isPortal) return true;
      return ctx.agencyScopes === undefined || ctx.agencyScopes.includes(agencyId);
    })
    .map(mapDisbursementRow);
  return {
    companyId: ctx.companyId,
    generatedAt: isoDatePart(new Date().toISOString()),
    ...(query.asOfDate ? { asOfDate: String(query.asOfDate) } : {}),
    contracts,
    agencies,
    carriers,
    policies,
    installments,
    disbursements,
  };
}

const REQUIRED_PORT_KEYS = [
  "ledgerPost",
  "ledgerRead",
  "subledgerInvoice",
  "documentsRender",
  "vaultSeal",
  "auditAppend",
  "trustAssert",
] as const;

function assertRequiredPortCapabilities(ports: any): void {
  if (!ports || typeof ports !== "object") return;
  const knownKeys = [...REQUIRED_PORT_KEYS, "enqueueOutboxJournal"];
  const presentKnown = knownKeys.filter((key) => ports[key] !== undefined);
  if (presentKnown.length === 0) return;
  if (ports.ledgerPost !== undefined) {
    // Mode A embedded host ports must expose the complete capability set.
    for (const key of REQUIRED_PORT_KEYS) {
      if (ports[key] === undefined) {
        throw new PfError("E_PF_CLI_ARGS", "Required host capability port is missing", {
          capability: key,
          reason: "missing_required_capability",
        });
      }
    }
    return;
  }
  // Mode B standalone host ports expose documents/vault/audit/authorize and
  // enqueueOutboxJournal (ledger.post is intentionally Mode-A-only).
  for (const key of ["documentsRender", "vaultSeal", "auditAppend"] as const) {
    if (ports[key] === undefined) {
      throw new PfError("E_PF_CLI_ARGS", "Required host capability port is missing", {
        capability: key,
        reason: "missing_required_capability",
      });
    }
  }
}

export function createRoutes(ports: any = {}): Record<string, any> {
  assertRequiredPortCapabilities(ports);
  const routes: Record<string, any> = {};

  const add = (
    key: string,
    action: string,
    fn: (args: any) => Promise<any>,
    options: { readonly requireMfa?: boolean; readonly strict?: boolean } = {},
  ) => {
    const pattern = key.slice(key.indexOf(" ") + 1);
    routes[key] = makeRoute(pattern, { action, ...options }, fn);
  };

  add("GET /agencies", "premium-finance:agency:read", async ({ req, ctx }) =>
    ok({ agencies: await listAgencies(ctx, queryOf(req)) }));
  add("POST /agencies", "premium-finance:agency:write", async ({ req, ctx }) =>
    ok(single("agency", await createAgency(ctx, bodyOf(req))), 201));
  add("GET /agencies/:id", "premium-finance:agency:read", async ({ ctx, params }) =>
    ok(single("agency", await getAgency(ctx, params.id))));
  add("PATCH /agencies/:id", "premium-finance:agency:write", async ({ req, ctx, params }) =>
    ok(single("agency", await updateAgency(ctx, { ...bodyOf(req), id: params.id }))));

  add("GET /carriers", "premium-finance:policy:read", async ({ req, ctx }) =>
    ok({ carriers: await listCarriers(ctx, queryOf(req)) }));
  add("POST /carriers", "premium-finance:policy:write", async ({ req, ctx }) =>
    ok(single("carrier", await createCarrier(ctx, bodyOf(req))), 201));
  add("GET /carriers/:id", "premium-finance:policy:read", async ({ ctx, params }) =>
    ok(single("carrier", await getCarrier(ctx, params.id))));
  add("PATCH /carriers/:id", "premium-finance:policy:write", async ({ req, ctx, params }) =>
    ok(single("carrier", await updateCarrier(ctx, { ...bodyOf(req), id: params.id }))));

  add("GET /borrowers", "premium-finance:quote:read", async ({ req, ctx }) =>
    ok({ borrowers: await listBorrowers(ctx, queryOf(req)) }));
  add("POST /borrowers", "premium-finance:quote:write", async ({ req, ctx }) =>
    ok(single("borrower", await createBorrower(ctx, bodyOf(req))), 201));
  add("GET /borrowers/:id", "premium-finance:quote:read", async ({ ctx, params }) =>
    ok(single("borrower", await getBorrower(ctx, params.id))));
  add("PATCH /borrowers/:id", "premium-finance:quote:write", async ({ req, ctx, params }) =>
    ok(single("borrower", await updateBorrower(ctx, { ...bodyOf(req), id: params.id }))));

  add("GET /configs", "premium-finance:config:read", async ({ ctx }) =>
    ok({ configs: await listJurisdictionConfigs(ctx) }));
  add("GET /configs/:jurisdiction/:year", "premium-finance:config:read", async ({ ctx, params }) =>
    ok(single("config", await getJurisdictionConfig(ctx, params.jurisdiction, Number(params.year)))));
  add(
    "PUT /configs/:jurisdiction/:year",
    "premium-finance:config:approve",
    async ({ req, ctx, params }) => {
      const body = bodyOf(req);
      return ok(
        single(
          "config",
          await upsertJurisdictionConfig(ctx, {
            ...body,
            jurisdictionCode: body.jurisdictionCode ?? params.jurisdiction,
            effectiveYear: body.effectiveYear ?? Number(params.year),
          }),
        ),
      );
    },
    { requireMfa: true, strict: true },
  );

  add("POST /quotes/calculate", "premium-finance:quote:write", async ({ req }) => {
    const body = bodyOf(req);
    const result = calculateQuote(body.quoteInput ?? body);
    return ok({ quote: result, ...result });
  });
  add("GET /quotes", "premium-finance:quote:read", async ({ req, ctx }) =>
    ok({ quotes: await listQuotes(ctx, queryOf(req)) }));
  add("POST /quotes", "premium-finance:quote:write", async ({ req, ctx }) =>
    ok(single("quote", await createQuote(ctx, bodyOf(req))), 201));
  add("GET /quotes/:id", "premium-finance:quote:read", async ({ ctx, params }) =>
    ok(single("quote", await getQuote(ctx, params.id))));
  add("POST /quotes/:id/convert", "premium-finance:contract:write", async ({ req, ctx, params }) =>
    ok(single("contract", await convertQuoteToContract(ctx, { ...bodyOf(req), quoteId: params.id })), 201));

  add("GET /contracts", "premium-finance:contract:read", async ({ req, ctx }) =>
    ok({ contracts: await listContracts(ctx, queryOf(req)) }));
  add("POST /contracts", "premium-finance:contract:write", async ({ req, ctx }) =>
    ok(single("contract", await createContract(ctx, bodyOf(req))), 201));
  add("GET /contracts/:id", "premium-finance:contract:read", async ({ ctx, params }) =>
    ok(single("contract", await getContract(ctx, params.id))));
  add("POST /contracts/:id/submit", "premium-finance:contract:write", async ({ req, ctx, params }) => {
    const body = bodyOf(req);
    const version = body.expectedVersion ?? body.expected_version;
    return ok(single("contract", await submitContractForFunding(ctx, params.id, Number(version))));
  });
  add(
    "POST /contracts/:id/fund",
    "premium-finance:contract:fund",
    async ({ req, ctx, params }) => {
      const body = bodyOf(req);
      return ok(
        await fundContract(ctx, {
          ...body,
          contractId: params.id,
          ...(ctx.idempotencyKey && body.idempotencyKey === undefined && body.idempotency_key === undefined
            ? { idempotencyKey: ctx.idempotencyKey }
            : {}),
        }),
      );
    },
    { requireMfa: true, strict: true },
  );
  add(
    "POST /contracts/:id/cancel",
    "premium-finance:contract:cancel",
    async ({ req, ctx, params }) => {
      const body = bodyOf(req);
      return ok(
        await cancelContract(ctx, {
          ...body,
          contractId: params.id,
          ...(ctx.idempotencyKey && body.idempotencyKey === undefined && body.idempotency_key === undefined
            ? { idempotencyKey: ctx.idempotencyKey }
            : {}),
        }),
      );
    },
    { requireMfa: true, strict: true },
  );
  add("GET /contracts/:id/payoff", "premium-finance:contract:read", async ({ req, ctx, params }) => {
    const q = queryOf(req);
    return ok(
      single(
        "payoff",
        await calculateServicingPayoff(ctx, {
          contractId: params.id,
          payoffDate: q.payoffDate ?? q.payoff_date ?? isoDatePart(new Date().toISOString()),
          ...(q.cancellationFee !== undefined ? { cancellationFee: q.cancellationFee } : {}),
          ...(q.refundMethodOverride ? { refundMethodOverride: q.refundMethodOverride } : {}),
        }),
      ),
    );
  });
  add("GET /contracts/:id/policies", "premium-finance:policy:read", async ({ ctx, params }) =>
    ok({ policies: await listContractPolicies(ctx, params.id) }));
  add("POST /contracts/:id/policies", "premium-finance:policy:write", async ({ req, ctx, params }) =>
    ok(single("policy", await addContractPolicy(ctx, params.id, bodyOf(req))), 201));
  add("GET /contracts/:id/installments", "premium-finance:contract:read", async ({ ctx, params }) =>
    ok({ installments: await listContractInstallments(ctx, params.id) }));
  add("POST /contracts/:id/payments", "premium-finance:payment:post", async ({ req, ctx, params }) => {
    const body = bodyOf(req);
    return ok(
      await postPayment(ctx, {
        ...body,
        contractId: params.id,
        ...(ctx.idempotencyKey && body.idempotencyKey === undefined && body.idempotency_key === undefined
          ? { idempotencyKey: ctx.idempotencyKey }
          : {}),
      }),
      201,
    );
  }, { strict: true });
  add(
    "POST /contracts/:id/payments/:eventId/reverse",
    "premium-finance:payment:reverse",
    async ({ req, ctx, params }) => {
      const body = bodyOf(req);
      return ok(
        await reversePayment(ctx, {
          ...body,
          contractId: params.id,
          originalEventId: params.eventId,
          ...(ctx.idempotencyKey && body.idempotencyKey === undefined && body.idempotency_key === undefined
            ? { idempotencyKey: ctx.idempotencyKey }
            : {}),
        }),
      );
    },
    { requireMfa: true, strict: true },
  );
  add("POST /contracts/:id/late-fees", "premium-finance:servicing:write", async ({ req, ctx, params }) => {
    const body = bodyOf(req);
    return ok(
      await assessLateFee(ctx, {
        ...body,
        contractId: params.id,
        ...(ctx.idempotencyKey && body.idempotencyKey === undefined && body.idempotency_key === undefined
          ? { idempotencyKey: ctx.idempotencyKey }
          : {}),
      }),
    );
  }, { strict: true });
  add(
    "POST /contracts/:id/upfront-collections",
    "premium-finance:payment:post",
    async ({ req, ctx, params }) => {
      const body = bodyOf(req);
      return ok(
        await recordUpfrontCollection(ctx, {
          ...body,
          contractId: params.id,
          ...(ctx.idempotencyKey && body.idempotencyKey === undefined && body.idempotency_key === undefined
            ? { idempotencyKey: ctx.idempotencyKey }
            : {}),
        }),
        201,
      );
    },
    { strict: true },
  );
  add(
    "POST /contracts/:id/refunds",
    "premium-finance:payment:post",
    async ({ req, ctx, params }) => {
      const body = bodyOf(req);
      return ok(
        await recordBorrowerRefund(ctx, {
          ...body,
          contractId: params.id,
          ...(ctx.idempotencyKey && body.idempotencyKey === undefined && body.idempotency_key === undefined
            ? { idempotencyKey: ctx.idempotencyKey }
            : {}),
        }),
        201,
      );
    },
    { strict: true },
  );

  add("GET /disbursements", "premium-finance:disbursement:read", async ({ req, ctx }) =>
    ok({ disbursements: await listDisbursements(ctx, queryOf(req)) }));
  add("POST /disbursements", "premium-finance:disbursement:pay", async ({ req, ctx }) =>
    ok(single("disbursement", await createDisbursement(ctx, bodyOf(req))), 201));
  add("POST /disbursements/:id/approve", "premium-finance:disbursement:pay", async ({ req, ctx, params }) =>
    ok(single("disbursement", await approveDisbursement(ctx, { ...bodyOf(req), disbursementId: params.id }))), { strict: true });
  add(
    "POST /disbursements/:id/pay",
    "premium-finance:disbursement:pay",
    async ({ req, ctx, params }) => {
      const body = bodyOf(req);
      return ok(
        await payDisbursement(ctx, {
          ...body,
          disbursementId: params.id,
          ...(ctx.idempotencyKey && body.idempotencyKey === undefined && body.idempotency_key === undefined
            ? { idempotencyKey: ctx.idempotencyKey }
            : {}),
        }),
      );
    },
    { requireMfa: true, strict: true },
  );
  add("POST /disbursements/:id/void", "premium-finance:disbursement:pay", async ({ req, ctx, params }) =>
    ok(single("disbursement", await voidDisbursement(ctx, { ...bodyOf(req), disbursementId: params.id }))), { strict: true });

  add("GET /contracts/:id/ach-authorizations", "premium-finance:payment:read", async ({ ctx, params }) =>
    ok({ achAuthorizations: await listAchAuthorizations(ctx, params.id) }));
  add("POST /contracts/:id/ach-authorizations", "premium-finance:payment:post", async ({ req, ctx, params }) =>
    ok(
      single("achAuthorization", await recordAchAuthorization(ctx, { ...bodyOf(req), contractId: params.id })),
      201,
    ));
  add("POST /ach-authorizations/:id/revoke", "premium-finance:payment:post", async ({ ctx, params }) =>
    ok(single("achAuthorization", await revokeAchAuthorization(ctx, params.id))));

  add("GET /payment-notices", "premium-finance:payment:read", async ({ req, ctx }) =>
    ok({ paymentNotices: await listPaymentNotices(ctx, queryOf(req)) }));
  add("POST /payment-notices/:id/apply", "premium-finance:payment:post", async ({ req, ctx, params }) =>
    ok(await applyPaymentNotice(ctx, params.id, bodyOf(req))), { strict: true });
  add("POST /payment-notices/:id/reject", "premium-finance:payment:post", async ({ req, ctx, params }) =>
    ok(single("paymentNotice", await rejectPaymentNotice(ctx, params.id, bodyOf(req)))));

  add("GET /contracts/:id/notices", "premium-finance:notice:read", async ({ ctx, params }) =>
    ok({ notices: await listContractNotices(ctx, params.id) }));
  add("POST /contracts/:id/notices", "premium-finance:notice:issue", async ({ req, ctx, params }) =>
    ok(single("notice", await issueNotice(ctx, { ...bodyOf(req), contractId: params.id })), 201));
  add("GET /notices/:id/render", "premium-finance:notice:read", async ({ ctx, params }) =>
    ok(single("render", await renderStoredNotice(ctx, params.id))));

  add("GET /reports/:type", "premium-finance:report:read", async ({ req, ctx }) => {
    const q = queryOf(req);
    const rawType = String(req.params?.type ?? extractParams("/reports/:type", req).type ?? "");
    const type = rawType.startsWith("premium-finance:") ? rawType : `premium-finance:${rawType}`;
    const format = String(q.format ?? "json") as ReportFormat;
    const data = await reportDataForRoute(ctx, type as ReportType, q, ctx.actorRoles ?? []);
    const rendered = renderReport(type, format, data);
    return ok({ ...rendered, report: rendered });
  });

  add("GET /contact-inquiries", "premium-finance:report:read", async ({ ctx }) => {
    const routeRoles = ctx.actorRoles ?? [];
    if (isPortalOnlyRoles(routeRoles)) {
      throw new PfError("E_PF_AUTH_DENIED", "Contact inquiries are internal only", {
        reason: "portal_report_forbidden",
      });
    }
    return ok({ inquiries: await listContactInquiries(ctx) });
  });
  add(
    "POST /admin/pii/rotate",
    "premium-finance:admin:manage",
    async ({ req, ctx }) => {
      const body = bodyOf(req);
      return ok(await rotatePiiKeys(ctx, { targetKeyId: body.targetKeyId ?? body.target_key_id }));
    },
    { requireMfa: true, strict: true },
  );
  add(
    "POST /admin/retention/redact",
    "premium-finance:admin:manage",
    async ({ req, ctx }) => {
      const body = bodyOf(req);
      return ok(await redactExpiredSubmissions(ctx, body.asOfIso ?? body.asOf ?? isoDatePart(new Date().toISOString())));
    },
    { requireMfa: true, strict: true },
  );

  // Both Mode A (sure-accounting server) and Mode B (StandaloneVerticalHost)
  // dispatch dynamic path-parameter routes via this generic handler.
  routes.handle = async (method: string, subPath: string, req: any, routePorts: any) => {
    const found = matchPfRoute(routes, method, subPath);
    if (!found) {
      throw new PfError("E_PF_NOT_FOUND", "Unknown premium-finance route", {
        method,
        path: subPath,
        reason: "unknown_route",
      });
    }
    const reqWithParams =
      req && typeof req === "object"
        ? { ...req, params: { ...found.params, ...(req.params ?? {}) } }
        : { params: found.params };
    return await found.handler(reqWithParams, routePorts);
  };

  // sure-accounting's standalone router looks up exact "METHOD /path" keys
  // before falling back to a generic handle (which receives no route
  // metadata). Expose a Proxy that resolves dynamic path-parameter keys to
  // metadata-preserving wrappers so strict/MFA/action/scope metadata applies
  // identically in Mode A and Mode B.
  const dynamicWrappers = new Map<string, Handler>();
  return new Proxy(routes, {
    has(target, prop) {
      if (typeof prop === "string") {
        const space = prop.indexOf(" ");
        if (space > 0) {
          const method = prop.slice(0, space).toUpperCase();
          const path = prop.slice(space + 1);
          if (matchPfRoute(target, method, path)) return true;
        }
      }
      return prop in target;
    },
    get(target, prop, receiver) {
      if (typeof prop === "string") {
        const space = prop.indexOf(" ");
        if (space > 0) {
          const method = prop.slice(0, space).toUpperCase();
          const path = prop.slice(space + 1);
          if (!(prop in target)) {
            const found = matchPfRoute(target, method, path);
            if (found) {
              let wrapper = dynamicWrappers.get(prop);
              if (!wrapper) {
                wrapper = (async (req: any, routePorts: any) => {
                  const reqWithParams =
                    req && typeof req === "object"
                      ? { ...req, params: { ...found.params, ...(req.params ?? {}) } }
                      : { params: found.params };
                  return await found.handler(reqWithParams, routePorts);
                }) as Handler;
                if (found.handler.action !== undefined) wrapper.action = found.handler.action;
                if (found.handler.ssoMode !== undefined) wrapper.ssoMode = found.handler.ssoMode;
                if (found.handler.requireMfa !== undefined) wrapper.requireMfa = found.handler.requireMfa;
                if (found.handler.resourceScope !== undefined) {
                  wrapper.resourceScope = found.handler.resourceScope;
                }
                dynamicWrappers.set(prop, wrapper);
              }
              return wrapper;
            }
          }
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const DEFAULT_SUPPORT_EMAIL = ["support", "example.invalid"].join("@");

export function createPublicRoutes(ports: any = {}): Record<string, (req: any, portsArg?: any) => Promise<any>> {
  const publicPorts = { ...ports };
  const fixedCompanyId = publicPorts.companyId;
  const unwrapBody = (req: any): Record<string, any> => {
    const body = bodyOf(req);
    const copy: Record<string, any> = { ...body };
    delete copy.companyId;
    delete copy.company_id;
    return copy;
  };
  const withPublicCtx = async <T>(
    req: any,
    portsArg: any,
    fn: (ctx: PfExecutionContext) => Promise<T>,
  ): Promise<T> => {
    const merged = {
      ...req,
      ...(req.companyId === undefined && fixedCompanyId !== undefined ? { companyId: fixedCompanyId } : {}),
    };
    const combinedPorts = { ...publicPorts, ...(portsArg ?? {}) };
    if (merged.executionContext?.tx || merged.tx) {
      return fn(await routeCtx(merged, combinedPorts));
    }
    const driver = combinedPorts.driver ?? merged.driver;
    if (driver && typeof driver.withTransaction === "function") {
      return driver.withTransaction(async (tx: any) =>
        fn(await routeCtx({ ...merged, tx }, combinedPorts)),
      );
    }
    return fn(await routeCtx(merged, combinedPorts));
  };
  return {
    "POST /pay": async (req: any, portsArg?: any) => {
      const notice = await withPublicCtx(req, portsArg, (ctx) =>
        submitPaymentNotice(ctx, unwrapBody(req)),
      );
      return { status: 201, data: { ...notice, notice } };
    },
    "POST /contact": async (req: any, portsArg?: any) => {
      const inquiry = await withPublicCtx(req, portsArg, (ctx) =>
        submitContactInquiry(ctx, unwrapBody(req)),
      );
      return { status: 201, data: { ...inquiry, inquiry } };
    },
    "GET /legal/terms": async (req: any, portsArg?: any) => {
      const companyName = String(
        portsArg?.companyName ?? publicPorts.companyName ?? "Premium Finance Company",
      );
      const supportEmail = String(
        portsArg?.supportEmail ?? publicPorts.supportEmail ?? DEFAULT_SUPPORT_EMAIL,
      );
      const content = `<h1>${escapeHtml(companyName)} — Premium Finance Terms</h1><p>Statutory premium finance disclosures apply. Contact ${escapeHtml(supportEmail)}.</p>`;
      return { status: 200, data: { legal: "terms", companyName, supportEmail, content } };
    },
    "GET /legal/privacy": async (req: any, portsArg?: any) => {
      const companyName = String(
        portsArg?.companyName ?? publicPorts.companyName ?? "Premium Finance Company",
      );
      const supportEmail = String(
        portsArg?.supportEmail ?? publicPorts.supportEmail ?? DEFAULT_SUPPORT_EMAIL,
      );
      const content = `<h1>${escapeHtml(companyName)} — Privacy Notice</h1><p>Payment and contact submissions are encrypted and retained for limited periods. Contact ${escapeHtml(supportEmail)}.</p>`;
      return { status: 200, data: { legal: "privacy", companyName, supportEmail, content } };
    },
  };
}

export function matchPfRoute(
  table: Record<string, Handler>,
  method: string,
  path: string,
): { key: string; handler: Handler; params: Record<string, string> } | null {
  let cleanPath = path.split("?")[0] ?? path;
  const prefix = "/api/v/premium-finance";
  if (cleanPath.startsWith(prefix)) cleanPath = cleanPath.slice(prefix.length) || "/";
  const pathParts = cleanPath.split("/").filter(Boolean);
  for (const [key, handler] of Object.entries(table)) {
    const [keyMethod, pattern] = key.split(" ");
    if (keyMethod !== method.toUpperCase()) continue;
    const patternParts = (pattern ?? "").split("/").filter(Boolean);
    if (patternParts.length !== pathParts.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let index = 0; index < patternParts.length; index += 1) {
      const part = patternParts[index]!;
      if (part.startsWith(":")) params[part.slice(1)] = decodeURIComponent(pathParts[index]!);
      else if (part !== pathParts[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return { key, handler, params };
  }
  return null;
}

export async function invokePfRoute(
  table: Record<string, Handler>,
  method: string,
  path: string,
  req: Record<string, any>,
  ports: any = {},
): Promise<any> {
  const found = matchPfRoute(table, method, path);
  if (!found) {
    throw new PfError("E_PF_NOT_FOUND", "Unknown premium-finance route", {
      method,
      path,
      reason: "unknown_route",
    });
  }
  return found.handler({ ...req, params: { ...found.params, ...(req.params ?? {}) } }, ports);
}

export async function checkDisableBlockers(
  driver: any,
  scope: { readonly companyId: string; readonly bookId?: string },
): Promise<string | null> {
  if (!driver || typeof driver.query !== "function") {
    throw new PfError("E_PF_CLI_ARGS", "checkDisableBlockers requires a store driver with query", {
      reason: "invalid_driver",
    });
  }
  if (typeof scope?.companyId !== "string" || scope.companyId.trim() === "") {
    argError("checkDisableBlockers requires companyId", {
      field: "companyId",
      reason: "missing_company_id",
    });
  }
  const usesDollar =
    driver.bindingName === "pg" ||
    driver.engineName === "postgres" ||
    driver.engineName === "pg";
  const ph = (index: number) => (usesDollar ? `$${index}` : "?");
  const contracts = (await driver.query(
    `SELECT id, status FROM pf_contracts WHERE company_id = ${ph(1)} AND status IN ('draft', 'pending_funding', 'active', 'delinquent', 'notice_of_intent') ORDER BY id LIMIT 1`,
    [scope.companyId],
  )) as DbRow[];
  if (contracts.length > 0) return "active or pending premium-finance contracts exist";
  const disbursements = (await driver.query(
    `SELECT id, status FROM pf_carrier_disbursements WHERE company_id = ${ph(1)} AND status IN ('pending', 'approved') ORDER BY id LIMIT 1`,
    [scope.companyId],
  )) as DbRow[];
  if (disbursements.length > 0) return "pending or approved carrier disbursements exist";
  const notices = (await driver.query(
    `SELECT id, status FROM pf_payment_notices WHERE company_id = ${ph(1)} AND status IN ('received', 'verified') ORDER BY id LIMIT 1`,
    [scope.companyId],
  )) as DbRow[];
  if (notices.length > 0) return "unresolved premium-finance payment notices exist";
  return null;
}
