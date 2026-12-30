#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — dual-mode premium finance CLI (--agent JSON envelope + human).

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isSea } from "node:sea";
import { PF_PACKAGE_VERSION } from "@shing.wong/sure-premium-finance-model";
import {
  calculateQuote,
  parseDecimalToRational,
  rational,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import {
  PF_DRY_RUN_HUMAN_PREFIX,
  PF_DRY_RUN_INVENTORY,
  createPfDryRunDriver,
  planOnlyEnvelope,
  preflightEnvelope,
  readNoopEnvelope,
  rollbackTxEnvelope,
  type PfDryRunCollector,
  type PfDryRunSideEffect,
} from "./dry-run.js";

class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = code === "E_PF_CLI_ARGS" ? 2 : 1;
    if (details !== undefined) this.details = details;
  }
}

function normalizeCliError(error: unknown, fallbackCode: string, fallbackMessage: string) {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; message?: unknown; exitCode?: unknown; details?: unknown };
    if (typeof record.code === "string" && typeof record.exitCode === "number") {
      return {
        code: record.code,
        message: typeof record.message === "string" ? record.message : fallbackMessage,
        details: record.details,
        exitCode: record.exitCode,
      };
    }
  }
  return {
    code: fallbackCode,
    message: error instanceof Error ? error.message : fallbackMessage,
    details: undefined,
    exitCode: fallbackCode === "E_PF_CLI_ARGS" ? 2 : 1,
  };
}

export const CLI_LICENSE_TEXT = [
  "License: AGPL-3.0-or-later OR LicenseRef-Commercial",
  "MIT SDK notice: uses MIT-licensed @shing.wong/sure-document, @shing.wong/sure-factor, @shing.wong/sure-state, @shing.wong/sure-store, @shing.wong/sure-ui, @shing.wong/sure-wasm-helper, and @shing.wong/sure-worm SDK components.",
  "Corresponding Source: https://github.com/ShingWong/sure-premium-finance",
].join("\n");

interface ParsedArgs {
  readonly flags: Map<string, string | boolean>;
  readonly positional: string[];
}

const VALUE_FLAGS = new Set([
  "db",
  "host",
  "port",
  "ui-dir",
  "company",
  "book",
  "actor",
  "role",
  "agency-scope",
  "idempotency-key",
  "input",
  "input-file",
  "format",
  "target-key-id",
  "targetKeyId",
  "as-of",
  "asOfIso",
  "payoff-date",
  "payoffDate",
  "effective-date",
  "effectiveDate",
  "cancellation-date",
  "cancellationDate",
  "cancellation-fee",
  "cancellationFee",
  "expected-version",
  "expectedVersion",
  "installment-no",
  "installmentNo",
  "notice-type",
  "noticeType",
  "contract-id",
  "contractId",
  "quote-id",
  "quoteId",
  "disbursement-id",
  "disbursementId",
  "reference",
  "reason",
  "amount",
  "method",
  "payment-method",
  "disbursement-method",
  "scheduled-date",
  "paid-at",
  "funded-at",
  "engine",
  "schema",
  "pg-url",
]);

const BOOLEAN_FLAGS = new Set(["agent", "mfa", "license", "help", "force", "init-demo", "version", "dry-run"]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg.startsWith("--")) {
      const raw = arg.slice(2);
      const eq = raw.indexOf("=");
      if (eq >= 0) {
        const key = raw.slice(0, eq);
        const value = raw.slice(eq + 1);
        flags.set(key, BOOLEAN_FLAGS.has(key) ? value !== "false" : value);
        continue;
      }
      if (BOOLEAN_FLAGS.has(raw) || !VALUE_FLAGS.has(raw)) {
        if (BOOLEAN_FLAGS.has(raw)) {
          flags.set(raw, true);
        } else if (index + 1 < argv.length && !argv[index + 1]!.startsWith("--")) {
          flags.set(raw, argv[++index]!);
        } else {
          flags.set(raw, true);
        }
      } else {
        const value = argv[++index];
        if (value === undefined) throw new CliError("E_PF_CLI_ARGS", `Missing value for --${raw}`, { flag: raw });
        flags.set(raw, value);
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function flagString(args: ParsedArgs, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = args.flags.get(name);
    if (typeof value === "string") return value;
  }
  return undefined;
}

function flagBool(args: ParsedArgs, name: string): boolean {
  const value = args.flags.get(name);
  return value === true || value === "true" || value === "1";
}

function isSeaRuntime(): boolean {
  try {
    return isSea();
  } catch {
    return false;
  }
}

function moduleRepoRoot(): string | null {
  if (isSeaRuntime()) return null;
  try {
    const metaUrl = import.meta.url;
    if (!metaUrl || !metaUrl.startsWith("file:")) return null;
    return resolve(fileURLToPath(new URL("../../..", metaUrl)));
  } catch {
    return null;
  }
}

function enclosingGitRoot(filePath: string): string | null {
  let dir = dirname(resolve(filePath));
  for (;;) {
    if (existsSync(resolve(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const RATIONAL_KEYS = new Set([
  "grossPremium",
  "downPayment",
  "requestedAnnualRate",
  "originationFee",
  "taxableObligation",
  "amount",
  "cancellationFee",
  "refundDeMinimis",
  "surplusRefundDeMinimis",
  "maxAnnualRate",
  "originationFeeCap",
  "delinquencyPercentRate",
  "delinquencyMinFlat",
  "delinquencyPersonalMaxFlat",
  "delinquencyCommercialMaxFlat",
  "cancellationFeeCap",
  "nsfFeeCap",
  "commercialMaxAnnualRate",
]);

function toRationalValue(value: unknown): Rational {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.num !== undefined && record.denom !== undefined) {
      return rational(BigInt(String(record.num)), BigInt(String(record.denom)));
    }
  }
  if (typeof value === "string") return parseDecimalToRational(value.trim());
  if (typeof value === "number" && Number.isFinite(value)) return parseDecimalToRational(String(value));
  throw new CliError("E_PF_CLI_ARGS", "Expected decimal or rational value", { reason: "invalid_rational_input" });
}

function normalizeInput(value: unknown, key?: string): unknown {
  if (key && RATIONAL_KEYS.has(key)) {
    if (value === null || value === undefined) return value;
    return toRationalValue(value);
  }
  if (Array.isArray(value)) return value.map((entry) => normalizeInput(entry));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
      out[entryKey] = normalizeInput(entryValue, entryKey);
    }
    return out;
  }
  return value;
}

function flagKeyToCamel(key: string): string {
  return key.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function parseFlagValue(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function collectInput(args: ParsedArgs, skipFlags: readonly string[] = []): Record<string, any> {
  const base: Record<string, any> = {};
  const inline = flagString(args, "input");
  const inputFile = flagString(args, "input-file");
  try {
    if (inputFile) {
      const parsed = JSON.parse(readFileSync(inputFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) Object.assign(base, parsed);
    } else if (inline) {
      const parsed = inline.startsWith("@")
        ? JSON.parse(readFileSync(inline.slice(1), "utf8"))
        : JSON.parse(inline);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) Object.assign(base, parsed);
    }
  } catch (error) {
    throw new CliError("E_PF_CLI_ARGS", "Invalid JSON input", {
      reason: "invalid_json",
      detail: error instanceof Error ? error.message.slice(0, 120) : "parse error",
    });
  }
  const skip = new Set([
    "db",
    "company",
    "actor",
    "role",
    "agency-scope",
    "mfa",
    "idempotency-key",
    "agent",
    "license",
    "help",
    "input",
    "input-file",
    "dry-run",
    "dryRun",
    ...skipFlags,
  ]);
  for (const [key, value] of args.flags.entries()) {
    if (skip.has(key) || typeof value === "boolean") continue;
    const camel = flagKeyToCamel(key);
    if (base[camel] === undefined) base[camel] = parseFlagValue(value);
  }
  return normalizeInput(base) as Record<string, any>;
}

function pfInventoryEntry(args: ParsedArgs): { key: string; entry: (typeof PF_DRY_RUN_INVENTORY)[string] } | null {
  const [command, subcommand] = args.positional;
  if (!command) return null;
  let key = command;
  if (command === "quote" && (subcommand === "calculate" || subcommand === "calc")) key = "quote calc";
  else if (command === "schema" && subcommand === "apply") key = "schema apply";
  else if (command === "demo" && subcommand === "seed") key = "demo seed";
  else if (command === "report") key = "report";
  else if (subcommand) key = `${command} ${subcommand}`;
  const entry = PF_DRY_RUN_INVENTORY[key];
  return entry ? { key, entry } : null;
}

async function openDriver(
  args: ParsedArgs,
  host: any,
  options: { dryRun?: boolean; collector?: PfDryRunCollector } = {},
): Promise<any> {
  const engine = flagString(args, "engine") ?? "sqlite";
  const dryRun = options.dryRun ?? flagBool(args, "dry-run");
  let base: any;
  if (engine === "sqlite") {
    const dbPath = flagString(args, "db") ?? ":memory:";
    if (dryRun && !dbPath.startsWith(":") && !existsSync(resolve(dbPath))) {
      throw new CliError("E_PF_NOT_FOUND", `database file does not exist (dry-run will not create one): ${dbPath}`, { field: "db" });
    }
    base = await host.createSqlitePfStoreDriver(dbPath);
  } else if (engine === "turso") {
    const dbPath = flagString(args, "db") ?? ":memory:";
    if (dryRun && !dbPath.startsWith(":") && !existsSync(resolve(dbPath))) {
      throw new CliError("E_PF_NOT_FOUND", `database file does not exist (dry-run will not create one): ${dbPath}`, { field: "db" });
    }
    base = await host.createTursoPfStoreDriver(dbPath);
  } else if (engine === "postgres") {
    const pgOptions: Record<string, string> = {};
    const pgUrl = flagString(args, "pg-url");
    const schema = flagString(args, "schema");
    if (pgUrl) pgOptions.connectionString = pgUrl;
    if (schema) pgOptions.schema = schema;
    base = await host.createPostgresPfStoreDriver(pgOptions);
  } else {
    throw new CliError("E_PF_CLI_ARGS", `Unsupported engine ${engine}`, { field: "engine" });
  }
  if (!dryRun) return base;
  return createPfDryRunDriver(base, options.collector);
}

function buildContext(args: ParsedArgs, tx: any, host: any): any {
  const companyId = flagString(args, "company");
  if (!companyId) {
    throw new CliError("E_PF_CLI_ARGS", "--company is required", { field: "company", reason: "missing_company" });
  }
  const roleText = flagString(args, "role");
  const roles = roleText
    ? roleText.split(",").map((entry) => entry.trim()).filter(Boolean)
    : undefined;
  const scopeText = flagString(args, "agency-scope");
  const scopes = scopeText
    ? scopeText.split(",").map((entry) => entry.trim()).filter(Boolean)
    : undefined;
  const mfa = flagBool(args, "mfa");
  const idempotencyKey = flagString(args, "idempotency-key");
  return host.createPfExecutionContext(tx, {
    companyId,
    actorId: flagString(args, "actor") ?? "cli",
    ...(roles !== undefined ? { actorRoles: roles } : {}),
    ...(scopes !== undefined ? { agencyScopes: scopes } : {}),
    mfaVerifiedAt: mfa ? new Date().toISOString() : null,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    operationId: `cli:${process.pid}`,
    now: new Date(),
  });
}

async function runPreview(args: ParsedArgs): Promise<undefined> {
  const dbPath = flagString(args, "db");
  if (!dbPath) {
    throw new CliError("E_PF_CLI_ARGS", "preview requires --db <path>", {
      field: "db",
      reason: "missing_preview_db_path",
    });
  }
  const bindHost = flagString(args, "host") ?? "127.0.0.1";
  const portText = flagString(args, "port");
  let port = 0;
  if (portText !== undefined) {
    if (!/^\d+$/.test(portText)) {
      throw new CliError("E_PF_CLI_ARGS", "--port must be an integer between 0 and 65535", {
        field: "port",
        reason: "invalid_port",
      });
    }
    port = Number(portText);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new CliError("E_PF_CLI_ARGS", "--port must be an integer between 0 and 65535", {
        field: "port",
        reason: "invalid_port",
      });
    }
  }
  const uiDir = flagString(args, "ui-dir") ?? process.env.SURE_APP_UI_DIR;
  const ui = await import("@shing.wong/sure-premium-finance-ui/preview-server");
  const running = await ui.startPreviewServer({
    demoMode: true,
    databaseUrl: dbPath,
    bindHost,
    port,
    initDemo: flagBool(args, "init-demo"),
    ...(uiDir !== undefined ? { uiDir } : {}),
  });
  process.stdout.write(`PREVIEW_READY ${JSON.stringify({ url: running.url, port: running.port })}\n`);
  await new Promise<void>((resolveClose) => {
    let closing = false;
    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      void running.close().then(
        () => resolveClose(),
        () => resolveClose(),
      );
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return undefined;
}

async function runCore(
  args: ParsedArgs,
  extra: { collector?: PfDryRunCollector } = {},
): Promise<unknown> {
  if (flagBool(args, "license")) {
    return { license: "AGPL-3.0-or-later OR LicenseRef-Commercial", text: CLI_LICENSE_TEXT };
  }
  const [command, subcommand] = args.positional;
  if (!command) {
    throw new CliError("E_PF_CLI_ARGS", "A command is required (use --license for license notice)", {
      reason: "missing_command",
    });
  }
  if (command === "preview") {
    return await runPreview(args);
  }
  if (command === "schema" && subcommand === "apply") {
    const { applyPfSchema } = await import("@shing.wong/sure-premium-finance-model");
    const host = await import("@shing.wong/sure-premium-finance-host-node");
    const driver = await openDriver(args, host, extra);
    try {
      const result = await applyPfSchema(driver);
      return { schemaVersion: result.schemaVersion, tables: result.tables, engine: result.engine, statements: result.statements.length };
    } finally {
      await driver.close();
    }
  }
  if (command === "demo" && subcommand === "seed") {
    const dbPath = flagString(args, "db");
    if (!dbPath) {
      throw new CliError("E_PF_CLI_ARGS", "demo seed requires --db <path>", {
        field: "db",
        reason: "missing_demo_db_path",
      });
    }
    const resolvedDb = resolve(dbPath);
    const inside = (root: string): boolean => resolvedDb === root || resolvedDb.startsWith(`${root}${sep}`);
    const rejectInsideRepository = (): never => {
      throw new CliError("E_PF_CLI_ARGS", "Demo seed databases must be stored outside the repository", {
        field: "db",
        reason: "demo_db_inside_repository",
      });
    };
    const uiDirEnv = process.env.SURE_APP_UI_DIR;
    if (uiDirEnv) {
      const uiRoot = resolve(uiDirEnv);
      if (inside(uiRoot)) rejectInsideRepository();
    }
    const repoRoot = moduleRepoRoot();
    if (repoRoot) {
      const rel = relative(repoRoot, resolvedDb);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)) || inside(repoRoot)) {
        rejectInsideRepository();
      }
    }
    const gitRoot = enclosingGitRoot(resolvedDb);
    if (gitRoot && inside(gitRoot)) rejectInsideRepository();
    const { applyPfSchema } = await import("@shing.wong/sure-premium-finance-model");
    const host = await import("@shing.wong/sure-premium-finance-host-node");
    const driver = await host.createSqlitePfStoreDriver(dbPath);
    try {
      await applyPfSchema(driver);
      const summary = await host.seedPelicanSampleData(driver, {
        ...(flagBool(args, "force") ? { force: true } : {}),
        ...(flagBool(args, "init-demo") ? { initDemo: true } : {}),
      });
      return summary;
    } finally {
      await driver.close();
    }
  }
  if (command === "quote" && (subcommand === "calc" || subcommand === "calculate")) {
    const input = collectInput(args);
    return calculateQuote(input as never);
  }
  if (command === "reconcile") {
    const host = await import("@shing.wong/sure-premium-finance-host-node");
    const driver = await openDriver(args, host, extra);
    try {
      return await driver.withTransaction(async (tx: any) => {
        const requestedCompany = flagString(args, "company");
        const bookId = flagString(args, "book");
        let companyIds: string[];
        if (requestedCompany) {
          companyIds = [requestedCompany];
        } else {
          const rows = (await tx.query(
            "SELECT DISTINCT company_id FROM pf_contract_accounting_state ORDER BY company_id",
          )) as Record<string, unknown>[];
          companyIds = rows.map((row) => String(row.company_id));
        }
        const companies = [];
        for (const companyId of companyIds) {
          const expectations = await host.computePfControlAccountExpectations(
            tx,
            companyId,
            bookId,
          );
          const accounts = Object.fromEntries(
            Object.entries(expectations).map(([code, value]) => [
              code,
              host.formatPfRational(value as never),
            ]),
          );
          const links = (await tx.query(
            "SELECT COUNT(*) AS n FROM pf_accounting_journal_links WHERE company_id = ?" +
              (bookId ? " AND book_id = ?" : ""),
            bookId ? [companyId, bookId] : [companyId],
          )) as Record<string, unknown>[];
          companies.push({
            companyId,
            ...(bookId ? { bookId } : {}),
            journalLinks: Number(links[0]?.n ?? 0),
            accounts,
            controls: Object.entries(accounts).map(([accountCode, expected]) => ({
              accountCode,
              expected,
            })),
          });
        }
        return { companies };
      });
    } finally {
      await driver.close();
    }
  }
  const host = await import("@shing.wong/sure-premium-finance-host-node");
  const driver = await openDriver(args, host, extra);
  try {
    return await driver.withTransaction(async (tx: any) => {
      const ctx = buildContext(args, tx, host);
      if (command === "quote" && subcommand === "create") {
        const input = collectInput(args);
        return host.createQuote(ctx, {
          ...input,
          ...(flagString(args, "agency-scope") && !input.agencyId
            ? { agencyId: flagString(args, "agency-scope")!.split(",")[0] }
            : {}),
        });
      }
      if (command === "contract") {
        if (subcommand === "create") return host.createContract(ctx, collectInput(args));
        if (subcommand === "convert") {
          const quoteId = args.positional[2] ?? flagString(args, "quote-id", "quoteId");
          if (!quoteId) throw new CliError("E_PF_CLI_ARGS", "quoteId is required", { field: "quoteId" });
          return host.convertQuoteToContract(ctx, { ...collectInput(args), quoteId });
        }
        if (subcommand === "submit") {
          const contractId = args.positional[2] ?? flagString(args, "contract-id", "contractId");
          const version = flagString(args, "expected-version", "expectedVersion");
          if (!contractId || !version) {
            throw new CliError("E_PF_CLI_ARGS", "contract submit requires contractId and --expected-version");
          }
          return host.submitContractForFunding(ctx, contractId, Number(version));
        }
        if (subcommand === "fund") {
          const contractId = args.positional[2] ?? flagString(args, "contract-id", "contractId");
          if (!contractId) throw new CliError("E_PF_CLI_ARGS", "contractId is required");
          return host.fundContract(ctx, { ...collectInput(args), contractId });
        }
        if (subcommand === "cancel") {
          const contractId = args.positional[2] ?? flagString(args, "contract-id", "contractId");
          if (!contractId) throw new CliError("E_PF_CLI_ARGS", "contractId is required");
          return host.cancelContract(ctx, { ...collectInput(args), contractId });
        }
        if (subcommand === "payoff") {
          const contractId = args.positional[2] ?? flagString(args, "contract-id", "contractId");
          if (!contractId) throw new CliError("E_PF_CLI_ARGS", "contractId is required");
          return host.calculateServicingPayoff(ctx, {
            ...collectInput(args),
            contractId,
            payoffDate:
              flagString(args, "payoff-date", "payoffDate") ?? new Date().toISOString().slice(0, 10),
          });
        }
        if (subcommand === "get") {
          const contractId = args.positional[2] ?? flagString(args, "contract-id", "contractId");
          if (!contractId) throw new CliError("E_PF_CLI_ARGS", "contractId is required");
          return host.getContract(ctx, contractId);
        }
        if (subcommand === "list") return host.listContracts(ctx, collectInput(args));
      }
      if (command === "payment") {
        const contractId = args.positional[2] ?? flagString(args, "contract-id", "contractId");
        if (!contractId) throw new CliError("E_PF_CLI_ARGS", "contractId is required");
        if (subcommand === "post") return host.postPayment(ctx, { ...collectInput(args), contractId });
        if (subcommand === "reverse") {
          const eventId = args.positional[3] ?? flagString(args, "event-id", "eventId");
          if (!eventId) throw new CliError("E_PF_CLI_ARGS", "original event id is required");
          return host.reversePayment(ctx, { ...collectInput(args), contractId, originalEventId: eventId });
        }
      }
      if (command === "disbursement") {
        if (subcommand === "list") return host.listDisbursements(ctx, collectInput(args));
        const disbursementId =
          args.positional[2] ?? flagString(args, "disbursement-id", "disbursementId");
        if (!disbursementId) throw new CliError("E_PF_CLI_ARGS", "disbursementId is required");
        if (subcommand === "approve") {
          return host.approveDisbursement(ctx, { ...collectInput(args), disbursementId });
        }
        if (subcommand === "pay") {
          return host.payDisbursement(ctx, { ...collectInput(args), disbursementId });
        }
        if (subcommand === "void") {
          return host.voidDisbursement(ctx, { ...collectInput(args), disbursementId });
        }
      }
      if (command === "notice") {
        const contractId = args.positional[2] ?? flagString(args, "contract-id", "contractId");
        if (subcommand === "issue") {
          if (!contractId) throw new CliError("E_PF_CLI_ARGS", "contractId is required");
          return host.issueNotice(ctx, { ...collectInput(args), contractId });
        }
        if (subcommand === "render") {
          const noticeId = args.positional[2] ?? flagString(args, "notice-id", "noticeId");
          if (!noticeId) throw new CliError("E_PF_CLI_ARGS", "noticeId is required");
          return host.renderStoredNotice(ctx, noticeId);
        }
      }
      if (command === "report") {
        const type = subcommand;
        if (!type) throw new CliError("E_PF_CLI_ARGS", "report type is required");
        const format = flagString(args, "format") ?? "json";
        const routes = host.createRoutes({});
        const req = {
          executionContext: ctx,
          roles: ctx.actorRoles ?? [],
          companyId: ctx.companyId,
          actorId: ctx.actorId,
          mfaState: ctx.mfaVerifiedAt ? { verified: true } : { verified: false },
          query: {
            format,
            ...(flagString(args, "as-of", "asOfIso") ? { asOfDate: flagString(args, "as-of", "asOfIso") } : {}),
            ...(flagString(args, "agency-scope") ? { agencyId: flagString(args, "agency-scope")!.split(",")[0] } : {}),
          },
          params: { type: `premium-finance:${type}` },
          method: "GET",
          subPath: `/reports/premium-finance:${type}`,
        };
        const result = await host.invokePfRoute(routes, "GET", `/reports/premium-finance:${type}`, req, {});
        return result?.data?.report ?? result?.data;
      }
      if (command === "pii" && subcommand === "rotate") {
        const targetKeyId = flagString(args, "target-key-id", "targetKeyId") ?? args.positional[2];
        if (!targetKeyId) throw new CliError("E_PF_CLI_ARGS", "target key id is required");
        return host.rotatePiiKeys(ctx, { targetKeyId });
      }
      if (command === "retention" && subcommand === "redact") {
        const asOfIso =
          flagString(args, "as-of", "asOfIso") ?? args.positional[2] ?? new Date().toISOString();
        return host.redactExpiredSubmissions(ctx, asOfIso);
      }
      throw new CliError("E_PF_CLI_ARGS", `Unknown command: ${command} ${subcommand ?? ""}`.trim(), {
        reason: "unknown_command",
      });
    });
  } finally {
    await driver.close();
  }
}

async function runPreviewDry(args: ParsedArgs): Promise<Record<string, unknown>> {
  const dbPath = flagString(args, "db");
  if (!dbPath) throw new CliError("E_PF_CLI_ARGS", "preview requires --db <path>", { field: "db", reason: "missing_preview_db_path" });
  const portText = flagString(args, "port");
  if (portText !== undefined && (!/^\d+$/.test(portText) || Number(portText) < 0 || Number(portText) > 65535)) {
    throw new CliError("E_PF_CLI_ARGS", "--port must be an integer between 0 and 65535", { field: "port", reason: "invalid_port" });
  }
  if (!dbPath.startsWith(":") && !existsSync(resolve(dbPath))) {
    throw new CliError("E_PF_NOT_FOUND", `database file does not exist (preflight will not create one): ${dbPath}`, { field: "db" });
  }
  const uiDir = flagString(args, "ui-dir") ?? process.env.SURE_APP_UI_DIR ?? null;
  return preflightEnvelope({
    command: "preview",
    ready: true,
    details: {
      db: dbPath,
      host: flagString(args, "host") ?? "127.0.0.1",
      port: portText === undefined ? null : Number(portText),
      uiDir,
      bound: false,
    },
  });
}

async function runDemoSeedDry(args: ParsedArgs): Promise<Record<string, unknown>> {
  const dbPath = flagString(args, "db");
  if (!dbPath) {
    throw new CliError("E_PF_CLI_ARGS", "demo seed requires --db <path>", { field: "db", reason: "missing_demo_db_path" });
  }
  const resolvedDb = resolve(dbPath);
  const inside = (root: string): boolean => resolvedDb === root || resolvedDb.startsWith(`${root}${sep}`);
  const rejectInsideRepository = (): never => {
    throw new CliError("E_PF_CLI_ARGS", "Demo seed databases must be stored outside the repository", { field: "db", reason: "demo_db_inside_repository" });
  };
  const uiDirEnv = process.env.SURE_APP_UI_DIR;
  if (uiDirEnv && inside(resolve(uiDirEnv))) rejectInsideRepository();
  const repoRoot = moduleRepoRoot();
  if (repoRoot) {
    const rel = relative(repoRoot, resolvedDb);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)) || inside(repoRoot)) rejectInsideRepository();
  }
  const gitRoot = enclosingGitRoot(resolvedDb);
  if (gitRoot && inside(gitRoot)) rejectInsideRepository();
  return planOnlyEnvelope({
    command: "demo seed",
    planPrecision: "deterministic",
    planMechanism: "pure_plan",
    actions: [{ action: "seed_demo_data", target: resolvedDb, summary: "validate demo seed guard and plan Pelican sample seed" }],
    plan: { db: resolvedDb, contracts: 28, jurisdictions: 6, force: flagBool(args, "force"), initDemo: flagBool(args, "init-demo") },
  });
}

async function run(args: ParsedArgs): Promise<unknown> {
  if (!flagBool(args, "dry-run")) return runCore(args);
  const route = pfInventoryEntry(args);
  if (!route) return runCore(args);
  const [command, subcommand] = args.positional;
  if (route.key === "preview") return runPreviewDry(args);
  if (route.key === "schema apply") {
    const engine = flagString(args, "engine") ?? "sqlite";
    const { renderPfSchema } = await import("@shing.wong/sure-premium-finance-model");
    const rendered = renderPfSchema(engine);
    return planOnlyEnvelope({
      command: "schema apply",
      planPrecision: "estimated",
      planMechanism: "pure_plan",
      actions: [{ action: "apply_pf_schema_plan", target: flagString(args, "db") ?? engine, summary: "render PF schema DDL plan without opening/creating DB" }],
      plan: { engine, tables: rendered.tables, statements: rendered.statements.length, db: flagString(args, "db") ?? null },
    });
  }
  if (route.key === "demo seed") return runDemoSeedDry(args);
  if (route.entry.dryRunMode === "read_noop") {
    const preview = await runCore(args);
    return readNoopEnvelope(preview);
  }
  if (route.entry.dryRunMode === "plan_only") {
    return runCore(args);
  }
  // rollback_tx: run the domain handler through the dry-run driver; its
  // outer transaction rolls back and returns the preview.
  const sideEffects: PfDryRunSideEffect[] = [];
  const preview = await runCore(args, { collector: (entry) => sideEffects.push(entry) });
  return rollbackTxEnvelope({ preview, sideEffectsSuppressed: sideEffects });
}

function printHuman(result: unknown): void {
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (typeof record.html === "string") {
      process.stdout.write(record.html + "\n");
      return;
    }
    if (typeof record.content === "string") {
      process.stdout.write(record.content + (record.content.endsWith("\n") ? "" : "\n"));
      return;
    }
  }
  process.stdout.write(
    JSON.stringify(result, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2) + "\n",
  );
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    const pf = normalizeCliError(error, "E_PF_CLI_ARGS", "Invalid CLI arguments");
    process.stdout.write(JSON.stringify({ ok: false, error: { code: pf.code, message: pf.message, details: pf.details } }) + "\n");
    process.exitCode = pf.exitCode;
    return;
  }
  const agent = flagBool(args, "agent");
  const dryRun = flagBool(args, "dry-run");
  if (flagBool(args, "help")) {
    const usage = "Usage: pf [--db path] [--company id] [--actor id] [--role role] [--agency-scope id] [--mfa] [--idempotency-key key] [--agent] [--license] [--dry-run] <command> ...";
    if (dryRun) {
      process.stdout.write(`${agent ? "" : PF_DRY_RUN_HUMAN_PREFIX + "\n"}${JSON.stringify({ ok: true, data: readNoopEnvelope({ help: usage }) })}\n`);
    } else {
      process.stdout.write(usage + "\n");
    }
    return;
  }
  if (flagBool(args, "version")) {
    if (dryRun) {
      process.stdout.write(`${agent ? "" : PF_DRY_RUN_HUMAN_PREFIX + "\n"}${JSON.stringify({ ok: true, data: readNoopEnvelope({ version: PF_PACKAGE_VERSION, name: "sure-premium-finance" }) })}\n`);
    } else if (agent) {
      process.stdout.write(
        JSON.stringify({ ok: true, data: { version: PF_PACKAGE_VERSION, name: "sure-premium-finance" } }) + "\n",
      );
    } else {
      process.stdout.write(PF_PACKAGE_VERSION + "\n");
    }
    return;
  }
  if (flagBool(args, "license") && !agent) {
    if (dryRun) {
      process.stdout.write(`${PF_DRY_RUN_HUMAN_PREFIX}\n${JSON.stringify({ license: "AGPL-3.0-or-later OR LicenseRef-Commercial", text: CLI_LICENSE_TEXT, dryRun: true, dryRunMode: "read_noop", wouldMutate: false })}\n`);
    } else {
      process.stdout.write(CLI_LICENSE_TEXT + "\n");
    }
    return;
  }
  try {
    const result = await run(args);
    if (result === undefined) return;
    if (agent) {
      process.stdout.write(JSON.stringify({ ok: true, data: result }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
    } else {
      if (dryRun) process.stdout.write(PF_DRY_RUN_HUMAN_PREFIX + "\n");
      printHuman(result);
    }
  } catch (error) {
    const pf = normalizeCliError(error, "E_PF_INTERNAL", "Unexpected CLI failure");
    if (agent) {
      process.stdout.write(
        JSON.stringify({
          ok: false,
          error: { code: pf.code, message: pf.message, details: pf.details },
        }) + "\n",
      );
    } else {
      process.stderr.write(`${pf.code}: ${pf.message}\n`);
    }
    process.exitCode = pf.exitCode;
  }
}

if (!isSeaRuntime() && process.argv[1] && process.argv[1].endsWith("cli.js")) {
  void main();
}
