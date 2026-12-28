// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — host-node shared helpers for SQL, exact rationals, idempotency and auth.

import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { PfError } from "@shing.wong/sure-premium-finance-model";
import type { PfRbacPolicy } from "@shing.wong/sure-premium-finance-model";
import {
  PF_ERROR_CATALOG,
  PF_RBAC,
} from "@shing.wong/sure-premium-finance-model";
import {
  assertBoundedRational,
  fromDbRational,
  isSafeJsInteger,
  normalizeRational,
  parseDecimalToRational,
  rational,
  serializeCanonicalJson,
  toDbRational,
  type JurisdictionRuleSet,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import type { PfExecutionContext } from "./tx-context.js";
import { assertPfExecutionContext } from "./tx-context.js";
import type { PfStoreTransaction } from "./driver.js";

export type DbRow = Record<string, unknown>;

export function argError(message: string, details: Record<string, unknown>): never {
  throw new PfError("E_PF_CLI_ARGS", message, details);
}

export function notFound(message: string, details?: Record<string, unknown>): never {
  throw new PfError("E_PF_NOT_FOUND", message, details);
}

export function conflict(message: string, details?: Record<string, unknown>): never {
  throw new PfError("E_PF_CONFLICT", message, details);
}

export function invalidState(message: string, details?: Record<string, unknown>): never {
  throw new PfError("E_PF_INVALID_STATE", message, details);
}

export function authDenied(message: string, details?: Record<string, unknown>): never {
  throw new PfError("E_PF_AUTH_DENIED", message, details);
}

export function scopeDenied(message: string, details?: Record<string, unknown>): never {
  throw new PfError("E_PF_SCOPE_DENIED", message, details);
}

interface DeterministicIdState {
  readonly counters: Map<string, number>;
}

const deterministicIds = new AsyncLocalStorage<DeterministicIdState>();

export async function withDeterministicIds<T>(fn: () => Promise<T> | T): Promise<T> {
  const state: DeterministicIdState = { counters: new Map() };
  return deterministicIds.run(state, fn);
}

export function newId(prefix: string): string {
  const state = deterministicIds.getStore();
  if (state) {
    const next = (state.counters.get(prefix) ?? 0) + 1;
    state.counters.set(prefix, next);
    return `${prefix}_${next.toString(16).padStart(8, "0")}`;
  }
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

export function num(value: unknown, fallback = 0): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function str(value: unknown, fallback = ""): string {
  if (value === null || value === undefined) return fallback;
  return String(value);
}

export function nullableStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function sha256Json(value: unknown): string {
  return sha256Text(serializeCanonicalJson(value));
}

export function parseJsonColumn(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

export function reviveRationals(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => reviveRationals(entry));
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.length === 2 &&
      keys.includes("num") &&
      keys.includes("denom") &&
      (typeof record.num === "bigint" || typeof record.num === "string") &&
      (typeof record.denom === "bigint" || typeof record.denom === "string")
    ) {
      try {
        return rational(BigInt(String(record.num)), BigInt(String(record.denom)));
      } catch {
        // fall through to generic object revive
      }
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      out[key] = reviveRationals(entry);
    }
    return out;
  }
  return value;
}

export interface FrozenQuoteSnapshot {
  readonly ruleSet: JurisdictionRuleSet;
  readonly quoteInput: Record<string, unknown>;
  readonly quoteResult?: Record<string, unknown>;
  readonly requestSha256?: string;
  readonly contractRequestSha256?: string;
}

export function parseFrozenSnapshot(snapshotJson: unknown): FrozenQuoteSnapshot {
  const parsed = parseJsonColumn(snapshotJson);
  const revived = reviveRationals(parsed) as Record<string, unknown>;
  if (revived && typeof revived === "object" && revived.ruleSet) {
    return revived as unknown as FrozenQuoteSnapshot;
  }
  return { ruleSet: revived as unknown as JurisdictionRuleSet, quoteInput: {} };
}

export function extractRuleSet(snapshotJson: unknown): JurisdictionRuleSet {
  const snapshot = parseFrozenSnapshot(snapshotJson);
  if (!snapshot.ruleSet) {
    throw new PfError("E_PF_INTERNAL", "Frozen rule snapshot is missing ruleSet", {
      reason: "invalid_rule_snapshot",
    });
  }
  return snapshot.ruleSet;
}

export function rationalParams(prefix: string, value: Rational): Record<string, number> {
  const db = toDbRational(value);
  return { [`${prefix}_num`]: db.num, [`${prefix}_denom`]: db.denom };
}

export function readRational(row: DbRow, prefix: string): Rational {
  const numerator = num(row[`${prefix}_num`]);
  const denominator = num(row[`${prefix}_denom`], 1);
  return fromDbRational(numerator, denominator || 1);
}

export function isIntegerNumber(value: unknown): value is number {
  return isSafeJsInteger(value);
}

export function requireInteger(value: unknown, field: string, min?: number, max?: number): number {
  if (!isSafeJsInteger(value) || (min !== undefined && value < min) || (max !== undefined && value > max)) {
    argError("Expected bounded integer", { field, reason: "invalid_integer" });
  }
  return value;
}

export function requireNonEmptyString(value: unknown, field: string, maxLength = 2000): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    argError("Expected non-empty string", { field, reason: "invalid_string" });
  }
  return value;
}

export function requireOptionalString(value: unknown, field: string, maxLength = 2000): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > maxLength) {
    argError("Expected string", { field, reason: "invalid_string" });
  }
  return value;
}

export function requireIsoDate(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    argError("Expected YYYY-MM-DD date", { field, reason: "invalid_date" });
  }
  return value;
}

export function addDaysIso(now: Date, days: number): string {
  return new Date(now.getTime() + days * 86_400_000).toISOString();
}

export function isoDatePart(iso: string): string {
  return iso.slice(0, 10);
}

export function asRational(value: unknown, field: string): Rational {
  if (value && typeof value === "object") {
    const record = value as { num?: unknown; denom?: unknown };
    if (
      (typeof record.num === "bigint" || typeof record.num === "string") &&
      (typeof record.denom === "bigint" || typeof record.denom === "string")
    ) {
      let raw: { num: bigint; denom: bigint };
      try {
        raw = {
          num: typeof record.num === "bigint" ? record.num : BigInt(String(record.num)),
          denom: typeof record.denom === "bigint" ? record.denom : BigInt(String(record.denom)),
        };
      } catch {
        argError("Expected exact Rational value", { field, reason: "invalid_rational" });
      }
      assertBoundedRational(raw, field);
      return normalizeRational(raw);
    }
  }
  if (typeof value === "string") {
    try {
      return parseDecimalToRational(value);
    } catch {
      // fall through
    }
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    try {
      return parseDecimalToRational(String(value));
    } catch {
      argError("Expected exact Rational value", { field, reason: "invalid_rational" });
    }
  }
  argError("Expected exact Rational value", { field, reason: "invalid_rational" });
}

export async function insertRow(
  tx: PfStoreTransaction,
  table: string,
  values: Record<string, unknown>,
): Promise<void> {
  const keys = Object.keys(values);
  if (keys.length === 0) argError("Insert requires columns", { reason: "empty_insert" });
  const columns = keys.join(", ");
  const placeholders = keys.map(() => "?").join(", ");
  const params = keys.map((key) => {
    const value = values[key];
    if (value === undefined) argError("Insert contains undefined value", { field: key });
    return value;
  });
  const result = await tx.execute(
    `INSERT INTO ${table} (${columns}) VALUES (${placeholders})`,
    params,
  );
  if (result.rowCount < 1) {
    throw new PfError("E_PF_INTERNAL", "Insert did not affect a row", { table });
  }
}

export async function updateOptimistic(
  tx: PfStoreTransaction,
  table: string,
  companyId: string,
  id: string,
  expectedVersion: number,
  fields: Record<string, unknown>,
): Promise<void> {
  const keys = Object.keys(fields);
  if (keys.length === 0) argError("Update requires fields", { reason: "empty_update" });
  const assignments = keys.map((key) => `${key} = ?`).join(", ");
  const params = keys.map((key) => {
    const value = fields[key];
    if (value === undefined) argError("Update contains undefined value", { field: key });
    return value;
  });
  const result = await tx.execute(
    `UPDATE ${table} SET ${assignments}, version = ? WHERE id = ? AND company_id = ? AND version = ?`,
    [...params, expectedVersion + 1, id, companyId, expectedVersion],
  );
  if (result.rowCount !== 1) {
    throw new PfError("E_PF_CONFLICT", "Optimistic version conflict", {
      table,
      id,
      expectedVersion,
      reason: "version_conflict",
    });
  }
}

export function assertCtx(ctx: PfExecutionContext): void {
  assertPfExecutionContext(ctx);
}

export function hasRoleAction(roleIds: readonly string[] | undefined, action: string): boolean {
  if (roleIds === undefined) return true;
  const policy = PF_RBAC as PfRbacPolicy;
  return roleIds.some((roleId) => {
    const role = policy.roles.find((entry) => entry.id === roleId);
    return role?.actions.includes(action) ?? false;
  });
}

export function assertAuthorized(
  ctx: PfExecutionContext,
  action: string,
  options: { readonly mfa?: boolean } = {},
): void {
  if (!hasRoleAction(ctx.actorRoles, action)) {
    authDenied("Actor lacks required role capability", {
      action,
      reason: "insufficient_role",
    });
  }
  if (options.mfa) requireMfa(ctx, action);
}

export function requireMfa(ctx: PfExecutionContext, action: string): void {
  if (!ctx.mfaVerifiedAt) {
    throw new PfError("E_PF_MFA_REQUIRED", "Fresh MFA verification is required", {
      action,
      reason: "mfa_required",
    });
  }
}

export function assertSoD(ctx: PfExecutionContext, creator: string | null, action: string): void {
  if (!ctx.actorId) {
    authDenied("An authenticated actor is required", { action, reason: "actor_required" });
  }
  if (creator !== null && creator === ctx.actorId) {
    authDenied("Same actor cannot perform both sides of a separated duty", {
      action,
      reason: "sod_violation",
    });
  }
}

export function assertAgencyAllowed(ctx: PfExecutionContext, agencyId: string | null | undefined): void {
  if (ctx.agencyScopes === undefined) return;
  if (!agencyId || !ctx.agencyScopes.includes(agencyId)) {
    scopeDenied("Agency scope does not authorize this resource", {
      reason: "agency_scope_denied",
    });
  }
}

export function assertRequestedAgencyFilter(ctx: PfExecutionContext, agencyId: string | null): void {
  if (!agencyId) return;
  if (ctx.agencyScopes !== undefined && !ctx.agencyScopes.includes(agencyId)) {
    scopeDenied("Requested agency filter is outside the actor scope", {
      reason: "agency_scope_denied",
    });
  }
}

export function scopedAgencyIds(ctx: PfExecutionContext, requested?: string | null): string[] | null {
  assertRequestedAgencyFilter(ctx, requested ?? null);
  if (ctx.agencyScopes !== undefined) {
    return requested ? [requested] : [...ctx.agencyScopes];
  }
  return requested ? [requested] : null;
}

export function normalizeErrorCode(error: unknown): string {
  if (error instanceof PfError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code in PF_ERROR_CATALOG ? code : "E_PF_INTERNAL";
}
