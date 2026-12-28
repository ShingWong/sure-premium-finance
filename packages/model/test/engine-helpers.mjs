// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — cross-engine test harness for SQLite, Turso and PostgreSQL.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PF_ENGINES = ["sqlite", "turso", "postgres"];
export const REQUIRE_ALL = process.env.SURE_PF_REQUIRE_ALL_ENGINES === "1";

const PG_URL = process.env.SURE_PF_TEST_PGURL ?? process.env.PGURL ?? process.env.DATABASE_URL;
const PG_CONFIGURED = Boolean(
  PG_URL || process.env.PGHOST || process.env.PGUSER || process.env.PGDATABASE,
);

function pgBaseConfig() {
  if (PG_URL) return { connectionString: PG_URL };
  if (process.env.PGHOST || process.env.PGUSER || process.env.PGDATABASE) {
    return {
      host: process.env.PGHOST ?? "localhost",
      port: Number(process.env.PGPORT ?? "5432"),
      database: process.env.PGDATABASE ?? "postgres",
      user: process.env.PGUSER ?? "postgres",
      ...(process.env.PGPASSWORD ? { password: process.env.PGPASSWORD } : {}),
    };
  }
  return null;
}

function wrapExecutor(engineName, rawQuery, rawExecute) {
  const query = async (sql, params = []) => {
    const result = await rawQuery(sql, params);
    return Array.isArray(result) ? result : result.rows ?? [];
  };
  const execute = async (sql, params = []) => {
    const result = await rawExecute(sql, params);
    const affectedRows = Number(
      result?.changes ?? result?.rowCount ?? result?.affectedRows ?? result?.rowsAffected ?? 0,
    );
    return { affectedRows };
  };
  return {
    engineName,
    query,
    execute,
    async withTransaction(fn) {
      await execute("BEGIN");
      const tx = { query, execute };
      try {
        const result = await fn(tx);
        await execute("COMMIT");
        return result;
      } catch (error) {
        try {
          await execute("ROLLBACK");
        } catch {
          // preserve original failure
        }
        throw error;
      }
    },
  };
}

async function openSqlite(path) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  const rawQuery = async (sql, params = []) => {
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    return stmt.all(...params);
  };
  const rawExecute = async (sql, params = []) => {
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    return stmt.run(...params);
  };
  return { driver: wrapExecutor("sqlite", rawQuery, rawExecute), close: async () => db.close() };
}

async function openTurso(path) {
  let mod;
  try {
    mod = await import("@tursodatabase/database/compat");
  } catch (error) {
    const wrapped = new Error("Turso driver is not installed");
    wrapped.code = "E_STORE_UNSUPPORTED";
    wrapped.cause = error;
    throw wrapped;
  }
  const db = new mod.Database(path);
  db.defaultSafeIntegers(true);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  const rawQuery = async (sql, params = []) => db.prepare(sql).all(...params);
  const rawExecute = async (sql, params = []) => db.prepare(sql).run(...params);
  return { driver: wrapExecutor("turso", rawQuery, rawExecute), close: async () => db.close() };
}

async function openPostgres() {
  if (!PG_CONFIGURED) return null;
  const mod = await import("pg");
  const PoolCtor = mod.Pool ?? mod.default?.Pool;
  if (!PoolCtor) throw new Error("pg module did not expose Pool");
  const base = pgBaseConfig();
  const schema = `sure_pf_${process.pid}_${randomBytes(4).toString("hex")}`;
  const admin = new PoolCtor(base);
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new PoolCtor({ ...base, options: `-c search_path=${schema}` });
  const rawQuery = async (sql, params = []) => {
    const result = params.length > 0 ? await pool.query(sql, [...params]) : await pool.query(sql);
    return result.rows;
  };
  const rawExecute = async (sql, params = []) => {
    return params.length > 0 ? await pool.query(sql, [...params]) : await pool.query(sql);
  };
  return {
    driver: wrapExecutor("postgres", rawQuery, rawExecute),
    close: async () => {
      await pool.end().catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
}

export async function withEngine(engine, t, fn) {
  const tmp = engine === "postgres" ? null : mkdtempSync(join(tmpdir(), `sure-pf-${engine}-`));
  let opened;
  try {
    if (engine === "sqlite") opened = await openSqlite(join(tmp, "pf.db"));
    else if (engine === "turso") opened = await openTurso(join(tmp, "pf.db"));
    else {
      try {
        opened = await openPostgres();
      } catch (error) {
        if (!REQUIRE_ALL) throw error;
        throw error;
      }
      if (!opened) {
        if (REQUIRE_ALL) throw new Error("PostgreSQL environment is not configured (SURE_PF_REQUIRE_ALL_ENGINES=1)");
        t.skip("PostgreSQL connection environment not set");
        return undefined;
      }
    }
    return await fn(opened.driver, { engine });
  } catch (error) {
    if (error && error.code === "E_STORE_UNSUPPORTED" && !REQUIRE_ALL) {
      t.skip(error.message);
      return undefined;
    }
    throw error;
  } finally {
    if (opened) await opened.close().catch(() => undefined);
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}
