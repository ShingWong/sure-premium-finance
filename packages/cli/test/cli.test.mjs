// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — CLI dual-mode (agent JSON envelope + human) end-to-end tests and benchmark.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpus } from "node:os";
import { performance } from "node:perf_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyPfSchema } from "@shing.wong/sure-premium-finance-model";
import { createSqlitePfStoreDriver } from "@shing.wong/sure-premium-finance-host-node";
import { seedFundedContract, seedOrganization, uniqueSuffix } from "../../host-node/test/seed.mjs";

const CLI_PATH = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const QUOTE_INPUT = JSON.stringify({
  jurisdictionCode: "US-LA",
  effectiveYear: 2026,
  effectiveDate: "2026-01-01",
  borrowerType: "commercial",
  grossPremium: "1000",
  downPayment: "0",
  installmentCount: 6,
  requestedAnnualRate: "0.12",
  executionMode: "production",
});

function runCli(args) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    timeout: 30000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

test("CLI --license prints dual license, complete MIT SDK notice and source URL", () => {
  const human = runCli(["--license"]);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /AGPL-3\.0-or-later OR LicenseRef-Commercial/);
  assert.match(human.stdout, /MIT SDK notice/);
  for (const sdk of [
    "@shing.wong/sure-document",
    "@shing.wong/sure-factor",
    "@shing.wong/sure-state",
    "@shing.wong/sure-store",
    "@shing.wong/sure-ui",
    "@shing.wong/sure-wasm-helper",
    "@shing.wong/sure-worm",
  ]) {
    assert.ok(human.stdout.includes(sdk), `missing MIT SDK ${sdk}`);
  }
  assert.match(human.stdout, /Corresponding Source: https:\/\/github\.com\/ShingWong\/sure-premium-finance/);
  const agent = runCli(["--agent", "--license"]);
  assert.equal(agent.status, 0);
  const parsed = JSON.parse(agent.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.license, "AGPL-3.0-or-later OR LicenseRef-Commercial");
});

test("CLI --version and --agent --version report package version", () => {
  const human = runCli(["--version"]);
  assert.equal(human.status, 0);
  assert.equal(human.stdout.trim(), "0.1.0-alpha.1");
  const agent = runCli(["--agent", "--version"]);
  assert.equal(agent.status, 0);
  assert.deepEqual(JSON.parse(agent.stdout), {
    ok: true,
    data: { version: "0.1.0-alpha.1", name: "sure-premium-finance" },
  });
});

test("CLI preview requires --db and returns E_PF_CLI_ARGS exit 2", () => {
  const result = runCli(["--agent", "preview"]);
  assert.equal(result.status, 2);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, "E_PF_CLI_ARGS");
});

test("CLI quote calculate is an alias for quote calc", () => {
  const calc = runCli(["--agent", "quote", "calc", "--input", QUOTE_INPUT]);
  const alias = runCli(["--agent", "quote", "calculate", "--input", QUOTE_INPUT]);
  assert.equal(calc.status, 0);
  assert.equal(alias.status, 0);
  const calcParsed = JSON.parse(calc.stdout);
  const aliasParsed = JSON.parse(alias.stdout);
  assert.deepEqual(aliasParsed.data, calcParsed.data);
  const invalid = runCli(["--agent", "quote", "calculate", "--input", "{"]);
  assert.equal(invalid.status, 2);
  assert.equal(JSON.parse(invalid.stdout).error.code, "E_PF_CLI_ARGS");
});

test("CLI --agent JSON envelope, human output and exact PfError exit codes", () => {
  const schemaAgent = runCli(["--agent", "--db", ":memory:", "schema", "apply"]);
  assert.equal(schemaAgent.status, 0);
  const schemaParsed = JSON.parse(schemaAgent.stdout);
  assert.equal(schemaParsed.ok, true);
  assert.equal(schemaParsed.data.schemaVersion, 1);
  assert.equal(schemaParsed.data.tables.length, 18);

  const quoteAgent = runCli(["--agent", "quote", "calc", "--input", QUOTE_INPUT]);
  assert.equal(quoteAgent.status, 0);
  const quoteParsed = JSON.parse(quoteAgent.stdout);
  assert.equal(quoteParsed.ok, true);
  assert.equal(quoteParsed.data.jurisdictionCode, "US-LA");
  assert.equal(quoteParsed.data.installmentSchedule.length, 6);
  assert.equal(quoteParsed.data.aprCertification.certified, true);

  const quoteHuman = runCli(["quote", "calc", "--input", QUOTE_INPUT]);
  assert.equal(quoteHuman.status, 0);
  assert.ok(quoteHuman.stdout.includes("US-LA"));
  assert.ok(outsideEnvelope(quoteHuman.stdout));

  const bad = runCli(["--agent", "quote", "calc", "--input", "{"]);
  assert.equal(bad.status, 2);
  const badParsed = JSON.parse(bad.stdout);
  assert.equal(badParsed.ok, false);
  assert.equal(badParsed.error.code, "E_PF_CLI_ARGS");
  assert.ok(typeof badParsed.error.message === "string");

  const badHuman = runCli(["quote", "calc", "--input", "{"]);
  assert.equal(badHuman.status, 2);
  assert.match(badHuman.stderr, /E_PF_CLI_ARGS/);
});

function outsideEnvelope(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed.ok === undefined;
  } catch {
    return true;
  }
}

test("CLI end-to-end on SQLite: contract get, notice issue/render, report, pii rotate, retention redact", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-pf-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "pf.db");
  const driver = await createSqlitePfStoreDriver(dbPath);
  let contractId;
  let noticeId;
  try {
    await applyPfSchema(driver);
    const org = await seedOrganization(driver, { suffix: uniqueSuffix("CLI") });
    const seeded = await seedFundedContract(driver, { org, suffix: uniqueSuffix("CLIC") });
    contractId = seeded.contract.id;
  } finally {
    await driver.close();
  }
  const common = ["--db", dbPath, "--company", "co_1", "--actor", "cli_actor", "--role", "pf_admin"];

  const getResult = runCli(["--agent", ...common, "contract", "get", contractId]);
  assert.equal(getResult.status, 0, getResult.stderr);
  const contractParsed = JSON.parse(getResult.stdout);
  assert.equal(contractParsed.ok, true);
  assert.equal(contractParsed.data.id, contractId);
  assert.equal(contractParsed.data.status, "active");

  const issueResult = runCli([
    "--agent",
    ...common,
    "notice",
    "issue",
    contractId,
    "--notice-type",
    "agreement",
  ]);
  assert.equal(issueResult.status, 0, issueResult.stderr);
  const noticeParsed = JSON.parse(issueResult.stdout);
  assert.equal(noticeParsed.ok, true);
  noticeId = noticeParsed.data.id;
  assert.equal(noticeParsed.data.noticeType, "agreement");

  const renderResult = runCli(["--agent", ...common, "notice", "render", noticeId]);
  assert.equal(renderResult.status, 0, renderResult.stderr);
  const renderParsed = JSON.parse(renderResult.stdout);
  assert.equal(renderParsed.ok, true);
  assert.equal(renderParsed.data.sha256, noticeParsed.data.renderedSha256);
  assert.ok(renderParsed.data.html.includes("sure-document"));

  const reportResult = runCli([
    "--agent",
    ...common,
    "report",
    "portfolio",
    "--format",
    "json",
  ]);
  assert.equal(reportResult.status, 0, reportResult.stderr);
  const reportParsed = JSON.parse(reportResult.stdout);
  assert.equal(reportParsed.ok, true);
  const reportJson = JSON.parse(reportParsed.data.content);
  assert.equal(reportJson.reportType, "premium-finance:portfolio");
  assert.equal(reportJson.byAgency.length, 1);

  const rotateResult = runCli([
    "--agent",
    ...common,
    "--mfa",
    "pii",
    "rotate",
    "--target-key-id",
    "k2",
  ]);
  assert.equal(rotateResult.status, 0, rotateResult.stderr);
  const rotateParsed = JSON.parse(rotateResult.stdout);
  assert.equal(rotateParsed.ok, true);
  assert.equal(rotateParsed.data.targetKeyId, "k2");

  const redactResult = runCli([
    "--agent",
    ...common,
    "--mfa",
    "retention",
    "redact",
    "--as-of",
    "2030-01-01T00:00:00.000Z",
  ]);
  assert.equal(redactResult.status, 0, redactResult.stderr);
  const redactParsed = JSON.parse(redactResult.stdout);
  assert.equal(redactParsed.ok, true);
  assert.ok(typeof redactParsed.data.paymentNoticesRedacted === "number");
});

test("CLI --agent SQLite latency benchmark (report-only)", () => {
  const samples = 12;
  const durations = [];
  for (let index = 0; index < samples; index += 1) {
    const start = performance.now();
    const result = runCli(["--agent", "--db", ":memory:", "quote", "calc", "--input", QUOTE_INPUT]);
    const elapsed = performance.now() - start;
    assert.equal(result.status, 0, result.stderr);
    durations.push(elapsed);
  }
  durations.sort((a, b) => a - b);
  const median = durations[Math.floor(durations.length / 2)];
  const max = durations[durations.length - 1];
  const cpu = cpus()[0]?.model ?? "unknown";
  console.log(
    `CLI_AGENT_BENCHMARK node=${process.version} cpu="${cpu}" samples=${samples} medianMs=${median.toFixed(3)} maxMs=${max.toFixed(3)}`,
  );
  assert.ok(median >= 0);
});
