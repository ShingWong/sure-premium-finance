// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Standalone premium-finance CLI dry-run contract: pinned transaction wrapper,
// savepoints, micro-savepoints, logical snapshots, sequence guards and envelopes.
// Decoupled from sure-accounting runtime packages.

import { createHash } from "node:crypto";

export type PfDryRunMode = "rollback_tx" | "plan_only" | "read_noop" | "preflight";
export type PfPlanPrecision = "deterministic" | "estimated";
export type PfPlanMechanism = "pure_plan" | "suppressed_exec";

export interface PfDryRunSideEffect {
  readonly kind: string;
  readonly action: string;
  readonly detail?: string;
}
export type PfDryRunCollector = (record: PfDryRunSideEffect) => void;

export class PfDryRunRollbackSentinel extends Error {
  constructor(message = "PF dry-run outer transaction rollback") {
    super(message);
    this.name = "PfDryRunRollbackSentinel";
  }
}

export class PfDryRunCliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  constructor(code: string, message: string, exitCode = 1) {
    super(message);
    this.name = "PfDryRunCliError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface PfDryRunTransaction {
  readonly engineName: "sqlite" | "turso" | "postgres";
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  execute(sql: string, params?: readonly unknown[]): Promise<{ readonly rowCount: number }>;
}

export interface PfDryRunDriver extends PfDryRunTransaction {
  withTransaction<T>(fn: (tx: PfDryRunTransaction) => Promise<T> | T): Promise<T>;
  close(): Promise<void>;
}

export interface PfDryRunCompatDriver extends PfDryRunTransaction {
  readonly bindingName?: string;
  withTransaction<T>(fn: (tx: PfDryRunTransaction) => Promise<T> | T): Promise<T>;
  close(): Promise<void>;
}

export interface PfDryRunDriverWithContext extends PfDryRunCompatDriver {
  readonly sideEffects: readonly PfDryRunSideEffect[];
}

let savepointSequence = 0;
function nextSavepoint(): string {
  savepointSequence += 1;
  return `pf_dry_sp_${savepointSequence}`;
}

export function createPfDryRunDriver(
  base: PfDryRunCompatDriver,
  collector?: PfDryRunCollector,
): PfDryRunDriverWithContext {
  const sideEffects: PfDryRunSideEffect[] = [];
  const record: PfDryRunCollector = (entry) => { sideEffects.push(entry); collector?.(entry); };
  let txDepth = 0;
  let activeTx: PfDryRunTransaction | null = null;
  let microSeq = 0;

  const requireTx = (): PfDryRunTransaction => {
    if (!activeTx) throw new PfDryRunCliError("E_PF_INTERNAL", "dry-run transaction is not active");
    return activeTx;
  };
  const micro = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (base.engineName !== "postgres" || txDepth !== 1) return fn();
    const sp = `pf_dry_micro_${++microSeq}`;
    await requireTx().execute(`SAVEPOINT ${sp}`);
    try {
      const result = await fn();
      await requireTx().execute(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      try {
        await requireTx().execute(`ROLLBACK TO SAVEPOINT ${sp}`);
        await requireTx().execute(`RELEASE SAVEPOINT ${sp}`);
      } catch { /* preserve original error */ }
      throw error;
    }
  };

  const facade: PfDryRunDriverWithContext = {
    engineName: base.engineName,
    ...(base.bindingName ? { bindingName: base.bindingName } : {}),
    get sideEffects() { return sideEffects; },
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      if (txDepth === 0) return base.query<T>(sql, params);
      return micro(() => requireTx().query<T>(sql, params));
    },
    async execute(sql: string, params: readonly unknown[] = []): Promise<{ readonly rowCount: number }> {
      if (txDepth === 0) {
        throw new PfDryRunCliError("E_PF_CLI_ARGS", "PF dry-run driver forbids execute() outside an active rollback transaction", 2);
      }
      return micro(() => requireTx().execute(sql, params));
    },
    async withTransaction<T>(fn: (tx: PfDryRunTransaction) => Promise<T> | T): Promise<T> {
      if (txDepth >= 1) {
        const sp = nextSavepoint();
        await requireTx().execute(`SAVEPOINT ${sp}`);
        txDepth += 1;
        try {
          const result = await fn(facade as unknown as PfDryRunTransaction);
          await requireTx().execute(`RELEASE SAVEPOINT ${sp}`);
          return result;
        } catch (error) {
          await requireTx().execute(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => undefined);
          await requireTx().execute(`RELEASE SAVEPOINT ${sp}`).catch(() => undefined);
          throw error;
        } finally {
          txDepth -= 1;
        }
      }
      let preview: T | undefined;
      let sentinel = false;
      try {
        await base.withTransaction(async (tx) => {
          activeTx = tx;
          txDepth = 1;
          try {
            preview = await fn(facade as unknown as PfDryRunTransaction);
            throw new PfDryRunRollbackSentinel();
          } finally {
            txDepth = 0;
            activeTx = null;
          }
        });
      } catch (error) {
        if (error instanceof PfDryRunRollbackSentinel) sentinel = true;
        else throw error;
      }
      if (!sentinel) {
        throw new PfDryRunCliError("E_PF_INTERNAL", "PF dry-run outer transaction did not roll back");
      }
      return preview as T;
    },
    close: () => base.close(),
  };
  return facade;
}

function canon(value: unknown): unknown {
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = canon((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

export interface PfLogicalDbSnapshot {
  readonly engine: string;
  readonly tables: readonly { readonly name: string; readonly rowCount: number; readonly rowsSha256: string }[];
  readonly checksumSha256: string;
}

export async function snapshotPfLogicalDbState(driver: PfDryRunTransaction): Promise<PfLogicalDbSnapshot> {
  const engine = driver.engineName;
  const tableRows = engine === "postgres"
    ? await driver.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`)
    : await driver.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
  const names = tableRows.map((row) => String(row.name ?? row.table_name)).filter(Boolean);
  const tables = [];
  for (const name of names) {
    const rows = await driver.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`);
    const encoded = rows.map((row) => JSON.stringify(canon(row))).sort();
    tables.push({
      name,
      rowCount: rows.length,
      rowsSha256: createHash("sha256").update(encoded.join("\n"), "utf8").digest("hex"),
    });
  }
  return {
    engine,
    tables,
    checksumSha256: createHash("sha256").update(JSON.stringify(tables), "utf8").digest("hex"),
  };
}

export async function snapshotPgSequences(driver: PfDryRunTransaction): Promise<readonly { readonly sequencename: string; readonly last_value: string | null }[]> {
  if (driver.engineName !== "postgres") return [];
  const rows = await driver.query(`SELECT sequencename, last_value FROM pg_sequences WHERE schemaname = current_schema() ORDER BY sequencename`);
  return rows.map((row) => ({
    sequencename: String(row.sequencename),
    last_value: row.last_value === null || row.last_value === undefined ? null : String(row.last_value),
  }));
}

const SEQ_RE = /\b(SERIAL|BIGSERIAL|SMALLSERIAL)\b|\bnextval\s*\(|\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b|\bAUTOINCREMENT\b/i;
export function sequenceBearingTablesFromDdl(ddlOrTables: string | readonly Record<string, unknown>[]): ReadonlySet<string> {
  const out = new Set<string>();
  if (typeof ddlOrTables === "string") {
    const re = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?[\s\S]*?;/gi;
    for (const m of ddlOrTables.matchAll(re)) {
      if (m[1] && SEQ_RE.test(m[0])) out.add(m[1]);
    }
    return out;
  }
  for (const table of ddlOrTables) {
    const name = String(table.name ?? "");
    if (!name) continue;
    const columns = Array.isArray(table.columns) ? table.columns as Record<string, unknown>[] : [];
    const text = [
      ...columns.map((c) => `${String(c.type ?? "")} ${String(c.default ?? "")} ${String(c.check ?? "")}`),
      ...(Array.isArray(table.checks) ? table.checks.map((x) => JSON.stringify(x)) : []),
    ].join("\n");
    if (SEQ_RE.test(text)) out.add(name);
  }
  return out;
}

export interface PfRollbackEligibility {
  readonly eligible: boolean;
  readonly effectiveMode: PfDryRunMode;
  readonly reason?: string;
}

export function assertRollbackTxEligible(
  entry: { readonly dryRunMode?: PfDryRunMode; readonly targetTables?: readonly string[] },
  sequenceTables: ReadonlySet<string>,
): PfRollbackEligibility {
  const mode = entry.dryRunMode ?? "plan_only";
  if (mode !== "rollback_tx") return { eligible: false, effectiveMode: mode, reason: "not rollback_tx" };
  const hits = (entry.targetTables ?? []).filter((table) => sequenceTables.has(table));
  if (hits.length > 0) return { eligible: false, effectiveMode: "plan_only", reason: `sequence-bearing tables: ${hits.join(", ")}` };
  return { eligible: true, effectiveMode: "rollback_tx" };
}

export function rollbackTxEnvelope(input: { preview: unknown; sideEffectsSuppressed?: readonly PfDryRunSideEffect[] }) {
  return {
    dryRun: true as const,
    dryRunMode: "rollback_tx" as const,
    wouldMutate: true as const,
    rolledBack: true as const,
    sideEffectsSuppressed: [...(input.sideEffectsSuppressed ?? [])],
    preview: input.preview,
  };
}

export function planOnlyEnvelope(input: {
  command: string;
  planPrecision: PfPlanPrecision;
  planMechanism: PfPlanMechanism;
  actions: readonly { action: string; target: string; summary?: string }[];
  plan: Record<string, unknown>;
  sideEffectsSuppressed?: readonly PfDryRunSideEffect[];
  warnings?: readonly string[];
}) {
  return {
    dryRun: true as const,
    dryRunMode: "plan_only" as const,
    planPrecision: input.planPrecision,
    planMechanism: input.planMechanism,
    wouldMutate: true as const,
    sideEffectsSuppressed: [...(input.sideEffectsSuppressed ?? [])],
    plan: { command: input.command, actions: [...input.actions], ...input.plan },
    warnings: [...(input.warnings ?? [])],
  };
}

export function readNoopEnvelope(preview: unknown) {
  return {
    ...(preview && typeof preview === "object" && !Array.isArray(preview) ? preview as Record<string, unknown> : { preview }),
    dryRun: true as const,
    dryRunMode: "read_noop" as const,
    wouldMutate: false as const,
  };
}

export function preflightEnvelope(input: { command: string; ready: boolean; details?: Record<string, unknown> }) {
  return { dryRun: true as const, dryRunMode: "preflight" as const, ready: input.ready, command: input.command, ...(input.details ?? {}) };
}

export const PF_DRY_RUN_HUMAN_PREFIX = "[DRY RUN — no changes written]";

export interface PfDryRunInventoryEntry {
  readonly command: string;
  readonly dryRunMode: PfDryRunMode;
  readonly planPrecision?: PfPlanPrecision;
  readonly planMechanism?: PfPlanMechanism;
  readonly declaredSideEffects: readonly string[];
  readonly targetTables?: readonly string[];
}

const readOnlyCommands = new Set([
  "license", "help", "version", "quote calc", "quote calculate", "reconcile", "contract get", "contract list",
  "disbursement list", "report",
]);
const planOnlySpecs: Record<string, Pick<PfDryRunInventoryEntry, "planPrecision" | "planMechanism" | "declaredSideEffects">> = {
  "schema apply": { planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["db.ddl", "filesystem.create"] },
  "demo seed": { planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["db.ddl", "db.write", "filesystem.create"] },
};
const rollbackCommands: Record<string, readonly string[]> = {
  "quote create": ["pf_quotes"],
  "contract create": ["pf_contracts"],
  "contract convert": ["pf_contracts", "pf_quotes"],
  "contract submit": ["pf_contracts"],
  "contract fund": ["pf_contracts", "pf_disbursements", "pf_accounting_journal_links"],
  "contract cancel": ["pf_contracts"],
  "contract payoff": ["pf_contracts"],
  "payment post": ["pf_payment_events", "pf_accounting_journal_links"],
  "payment reverse": ["pf_payment_events", "pf_accounting_journal_links"],
  "disbursement approve": ["pf_disbursements"],
  "disbursement pay": ["pf_disbursements", "pf_accounting_journal_links"],
  "disbursement void": ["pf_disbursements"],
  "notice issue": ["pf_notices"],
  "notice render": ["pf_notices"],
  "pii rotate": ["pf_pii_submissions"],
  "retention redact": ["pf_submissions"],
};

const allRouteNames = [
  "preview", "schema apply", "demo seed", ...readOnlyCommands, ...Object.keys(rollbackCommands),
];
export const PF_DRY_RUN_INVENTORY: Readonly<Record<string, PfDryRunInventoryEntry>> = Object.freeze(
  Object.fromEntries(allRouteNames.map((command) => {
    if (command === "preview") {
      return [command, Object.freeze({ command, dryRunMode: "preflight", declaredSideEffects: ["http.listen", "filesystem.read"] })];
    }
    if (command in planOnlySpecs) {
      return [command, Object.freeze({ command, dryRunMode: "plan_only", ...planOnlySpecs[command]! })];
    }
    if (readOnlyCommands.has(command)) {
      return [command, Object.freeze({ command, dryRunMode: "read_noop", declaredSideEffects: command === "report" ? ["db.read", "documents.render"] : command === "quote calc" || command === "quote calculate" ? [] : ["db.read"] })];
    }
    return [command, Object.freeze({
      command,
      dryRunMode: "rollback_tx",
      declaredSideEffects: ["db.write", "audit.write"],
      targetTables: rollbackCommands[command],
    })];
  })),
);
