// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — authenticated and public route tables for premium finance.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import { PF_RBAC } from "@shing.wong/sure-premium-finance-model";
import { calculateQuote } from "@shing.wong/sure-premium-finance-rules";
import { renderReport, type ReportFormat, type ReportType } from "@shing.wong/sure-premium-finance-documents";
import type { PfExecutionContext } from "./tx-context.js";
import { isTransactionScoped } from "./driver.js";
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
};

function isPortalOnlyRoles(roles: readonly string[]): boolean {
  return roles.length > 0 && roles.every((role) => role === "pf_agent");
}

function routeCtx(req: any, ports: any): PfExecutionContext {
  const exec = req.executionContext;
  if (exec && exec.tx && exec.companyId) return exec as PfExecutionContext;
  const tx = req.tx;
  if (!tx || !isTransactionScoped(tx)) {
    argError("Route requires a transaction-scoped execution context", {
      field: "executionContext",
      reason: "transaction_scope_required",
    });
  }
  const companyId = req.companyId ?? req.executionContext?.companyId ?? ports?.companyId;
  if (!companyId) argError("Route requires companyId", { field: "companyId" });
  const rolesRaw = req.roles ?? req.actorRoles ?? req.session?.roles ?? [];
  const roles = Array.isArray(rolesRaw) ? rolesRaw.map(String) : [];
  const mfaCandidate =
    req.mfaVerifiedAt ??
    (req.mfaVerified === true || req.session?.mfaVerified === true || req.mfaState?.verified === true
      ? new Date().toISOString()
      : null);
  let agencyScopes = req.agencyScopes ?? req.session?.agencyScopes ?? req.scopes?.agencyScopes;
  if (agencyScopes === undefined && isPortalOnlyRoles(roles)) agencyScopes = [];
  const ctx: PfExecutionContext = {
    tx,
    engine: tx.engineName,
    companyId: String(companyId),
    actorId: req.actorId ?? req.userId ?? null,
    actorRoles: roles,
    ...(agencyScopes !== undefined ? { agencyScopes: agencyScopes as readonly string[] } : {}),
    mfaVerifiedAt: mfaCandidate,
    ...(req.idempotencyKey !== undefined
      ? { idempotencyKey: String(req.idempotencyKey) }
      : req.headers?.["x-idempotency-key"]
        ? { idempotencyKey: String(req.headers["x-idempotency-key"]) }
        : {}),
    operationId: String(req.operationId ?? `route:${req.method ?? ""}:${req.subPath ?? req.path ?? ""}`),
    now: req.now instanceof Date ? req.now : new Date(),
    ...(req.vault ? { vault: req.vault } : {}),
  };
  return ctx;
}

function assertRouteAuth(
  req: any,
  ctx: PfExecutionContext,
  action: string,
  requireMfa: boolean,
  ports: any,
): void {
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

function makeRoute(
  pattern: string,
  meta: { readonly action: string; readonly requireMfa?: boolean; readonly strict?: boolean },
  fn: (args: { req: any; ctx: PfExecutionContext; params: Record<string, string>; ports: any }) => Promise<any>,
): Handler {
  const handler = (async (req: any = {}, ports: any = {}) => {
    const params = extractParams(pattern, req);
    const ctx = routeCtx(req, ports);
    assertRouteAuth(req, ctx, meta.action, Boolean(meta.requireMfa), ports);
    if (typeof ports?.authorize === "function") {
      await ports.authorize(req, { action: meta.action, resourceScope: {} });
    }
    const result = await fn({ req, ctx, params, ports });
    return result;
  }) as Handler;
  handler.action = meta.action;
  handler.ssoMode = meta.strict || meta.requireMfa ? "strict" : "standard";
  handler.requireMfa = Boolean(meta.requireMfa);
  return handler;
}

function single(kind: string, row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, [kind]: row };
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
  const presentKnown = REQUIRED_PORT_KEYS.filter((key) => ports[key] !== undefined);
  if (presentKnown.length === 0) return;
  for (const key of REQUIRED_PORT_KEYS) {
    if (ports[key] === undefined) {
      throw new PfError("E_PF_CLI_ARGS", "Required host capability port is missing", {
        capability: key,
        reason: "missing_required_capability",
      });
    }
  }
}

export function createRoutes(ports: any = {}): Record<string, Handler> {
  assertRequiredPortCapabilities(ports);
  const routes: Record<string, Handler> = {};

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

  return routes;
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
      return fn(routeCtx(merged, combinedPorts));
    }
    const driver = combinedPorts.driver ?? merged.driver;
    if (driver && typeof driver.withTransaction === "function") {
      return driver.withTransaction(async (tx: any) =>
        fn(routeCtx({ ...merged, tx }, combinedPorts)),
      );
    }
    return fn(routeCtx(merged, combinedPorts));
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
  const contracts = (await driver.query("SELECT company_id, status FROM pf_contracts")) as DbRow[];
  const blockingContracts = contracts.filter(
    (row) =>
      str(row.company_id) === scope.companyId &&
      ["pending_funding", "active", "delinquent", "notice_of_intent"].includes(str(row.status)),
  );
  if (blockingContracts.length > 0) return "active or pending premium-finance contracts exist";
  const disbursements = (await driver.query(
    "SELECT company_id, status FROM pf_carrier_disbursements",
  )) as DbRow[];
  const blockingDisbursements = disbursements.filter(
    (row) =>
      str(row.company_id) === scope.companyId &&
      ["pending", "approved"].includes(str(row.status)),
  );
  if (blockingDisbursements.length > 0) return "pending or approved carrier disbursements exist";
  return null;
}
