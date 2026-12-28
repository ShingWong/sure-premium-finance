// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — portable transaction-scoped store driver for SQLite, Turso and PostgreSQL.

import { PfError } from "@shing.wong/sure-premium-finance-model";

export type PfEngineName = "sqlite" | "turso" | "postgres";

export interface PfStoreTransaction {
  readonly engineName: PfEngineName;
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
  execute(sql: string, params?: readonly unknown[]): Promise<{ readonly rowCount: number }>;
}

export interface PfStoreDriver extends PfStoreTransaction {
  withTransaction<T>(fn: (tx: PfStoreTransaction) => Promise<T> | T): Promise<T>;
  close(): Promise<void>;
}

const TRANSACTION_SCOPED = new WeakSet<object>();

export function markTransactionScope<T extends PfStoreTransaction>(tx: T): T {
  TRANSACTION_SCOPED.add(tx as object);
  return tx;
}

export function isTransactionScoped(tx: unknown): tx is PfStoreTransaction {
  return typeof tx === "object" && tx !== null && TRANSACTION_SCOPED.has(tx as object);
}

const HOST_RAW_TRANSACTIONS = new WeakMap<object, unknown>();

/** Return the underlying host transaction handle for a wrapped PF transaction. */
export function rawHostTransaction(tx: unknown): unknown {
  if (!tx || typeof tx !== "object") return tx;
  return HOST_RAW_TRANSACTIONS.get(tx as object) ?? tx;
}

/**
 * Zero-copy transaction-preserving adapter over a sure-accounting/sure-store
 * transaction handle. Translates `?` placeholders to `$1, $2, ...` on
 * PostgreSQL outside quoted SQL literals and normalizes execute result fields
 * (`affectedRows` / `changes` -> `rowCount`) while keeping the exact same open
 * transaction handle so guest domain and host GL writes commit/rollback
 * atomically on SQLite, Turso and PostgreSQL.
 */
export function wrapHostTransaction<T extends Record<string, unknown>>(
  rawTx: T,
): PfStoreTransaction {
  if (!rawTx || typeof rawTx !== "object" || typeof (rawTx as any).query !== "function" || typeof (rawTx as any).execute !== "function") {
    throw new PfError("E_PF_CLI_ARGS", "A transaction-scoped store handle is required", {
      field: "ctx.tx",
      reason: "transaction_scope_required",
    });
  }
  if (isTransactionScoped(rawTx)) return rawTx;
  const bindingName = typeof rawTx.bindingName === "string" ? rawTx.bindingName : "";
  const rawEngine = typeof rawTx.engineName === "string" ? rawTx.engineName : "";
  const engine: PfEngineName =
    bindingName === "pg" || rawEngine === "postgres"
      ? "postgres"
      : bindingName.includes("turso") || rawEngine === "turso"
        ? "turso"
        : "sqlite";
  const isPostgres = engine === "postgres";
  const query = async <R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<R[]> => {
    const translated = isPostgres ? rewritePostgresPlaceholders(sql) : sql;
    const rows = await (rawTx as any).query(translated, params);
    return (Array.isArray(rows) ? rows : []) as R[];
  };
  const execute = async (
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<{ readonly rowCount: number }> => {
    const translated = isPostgres ? rewritePostgresPlaceholders(sql) : sql;
    const result = await (rawTx as any).execute(translated, params);
    const rowCount =
      typeof result?.rowCount === "number"
        ? result.rowCount
        : typeof result?.affectedRows === "number"
          ? result.affectedRows
          : typeof result?.changes === "number"
            ? Number(result.changes)
            : 0;
    return { rowCount };
  };
  const wrapped = markTransactionScope({
    engineName: engine,
    query,
    execute,
  });
  HOST_RAW_TRANSACTIONS.set(wrapped as object, rawTx);
  return wrapped;
}

export function rewritePostgresPlaceholders(sql: string): string {
  let out = "";
  let index = 1;
  let inQuote = false;
  for (let cursor = 0; cursor < sql.length; cursor += 1) {
    const ch = sql[cursor] ?? "";
    if (ch === "'") {
      out += ch;
      if (inQuote && sql[cursor + 1] === "'") {
        out += "'";
        cursor += 1;
      } else {
        inQuote = !inQuote;
      }
      continue;
    }
    if (ch === "?" && !inQuote) {
      out += `$${index}`;
      index += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function makeQueue(): {
  run<T>(fn: () => Promise<T>): Promise<T>;
} {
  let tail: Promise<void> = Promise.resolve();
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      const next = tail.then(fn);
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}

function makeSingleConnectionDriver(options: {
  readonly engineName: "sqlite" | "turso";
  readonly queryRaw: (sql: string, params: readonly unknown[]) => Promise<Record<string, unknown>[]>;
  readonly executeRaw: (sql: string, params: readonly unknown[]) => Promise<{ rowCount: number }>;
  readonly begin: () => Promise<void>;
  readonly commit: () => Promise<void>;
  readonly rollback: () => Promise<void>;
  readonly closeRaw: () => Promise<void>;
}): PfStoreDriver {
  const queue = makeQueue();
  const rootQuery = async <T extends Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> => options.queryRaw(sql, params) as Promise<T[]>;
  const rootExecute = async (sql: string, params: readonly unknown[] = []) =>
    options.executeRaw(sql, params);
  const driver: PfStoreDriver = {
    engineName: options.engineName,
    query: rootQuery,
    execute: rootExecute,
    async withTransaction<T>(fn: (tx: PfStoreTransaction) => Promise<T> | T): Promise<T> {
      return queue.run(async () => {
        await options.begin();
        const tx = markTransactionScope({
          engineName: options.engineName,
          query: rootQuery,
          execute: rootExecute,
        });
        try {
          const result = await fn(tx);
          await options.commit();
          return result;
        } catch (error) {
          try {
            await options.rollback();
          } catch {
            // preserve original failure
          }
          throw error;
        }
      });
    },
    close: options.closeRaw,
  };
  return driver;
}

export async function createSqlitePfStoreDriver(path = ":memory:"): Promise<PfStoreDriver> {
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return makeSingleConnectionDriver({
    engineName: "sqlite",
    async queryRaw(sql, params) {
      const stmt = db.prepare(sql);
      return stmt.all(...(params as never[])) as Record<string, unknown>[];
    },
    async executeRaw(sql, params) {
      const stmt = db.prepare(sql);
      const result = stmt.run(...(params as never[]));
      return { rowCount: Number(result.changes ?? 0) };
    },
    async begin() {
      db.exec("BEGIN IMMEDIATE");
    },
    async commit() {
      db.exec("COMMIT");
    },
    async rollback() {
      db.exec("ROLLBACK");
    },
    async closeRaw() {
      db.close();
    },
  });
}

export async function createTursoPfStoreDriver(path = ":memory:"): Promise<PfStoreDriver> {
  const mod = (await import("@tursodatabase/database/compat")) as {
    Database: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        all(...params: unknown[]): Record<string, unknown>[];
        run(...params: unknown[]): { changes?: number | bigint };
      };
      close(): void;
    };
  };
  const db = new mod.Database(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return makeSingleConnectionDriver({
    engineName: "turso",
    async queryRaw(sql, params) {
      return db.prepare(sql).all(...params);
    },
    async executeRaw(sql, params) {
      const result = db.prepare(sql).run(...params);
      return { rowCount: Number(result.changes ?? 0) };
    },
    async begin() {
      db.exec("BEGIN IMMEDIATE");
    },
    async commit() {
      db.exec("COMMIT");
    },
    async rollback() {
      db.exec("ROLLBACK");
    },
    async closeRaw() {
      db.close();
    },
  });
}

export interface PostgresPfDriverOptions {
  readonly connectionString?: string;
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly user?: string;
  readonly password?: string;
  readonly schema?: string;
}

export async function createPostgresPfStoreDriver(
  options: PostgresPfDriverOptions = {},
): Promise<PfStoreDriver> {
  const mod = (await import("pg")) as {
    Pool: new (config: Record<string, unknown>) => {
      query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
      connect(): Promise<{
        query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
        release(): void;
      }>;
      end(): Promise<void>;
    };
    types?: { setTypeParser(oid: number, parser: (value: string) => unknown): void };
  };
  mod.types?.setTypeParser(20, (value) => Number(value));
  const envConnection = process.env.SURE_PF_TEST_PGURL ?? process.env.PGURL ?? process.env.DATABASE_URL;
  const baseConfig: Record<string, unknown> = options.connectionString || envConnection
    ? { connectionString: options.connectionString ?? envConnection }
    : {
        host: options.host ?? process.env.PGHOST ?? "localhost",
        port: options.port ?? Number(process.env.PGPORT ?? "5432"),
        database: options.database ?? process.env.PGDATABASE ?? "postgres",
        user: options.user ?? process.env.PGUSER ?? "postgres",
        ...(options.password ?? process.env.PGPASSWORD
          ? { password: options.password ?? process.env.PGPASSWORD }
          : {}),
      };
  if (options.schema) {
    const adminPool = new mod.Pool(baseConfig);
    await adminPool.query(`CREATE SCHEMA IF NOT EXISTS "${options.schema.replaceAll('"', '""')}"`);
    await adminPool.end();
  }
  const poolConfig = options.schema
    ? { ...baseConfig, options: `-c search_path=${options.schema}` }
    : baseConfig;
  const pool = new mod.Pool(poolConfig);
  const mapParams = (sql: string, params: readonly unknown[]) => ({
    sql: rewritePostgresPlaceholders(sql),
    params,
  });
  const rootQuery = async <T extends Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> => {
    const mapped = mapParams(sql, params);
    const result = await pool.query(mapped.sql, mapped.params);
    return result.rows as T[];
  };
  const rootExecute = async (sql: string, params: readonly unknown[] = []) => {
    const mapped = mapParams(sql, params);
    const result = await pool.query(mapped.sql, mapped.params);
    return { rowCount: Number(result.rowCount ?? 0) };
  };
  return {
    engineName: "postgres",
    query: rootQuery,
    execute: rootExecute,
    async withTransaction<T>(fn: (tx: PfStoreTransaction) => Promise<T> | T): Promise<T> {
      const client = await pool.connect();
      const txQuery = async <R extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ): Promise<R[]> => {
        const mapped = mapParams(sql, params);
        const result = await client.query(mapped.sql, mapped.params);
        return result.rows as R[];
      };
      const txExecute = async (sql: string, params: readonly unknown[] = []) => {
        const mapped = mapParams(sql, params);
        const result = await client.query(mapped.sql, mapped.params);
        return { rowCount: Number(result.rowCount ?? 0) };
      };
      await client.query("BEGIN");
      const tx = markTransactionScope({
        engineName: "postgres" as const,
        query: txQuery,
        execute: txExecute,
      });
      try {
        const result = await fn(tx);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // preserve original error
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

export function requireTransactionScoped(tx: PfStoreTransaction): void {
  if (!isTransactionScoped(tx)) {
    throw new PfError("E_PF_CLI_ARGS", "A transaction-scoped store handle is required", {
      field: "ctx.tx",
      reason: "transaction_scope_required",
    });
  }
}
