// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — portable DDL renderer for the 15 pf_* domain tables.
// Dialect facts are read from the @shing.wong/sure-store contracts; renders
// SQLite, Turso and PostgreSQL from one canonical PF_TABLES definition.

import { existsSync } from "node:fs";
import { getEngine, loadContracts } from "@shing.wong/sure-store";
import type { EngineContract } from "@shing.wong/sure-store";
import {
  PF_SCHEMA_VERSION,
  PF_TABLE_NAMES,
  PF_TABLES,
  type PfCanonicalType,
  type PfColumnSpec,
  type PfIndexSpec,
  type PfTableSpec,
} from "./tables.js";

export const PF_SUPPORTED_ENGINES = ["sqlite", "turso", "postgres"] as const;
export type PfEngine = (typeof PF_SUPPORTED_ENGINES)[number];

export interface RenderedPfDdl {
  readonly engine: PfEngine;
  readonly schemaVersion: number;
  readonly tables: readonly string[];
  readonly statements: readonly string[];
}

export interface PfSchemaExecutor {
  execute(sql: string, params?: readonly unknown[]): Promise<unknown>;
}

export interface PfSchemaDriver extends PfSchemaExecutor {
  readonly engineName?: string;
  readonly engine?: string;
  withTransaction<T>(fn: (tx: PfSchemaExecutor) => Promise<T> | T): Promise<T>;
}

let contractsCache: ReturnType<typeof loadContracts> | undefined;

function contracts(): ReturnType<typeof loadContracts> {
  if (!contractsCache) {
    const envPath =
      typeof process !== "undefined" && process.env ? process.env.SURE_STORE_CONTRACTS : undefined;
    contractsCache = envPath && existsSync(envPath) ? loadContracts(envPath) : loadContracts();
  }
  return contractsCache;
}

export function normalizePfEngine(value: string | undefined): PfEngine {
  const engine = String(value ?? "sqlite").toLowerCase();
  if ((PF_SUPPORTED_ENGINES as readonly string[]).includes(engine)) return engine as PfEngine;
  throw new Error(`unsupported premium-finance database engine "${String(value)}"`);
}

function engineContract(engine: PfEngine): EngineContract {
  return getEngine(contracts(), engine);
}

export function quotePfIdentifier(engine: PfEngine, name: string): string {
  const quote = engineContract(engine).identifierQuote ?? '"';
  return quote + name.split(quote).join(quote + quote) + quote;
}

export function renderPfColumnType(engine: PfEngine, type: PfCanonicalType): string {
  const contract = engineContract(engine);
  const map = contract.types?.map ?? {};
  switch (type) {
    case "text":
      return "TEXT";
    case "bigint":
      return "BIGINT";
    case "integer":
      return "INTEGER";
    case "boolean":
      return map.boolean ?? "BOOLEAN";
    case "json":
      return map.jsonb ?? "TEXT";
    case "timestamp":
      return "TEXT";
  }
}

function renderDefault(engine: PfEngine, column: PfColumnSpec): string | null {
  if (column.default === undefined) return null;
  if (column.type === "boolean") {
    const mapped = renderPfColumnType(engine, "boolean");
    if (typeof column.default === "boolean") {
      if (mapped === "BOOLEAN") return column.default ? "TRUE" : "FALSE";
      return column.default ? "1" : "0";
    }
  }
  if (typeof column.default === "number" || typeof column.default === "bigint") {
    return String(column.default);
  }
  if (typeof column.default === "boolean") return column.default ? "TRUE" : "FALSE";
  return `'${String(column.default).replaceAll("'", "''")}'`;
}

export function renderPfColumn(engine: PfEngine, column: PfColumnSpec): string {
  const parts = [quotePfIdentifier(engine, column.name), renderPfColumnType(engine, column.type)];
  if (!column.nullable) parts.push("NOT NULL");
  const dflt = renderDefault(engine, column);
  if (dflt !== null) parts.push(`DEFAULT ${dflt}`);
  if (column.check) parts.push(`CHECK (${column.check})`);
  if (column.unique && !column.primaryKey) parts.push("UNIQUE");
  if (column.references) {
    parts.push(
      `REFERENCES ${quotePfIdentifier(engine, column.references.table)} (${quotePfIdentifier(
        engine,
        column.references.column,
      )})`,
    );
    if (column.references.onDelete) parts.push(`ON DELETE ${column.references.onDelete}`);
  }
  return parts.join(" ");
}

function indexName(table: PfTableSpec, index: PfIndexSpec): string {
  if (index.name) return index.name;
  const suffix = index.unique ? "uniq" : "idx";
  return `${table.name}_${index.columns.join("_")}_${suffix}`;
}

export function renderPfIndex(engine: PfEngine, table: PfTableSpec, index: PfIndexSpec): string {
  const columns = index.columns.map((name) => quotePfIdentifier(engine, name)).join(", ");
  const unique = index.unique ? "UNIQUE " : "";
  const where = index.where ? ` WHERE ${index.where}` : "";
  return `CREATE ${unique}INDEX IF NOT EXISTS ${quotePfIdentifier(engine, indexName(table, index))} ON ${quotePfIdentifier(
    engine,
    table.name,
  )} (${columns})${where}`;
}

export function renderPfCreateTable(engine: PfEngine, table: PfTableSpec): string {
  const parts = table.columns.map((column) => renderPfColumn(engine, column));
  const pkColumns = table.columns.filter((column) => column.primaryKey === true).map((column) => column.name);
  if (pkColumns.length > 0) {
    parts.push(`PRIMARY KEY (${pkColumns.map((name) => quotePfIdentifier(engine, name)).join(", ")})`);
  }
  for (const column of table.columns) {
    if (column.enumValues && column.enumValues.length > 0) {
      const values = column.enumValues.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
      parts.push(`CHECK (${quotePfIdentifier(engine, column.name)} IN (${values}))`);
    }
  }
  return `CREATE TABLE IF NOT EXISTS ${quotePfIdentifier(engine, table.name)} (\n  ${parts.join(",\n  ")}\n)`;
}

export function renderPfSchema(engineInput: string, options: { readonly includeIndexes?: boolean } = {}): RenderedPfDdl {
  const engine = normalizePfEngine(engineInput);
  const statements: string[] = [];
  for (const table of PF_TABLES) {
    statements.push(renderPfCreateTable(engine, table));
    if (options.includeIndexes !== false) {
      for (const index of table.indexes ?? []) {
        statements.push(renderPfIndex(engine, table, index));
      }
    }
  }
  return {
    engine,
    schemaVersion: PF_SCHEMA_VERSION,
    tables: PF_TABLE_NAMES,
    statements,
  };
}

export function renderPfDdl(engineInput: string, options: { readonly includeIndexes?: boolean } = {}): readonly string[] {
  return renderPfSchema(engineInput, options).statements;
}

export async function applyPfSchema(driver: PfSchemaDriver): Promise<RenderedPfDdl> {
  const engine = normalizePfEngine(driver.engineName ?? driver.engine);
  const rendered = renderPfSchema(engine);
  await driver.withTransaction(async (tx) => {
    for (const statement of rendered.statements) {
      await tx.execute(statement);
    }
  });
  return rendered;
}
