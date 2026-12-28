// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — cross-engine pf_* schema, DDL parity and constraint tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PF_SUPPORTED_ENGINES,
  PF_TABLE_NAMES,
  PF_TABLES,
  applyPfSchema,
  renderPfSchema,
} from "../dist/index.js";
import { withEngine } from "./engine-helpers.mjs";

const EXPECTED_TABLES = [
  "pf_accounting_journal_links",
  "pf_ach_authorizations",
  "pf_agencies",
  "pf_borrowers",
  "pf_carriers",
  "pf_carrier_disbursements",
  "pf_contact_inquiries",
  "pf_contract_accounting_state",
  "pf_contract_outbox_counters",
  "pf_contracts",
  "pf_installments",
  "pf_jurisdiction_configs",
  "pf_notices",
  "pf_payment_notices",
  "pf_policies",
  "pf_quotes",
  "pf_servicing_events",
  "pf_submission_audit_log",
];

test("pf_* schema: 18 tables, exact rational columns, checks and zero float types", () => {
  assert.equal(PF_TABLES.length, 18);
  assert.deepEqual([...PF_TABLE_NAMES].sort(), [...EXPECTED_TABLES].sort());
  const allowedTypes = new Set(["text", "bigint", "integer", "boolean", "json", "timestamp"]);
  for (const table of PF_TABLES) {
    assert.ok(table.name.startsWith("pf_"), `${table.name} must use pf_ prefix`);
    assert.ok(
      table.columns.some((column) => column.name === "company_id"),
      `${table.name} requires company_id`,
    );
    for (const column of table.columns) {
      assert.ok(allowedTypes.has(column.type), `${table.name}.${column.name} has invalid type ${column.type}`);
      assert.ok(!/real|float|double/i.test(column.type), `${table.name}.${column.name} must not be floating point`);
    }
    for (const column of table.columns.filter((entry) => entry.name.endsWith("_denom"))) {
      assert.equal(column.type, "bigint", `${table.name}.${column.name} must be bigint`);
      assert.match(String(column.check ?? ""), /_denom\s*>\s*0/, `${table.name}.${column.name} needs > 0 check`);
      assert.ok(
        table.columns.some((entry) => entry.name === column.name.replace(/_denom$/, "_num")),
        `${table.name}.${column.name} needs matching _num column`,
      );
    }
  }
  assert.deepEqual([...PF_SUPPORTED_ENGINES].sort(), ["postgres", "sqlite", "turso"]);
  for (const engine of PF_SUPPORTED_ENGINES) {
    const rendered = renderPfSchema(engine);
    assert.equal(rendered.tables.length, 18);
    assert.deepEqual([...rendered.tables].sort(), [...EXPECTED_TABLES].sort());
    const sql = rendered.statements.join("\n");
    assert.ok(!/\b(?:REAL|FLOAT|DOUBLE)\b/i.test(sql), `${engine} DDL must contain no float/real types`);
    assert.match(sql, /CHECK \(amount_denom > 0\)/);
    assert.match(sql, /CHECK \("status" IN \('active', 'suspended', 'inactive'\)\)/);
    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS "pf_agencies_company_id_agency_code_uniq"/);
    assert.match(sql, /WHERE idempotency_key IS NOT NULL/);
  }
});

test("pf_* schema: SQLite, Turso and PostgreSQL apply idempotently with constraint enforcement", async (t) => {
  for (const engine of PF_SUPPORTED_ENGINES) {
    await withEngine(engine, t, async (driver) => {
      if (!driver) return;
      const first = await applyPfSchema(driver);
      assert.equal(first.engine, engine);
      assert.equal(first.tables.length, 18);
      const second = await applyPfSchema(driver);
      assert.deepEqual(second.tables, first.tables);

      const tableQuery =
        driver.engineName === "postgres"
          ? `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name LIKE 'pf_%' ORDER BY table_name`
          : `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pf_%' ORDER BY name`;
      const rows = await driver.query(tableQuery);
      assert.deepEqual(
        rows.map((row) => String(row.name)),
        [...EXPECTED_TABLES].sort(),
      );

      const typeQuery =
        driver.engineName === "postgres"
          ? `SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name LIKE 'pf_%'`
          : `SELECT type AS data_type FROM pragma_table_info('pf_quotes')`;
      const typeRows = await driver.query(typeQuery);
      for (const row of typeRows) {
        assert.ok(
          !/^(real|double precision|float|numeric)$/i.test(String(row.data_type)),
          `${engine}: floating/decimal type leaked into pf_* schema: ${String(row.data_type)}`,
        );
      }

      await driver.execute(
        `INSERT INTO pf_agencies (id, company_id, agency_code, name, state_code, status, version, created_at, updated_at) VALUES ('ag-1', 'co-1', 'A1', 'Agency One', 'LA', 'active', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      );
      await assert.rejects(
        () =>
          driver.execute(
            `INSERT INTO pf_agencies (id, company_id, agency_code, name, state_code, status, version, created_at, updated_at) VALUES ('ag-2', 'co-1', 'A1', 'Duplicate Agency', 'LA', 'active', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          ),
        `${engine}: duplicate agency code must fail unique constraint`,
      );
      await assert.rejects(
        () =>
          driver.execute(
            `INSERT INTO pf_agencies (id, company_id, agency_code, name, state_code, status, version, created_at, updated_at) VALUES ('ag-3', 'co-1', 'A2', 'Bad Status', 'LA', 'bogus', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          ),
        `${engine}: invalid status must fail enum check`,
      );

      const noticeSql = (id, idem, denom) =>
        `INSERT INTO pf_payment_notices (id, company_id, account_lookup_token_hash, data_classification, amount_num, amount_denom, retention_expires_at, status, idempotency_key, created_at, updated_at) VALUES ('${id}', 'co-1', 'lookup-1', 'ach_payment_notice', 1, ${denom}, '2027-01-01T00:00:00.000Z', 'received', '${idem}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
      await assert.rejects(
        () => driver.execute(noticeSql("pn-0", "idem-0", 0)),
        `${engine}: non-positive denominator must fail check`,
      );
      await driver.execute(noticeSql("pn-1", "idem-1", 1));
      await assert.rejects(
        () => driver.execute(noticeSql("pn-2", "idem-1", 1)),
        `${engine}: duplicate idempotency key must fail unique constraint`,
      );
    });
  }
});
