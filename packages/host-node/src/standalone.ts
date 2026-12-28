// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Mode B standalone host wrapper with strict per-contract
// ordered outbox delivery, dead-letter head-of-line isolation, MFA replay and
// full event/control-account reconciliation.

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  computePfControlAccountExpectations,
  pfControlAccountsForReconcile,
  PF_VERTICAL_ACCOUNTING_ID,
} from "./accounting-bridge.js";
import { PF_MANIFEST } from "./manifest.js";
import { hasRoleAction } from "./util.js";

async function importAccountingHostModule(subpath: string): Promise<any> {
  const root = process.env.SURE_ACCOUNTING_LOCAL_PATH;
  if (root) {
    const candidate = resolve(root, "packages", "host-node", "dist", `${subpath}.js`);
    if (existsSync(candidate)) return await import(pathToFileURL(candidate).href);
  }
  return await import(`@shing.wong/sure-accounting-host-node/${subpath}`);
}

export interface PfStandaloneHostOptions {
  readonly manifest?: unknown;
  readonly driver?: any;
  readonly engine?: string;
  readonly path?: string;
  readonly connectionString?: string;
  readonly readOnly?: boolean;
  readonly pg?: Record<string, unknown>;
  readonly host?: string;
  readonly port?: number;
  readonly bookId?: string;
  readonly sso?: Record<string, any>;
  readonly keyring?: any;
  readonly keys?: any;
  readonly ssoKeyring?: any;
  readonly ssoKeyRing?: any;
  readonly ssoCheckUrl?: string;
  readonly ssoRedeemUrl?: string;
  readonly serviceToken?: string;
  readonly issuer?: string;
  readonly audience?: string;
  readonly fallbackCheckIntervalMs?: number;
  readonly mfaMaxAgeSeconds?: number;
  readonly clockSkewSeconds?: number;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly expectedCompanyId?: string;
  readonly now?: () => number | Date | string;
  readonly accounting?: {
    readonly baseUrl: string;
    readonly serviceToken?: string;
    readonly timeoutMs?: number;
    readonly fetch?: typeof fetch;
  };
  readonly accountingUrl?: string;
  readonly accountingAdapter?: any;
  readonly outboxAdapter?: any;
  readonly adapter?: any;
  readonly publicRouteAllowedOrigins?: readonly string[];
  readonly allowedOrigins?: readonly string[];
  readonly log?: (message: string) => void;
  readonly trustProxy?: boolean;
}

export interface PfOrderedFlushOptions {
  readonly workerId?: string;
  readonly leaseMs?: number;
  readonly limit?: number;
  readonly now?: () => Date;
}

export interface PfTrialBalanceProvider {
  trialBalanceReport?(options: Record<string, unknown>): Promise<any>;
  getTrialBalance?(options?: Record<string, unknown>): Promise<any>;
}

export interface PfReconcileOptions {
  readonly companyId?: string;
  readonly bookId?: string;
  readonly store?: any;
  /** Explicit authoritative GL trial-balance provider for Mode B hosts. */
  readonly trialBalanceProvider?:
    | PfTrialBalanceProvider
    | ((options: Record<string, unknown>) => Promise<any>);
  readonly trialBalance?:
    | PfTrialBalanceProvider
    | ((options: Record<string, unknown>) => Promise<any>);
  readonly wormReceipts?: readonly any[];
  readonly collectWormReceipts?: boolean;
}

function resolveAuthoritativeTrialBalanceStore(
  options: PfReconcileOptions,
): { trialBalanceReport(query: Record<string, unknown>): Promise<any> } {
  const candidates = [options.store, options.trialBalanceProvider, options.trialBalance];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (typeof candidate === "object" && typeof candidate.trialBalanceReport === "function") {
      return candidate;
    }
    if (typeof candidate === "function") {
      return {
        trialBalanceReport: (query: Record<string, unknown>) => candidate(query),
      };
    }
    if (typeof candidate === "object" && typeof candidate.getTrialBalance === "function") {
      return {
        trialBalanceReport: (query: Record<string, unknown>) => candidate.getTrialBalance!(query),
      };
    }
  }
  throw new PfError(
    "E_PF_CLI_ARGS",
    "reconcile requires an authoritative GL trial balance store or provider",
    { reason: "missing_trial_balance_source" },
  );
}

export interface PfStandaloneHostHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly manifest: any;
  readonly driver: any;
  readonly accountingAdapter: any;
  readonly fallbackCheckIntervalMs: number;
  readonly mfaMaxAgeSeconds: number;
  flushOutbox(): Promise<readonly Record<string, unknown>[]>;
  reconcile(options?: PfReconcileOptions): Promise<Record<string, unknown>>;
  replayDeadLetter(entryId: string, mfaCtx: Record<string, any>): Promise<any>;
  close(): Promise<void>;
}

function makeClock(raw: (() => number | Date | string) | undefined): () => Date {
  const source = raw ?? (() => Date.now());
  return () => {
    const value = source();
    if (value instanceof Date) return new Date(value.getTime());
    if (typeof value === "number") {
      return new Date(Math.abs(value) < 1e11 ? value * 1000 : value);
    }
    const parsed = Date.parse(String(value));
    return new Date(Number.isFinite(parsed) ? parsed : Date.now());
  };
}

function placeholderForDriver(driver: any, index: number): string {
  const binding = typeof driver?.bindingName === "string" ? driver.bindingName : "";
  return binding === "pg" || driver?.engineName === "postgres" ? `$${index}` : "?";
}

function parsePayload(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

function mapOutboxEntry(row: Record<string, unknown>, override: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    verticalId: String(row.vertical_id),
    sourceEventId: String(row.source_event_id),
    idempotencyKey: String(row.idempotency_key),
    payloadSha256: String(row.payload_sha256),
    payload: parsePayload(row.payload_json),
    status: String(row.status),
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: String(row.next_attempt_at),
    leaseOwner: row.lease_owner === null || row.lease_owner === undefined ? null : String(row.lease_owner),
    leaseExpiresAt:
      row.lease_expires_at === null || row.lease_expires_at === undefined
        ? null
        : String(row.lease_expires_at),
    remoteTxId: row.remote_tx_id === null || row.remote_tx_id === undefined ? null : String(row.remote_tx_id),
    lastErrorCode:
      row.last_error_code === null || row.last_error_code === undefined
        ? null
        : String(row.last_error_code),
    lastErrorMessage:
      row.last_error_message === null || row.last_error_message === undefined
        ? null
        : String(row.last_error_message),
    postedAt: row.posted_at === null || row.posted_at === undefined ? null : String(row.posted_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...override,
  };
}

interface LinkedOutboxRow {
  readonly row: Record<string, any>;
  readonly contractId: string;
  readonly contractSeq: number;
}

async function loadLinkedOutboxRows(driver: any): Promise<Map<string, LinkedOutboxRow[]>> {
  const p = (index: number) => placeholderForDriver(driver, index);
  const rows = (await driver.query(
    `SELECT o.*, l.contract_id AS pf_link_contract_id, l.contract_seq AS pf_link_contract_seq
     FROM vertical_accounting_outbox o
     JOIN pf_accounting_journal_links l
       ON l.company_id = o.company_id
      AND l.book_id = o.book_id
      AND l.vertical_id = o.vertical_id
      AND l.source_event_id = o.source_event_id
     WHERE o.vertical_id = ${p(1)}
     ORDER BY o.company_id, o.book_id, l.contract_id, l.contract_seq`,
    [PF_VERTICAL_ACCOUNTING_ID],
  )) as Record<string, any>[];
  const groups = new Map<string, LinkedOutboxRow[]>();
  for (const row of rows) {
    const key = `${String(row.company_id)}\u0000${String(row.book_id)}\u0000${String(row.pf_link_contract_id)}`;
    const list = groups.get(key) ?? [];
    list.push({
      row,
      contractId: String(row.pf_link_contract_id),
      contractSeq: Number(row.pf_link_contract_seq),
    });
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    list.sort((left, right) => left.contractSeq - right.contractSeq);
  }
  return groups;
}

async function claimHeadEntry(
  driver: any,
  row: Record<string, any>,
  workerId: string,
  leaseMs: number,
  nowDate: Date,
): Promise<Record<string, any> | null> {
  const nowIso = nowDate.toISOString();
  const leaseExpires = new Date(nowDate.getTime() + leaseMs).toISOString();
  const status = String(row.status);
  const nowMs = nowDate.getTime();
  const leaseExpiresMs =
    row.lease_expires_at === null || row.lease_expires_at === undefined
      ? null
      : Date.parse(String(row.lease_expires_at));
  const nextAttemptMs = row.next_attempt_at ? Date.parse(String(row.next_attempt_at)) : 0;
  const claimable =
    status === "pending" ||
    (status === "failed" && (!Number.isFinite(nextAttemptMs) || nextAttemptMs <= nowMs)) ||
    (status === "sending" &&
      (leaseExpiresMs === null || !Number.isFinite(leaseExpiresMs) || leaseExpiresMs <= nowMs));
  if (!claimable) return null;
  const p = (index: number) => placeholderForDriver(driver, index);
  const claimed = await driver.withTransaction(async (tx: any) => {
    const result = await tx.execute(
      `UPDATE vertical_accounting_outbox
          SET status = ${p(1)}, lease_owner = ${p(2)}, lease_expires_at = ${p(3)}, updated_at = ${p(4)}
        WHERE id = ${p(5)}
          AND (
            status = ${p(6)}
            OR (status = ${p(7)} AND next_attempt_at <= ${p(8)})
            OR (status = ${p(9)} AND (lease_expires_at IS NULL OR lease_expires_at <= ${p(10)}))
          )`,
      [
        "sending",
        workerId,
        leaseExpires,
        nowIso,
        String(row.id),
        "pending",
        "failed",
        nowIso,
        "sending",
        nowIso,
      ],
    );
    return Number(result?.affectedRows ?? 0) === 1;
  });
  if (!claimed) return null;
  return mapOutboxEntry(row, {
    status: "sending",
    leaseOwner: workerId,
    leaseExpiresAt: leaseExpires,
  });
}

export async function flushOrderedOutbox(
  driver: any,
  adapter: any,
  options: PfOrderedFlushOptions = {},
): Promise<readonly Record<string, unknown>[]> {
  if (!adapter) return [];
  const { processOutboxEntry } = await importAccountingHostModule("vertical-outbox");
  const workerId = options.workerId ?? `pf-ordered-outbox-${randomBytes(6).toString("hex")}`;
  const leaseMs = Math.max(1, Math.trunc(options.leaseMs ?? 10_000));
  const limit = Math.max(1, Math.trunc(options.limit ?? 200));
  const nowFn = options.now ?? (() => new Date());
  const groups = await loadLinkedOutboxRows(driver);
  const results: Record<string, unknown>[] = [];
  for (const entries of groups.values()) {
    let index = 0;
    while (index < entries.length && results.length < limit) {
      const current = entries[index]!;
      const row = current.row;
      if (String(row.status) === "posted") {
        index += 1;
        continue;
      }
      // The first non-posted entry for this contract is the head of line. If
      // it cannot be claimed (dead_letter, active lease, or retry backoff),
      // every successor for this contract remains blocked.
      const nowDate = nowFn();
      const claimed = await claimHeadEntry(driver, row, workerId, leaseMs, nowDate);
      if (!claimed) break;
      let processed: any;
      try {
        processed = await processOutboxEntry(driver, claimed, adapter, {
          workerId,
          now: nowFn,
        });
      } catch (error) {
        results.push({
          id: claimed.id,
          status: "lease_lost_or_error",
          error: error instanceof Error ? error.message : String(error),
        });
        break;
      }
      results.push(processed as Record<string, unknown>);
      if (String(processed?.status) === "posted") {
        index += 1;
        continue;
      }
      // Failed/dead-letter head blocks all later events for this contract.
      break;
    }
  }
  return results;
}

export async function startPfStandaloneHost(
  options: PfStandaloneHostOptions = {},
): Promise<PfStandaloneHostHandle> {
  const manifest = options.manifest ?? PF_MANIFEST;
  const { startStandaloneVerticalHost } = await importAccountingHostModule("vertical-standalone");
  const {
    accounting,
    accountingUrl,
    accountingAdapter: providedAdapter,
    outboxAdapter,
    adapter,
    manifest: _manifest,
    ...rest
  } = options;
  // The MIT standalone host auto-flush uses an unordered claim batch; omit
  // the adapter there and let this wrapper own strict per-contract ordering.
  const host = await startStandaloneVerticalHost({ ...rest, manifest });
  let accountingAdapter: any =
    providedAdapter ?? outboxAdapter ?? adapter ?? null;
  if (!accountingAdapter) {
    const baseUrl = accounting?.baseUrl ?? accountingUrl ?? "";
    const serviceToken = accounting?.serviceToken ?? options.serviceToken ?? "";
    if (baseUrl && serviceToken) {
      const { HttpAccountingAdapter } = await importAccountingHostModule("vertical-outbox");
      accountingAdapter = new HttpAccountingAdapter({
        baseUrl,
        serviceToken,
        ...(accounting?.timeoutMs !== undefined ? { timeoutMs: accounting.timeoutMs } : {}),
        ...(accounting?.fetch !== undefined ? { fetch: accounting.fetch } : {}),
      });
    }
  }
  const driver = host.driver;
  const nowFn = makeClock(options.now ?? (options.sso as any)?.now);
  const p = (index: number) => placeholderForDriver(driver, index);

  const flushOutbox = async (): Promise<readonly Record<string, unknown>[]> =>
    await flushOrderedOutbox(driver, accountingAdapter, { now: nowFn });

  const reconcile = async (reconcileOptions: PfReconcileOptions = {}): Promise<Record<string, unknown>> => {
    const authoritativeTrialBalance = resolveAuthoritativeTrialBalanceStore(reconcileOptions);
    let companyId = reconcileOptions.companyId;
    let bookId = reconcileOptions.bookId;
    if (!companyId || !bookId) {
      const rows = (await driver.query(
        `SELECT DISTINCT company_id, book_id FROM pf_accounting_journal_links WHERE vertical_id = ${p(1)} ORDER BY company_id, book_id LIMIT 5`,
        [PF_VERTICAL_ACCOUNTING_ID],
      )) as Record<string, unknown>[];
      if (!rows[0]) {
        throw new PfError("E_PF_CLI_ARGS", "reconcile requires companyId and bookId or existing journal links", {
          reason: "missing_reconcile_scope",
        });
      }
      companyId = companyId ?? String(rows[0].company_id);
      bookId = bookId ?? String(rows[0].book_id);
    }
    const linkRows = (await driver.query(
      `SELECT source_event_id, idempotency_key, payload_sha256
         FROM pf_accounting_journal_links
        WHERE company_id = ${p(1)} AND book_id = ${p(2)} AND vertical_id = ${p(3)}
        ORDER BY contract_id, contract_seq`,
      [companyId, bookId, PF_VERTICAL_ACCOUNTING_ID],
    )) as Record<string, unknown>[];
    const sourceEvents = linkRows.map((row) => ({
      sourceEventId: String(row.source_event_id),
      idempotencyKey: String(row.idempotency_key),
      payloadSha256: String(row.payload_sha256),
      verticalId: PF_VERTICAL_ACCOUNTING_ID,
    }));
    const expectations = await computePfControlAccountExpectations(driver, companyId, bookId);
    const controlAccounts = pfControlAccountsForReconcile(expectations);

    const outboxRows = (await driver.query(
      `SELECT * FROM vertical_accounting_outbox
        WHERE company_id = ${p(1)} AND book_id = ${p(2)} AND vertical_id = ${p(3)}
        ORDER BY created_at, id`,
      [companyId, bookId, PF_VERTICAL_ACCOUNTING_ID],
    )) as Record<string, unknown>[];

    let wormReceipts = reconcileOptions.wormReceipts;
    let reconcileDriver: any = driver;
    const reconcileStore: any = authoritativeTrialBalance;
    let sawWormHash = false;

    if (
      accountingAdapter &&
      typeof accountingAdapter.getJournalByIdempotencyKey === "function" &&
      outboxRows.length > 0
    ) {
      // In Mode B the outbox lives in the sidecar DB and GL postings live in
      // the accounting host DB. Build a merged read view from remote receipts
      // so reconcileVerticalAccounting validates both sides without sharing a
      // database or trusting unverified receipts.
      const postingRows: Record<string, unknown>[] = [];
      const collectedReceipts: Record<string, unknown>[] = [];
      for (const row of outboxRows) {
        try {
          const remote = await accountingAdapter.getJournalByIdempotencyKey({
            companyId,
            bookId,
            idempotencyKey: String(row.idempotency_key),
          });
          if (!remote) continue;
          const hash = remote.wormEntryHash ?? remote.worm_entry_hash ?? null;
          if (typeof hash === "string" && hash.length > 0) sawWormHash = true;
          const remoteSource = String(remote.sourceEventId ?? row.source_event_id);
          const remoteIdempotency = String(
            remote.idempotencyKey ?? row.idempotency_key,
          );
          postingRows.push({
            id: String(remote.postingId ?? `${remoteIdempotency}:posting`),
            company_id: String(remote.companyId ?? companyId),
            book_id: String(remote.bookId ?? bookId),
            vertical_id: String(remote.verticalId ?? PF_VERTICAL_ACCOUNTING_ID),
            source_event_id: remoteSource,
            idempotency_key: remoteIdempotency,
            payload_sha256: String(remote.payloadSha256 ?? ""),
            transaction_id: String(
              remote.transactionId ?? remote.remoteTxId ?? remote.id ?? "",
            ),
            worm_entry_hash: typeof hash === "string" ? hash : null,
            tx_status: String(remote.status ?? "posted"),
          });
          collectedReceipts.push({
            sourceEventId: remoteSource,
            idempotencyKey: remoteIdempotency,
            wormEntryHash: typeof hash === "string" ? hash : null,
          });
        } catch {
          // A missing/unreachable remote posting is reported as missingInGl.
        }
      }
      if (wormReceipts === undefined && sawWormHash) wormReceipts = collectedReceipts;

      const mergedDriver = {
        engineName: "sqlite",
        bindingName: "node:sqlite",
        async query(sql: string, params: readonly unknown[] = []) {
          if (sql.includes("FROM vertical_accounting_outbox")) {
            return outboxRows;
          }
          if (sql.includes("FROM service_journal_postings")) {
            return postingRows;
          }
          return [];
        },
        async execute() {
          return { affectedRows: 0, rowCount: 0 };
        },
      };
      reconcileDriver = mergedDriver;
    }

    const reconcileVerticalAccounting = (await importAccountingHostModule("vertical-outbox"))
      .reconcileVerticalAccounting;
    return await reconcileVerticalAccounting({
      driver: reconcileDriver,
      companyId,
      bookId,
      verticalId: PF_VERTICAL_ACCOUNTING_ID,
      sourceEvents,
      controlAccounts,
      store: reconcileStore,
      ...(wormReceipts !== undefined ? { wormReceipts } : {}),
    });
  };

  const replayDeadLetter = async (
    entryId: string,
    mfaCtx: Record<string, any>,
  ): Promise<any> => {
    if (!entryId || typeof entryId !== "string") {
      throw new PfError("E_PF_CLI_ARGS", "entryId is required", { field: "entryId" });
    }
    const rows = (await driver.query(
      `SELECT * FROM vertical_accounting_outbox WHERE id = ${p(1)} LIMIT 1`,
      [entryId],
    )) as Record<string, unknown>[];
    const row = rows[0];
    if (!row) {
      throw new PfError("E_PF_NOT_FOUND", "Outbox entry not found", { entryId });
    }
    const companyId = String(row.company_id);
    const bookId = String(row.book_id);
    const actorId =
      mfaCtx?.actorId ?? mfaCtx?.userId ?? mfaCtx?.session?.userId ?? mfaCtx?.session?.identity?.id ?? null;
    const mfaVerified =
      mfaCtx?.mfaVerified === true ||
      mfaCtx?.mfaState?.verified === true ||
      mfaCtx?.verified === true;
    const rolesRaw =
      mfaCtx?.actorRoles ??
      mfaCtx?.roles ??
      mfaCtx?.session?.actorRoles ??
      mfaCtx?.session?.roles ??
      [];
    const roles = Array.isArray(rolesRaw) ? rolesRaw.map(String) : [];
    const { replayDeadLetterEntry } = await importAccountingHostModule("vertical-outbox");
    if (!actorId || mfaVerified !== true) {
      // Preserve the host's 401 E_MFA_REQUIRED fail-closed contract when
      // replay lacks an authenticated actor or fresh MFA proof.
      return await driver.withTransaction(async (tx: any) => {
        const ctx = {
          tx,
          companyId,
          bookId,
          actorId,
          operationId: "pf-replay-dead-letter",
          now: nowFn(),
        };
        return await replayDeadLetterEntry(ctx, { entryId, mfaVerified });
      });
    }
    if (!hasRoleAction(roles, "premium-finance:admin:manage")) {
      throw new PfError(
        "E_PF_AUTH_DENIED",
        "Dead-letter replay requires premium-finance admin authorization",
        {
          reason: "admin_role_required",
          action: "premium-finance:admin:manage",
        },
      );
    }
    return await driver.withTransaction(async (tx: any) => {
      const ctx = {
        tx,
        companyId,
        bookId,
        actorId,
        operationId: "pf-replay-dead-letter",
        now: nowFn(),
      };
      return await replayDeadLetterEntry(ctx, { entryId, mfaVerified });
    });
  };

  return {
    url: host.url,
    host: host.host,
    port: host.port,
    manifest: host.manifest,
    driver,
    accountingAdapter,
    fallbackCheckIntervalMs: host.fallbackCheckIntervalMs,
    mfaMaxAgeSeconds: host.mfaMaxAgeSeconds,
    flushOutbox,
    reconcile,
    replayDeadLetter,
    close: async () => {
      await host.close();
    },
  };
}
