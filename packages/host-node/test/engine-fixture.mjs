// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — cross-engine host-node test harness (SQLite, Turso, PostgreSQL).

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPfSchema } from "@shing.wong/sure-premium-finance-model";
import {
  createPfExecutionContext,
  createPostgresPfStoreDriver,
  createSqlitePfStoreDriver,
  createTursoPfStoreDriver,
} from "../dist/index.js";

export const ENGINES = ["sqlite", "turso", "postgres"];
export const REQUIRE_ALL = process.env.SURE_PF_REQUIRE_ALL_ENGINES === "1";

function pgConnectionOptions() {
  const url = process.env.SURE_PF_TEST_PGURL ?? process.env.PGURL ?? process.env.DATABASE_URL;
  if (url) return { connectionString: url };
  return {
    host: process.env.PGHOST ?? "localhost",
    port: Number(process.env.PGPORT ?? "5432"),
    database: process.env.PGDATABASE ?? "postgres",
    user: process.env.PGUSER ?? "postgres",
    ...(process.env.PGPASSWORD ? { password: process.env.PGPASSWORD } : {}),
  };
}

async function openDriver(engine) {
  if (engine === "sqlite" || engine === "turso") {
    const dir = mkdtempSync(join(tmpdir(), `sure-pf-host-${engine}-`));
    const path = join(dir, "pf.db");
    const driver =
      engine === "sqlite"
        ? await createSqlitePfStoreDriver(path)
        : await createTursoPfStoreDriver(path);
    return {
      driver,
      cleanup: async () => {
        await driver.close().catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }
  const schema = `sure_pf_host_${process.pid}_${randomBytes(4).toString("hex")}`;
  const options = { ...pgConnectionOptions(), schema };
  const driver = await createPostgresPfStoreDriver(options);
  return {
    driver,
    schema,
    cleanup: async () => {
      await driver.close().catch(() => undefined);
      const pg = (await import("pg")).default;
      const admin = new pg.Pool(pgConnectionOptions());
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
}

export async function withEngine(engine, t, fn) {
  let opened;
  try {
    opened = await openDriver(engine);
    await applyPfSchema(opened.driver);
    return await fn(opened.driver, { engine, schema: opened.schema });
  } catch (error) {
    if (!REQUIRE_ALL && engine === "turso") {
      t.skip?.(`Turso unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
    throw error;
  } finally {
    if (opened) await opened.cleanup();
  }
}

export function makeCtx(tx, overrides = {}) {
  return createPfExecutionContext(tx, {
    companyId: overrides.companyId ?? "co_1",
    actorId: overrides.actorId ?? "admin_1",
    actorRoles: overrides.actorRoles ?? ["pf_admin"],
    ...(overrides.agencyScopes !== undefined ? { agencyScopes: overrides.agencyScopes } : {}),
    mfaVerifiedAt:
      overrides.mfaVerifiedAt === undefined ? "2026-01-01T00:00:00.000Z" : overrides.mfaVerifiedAt,
    ...(overrides.idempotencyKey !== undefined ? { idempotencyKey: overrides.idempotencyKey } : {}),
    operationId: overrides.operationId ?? "test-operation",
    now: overrides.now ?? new Date("2026-01-15T12:00:00.000Z"),
    ...(overrides.vault !== undefined ? { vault: overrides.vault } : {}),
  });
}

export async function inCtx(driver, overrides, fn) {
  return driver.withTransaction(async (tx) => fn(makeCtx(tx, overrides), tx));
}

export async function assertPfError(fn, code, reason) {
  let caught = null;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  if (!caught) throw new Error(`expected ${code} error`);
  if (caught.code !== code) {
    throw new Error(`expected code ${code}, got ${caught.code}: ${caught.message}`);
  }
  if (reason !== undefined && caught.details?.reason !== reason) {
    throw new Error(`expected reason ${reason}, got ${caught.details?.reason ?? "(none)"}: ${caught.message}`);
  }
  return caught;
}
