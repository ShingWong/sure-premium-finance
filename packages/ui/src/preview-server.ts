// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — standalone Stage 3 preview/demo HTTP server with strict demo isolation.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isSea } from "node:sea";
import {
  PF_LICENSE,
  PF_PACKAGE_VERSION,
  PF_RBAC,
  PF_ROUTES,
  PF_SOURCE_URL,
  PF_TABLES,
  PfError,
} from "@shing.wong/sure-premium-finance-model";
import {
  assertBoundedRational,
  normalizeRational,
  parseDecimalToRational,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import { applyPfSchema } from "@shing.wong/sure-premium-finance-model";
import {
  assertNoPan,
  PELICAN_BOOK_ID,
  PELICAN_COMPANY_ID,
  PELICAN_COMPANY_NAME,
  PfPiiVault,
  createPfExecutionContext,
  createPostgresPfStoreDriver,
  createRoutes,
  createSqlitePfStoreDriver,
  initializeDemoDatabase,
  invokePfRoute,
  pelicanEmail,
  readDemoMarker,
  seedPelicanSampleData,
  sha256Text,
  submitContactInquiry,
  submitPaymentNotice,
  type PfStoreDriver,
  type PfStoreTransaction,
} from "@shing.wong/sure-premium-finance-host-node";

export interface PreviewServerOptions {
  readonly demoMode: true;
  readonly driver?: PfStoreDriver;
  readonly databaseUrl?: string;
  readonly bindHost?: string;
  readonly port?: number;
  readonly allowNonLoopback?: boolean;
  readonly initDemo?: boolean;
  readonly trustProxy?: boolean;
  readonly uiDir?: string;
}

export interface PreviewServerHandle {
  readonly url: string;
  readonly port: number;
  readonly credentials: Readonly<Record<string, string>>;
  readonly close: () => Promise<void>;
}

const DIST_DIR = dirname(fileURLToPath(import.meta.url));
const THEMES = ["nord", "forest", "dracula", "dark", "positronic", "vision-system", "vision-atkinson"];
const SKINS = ["classic", "compact", "ledger", "executive"];

function isSeaRuntime(): boolean {
  try {
    return isSea();
  } catch {
    return false;
  }
}

function resolveStaticAssetRoot(options: PreviewServerOptions): { readonly root: string; readonly embedded: boolean } {
  const envUiDir = process.env.SURE_APP_UI_DIR;
  const sea = isSeaRuntime();
  const configured = options.uiDir ?? envUiDir;
  const embedded = sea || configured !== undefined;
  if (sea && !configured) {
    throw new PfError("E_PF_CONFLICT", "SEA preview requires embedded UI assets", {
      reason: "embedded_ui_dir_missing",
    });
  }
  const root = resolve(configured ?? DIST_DIR);
  if (!existsSync(root)) {
    throw new PfError("E_PF_CONFLICT", "UI asset directory is missing", {
      reason: "ui_assets_missing",
    });
  }
  if (!embedded) return { root, embedded };
  const required = [
    "index.html",
    "app.js",
    "public.js",
    "app.css",
    "asset-manifest.json",
    "fonts",
    ...THEMES.map((theme) => `themes/${theme}.css`),
    ...SKINS.map((skin) => `skins/${skin}.css`),
  ];
  const missing = required.filter((rel) => !existsSync(join(root, rel)));
  if (missing.length > 0) {
    throw new PfError("E_PF_CONFLICT", "Embedded UI assets are incomplete", {
      reason: "embedded_ui_assets_missing",
      missing,
    });
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(join(root, "asset-manifest.json"), "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid manifest");
    manifest = parsed;
  } catch {
    throw new PfError("E_PF_CONFLICT", "Embedded asset manifest is invalid", {
      reason: "embedded_asset_manifest_invalid",
    });
  }
  const assets = manifest.assets;
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) {
    throw new PfError("E_PF_CONFLICT", "Embedded asset manifest is invalid", {
      reason: "embedded_asset_manifest_invalid",
    });
  }
  const manifestMissing: string[] = [];
  for (const [rel, meta] of Object.entries(assets as Record<string, unknown>)) {
    if (
      !rel ||
      rel.startsWith("/") ||
      rel.includes("\\") ||
      rel.split("/").includes("..") ||
      !meta ||
      typeof meta !== "object" ||
      typeof (meta as Record<string, unknown>).sha256 !== "string"
    ) {
      throw new PfError("E_PF_CONFLICT", "Embedded asset manifest contains an invalid entry", {
        reason: "embedded_asset_manifest_invalid",
      });
    }
    if (!existsSync(join(root, rel))) manifestMissing.push(rel);
  }
  if (manifestMissing.length > 0) {
    throw new PfError("E_PF_CONFLICT", "Embedded UI assets are incomplete", {
      reason: "embedded_ui_assets_missing",
      missing: manifestMissing,
    });
  }
  return { root, embedded };
}
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MFA_TTL_MS = 5 * 60 * 1000;
const NONCE_TTL_MS = 5 * 60 * 1000;
const SESSION_COOKIE = "pf_session";
const PUBLIC_CONSENT_TEXT =
  "I authorize Pelican Premium Finance LLC (Demo) to record this ACH payment notice and consent acknowledgment. I understand this is a pending payment notice only; it does not initiate an automatic bank debit and must be reviewed and applied by authorized servicing staff.";

const STRICT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const RAW_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; sandbox";

const RATIONAL_KEYS = new Set([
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

class HttpProblem extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "HttpProblem";
    this.status = status;
    this.code = code;
    this.details = details ?? undefined;
  }
}

interface AccountDefinition {
  readonly email: string;
  readonly roles: readonly string[];
  readonly agencyCodes: readonly string[];
  readonly salt: Buffer;
  readonly passwordHash: Buffer;
}

interface SessionRecord {
  readonly token: string;
  readonly email: string;
  readonly roles: readonly string[];
  readonly agencyScopes: readonly string[];
  readonly scoped: boolean;
  readonly csrfToken: string;
  mfaVerifiedAt: number | null;
  readonly expiresAt: number;
}

interface RunningState {
  readonly driver: PfStoreDriver;
  readonly vault: PfPiiVault;
  readonly routes: Record<string, any>;
  readonly accounts: Map<string, AccountDefinition>;
  readonly credentials: Record<string, string>;
  readonly sessions: Map<string, SessionRecord>;
  readonly companyName: string;
  readonly supportEmail: string;
  readonly trustProxy: boolean;
  readonly uiAssetRoot: string;
}

function jsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => (typeof entry === "bigint" ? entry.toString() : entry));
}

function setCommonHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string | string[]> = {}): void {
  if (res.writableEnded) return;
  setCommonHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  for (const [key, val] of Object.entries(extraHeaders)) res.setHeader(key, val);
  res.end(jsonStringify(payload));
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  if (res.writableEnded) return;
  setCommonHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", STRICT_CSP);
  res.setHeader("X-Frame-Options", "DENY");
  res.end(html);
}

function sendRawPreviewHtml(res: ServerResponse, html: string): void {
  if (res.writableEnded) return;
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", RAW_PREVIEW_CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.end(html);
}

function sendRawCsv(res: ServerResponse, csv: string, filename: string): void {
  if (res.writableEnded) return;
  setCommonHeaders(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`);
  res.end(csv);
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.writableEnded) return;
  if (error instanceof HttpProblem) {
    sendJson(res, error.status, {
      ok: false,
      code: error.code,
      message: error.message,
      error: { code: error.code, message: error.message, details: error.details },
      details: error.details,
    });
    return;
  }
  if (error instanceof PfError) {
    const extra: Record<string, string> = {};
    const details = error.details && typeof error.details === "object" ? (error.details as Record<string, unknown>) : undefined;
    if (error.code === "E_PF_RATE_LIMITED") {
      const retry = typeof details?.retryAfterSeconds === "number" ? details.retryAfterSeconds : 60;
      extra["Retry-After"] = String(Math.max(1, Math.ceil(retry)));
    }
    sendJson(res, error.httpStatus, {
      ok: false,
      code: error.code,
      message: error.message,
      error: { code: error.code, message: error.message, details: error.details },
      details: error.details,
    }, extra);
    return;
  }
  sendJson(res, 500, {
    ok: false,
    code: "E_PF_INTERNAL",
    message: "Unexpected internal failure",
    error: { code: "E_PF_INTERNAL", message: "Unexpected internal failure" },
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

function appShellHtml(authenticated: boolean): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pelican Premium Finance — Workbench</title>
  <link id="pf-theme-css" rel="stylesheet" href="/themes/nord.css">
  <link id="pf-skin-css" rel="stylesheet" href="/skins/classic.css">
  <link rel="stylesheet" href="/app.css">
  <script type="module" src="/app.js"></script>
</head>
<body>
  <div id="pf-app" data-shell="internal" data-theme="nord" data-skin="classic" data-authenticated="${authenticated ? "true" : "false"}"></div>
</body>
</html>`;
}

function publicPageHtml(page: "pay" | "contact", title: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <link id="pf-theme-css" rel="stylesheet" href="/themes/nord.css">
  <link rel="stylesheet" href="/app.css">
  <script type="module" src="/public.js"></script>
</head>
<body>
  <div id="pf-app" data-shell="public" data-theme="nord" data-page="${page}">
    <nav class="pf-public-nav" aria-label="Public pages">
      <a href="/public/premium-finance/pay">Payment Notice</a>
      <a href="/public/premium-finance/contact">Contact</a>
      <a href="/public/premium-finance/legal/terms">Terms</a>
      <a href="/public/premium-finance/legal/privacy">Privacy</a>
      <a href="/legal/license">License</a>
    </nav>
    <main id="pf-public-main" class="pf-public-shell"><div id="pf-public-root"></div></main>
    <footer class="pf-license-footer"><a id="pf-license-link" href="/legal/license">License &amp; Corresponding Source (AGPL-3.0-or-later OR LicenseRef-Commercial)</a></footer>
  </div>
</body>
</html>`;
}

function legalPageHtml(kind: "terms" | "privacy", state: RunningState): string {
  const company = escapeHtml(state.companyName);
  const email = escapeHtml(state.supportEmail);
  const title = kind === "terms" ? `${company} — Premium Finance Terms` : `${company} — Privacy Notice`;
  const body =
    kind === "terms"
      ? `<p>These premium finance terms describe quote, contract, servicing, notice and payment-notice workflows for ${company}. Statutory premium finance disclosures apply by jurisdiction.</p><p>Contact: <a href="mailto:${email}">${email}</a></p>`
      : `<p>${company} encrypts payment notice and contact inquiry personal information at rest and retains submissions only for a limited retention period before redaction.</p><p>Contact: <a href="mailto:${email}">${email}</a></p>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <link id="pf-theme-css" rel="stylesheet" href="/themes/nord.css">
  <link rel="stylesheet" href="/app.css">
  <script type="module" src="/public.js"></script>
</head>
<body>
  <div id="pf-app" data-shell="public" data-theme="nord" data-page="legal">
    <nav class="pf-public-nav" aria-label="Public pages">
      <a href="/public/premium-finance/pay">Payment Notice</a>
      <a href="/public/premium-finance/contact">Contact</a>
      <a href="/public/premium-finance/legal/terms">Terms</a>
      <a href="/public/premium-finance/legal/privacy">Privacy</a>
      <a href="/legal/license">License</a>
    </nav>
    <main id="pf-public-main" class="pf-legal-page">
      <h1>${escapeHtml(title)}</h1>
      ${body}
      <p><a href="/public/premium-finance/pay">Payment Notice</a> · <a href="/public/premium-finance/contact">Contact</a> · <a href="/legal/license">License</a></p>
    </main>
    <footer class="pf-license-footer"><a id="pf-license-link" href="/legal/license">License &amp; Corresponding Source (AGPL-3.0-or-later OR LicenseRef-Commercial)</a></footer>
  </div>
</body>
</html>`;
}

function licenseAttributions(): readonly string[] {
  return Object.freeze([
    "@shing.wong/sure-document (MIT) — statutory document layout and safe rendering",
    "@shing.wong/sure-store (MIT) — portable store contracts and DDL metadata",
    "@shing.wong/sure-state (MIT) — state primitives",
    "@shing.wong/sure-worm (MIT) — audit/WORM helpers",
    "@shing.wong/sure-ui (MIT) — accessible DOM components and themes",
    "@shing.wong/sure-factor (MIT) — schema-driven UI component generation",
    "@shing.wong/sure-wasm-helper (MIT) — WebAssembly helper utilities",
  ]);
}

function licensePayload(): Record<string, unknown> {
  return {
    license: PF_LICENSE,
    correspondingSource: PF_SOURCE_URL,
    version: PF_PACKAGE_VERSION,
    agplSection13:
      "AGPL-3.0-or-later §13 requires offering Corresponding Source to users interacting with the software over a network. Source repository: " +
      PF_SOURCE_URL,
    mitSdkAttributions: licenseAttributions(),
  };
}

function licensePageHtml(): string {
  const payload = licensePayload();
  const attributions = licenseAttributions().map((line) => `<li>${escapeHtml(line)}</li>`).join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>License &amp; Corresponding Source — Pelican Premium Finance</title>
  <link id="pf-theme-css" rel="stylesheet" href="/themes/nord.css">
  <link rel="stylesheet" href="/app.css">
  <script type="module" src="/public.js"></script>
</head>
<body>
  <div id="pf-app" data-shell="public" data-theme="nord" data-page="license">
    <nav class="pf-public-nav" aria-label="Public pages">
      <a href="/public/premium-finance/pay">Payment Notice</a>
      <a href="/public/premium-finance/contact">Contact</a>
      <a href="/public/premium-finance/legal/terms">Terms</a>
      <a href="/public/premium-finance/legal/privacy">Privacy</a>
      <a href="/legal/license">License</a>
    </nav>
    <main id="pf-public-main" class="pf-legal-page">
      <h1>License &amp; Corresponding Source</h1>
      <p><strong>${escapeHtml(String(payload.license))}</strong></p>
      <p>Package version: ${escapeHtml(String(payload.version))}</p>
      <p>${escapeHtml(String(payload.agplSection13))}</p>
      <p><a href="${escapeHtml(PF_SOURCE_URL)}" rel="noopener noreferrer">${escapeHtml(PF_SOURCE_URL)}</a></p>
      <h2>Bundled MIT Sure SDK Attributions</h2>
      <ul>${attributions}</ul>
    </main>
    <footer class="pf-license-footer"><a id="pf-license-link" href="/legal/license">License &amp; Corresponding Source</a></footer>
  </div>
</body>
</html>`;
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const raw = req.headers.cookie ?? "";
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function isHttps(req: IncomingMessage, trustProxy: boolean): boolean {
  const socket = req.socket as { encrypted?: boolean } | undefined;
  if (Boolean(socket?.encrypted) === true) return true;
  if (trustProxy !== true) return false;
  const forwarded = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return typeof proto === "string" && proto.split(",")[0]?.trim().toLowerCase() === "https";
}

function sessionCookie(
  token: string,
  req: IncomingMessage,
  trustProxy: boolean,
  maxAgeSeconds = SESSION_TTL_MS / 1000,
): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(maxAgeSeconds)}${isHttps(req, trustProxy) ? "; Secure" : ""}`;
}

function getSession(req: IncomingMessage, state: RunningState): SessionRecord | null {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const record = state.sessions.get(token);
  if (!record) return null;
  if (record.expiresAt <= Date.now()) {
    state.sessions.delete(token);
    return null;
  }
  return record;
}

function requireSession(req: IncomingMessage, state: RunningState): SessionRecord {
  const session = getSession(req, state);
  if (!session) {
    throw new PfError("E_PF_AUTH_UNAUTHENTICATED", "Authentication is required", { reason: "unauthenticated" });
  }
  return session;
}

function actionsForRoles(roles: readonly string[]): readonly string[] {
  const set = new Set<string>();
  for (const roleId of roles) {
    const role = PF_RBAC.roles.find((entry) => entry.id === roleId);
    if (role) for (const action of role.actions) set.add(action);
  }
  return [...set];
}

function sessionView(session: SessionRecord): Record<string, unknown> {
  const mfaFresh = session.mfaVerifiedAt !== null && Date.now() - session.mfaVerifiedAt < MFA_TTL_MS;
  const portalOnly = session.roles.length > 0 && session.roles.every((role) => role === "pf_agent");
  return {
    user: {
      id: session.email,
      email: session.email,
      name: session.email.split("@")[0] ?? session.email,
    },
    company: {
      id: PELICAN_COMPANY_ID,
      name: PELICAN_COMPANY_NAME,
      bookId: PELICAN_BOOK_ID,
    },
    portalOnly,
    roles: [...session.roles],
    actions: [...actionsForRoles(session.roles)],
    agencyScopes: [...session.agencyScopes],
    verticals: [{ id: "premium-finance", enabled: true }],
    mfaFresh,
    csrfToken: session.csrfToken,
  };
}

function checkOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin;
  if (!origin) return;
  const host = req.headers.host ?? "";
  const allowed = new Set([`http://${host}`, `https://${host}`]);
  if (!allowed.has(String(origin))) {
    throw new PfError("E_PF_AUTH_DENIED", "Origin is not permitted", { reason: "origin_invalid" });
  }
}

function checkCsrf(req: IncomingMessage, session: SessionRecord): void {
  const tokenHeader = req.headers["x-csrf-token"];
  const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
  if (!token || token !== session.csrfToken) {
    throw new PfError("E_PF_AUTH_DENIED", "CSRF token is missing or invalid", { reason: "csrf_invalid" });
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolveBody, reject) => {
    let total = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const declared = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(declared) && declared > limit) {
      req.pause();
      fail(new HttpProblem(413, "E_PF_CLI_ARGS", "Request payload exceeds limit", { reason: "payload_too_large", limit }));
      return;
    }
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buffer.length;
      if (total > limit) {
        req.pause();
        fail(new HttpProblem(413, "E_PF_CLI_ARGS", "Request payload exceeds limit", { reason: "payload_too_large", limit }));
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error) => fail(error));
  });
}

async function readJsonObject(req: IncomingMessage, limit: number): Promise<Record<string, any>> {
  const contentType = String(req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new HttpProblem(415, "E_PF_CLI_ARGS", "Content-Type must be application/json", {
      reason: "unsupported_content_type",
    });
  }
  const raw = await readBody(req, limit);
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpProblem(400, "E_PF_CLI_ARGS", "JSON object body is required", { reason: "invalid_json_body" });
    }
    return parsed as Record<string, any>;
  } catch (error) {
    if (error instanceof HttpProblem) throw error;
    throw new HttpProblem(400, "E_PF_CLI_ARGS", "Invalid JSON body", { reason: "invalid_json" });
  }
}

function rationalFromPublicValue(value: unknown): Rational {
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
        throw new PfError("E_PF_CLI_ARGS", "Expected exact Rational value", { reason: "invalid_rational" });
      }
      assertBoundedRational(raw, "rational");
      return normalizeRational(raw);
    }
  }
  if (typeof value === "string") return parseDecimalToRational(value.trim());
  if (typeof value === "number" && Number.isFinite(value)) return parseDecimalToRational(String(value));
  throw new PfError("E_PF_CLI_ARGS", "Expected exact Rational value", { reason: "invalid_rational" });
}

function hydrateRationals(value: unknown, key?: string): unknown {
  if (key && RATIONAL_KEYS.has(key) && value !== null && value !== undefined) {
    return rationalFromPublicValue(value);
  }
  if (Array.isArray(value)) return value.map((entry) => hydrateRationals(entry));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
      out[entryKey] = hydrateRationals(entryValue, entryKey);
    }
    return out;
  }
  return value;
}

function isRetryableTransactionError(error: unknown): boolean {
  if (error instanceof PfError || error instanceof HttpProblem) return false;
  const record = error as { code?: unknown; message?: unknown } | null;
  const code = String(record?.code ?? "");
  const message = String(record?.message ?? "");
  if (["40001", "40P01"].includes(code)) return true;
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message)) return true;
  if (/pf_public_rate_limits concurrent/i.test(message)) return true;
  if (/pf_public_rate_limits/i.test(message) && /UNIQUE|duplicate/i.test(message)) return true;
  if (code === "23505" && /pf_public_rate_limits/i.test(message)) return true;
  return false;
}

async function withTransactionRetry<T>(driver: PfStoreDriver, fn: (tx: PfStoreTransaction) => Promise<T>): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await driver.withTransaction(fn);
    } catch (error) {
      if (attempt < 5 && isRetryableTransactionError(error)) {
        attempt += 1;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 10 * attempt));
        continue;
      }
      throw error;
    }
  }
}

async function consumeRateLimit(
  tx: PfStoreTransaction,
  bucketKey: string,
  max: number,
  windowMs: number,
  nowMs: number,
): Promise<void> {
  await tx.execute("DELETE FROM pf_public_rate_limits WHERE expires_at_ms <= ?", [nowMs]);
  const updated = await tx.execute(
    "UPDATE pf_public_rate_limits SET count = count + 1 WHERE bucket_key = ? AND expires_at_ms > ? AND count < ?",
    [bucketKey, nowMs, max],
  );
  if (updated.rowCount === 1) return;
  const rows = await tx.query("SELECT * FROM pf_public_rate_limits WHERE bucket_key = ?", [bucketKey]);
  const row = rows[0];
  if (row && Number(row.expires_at_ms) > nowMs) {
    const retryAfterSeconds = Math.max(1, Math.ceil((Number(row.expires_at_ms) - nowMs) / 1000));
    throw new PfError("E_PF_RATE_LIMITED", "Public submission rate limit exceeded", {
      retryAfterSeconds,
      max,
      windowMs,
    });
  }
  const expiresAt = nowMs + windowMs;
  if (row) {
    const reset = await tx.execute(
      "UPDATE pf_public_rate_limits SET window_start_ms = ?, count = 1, expires_at_ms = ? WHERE bucket_key = ? AND expires_at_ms <= ?",
      [nowMs, expiresAt, bucketKey, nowMs],
    );
    if (reset.rowCount !== 1) throw new Error("pf_public_rate_limits concurrent reset conflict");
    return;
  }
  try {
    await tx.execute(
      "INSERT INTO pf_public_rate_limits (bucket_key, window_start_ms, count, expires_at_ms) VALUES (?, ?, ?, ?)",
      [bucketKey, nowMs, 1, expiresAt],
    );
  } catch (error) {
    throw new Error(
      `pf_public_rate_limits concurrent insert conflict: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function consumeNonce(tx: PfStoreTransaction, nonce: string, nowIso: string): Promise<void> {
  await tx.execute("DELETE FROM pf_public_nonces WHERE expires_at <= ?", [nowIso]);
  const updated = await tx.execute(
    "UPDATE pf_public_nonces SET consumed_at = ? WHERE nonce = ? AND consumed_at IS NULL AND expires_at > ?",
    [nowIso, nonce, nowIso],
  );
  if (updated.rowCount !== 1) {
    throw new PfError("E_PF_CONFLICT", "Public submission nonce is invalid, expired, or already used", {
      reason: "nonce_invalid_or_replay",
    });
  }
}

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown";
}

function bucketFor(route: string, req: IncomingMessage): string {
  return `public:${route}:${sha256Text(clientIp(req))}`;
}

async function issueNonce(driver: PfStoreDriver): Promise<{ nonce: string; expiresAt: string }> {
  const nonce = randomBytes(24).toString("base64url");
  const now = Date.now();
  const issuedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + NONCE_TTL_MS).toISOString();
  await withTransactionRetry(driver, async (tx) => {
    await tx.execute("DELETE FROM pf_public_nonces WHERE expires_at <= ?", [issuedAt]);
    await tx.execute(
      "INSERT INTO pf_public_nonces (nonce, issued_at, expires_at, consumed_at) VALUES (?, ?, ?, ?)",
      [nonce, issuedAt, expiresAt, null],
    );
  });
  return { nonce, expiresAt };
}

function createPreviewTables(driver: PfStoreDriver): Promise<void> {
  return driver.withTransaction(async (tx) => {
    await tx.execute(
      "CREATE TABLE IF NOT EXISTS pf_public_nonces (nonce TEXT PRIMARY KEY, issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_at TEXT NULL)",
    );
    await tx.execute(
      "CREATE TABLE IF NOT EXISTS pf_public_rate_limits (bucket_key TEXT PRIMARY KEY, window_start_ms BIGINT NOT NULL, count INTEGER NOT NULL, expires_at_ms BIGINT NOT NULL)",
    );
  });
}

async function assertDemoOnlyDatabase(driver: PfStoreDriver): Promise<number> {
  let demoRows = 0;
  for (const table of PF_TABLES) {
    const rows = (await driver.query(`SELECT DISTINCT company_id FROM ${table.name}`)) as Record<string, unknown>[];
    for (const row of rows) {
      if (String(row.company_id) !== PELICAN_COMPANY_ID) {
        throw new PfError("E_PF_CONFLICT", "Preview server refuses databases containing non-demo company rows", {
          reason: "non_demo_data_present",
          table: table.name,
        });
      }
      demoRows += 1;
    }
  }
  return demoRows;
}

function deriveAccounts(agencyIds: { la: string; fl: string }): {
  accounts: Map<string, AccountDefinition>;
  credentials: Record<string, string>;
} {
  const definitions = [
    { key: "admin", email: pelicanEmail("admin"), roles: ["pf_admin"], agencyCodes: [] as string[] },
    { key: "underwriter", email: pelicanEmail("underwriter"), roles: ["pf_underwriter"], agencyCodes: [] as string[] },
    { key: "servicer", email: pelicanEmail("servicer"), roles: ["pf_servicer"], agencyCodes: [] as string[] },
    { key: "agentBayou", email: pelicanEmail("agent-bayou"), roles: ["pf_agent"], agencyCodes: ["AG-LA-01"] },
    { key: "agentBiscayne", email: pelicanEmail("agent-biscayne"), roles: ["pf_agent"], agencyCodes: ["AG-FL-01"] },
    { key: "mixed", email: pelicanEmail("mixed"), roles: ["pf_underwriter", "pf_agent"], agencyCodes: ["AG-LA-01"] },
  ];
  const accounts = new Map<string, AccountDefinition>();
  const credentials: Record<string, string> = {};
  for (const def of definitions) {
    const password = randomBytes(18).toString("base64url");
    const salt = randomBytes(16);
    const passwordHash = scryptSync(password, salt, 32);
    const scopedScopes = def.agencyCodes.map((code) => (code === "AG-LA-01" ? agencyIds.la : agencyIds.fl));
    accounts.set(def.email, {
      email: def.email,
      roles: def.roles,
      agencyCodes: def.agencyCodes,
      salt,
      passwordHash,
    });
    credentials[def.email] = password;
    (accounts.get(def.email) as AccountDefinition & { scopedScopes?: readonly string[] }).scopedScopes = scopedScopes;
  }
  return { accounts, credentials };
}

function accountScopes(account: AccountDefinition): readonly string[] {
  return (account as AccountDefinition & { readonly scopedScopes?: readonly string[] }).scopedScopes ?? [];
}

function verify(password: string, expectedHash: Buffer, salt: Buffer): boolean {
  const actual = scryptSync(password, salt, expectedHash.length);
  return actual.length === expectedHash.length && timingSafeEqual(actual, expectedHash);
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, assetRoot: string): Promise<boolean> | boolean {
  let relativePath = "";
  if (pathname === "/app.js" || pathname === "/public.js" || pathname === "/app.css") relativePath = pathname.slice(1);
  else if (/^\/themes\/[a-z0-9-]+\.css$/.test(pathname)) {
    const theme = pathname.slice("/themes/".length, -4);
    if (!THEMES.includes(theme)) return false;
    relativePath = join("themes", `${theme}.css`);
  } else if (/^\/skins\/[a-z0-9-]+\.css$/.test(pathname)) {
    const skin = pathname.slice("/skins/".length, -4);
    if (!SKINS.includes(skin)) return false;
    relativePath = join("skins", `${skin}.css`);
  } else if (/^\/fonts\/[A-Za-z0-9._-]+$/.test(pathname)) {
    relativePath = join("fonts", pathname.slice("/fonts/".length));
  } else {
    return false;
  }
  const fullPath = resolve(assetRoot, relativePath);
  if (fullPath !== assetRoot && !fullPath.startsWith(`${assetRoot}${sep}`)) return true;
  if (!existsSync(fullPath)) {
    sendJson(res, 404, { ok: false, code: "E_PF_NOT_FOUND", message: "Static asset not found", error: { code: "E_PF_NOT_FOUND", message: "Static asset not found" } });
    return true;
  }
  const ext = fullPath.slice(fullPath.lastIndexOf(".")).toLowerCase();
  const contentType =
    ext === ".js" ? "text/javascript; charset=utf-8"
      : ext === ".css" ? "text/css; charset=utf-8"
        : ext === ".woff2" ? "font/woff2"
          : ext === ".txt" ? "text/plain; charset=utf-8"
            : "application/octet-stream";
  void readFile(fullPath).then((data) => {
    setCommonHeaders(res);
    res.statusCode = 200;
    res.setHeader("Content-Type", contentType);
    res.end(data);
  }).catch(() => {
    if (!res.writableEnded) sendJson(res, 404, { ok: false, code: "E_PF_NOT_FOUND", message: "Static asset not found" });
  });
  return true;
}

function queryObject(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) out[key] = value;
  return out;
}

async function handlePublicPay(req: IncomingMessage, res: ServerResponse, state: RunningState): Promise<void> {
  checkOrigin(req);
  const body = await readJsonObject(req, 16 * 1024);
  try {
    assertNoPan(body);
  } catch (error) {
    if (error instanceof PfError && error.code === "E_PF_PAN_DETECTED") {
      throw new HttpProblem(400, error.code, error.message, { reason: "pan_detected" });
    }
    throw error;
  }
  const honeypot = body._hp;
  if (honeypot !== undefined && honeypot !== null && honeypot !== false && String(honeypot).trim() !== "") {
    throw new HttpProblem(400, "E_PF_CLI_ARGS", "Honeypot field rejected the submission", { reason: "honeypot_rejected" });
  }
  const nonce = typeof body.nonce === "string" ? body.nonce.trim() : "";
  if (!nonce) throw new HttpProblem(400, "E_PF_CLI_ARGS", "A single-use submission nonce is required", { reason: "missing_nonce" });
  const classification = String(body.dataClassification ?? body.data_classification ?? "ach_payment_notice");
  if (!["ach_payment_notice", "check_notice"].includes(classification)) {
    throw new PfError("E_PF_CLI_ARGS", "Invalid data classification", { field: "dataClassification" });
  }
  const routingNumber = body.routingNumber ?? body.routing_number;
  const accountNumber = body.accountNumber ?? body.account_number;
  const payerName = body.payerName ?? body.payer_name;
  let contractId = body.contractId ?? body.contract_id;
  let consentText = body.consentText ?? body.consent_text;
  const consentVersion = body.consentVersion ?? body.consent_version ?? "1.0";
  const consentAcknowledged = body.consentAcknowledged === true;
  if (classification === "ach_payment_notice" && !consentText && consentAcknowledged) consentText = PUBLIC_CONSENT_TEXT;
  if (classification === "ach_payment_notice" && (typeof consentText !== "string" || consentText.trim() === "")) {
    throw new PfError("E_PF_ACH_AUTH_REQUIRED", "ACH notice consent acknowledgment is required", {
      reason: "ach_authorization_required",
    });
  }
  const nowMs = Date.now();
  const now = new Date(nowMs);
  const nowIso = now.toISOString();
  const max = PF_ROUTES.publicRoutes.find((route) => route.path === "/pay")?.rateLimit.max ?? 20;
  const windowMs = PF_ROUTES.publicRoutes.find((route) => route.path === "/pay")?.rateLimit.windowMs ?? 60_000;
  const notice = await withTransactionRetry(state.driver, async (tx) => {
    await consumeRateLimit(tx, bucketFor("pay", req), max, windowMs, nowMs);
    await consumeNonce(tx, nonce, nowIso);
    let resolvedContractId = contractId !== undefined && contractId !== null && String(contractId).trim() !== "" ? String(contractId) : undefined;
    if (!resolvedContractId && classification === "ach_payment_notice" && typeof accountNumber === "string" && accountNumber.trim()) {
      const lookupHash = sha256Text(`sure-pf-account:${PELICAN_COMPANY_ID}:${accountNumber.trim()}`);
      const prior = await tx.query(
        "SELECT contract_id FROM pf_payment_notices WHERE company_id = ? AND account_lookup_token_hash = ? AND contract_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
        [PELICAN_COMPANY_ID, lookupHash],
      );
      if (prior[0]?.contract_id) resolvedContractId = String(prior[0].contract_id);
    }
    const ctx = createPfExecutionContext(tx, {
      companyId: PELICAN_COMPANY_ID,
      bookId: PELICAN_BOOK_ID,
      actorId: null,
      actorRoles: [],
      operationId: `public-pay:${nonce.slice(0, 8)}`,
      now,
      vault: state.vault,
    });
    const input: Record<string, unknown> = {
      idempotencyKey: `public-pay:${nonce}`,
      dataClassification: classification,
      amount: body.amount,
      ...(payerName !== undefined ? { payerName } : {}),
      ...(resolvedContractId ? { contractId: resolvedContractId } : {}),
      ...(routingNumber !== undefined ? { routingNumber } : {}),
      ...(accountNumber !== undefined ? { accountNumber } : {}),
      authorizationMethod: "public_notice",
      consentVersion,
      consentText,
      clientIp: clientIp(req),
    };
    try {
      return await submitPaymentNotice(ctx, input);
    } catch (error) {
      if (error instanceof PfError && error.code === "E_PF_PAN_DETECTED") {
        throw new HttpProblem(400, error.code, error.message, { reason: "pan_detected" });
      }
      throw error;
    }
  });
  sendJson(res, 201, {
    ok: true,
    data: {
      noticeId: String(notice.id),
      id: String(notice.id),
      status: "received",
    },
    noticeId: String(notice.id),
    id: String(notice.id),
    status: "received",
  });
}

async function handlePublicContact(req: IncomingMessage, res: ServerResponse, state: RunningState): Promise<void> {
  checkOrigin(req);
  const body = await readJsonObject(req, 16 * 1024);
  try {
    assertNoPan(body);
  } catch (error) {
    if (error instanceof PfError && error.code === "E_PF_PAN_DETECTED") {
      throw new HttpProblem(400, error.code, error.message, { reason: "pan_detected" });
    }
    throw error;
  }
  const honeypot = body._hp;
  if (honeypot !== undefined && honeypot !== null && honeypot !== false && String(honeypot).trim() !== "") {
    throw new HttpProblem(400, "E_PF_CLI_ARGS", "Honeypot field rejected the submission", { reason: "honeypot_rejected" });
  }
  const nonce = typeof body.nonce === "string" ? body.nonce.trim() : "";
  if (!nonce) throw new HttpProblem(400, "E_PF_CLI_ARGS", "A single-use submission nonce is required", { reason: "missing_nonce" });
  const nowMs = Date.now();
  const now = new Date(nowMs);
  const nowIso = now.toISOString();
  const max = PF_ROUTES.publicRoutes.find((route) => route.path === "/contact")?.rateLimit.max ?? 10;
  const windowMs = PF_ROUTES.publicRoutes.find((route) => route.path === "/contact")?.rateLimit.windowMs ?? 60_000;
  const inquiry = await withTransactionRetry(state.driver, async (tx) => {
    await consumeRateLimit(tx, bucketFor("contact", req), max, windowMs, nowMs);
    await consumeNonce(tx, nonce, nowIso);
    const ctx = createPfExecutionContext(tx, {
      companyId: PELICAN_COMPANY_ID,
      bookId: PELICAN_BOOK_ID,
      actorId: null,
      actorRoles: [],
      operationId: `public-contact:${nonce.slice(0, 8)}`,
      now,
      vault: state.vault,
    });
    const subject = typeof body.subject === "string" ? body.subject.trim() : "";
    const rawMessage = typeof body.message === "string" ? body.message : "";
    const composedMessage = (subject ? `Subject: ${subject}\n${rawMessage}` : rawMessage).slice(0, 2000);
    const input: Record<string, unknown> = {
      inquiryType: body.inquiryType ?? body.inquiry_type ?? "general",
      contactName: body.contactName ?? body.contact_name,
      email: body.email,
      ...(body.phone !== undefined && body.phone !== null && String(body.phone).trim() !== "" ? { phone: body.phone } : {}),
      message: composedMessage,
      clientIp: clientIp(req),
    };
    try {
      return await submitContactInquiry(ctx, input);
    } catch (error) {
      if (error instanceof PfError && error.code === "E_PF_PAN_DETECTED") {
        throw new HttpProblem(400, error.code, error.message, { reason: "pan_detected" });
      }
      throw error;
    }
  });
  sendJson(res, 201, {
    ok: true,
    data: {
      referenceId: String(inquiry.id),
      id: String(inquiry.id),
      status: "new",
    },
    referenceId: String(inquiry.id),
    id: String(inquiry.id),
    status: "new",
  });
}

async function handleAuthenticatedApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  state: RunningState,
): Promise<void> {
  const session = requireSession(req, state);
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    checkOrigin(req);
    checkCsrf(req, session);
  }
  let body: Record<string, unknown> = {};
  if (method !== "GET" && method !== "HEAD") {
    const parsed = await readJsonObject(req, 1024 * 1024);
    body = hydrateRationals(parsed) as Record<string, unknown>;
  }
  const query = queryObject(url);
  const mfaFresh = session.mfaVerifiedAt !== null && Date.now() - session.mfaVerifiedAt < MFA_TTL_MS;
  const idempotencyHeader = req.headers["x-idempotency-key"] ?? req.headers["idempotency-key"];
  const idempotencyKey = Array.isArray(idempotencyHeader) ? idempotencyHeader[0] : idempotencyHeader;
  const result = await withTransactionRetry(state.driver, async (tx) => {
    const ctx = createPfExecutionContext(tx, {
      companyId: PELICAN_COMPANY_ID,
      bookId: PELICAN_BOOK_ID,
      actorId: session.email,
      actorRoles: session.roles,
      ...(session.scoped ? { agencyScopes: session.agencyScopes } : {}),
      mfaVerifiedAt: mfaFresh && session.mfaVerifiedAt ? new Date(session.mfaVerifiedAt).toISOString() : null,
      ...(idempotencyKey ? { idempotencyKey: String(idempotencyKey) } : {}),
      operationId: "preview-api",
      now: new Date(),
      vault: state.vault,
    });
    const reqObj: Record<string, any> = {
      method,
      path: url.pathname,
      subPath: url.pathname,
      headers: req.headers,
      query,
      body,
      params: {},
      executionContext: ctx,
      tx,
      companyId: PELICAN_COMPANY_ID,
      actorId: session.email,
      roles: session.roles,
      ...(session.scoped ? { agencyScopes: session.agencyScopes } : {}),
      mfaVerifiedAt: mfaFresh && session.mfaVerifiedAt ? new Date(session.mfaVerifiedAt).toISOString() : null,
      vault: state.vault,
      ...(idempotencyKey ? { idempotencyKey: String(idempotencyKey) } : {}),
      now: new Date(),
    };
    return invokePfRoute(state.routes, method, url.pathname, reqObj, {});
  });
  const data = result?.data;
  const raw = query.raw === "1";
  const format = query.format;
  if (method === "GET" && /^\/api\/v\/premium-finance\/notices\/[^/]+\/render$/.test(url.pathname) && raw) {
    const html = data?.html ?? data?.render?.html;
    if (typeof html === "string") {
      sendRawPreviewHtml(res, html);
      return;
    }
  }
  if (method === "GET" && /^\/api\/v\/premium-finance\/reports\/[^/]+$/.test(url.pathname)) {
    if (format === "html" && raw) {
      const html = data?.html ?? data?.report?.html ?? data?.content;
      if (typeof html === "string") {
        sendRawPreviewHtml(res, html);
        return;
      }
    }
    if (format === "csv") {
      const csv = data?.content ?? data?.report?.content;
      if (typeof csv === "string") {
        const filename = `premium-finance-${String(data?.reportType ?? "report").split(":").pop() ?? "report"}.csv`;
        sendRawCsv(res, csv, filename);
        return;
      }
    }
  }
  sendJson(res, result?.status ?? 200, { ok: true, data });
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, state: RunningState): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = url.pathname;

  if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    sendHtml(res, 200, appShellHtml(getSession(req, state) !== null));
    return;
  }
  if (method === "GET" && pathname === "/public/premium-finance/pay") {
    sendHtml(res, 200, publicPageHtml("pay", "Premium Finance Payment Notice"));
    return;
  }
  if (method === "GET" && pathname === "/public/premium-finance/contact") {
    sendHtml(res, 200, publicPageHtml("contact", "Contact Pelican Premium Finance"));
    return;
  }
  if (method === "GET" && (pathname === "/public/premium-finance/legal/terms" || pathname === "/legal/terms")) {
    sendHtml(res, 200, legalPageHtml("terms", state));
    return;
  }
  if (method === "GET" && (pathname === "/public/premium-finance/legal/privacy" || pathname === "/legal/privacy")) {
    sendHtml(res, 200, legalPageHtml("privacy", state));
    return;
  }
  if (method === "GET" && pathname === "/legal/license") {
    sendHtml(res, 200, licensePageHtml());
    return;
  }
  if (method === "GET" && pathname === "/api/license") {
    const payload = licensePayload();
    sendJson(res, 200, { ok: true, data: payload, ...payload });
    return;
  }
  if (method === "GET" && pathname === "/favicon.ico") {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (method === "GET" && serveStatic(req, res, pathname, state.uiAssetRoot)) return;

  if (method === "POST" && pathname === "/api/auth/login") {
    checkOrigin(req);
    const body = await readJsonObject(req, 8 * 1024);
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const account = state.accounts.get(email);
    let valid = false;
    if (account) {
      valid = verify(password, account.passwordHash, account.salt);
    } else {
      verify(password || "invalid", state.accounts.values().next().value!.passwordHash, state.accounts.values().next().value!.salt);
    }
    if (!account || !valid || !password) {
      throw new PfError("E_PF_AUTH_UNAUTHENTICATED", "Invalid email or password", { reason: "invalid_credentials" });
    }
    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(24).toString("base64url");
    const scopes = accountScopes(account);
    const record: SessionRecord = {
      token,
      email: account.email,
      roles: account.roles,
      agencyScopes: scopes,
      scoped: scopes.length > 0,
      csrfToken,
      mfaVerifiedAt: null,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    state.sessions.set(token, record);
    const view = sessionView(record);
    sendJson(res, 200, { ok: true, data: view, ...view }, { "Set-Cookie": sessionCookie(token, req, state.trustProxy) });
    return;
  }
  if (method === "GET" && pathname === "/api/session") {
    const session = requireSession(req, state);
    const view = sessionView(session);
    sendJson(res, 200, { ok: true, data: view, ...view });
    return;
  }
  if (method === "POST" && pathname === "/api/auth/mfa/verify") {
    const session = requireSession(req, state);
    checkOrigin(req);
    checkCsrf(req, session);
    const body = await readJsonObject(req, 4 * 1024);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (!/^\d{6}$/.test(code)) {
      throw new PfError("E_PF_CLI_ARGS", "A 6-digit MFA verification code is required", { field: "code" });
    }
    session.mfaVerifiedAt = Date.now();
    const view = sessionView(session);
    sendJson(res, 200, { ok: true, data: view, ...view });
    return;
  }
  if (method === "POST" && pathname === "/api/auth/logout") {
    const session = requireSession(req, state);
    checkOrigin(req);
    checkCsrf(req, session);
    state.sessions.delete(session.token);
    sendJson(res, 200, { ok: true, data: { loggedOut: true } }, {
      "Set-Cookie": sessionCookie("", req, state.trustProxy, 0),
    });
    return;
  }
  if (method === "GET" && pathname === "/public/premium-finance/nonce") {
    const nonce = await issueNonce(state.driver);
    sendJson(res, 200, { ok: true, data: nonce });
    return;
  }
  if (method === "POST" && pathname === "/public/premium-finance/pay") {
    await handlePublicPay(req, res, state);
    return;
  }
  if (method === "POST" && pathname === "/public/premium-finance/contact") {
    await handlePublicContact(req, res, state);
    return;
  }
  if (pathname.startsWith("/api/v/premium-finance/")) {
    await handleAuthenticatedApi(req, res, url, state);
    return;
  }
  if (pathname.startsWith("/api/")) {
    sendJson(res, 401, {
      ok: false,
      code: "E_PF_AUTH_UNAUTHENTICATED",
      message: "Authentication is required",
      error: { code: "E_PF_AUTH_UNAUTHENTICATED", message: "Authentication is required" },
    });
    return;
  }
  sendJson(res, 404, {
    ok: false,
    code: "E_PF_NOT_FOUND",
    message: "Not found",
    error: { code: "E_PF_NOT_FOUND", message: "Not found" },
  });
}

function validateOptions(options: PreviewServerOptions): void {
  if (!options || (options as { demoMode?: unknown }).demoMode !== true) {
    throw new PfError("E_PF_CLI_ARGS", "Preview server requires demoMode: true", { reason: "demo_mode_required" });
  }
  if (
    process.env.NODE_ENV === "production" ||
    process.env.SURE_PF_PRODUCTION !== undefined ||
    process.env.SURE_PF_PII_KEY !== undefined ||
    process.env.SURE_ACCOUNTING_SERVICE_TOKEN !== undefined
  ) {
    throw new PfError("E_PF_CONFLICT", "Preview server refuses to start in a production environment", {
      reason: "production_environment_forbidden",
    });
  }
  const bindHost = options.bindHost ?? "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(bindHost) && options.allowNonLoopback !== true) {
    throw new PfError("E_PF_CLI_ARGS", "Preview server refuses non-loopback bind without allowNonLoopback: true", {
      reason: "non_loopback_bind_forbidden",
      bindHost,
    });
  }
}

async function openPreviewDriver(options: PreviewServerOptions): Promise<{
  driver: PfStoreDriver;
  owned: boolean;
  cleanupDir: string | null;
}> {
  if (options.driver) return { driver: options.driver, owned: false, cleanupDir: null };
  if (options.databaseUrl) {
    if (/^postgres(?:ql)?:\/\//.test(options.databaseUrl)) {
      const driver = await createPostgresPfStoreDriver({ connectionString: options.databaseUrl });
      return { driver, owned: true, cleanupDir: null };
    }
    const driver = await createSqlitePfStoreDriver(options.databaseUrl);
    return { driver, owned: true, cleanupDir: null };
  }
  const tempDir = await mkdtemp(join(tmpdir(), "sure-pf-preview-"));
  const driver = await createSqlitePfStoreDriver(join(tempDir, "preview.db"));
  return { driver, owned: true, cleanupDir: tempDir };
}

export async function startPreviewServer(options: PreviewServerOptions): Promise<PreviewServerHandle> {
  validateOptions(options);
  const uiAssets = resolveStaticAssetRoot(options);
  const bindHost = options.bindHost ?? "127.0.0.1";
  const opened = await openPreviewDriver(options);
  const driver = opened.driver;
  let server: Server | null = null;
  let pruneTimer: ReturnType<typeof setInterval> | null = null;
  try {
    await applyPfSchema(driver);
    await createPreviewTables(driver);
    const demoRows = await assertDemoOnlyDatabase(driver);
    const externalTarget = Boolean(options.driver || options.databaseUrl);
    const marker = await readDemoMarker(driver);
    if (!marker.marked) {
      const mayInitialize = demoRows === 0 && (externalTarget ? options.initDemo === true : true);
      if (!mayInitialize) {
        throw new PfError("E_PF_CONFLICT", "Preview database is missing the explicit pf_demo_metadata marker", {
          reason: "demo_marker_missing",
        });
      }
      await initializeDemoDatabase(driver);
    }
    const vault = new PfPiiVault({
      keys: {
        k1: randomBytes(32),
        k2: randomBytes(32),
      },
      primaryKeyId: "k1",
    });
    await seedPelicanSampleData(driver, {
      ...(demoRows > 0 ? { force: true } : {}),
      vault,
      now: new Date("2026-12-28T15:00:00.000Z"),
    });
    const agencyRows = (await driver.query(
      "SELECT id, agency_code FROM pf_agencies WHERE company_id = ? AND agency_code IN ('AG-LA-01', 'AG-FL-01')",
      [PELICAN_COMPANY_ID],
    )) as Record<string, unknown>[];
    const agencyByCode = new Map(agencyRows.map((row) => [String(row.agency_code), String(row.id)]));
    const laId = agencyByCode.get("AG-LA-01");
    const flId = agencyByCode.get("AG-FL-01");
    if (!laId || !flId) {
      throw new PfError("E_PF_INTERNAL", "Seeded demo agencies are missing", { reason: "demo_agency_missing" });
    }
    const { accounts, credentials } = deriveAccounts({ la: laId, fl: flId });
    const state: RunningState = {
      driver,
      vault,
      routes: createRoutes({}),
      accounts,
      credentials,
      sessions: new Map(),
      companyName: PELICAN_COMPANY_NAME,
      supportEmail: pelicanEmail("support"),
      trustProxy: options.trustProxy === true,
      uiAssetRoot: uiAssets.root,
    };
    server = createServer((req, res) => {
      void handleRequest(req, res, state).catch((error) => {
        sendError(res, error);
      });
    });
    const port = options.port ?? 0;
    await new Promise<void>((resolveListen, rejectListen) => {
      server!.once("error", rejectListen);
      server!.listen(port, bindHost, () => {
        server!.off("error", rejectListen);
        resolveListen();
      });
    });
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    const urlHost = bindHost.includes(":") && !bindHost.startsWith("[") ? `[${bindHost}]` : bindHost;
    pruneTimer = setInterval(() => {
      void driver
        .withTransaction(async (tx) => {
          const now = new Date().toISOString();
          await tx.execute("DELETE FROM pf_public_nonces WHERE expires_at <= ?", [now]);
          await tx.execute("DELETE FROM pf_public_rate_limits WHERE expires_at_ms <= ?", [Date.now()]);
        })
        .catch(() => undefined);
    }, 60_000);
    pruneTimer.unref?.();
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (pruneTimer) clearInterval(pruneTimer);
      if (server) {
        await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
      }
      if (opened.owned) await driver.close().catch(() => undefined);
      if (opened.cleanupDir) await rm(opened.cleanupDir, { recursive: true, force: true }).catch(() => undefined);
    };
    return {
      url: `http://${urlHost}:${actualPort}`,
      port: actualPort,
      credentials,
      close,
    };
  } catch (error) {
    if (pruneTimer) clearInterval(pruneTimer);
    if (server) {
      await new Promise<void>((resolveClose) => server!.close(() => resolveClose())).catch(() => undefined);
    }
    if (opened.owned) await driver.close().catch(() => undefined);
    if (opened.cleanupDir) await rm(opened.cleanupDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

if (!isSeaRuntime() && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void startPreviewServer({ demoMode: true }).then((running) => {
    console.log(JSON.stringify({ url: running.url, port: running.port, credentials: running.credentials }));
    const shutdown = async () => {
      await running.close();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
