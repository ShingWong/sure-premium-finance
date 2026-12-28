// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — browser API client, exact display formatting and error helpers.

export interface RationalLike {
  readonly num?: string | number | bigint;
  readonly denom?: string | number | bigint;
}

export class PfApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(message: string, status: number, code: string, details?: unknown) {
    super(message);
    this.name = "PfApiError";
    this.status = status;
    this.code = code;
    this.details =
      details && typeof details === "object" && !Array.isArray(details)
        ? (details as Record<string, unknown>)
        : undefined;
  }
}

export interface SessionUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
}

export interface SessionData {
  readonly user: SessionUser;
  readonly company: { readonly id: string; readonly name: string; readonly bookId: string };
  readonly portalOnly: boolean;
  readonly roles: readonly string[];
  readonly actions: readonly string[];
  readonly agencyScopes?: readonly string[];
  readonly verticals: readonly { readonly id: string; readonly enabled: boolean }[];
  readonly mfaFresh: boolean;
  readonly csrfToken: string;
}

let csrfToken = "";
let mfaHandler: (() => Promise<void>) | null = null;

export function setCsrfToken(token: string): void {
  csrfToken = typeof token === "string" ? token : "";
}

export function setMfaHandler(handler: (() => Promise<void>) | null): void {
  mfaHandler = handler;
}

export function createIdempotencyKey(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  }
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return `idem-${out}`;
}

function queryString(query?: Record<string, string | number | boolean | undefined | null>): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export interface RequestOptions {
  readonly body?: unknown;
  readonly query?: Record<string, string | number | boolean | undefined | null>;
  readonly idempotencyKey?: string | false;
  readonly headers?: Record<string, string>;
  readonly skipCsrf?: boolean;
  readonly skipMfa?: boolean;
}

async function parseJsonSafe(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function rawRequest<T = unknown>(
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const upper = method.toUpperCase();
  const mutation = upper !== "GET" && upper !== "HEAD";
  const idempotencyKey =
    mutation && options.idempotencyKey !== false
      ? typeof options.idempotencyKey === "string"
        ? options.idempotencyKey
        : createIdempotencyKey()
      : undefined;
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (mutation && !options.skipCsrf && csrfToken) headers["x-csrf-token"] = csrfToken;
  if (idempotencyKey) headers["x-idempotency-key"] = idempotencyKey;
  let response: Response;
  try {
    response = await fetch(`${path}${queryString(options.query)}`, {
      method: upper,
      credentials: "same-origin",
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch (error) {
    throw new PfApiError(error instanceof Error ? error.message : "Network request failed", 0, "E_NETWORK");
  }
  const payload = await parseJsonSafe(response);
  if (!response.ok || payload.ok === false) {
    const nested =
      payload.error && typeof payload.error === "object"
        ? (payload.error as Record<string, unknown>)
        : {};
    const code = String(
      nested.code ?? payload.code ?? (typeof payload.error === "string" ? payload.error : `HTTP_${response.status}`),
    );
    const message = String(
      nested.message ?? payload.message ?? (typeof payload.error === "string" ? payload.error : response.statusText),
    );
    const details = nested.details ?? payload.details;
    if (response.status === 401 && code === "E_PF_MFA_REQUIRED" && !options.skipMfa && mfaHandler) {
      await mfaHandler();
      return rawRequest<T>(method, path, { ...options, idempotencyKey: idempotencyKey ?? false });
    }
    throw new PfApiError(message, response.status, code, details);
  }
  return payload.data as T;
}

export async function apiGet<T = any>(
  path: string,
  query?: Record<string, string | number | boolean | undefined | null>,
): Promise<T> {
  return rawRequest<T>("GET", path, query ? { query } : {});
}

export async function apiSend<T = any>(
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
  options: Omit<RequestOptions, "body"> = {},
): Promise<T> {
  return rawRequest<T>(method, path, { ...options, body: body ?? {} });
}

export async function fetchSession(): Promise<SessionData> {
  const session = await rawRequest<SessionData>("GET", "/api/session", { skipCsrf: true });
  setCsrfToken(session.csrfToken);
  return session;
}

export async function login(email: string, password: string): Promise<SessionData> {
  const session = await rawRequest<SessionData>("POST", "/api/auth/login", {
    body: { email, password },
    skipCsrf: true,
  });
  setCsrfToken(session.csrfToken);
  return session;
}

export async function logout(): Promise<void> {
  try {
    await rawRequest("POST", "/api/auth/logout", { body: {} });
  } finally {
    setCsrfToken("");
  }
}

export async function verifyMfa(code: string): Promise<SessionData> {
  const session = await rawRequest<SessionData>("POST", "/api/auth/mfa/verify", {
    body: { code },
  });
  setCsrfToken(session.csrfToken);
  return session;
}

export function errorText(error: unknown): string {
  if (error instanceof PfApiError) {
    const reason = error.details && typeof error.details.reason === "string" ? error.details.reason : "";
    if (error.code === "E_PF_AUTH_DENIED" && reason === "sod_violation") {
      return `${error.status} E_PF_SOD_VIOLATION (E_PF_AUTH_DENIED: ${reason}) — ${error.message}`;
    }
    return `${error.status} ${error.code}${reason ? ` (${reason})` : ""} — ${error.message}`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

export function errorCode(error: unknown): string {
  return error instanceof PfApiError ? error.code : "E_INTERNAL";
}

export function errorReason(error: unknown): string {
  if (error instanceof PfApiError && error.details && typeof error.details.reason === "string") {
    return error.details.reason;
  }
  return "";
}

export function bigIntFrom(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  return null;
}

export function rationalParts(value: unknown): { num: bigint; denom: bigint } | null {
  if (!value || typeof value !== "object") return null;
  const record = value as RationalLike;
  const num = bigIntFrom(record.num);
  const denom = bigIntFrom(record.denom);
  if (num === null || denom === null || denom === 0n) return null;
  return { num, denom };
}

export function rationalToDecimal(value: unknown, digits = 2): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isSafeInteger(value) ? String(value) : "—";
  if (typeof value === "bigint") return value.toString();
  const parts = rationalParts(value);
  if (!parts) return "—";
  const { num, denom } = parts;
  const negative = num < 0n;
  const absolute = negative ? -num : num;
  let scale = 1n;
  for (let index = 0; index < digits; index += 1) scale *= 10n;
  const scaled = (absolute * scale + denom / 2n) / denom;
  const whole = scaled / scale;
  const fraction = (scaled % scale).toString().padStart(digits, "0");
  return `${negative && scaled !== 0n ? "-" : ""}${whole.toString()}${digits > 0 ? `.${fraction}` : ""}`;
}

export function moneyText(value: unknown): string {
  return rationalToDecimal(value, 2);
}

export function rateText(value: unknown): string {
  return rationalToDecimal(value, 4);
}

export function addRationalText(a: RationalLike | string | undefined, b: RationalLike | string | undefined): string {
  const left = typeof a === "string" ? parseMoneyScaled(a, 4) : scaledFromRational(a, 4);
  const right = typeof b === "string" ? parseMoneyScaled(b, 4) : scaledFromRational(b, 4);
  if (left === null || right === null) return "—";
  const sum = left + right;
  const negative = sum < 0n;
  const absolute = negative ? -sum : sum;
  const scale = 10000n;
  const whole = absolute / scale;
  const fraction = (absolute % scale).toString().padStart(4, "0").replace(/0+$/, "").padEnd(2, "0").slice(0, 2);
  return `${negative ? "-" : ""}${whole.toString()}.${fraction}`;
}

function parseMoneyScaled(value: string, digits: number): bigint | null {
  const text = value.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return null;
  const negative = text.startsWith("-");
  const body = negative ? text.slice(1) : text;
  const [whole = "0", fraction = ""] = body.split(".");
  const padded = fraction.padEnd(digits, "0").slice(0, digits);
  const result = BigInt(whole) * 10n ** BigInt(digits) + BigInt(padded || "0");
  return negative ? -result : result;
}

function scaledFromRational(value: RationalLike | undefined, digits: number): bigint | null {
  const parts = rationalParts(value);
  if (!parts) return null;
  const scale = 10n ** BigInt(digits);
  return (parts.num * scale) / parts.denom;
}

export function hasAction(session: SessionData | null, action: string): boolean {
  return Boolean(session && session.actions.includes(action));
}

export function isPortalOnly(session: SessionData | null): boolean {
  return Boolean(session && session.portalOnly);
}
