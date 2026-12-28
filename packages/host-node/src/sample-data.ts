// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — deterministic clean-room 28-contract Pelican Premium Finance sample dataset.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import {
  add,
  eq,
  formatRationalDecimal,
  parseDecimalToRational,
  rational,
  type Rational,
} from "@shing.wong/sure-premium-finance-rules";
import { wrapHostTransaction, type PfStoreDriver, type PfStoreTransaction } from "./driver.js";
import { createPfExecutionContext, type PfAccountingPorts, type PfExecutionContext } from "./tx-context.js";
import type { PfPiiVault } from "./pii-vault.js";
import {
  createAgency,
  createBorrower,
  createCarrier,
  createQuote,
  convertQuoteToContract,
  listContractInstallments,
  listContractPolicies,
  submitContractForFunding,
} from "./store-core.js";
import {
  approveDisbursement,
  assessLateFee,
  cancelContract,
  fundContract,
  listDisbursements,
  payDisbursement,
  postPayment,
} from "./store-servicing.js";
import {
  applyPaymentNotice,
  issueNotice,
  recordAchAuthorization,
  rejectPaymentNotice,
  revokeAchAuthorization,
  submitContactInquiry,
  submitPaymentNotice,
} from "./store-privacy.js";
import { conflict, readRational, str, withDeterministicIds } from "./util.js";
import { PF_TABLES } from "@shing.wong/sure-premium-finance-model";

export const PELICAN_COMPANY_ID = "demo-pelican-pf" as const;
export const PELICAN_COMPANY_NAME = "Pelican Premium Finance LLC (Demo)" as const;
export const PELICAN_BOOK_ID = "book-main" as const;
export const EXAMPLE_PF_COMPANY_ID = "example-pf-company" as const;
export const EXAMPLE_PF_COMPANY_NAME = "Example Premium Finance LLC (Demo)" as const;
export const PELICAN_EMAIL_DOMAIN = "pelican-pf.example.invalid" as const;
export const DEMO_MARKER_KEY = "demo_marker" as const;
export const DEMO_MARKER_VALUE = "sure-pf-demo-v1" as const;

export function pelicanEmail(localPart: string): string {
  return `${localPart}@${PELICAN_EMAIL_DOMAIN}`;
}

export interface PelicanSeedOptions {
  readonly force?: boolean;
  readonly ifAlreadySeeded?: "verify";
  readonly initDemo?: boolean;
  readonly vault?: PfPiiVault;
  readonly now?: Date;
  readonly companyId?: string;
  readonly companyName?: string;
  readonly bookId?: string;
  readonly accountingPorts?: PfAccountingPorts;
}

export interface SeedExamplePfOptions extends PelicanSeedOptions {
  readonly accountingPorts?: PfAccountingPorts;
}

export interface DemoMarkerState {
  readonly marked: boolean;
  readonly demoMarker: string | null;
  readonly companyId: string | null;
}

export interface PelicanSeedSummary {
  readonly companyId: string;
  readonly companyName: string;
  readonly bookId: string;
  readonly agencies: number;
  readonly carriers: number;
  readonly borrowers: number;
  readonly contracts: number;
  readonly policies: number;
  readonly installments: number;
  readonly disbursements: number;
  readonly notices: number;
  readonly achAuthorizations: number;
  readonly paymentNotices: number;
  readonly contactInquiries: number;
  readonly byJurisdiction: Record<string, number>;
  readonly lifecycle: Record<string, number>;
  readonly noticeTypes: Record<string, number>;
  readonly paymentNoticeStatuses: Record<string, number>;
  readonly disbursementStatuses: Record<string, number>;
  readonly deterministic: true;
  readonly alreadySeeded?: boolean;
  readonly forcedReseed?: boolean;
}

type Lifecycle =
  | "draft"
  | "pending_funding"
  | "active_current"
  | "active_partial"
  | "delinquent"
  | "intent_to_cancel"
  | "cancelled"
  | "paid_off";

interface ContractSpec {
  readonly index: number;
  readonly jurisdictionCode: "US-LA" | "US-MS" | "US-TX" | "US-FL";
  readonly effectiveYear: 2026 | 2027;
  readonly effectiveDate: string;
  readonly borrowerType: "personal" | "commercial";
  readonly grossPremium: string;
  readonly downPayment: string;
  readonly installmentCount: number;
  readonly requestedAnnualRate: string;
  readonly originationFee: string;
  readonly agencyIndex: number;
  readonly carrierIndexes: readonly number[];
  readonly lineOfBusiness: string;
  readonly lifecycle: Lifecycle;
  readonly flExtra?: {
    readonly instrumentClassification: "taxable_written_obligation" | "exempt_instrument";
    readonly taxableObligation?: string;
    readonly docStampTaxMode?: "upfront" | "financed";
  };
}

const CONTRACT_SPECS: readonly ContractSpec[] = Object.freeze([
  { index: 1, jurisdictionCode: "US-LA", effectiveYear: 2026, effectiveDate: "2026-01-20", borrowerType: "personal", grossPremium: "1200.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.18", originationFee: "25.00", agencyIndex: 0, carrierIndexes: [0], lineOfBusiness: "personal_auto", lifecycle: "draft" },
  { index: 2, jurisdictionCode: "US-LA", effectiveYear: 2027, effectiveDate: "2027-02-10", borrowerType: "commercial", grossPremium: "2400.00", downPayment: "0.00", installmentCount: 10, requestedAnnualRate: "0.15", originationFee: "40.00", agencyIndex: 0, carrierIndexes: [4], lineOfBusiness: "commercial_property", lifecycle: "draft" },
  { index: 3, jurisdictionCode: "US-LA", effectiveYear: 2026, effectiveDate: "2026-03-01", borrowerType: "personal", grossPremium: "950.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.18", originationFee: "20.00", agencyIndex: 0, carrierIndexes: [2], lineOfBusiness: "personal_auto", lifecycle: "pending_funding" },
  { index: 4, jurisdictionCode: "US-MS", effectiveYear: 2027, effectiveDate: "2027-01-15", borrowerType: "personal", grossPremium: "3000.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.24", originationFee: "0.00", agencyIndex: 1, carrierIndexes: [1], lineOfBusiness: "personal_home", lifecycle: "pending_funding" },
  { index: 5, jurisdictionCode: "US-TX", effectiveYear: 2027, effectiveDate: "2027-02-01", borrowerType: "commercial", grossPremium: "4000.00", downPayment: "0.00", installmentCount: 10, requestedAnnualRate: "0.16", originationFee: "100.00", agencyIndex: 2, carrierIndexes: [2], lineOfBusiness: "commercial_auto", lifecycle: "pending_funding" },
  { index: 6, jurisdictionCode: "US-LA", effectiveYear: 2026, effectiveDate: "2026-04-01", borrowerType: "commercial", grossPremium: "1800.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.14", originationFee: "30.00", agencyIndex: 0, carrierIndexes: [0], lineOfBusiness: "commercial_property", lifecycle: "active_partial" },
  { index: 7, jurisdictionCode: "US-MS", effectiveYear: 2026, effectiveDate: "2026-04-15", borrowerType: "personal", grossPremium: "4500.00", downPayment: "0.00", installmentCount: 8, requestedAnnualRate: "0.22", originationFee: "0.00", agencyIndex: 1, carrierIndexes: [1], lineOfBusiness: "personal_auto", lifecycle: "active_partial" },
  { index: 8, jurisdictionCode: "US-TX", effectiveYear: 2026, effectiveDate: "2026-08-01", borrowerType: "personal", grossPremium: "2500.00", downPayment: "0.00", installmentCount: 8, requestedAnnualRate: "0.18", originationFee: "100.00", agencyIndex: 2, carrierIndexes: [2], lineOfBusiness: "personal_home", lifecycle: "active_partial" },
  { index: 9, jurisdictionCode: "US-FL", effectiveYear: 2026, effectiveDate: "2026-05-01", borrowerType: "personal", grossPremium: "2000.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.12", originationFee: "20.00", agencyIndex: 3, carrierIndexes: [3], lineOfBusiness: "personal_auto", lifecycle: "active_partial", flExtra: { instrumentClassification: "exempt_instrument" } },
  { index: 10, jurisdictionCode: "US-LA", effectiveYear: 2026, effectiveDate: "2026-01-15", borrowerType: "personal", grossPremium: "1500.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.18", originationFee: "25.00", agencyIndex: 0, carrierIndexes: [0], lineOfBusiness: "personal_auto", lifecycle: "delinquent" },
  { index: 11, jurisdictionCode: "US-MS", effectiveYear: 2026, effectiveDate: "2026-01-10", borrowerType: "commercial", grossPremium: "5000.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.20", originationFee: "0.00", agencyIndex: 1, carrierIndexes: [1], lineOfBusiness: "commercial_auto", lifecycle: "delinquent" },
  { index: 12, jurisdictionCode: "US-FL", effectiveYear: 2026, effectiveDate: "2026-01-20", borrowerType: "commercial", grossPremium: "3500.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.12", originationFee: "20.00", agencyIndex: 3, carrierIndexes: [3], lineOfBusiness: "commercial_property", lifecycle: "delinquent", flExtra: { instrumentClassification: "exempt_instrument" } },
  { index: 13, jurisdictionCode: "US-LA", effectiveYear: 2026, effectiveDate: "2026-05-01", borrowerType: "commercial", grossPremium: "2200.00", downPayment: "0.00", installmentCount: 8, requestedAnnualRate: "0.15", originationFee: "35.00", agencyIndex: 0, carrierIndexes: [4], lineOfBusiness: "commercial_marine", lifecycle: "intent_to_cancel" },
  { index: 14, jurisdictionCode: "US-TX", effectiveYear: 2026, effectiveDate: "2026-04-01", borrowerType: "personal", grossPremium: "1300.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.18", originationFee: "25.00", agencyIndex: 2, carrierIndexes: [2], lineOfBusiness: "personal_auto", lifecycle: "intent_to_cancel" },
  { index: 15, jurisdictionCode: "US-LA", effectiveYear: 2026, effectiveDate: "2026-02-01", borrowerType: "commercial", grossPremium: "2000.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.15", originationFee: "50.00", agencyIndex: 0, carrierIndexes: [0], lineOfBusiness: "commercial_property", lifecycle: "cancelled" },
  { index: 16, jurisdictionCode: "US-FL", effectiveYear: 2026, effectiveDate: "2026-06-01", borrowerType: "personal", grossPremium: "2800.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.12", originationFee: "20.00", agencyIndex: 3, carrierIndexes: [3], lineOfBusiness: "personal_auto", lifecycle: "cancelled", flExtra: { instrumentClassification: "exempt_instrument" } },
  { index: 17, jurisdictionCode: "US-LA", effectiveYear: 2026, effectiveDate: "2026-03-15", borrowerType: "personal", grossPremium: "600.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.18", originationFee: "10.00", agencyIndex: 0, carrierIndexes: [0], lineOfBusiness: "personal_auto", lifecycle: "paid_off" },
  { index: 18, jurisdictionCode: "US-MS", effectiveYear: 2026, effectiveDate: "2026-02-10", borrowerType: "commercial", grossPremium: "800.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.18", originationFee: "0.00", agencyIndex: 1, carrierIndexes: [1], lineOfBusiness: "commercial_auto", lifecycle: "paid_off" },
  { index: 19, jurisdictionCode: "US-LA", effectiveYear: 2026, effectiveDate: "2026-06-01", borrowerType: "commercial", grossPremium: "3200.00", downPayment: "0.00", installmentCount: 10, requestedAnnualRate: "0.15", originationFee: "45.00", agencyIndex: 0, carrierIndexes: [0], lineOfBusiness: "commercial_property", lifecycle: "active_current" },
  { index: 20, jurisdictionCode: "US-LA", effectiveYear: 2027, effectiveDate: "2027-03-01", borrowerType: "personal", grossPremium: "1600.00", downPayment: "0.00", installmentCount: 8, requestedAnnualRate: "0.18", originationFee: "30.00", agencyIndex: 0, carrierIndexes: [4], lineOfBusiness: "personal_auto", lifecycle: "active_current" },
  { index: 21, jurisdictionCode: "US-MS", effectiveYear: 2026, effectiveDate: "2026-07-01", borrowerType: "personal", grossPremium: "10000.00", downPayment: "0.00", installmentCount: 10, requestedAnnualRate: "0.24", originationFee: "0.00", agencyIndex: 1, carrierIndexes: [1], lineOfBusiness: "personal_home", lifecycle: "active_current" },
  { index: 22, jurisdictionCode: "US-MS", effectiveYear: 2027, effectiveDate: "2027-04-01", borrowerType: "personal", grossPremium: "15000.00", downPayment: "0.00", installmentCount: 12, requestedAnnualRate: "0.24", originationFee: "0.00", agencyIndex: 1, carrierIndexes: [1], lineOfBusiness: "personal_home", lifecycle: "active_current" },
  { index: 23, jurisdictionCode: "US-TX", effectiveYear: 2026, effectiveDate: "2026-02-15", borrowerType: "personal", grossPremium: "1000.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.18", originationFee: "25.00", agencyIndex: 2, carrierIndexes: [2], lineOfBusiness: "personal_auto", lifecycle: "active_current" },
  { index: 24, jurisdictionCode: "US-TX", effectiveYear: 2026, effectiveDate: "2026-09-15", borrowerType: "commercial", grossPremium: "6000.00", downPayment: "0.00", installmentCount: 12, requestedAnnualRate: "0.15", originationFee: "100.00", agencyIndex: 2, carrierIndexes: [2, 3], lineOfBusiness: "commercial_property", lifecycle: "active_current" },
  { index: 25, jurisdictionCode: "US-TX", effectiveYear: 2027, effectiveDate: "2027-01-15", borrowerType: "commercial", grossPremium: "3500.00", downPayment: "0.00", installmentCount: 10, requestedAnnualRate: "0.16", originationFee: "100.00", agencyIndex: 2, carrierIndexes: [2], lineOfBusiness: "commercial_auto", lifecycle: "active_current" },
  { index: 26, jurisdictionCode: "US-FL", effectiveYear: 2026, effectiveDate: "2026-08-15", borrowerType: "commercial", grossPremium: "800000.00", downPayment: "0.00", installmentCount: 12, requestedAnnualRate: "0.12", originationFee: "20.00", agencyIndex: 3, carrierIndexes: [3, 4], lineOfBusiness: "commercial_property", lifecycle: "active_current", flExtra: { instrumentClassification: "taxable_written_obligation", taxableObligation: "800000.00", docStampTaxMode: "financed" } },
  { index: 27, jurisdictionCode: "US-FL", effectiveYear: 2027, effectiveDate: "2027-02-01", borrowerType: "personal", grossPremium: "4500.00", downPayment: "0.00", installmentCount: 10, requestedAnnualRate: "0.12", originationFee: "20.00", agencyIndex: 3, carrierIndexes: [3], lineOfBusiness: "personal_home", lifecycle: "active_current", flExtra: { instrumentClassification: "exempt_instrument" } },
  { index: 28, jurisdictionCode: "US-FL", effectiveYear: 2027, effectiveDate: "2027-05-01", borrowerType: "commercial", grossPremium: "5000.00", downPayment: "0.00", installmentCount: 6, requestedAnnualRate: "0.12", originationFee: "20.00", agencyIndex: 3, carrierIndexes: [3], lineOfBusiness: "commercial_auto", lifecycle: "active_current", flExtra: { instrumentClassification: "exempt_instrument" } },
]);

const AGENCIES = Object.freeze([
  { code: "AG-LA-01", name: "Bayou Coast Insurance Agency (Demo)", state: "LA", city: "Baton Rouge" },
  { code: "AG-MS-01", name: "Magnolia Risk Partners (Demo)", state: "MS", city: "Jackson" },
  { code: "AG-TX-01", name: "Brazos Commercial Lines Agency (Demo)", state: "TX", city: "Austin" },
  { code: "AG-FL-01", name: "Biscayne Coverage Group (Demo)", state: "FL", city: "Miami" },
] as const);

const CARRIERS = Object.freeze([
  { code: "CAR-CYPRESS", name: "Cypress Mutual Insurance Co. (Demo)", state: "LA" },
  { code: "CAR-GULFSHORE", name: "Gulfshore Casualty Underwriters (Demo)", state: "MS" },
  { code: "CAR-REDRIVER", name: "Red River Property & Liability (Demo)", state: "TX" },
  { code: "CAR-PALMETTO", name: "Palmetto Commercial Assurance (Demo)", state: "FL" },
  { code: "CAR-ATCHAFALAYA", name: "Atchafalaya Marine & General (Demo)", state: "LA" },
] as const);

const DETERMINISTIC_NOW = "2026-12-28T15:00:00.000Z";

function money(value: string): Rational {
  return parseDecimalToRational(value);
}

function demoCtx(
  tx: PfStoreTransaction,
  actorId: string,
  roles: readonly string[],
  vault: PfPiiVault | undefined,
  now: Date,
  extra: {
    readonly mfa?: boolean;
    readonly idempotencyKey?: string;
    readonly companyId?: string;
    readonly bookId?: string;
    readonly accountingPorts?: PfAccountingPorts;
  } = {},
): PfExecutionContext {
  return createPfExecutionContext(tx, {
    companyId: extra.companyId ?? PELICAN_COMPANY_ID,
    bookId: extra.bookId ?? PELICAN_BOOK_ID,
    actorId,
    actorRoles: roles,
    mfaVerifiedAt: extra.mfa ? now.toISOString() : null,
    ...(extra.idempotencyKey !== undefined ? { idempotencyKey: extra.idempotencyKey } : {}),
    operationId: `pelican-seed:${actorId}`,
    now,
    ...(vault !== undefined ? { vault } : {}),
    ...(extra.accountingPorts !== undefined ? { accountingPorts: extra.accountingPorts } : {}),
  });
}

async function assertNoNonDemoRows(
  tx: PfStoreTransaction,
  allowedCompanyId: string = PELICAN_COMPANY_ID,
): Promise<void> {
  for (const table of PF_TABLES) {
    const rows = await tx.query(`SELECT DISTINCT company_id FROM ${table.name}`);
    for (const row of rows) {
      if (str(row.company_id) !== allowedCompanyId) {
        conflict("Database contains non-demo company data; refusing demo seed", {
          reason: "non_demo_data_present",
          table: table.name,
        });
      }
    }
  }
}

async function ensureDemoMetadataTable(tx: PfStoreTransaction): Promise<void> {
  await tx.execute("CREATE TABLE IF NOT EXISTS pf_demo_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
}

async function writeDemoMetadata(
  tx: PfStoreTransaction,
  companyId: string = PELICAN_COMPANY_ID,
): Promise<void> {
  await ensureDemoMetadataTable(tx);
  const entries: readonly (readonly [string, string])[] = [
    [DEMO_MARKER_KEY, DEMO_MARKER_VALUE],
    ["company_id", companyId],
  ];
  for (const [key, value] of entries) {
    const existing = await tx.query("SELECT key FROM pf_demo_metadata WHERE key = ?", [key]);
    if (existing.length > 0) {
      await tx.execute("UPDATE pf_demo_metadata SET value = ? WHERE key = ?", [value, key]);
    } else {
      await tx.execute("INSERT INTO pf_demo_metadata (key, value) VALUES (?, ?)", [key, value]);
    }
  }
}

export async function readDemoMarker(
  db: PfStoreTransaction | PfStoreDriver,
  expectedCompanyId: string = PELICAN_COMPANY_ID,
): Promise<DemoMarkerState> {
  const engine = String(db.engineName ?? "sqlite").toLowerCase();
  let tableExists = false;
  if (engine === "postgres") {
    const rows = await db.query("SELECT to_regclass('pf_demo_metadata') AS tbl");
    tableExists = rows[0]?.tbl !== null && rows[0]?.tbl !== undefined;
  } else {
    const rows = await db.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pf_demo_metadata'",
    );
    tableExists = rows.length > 0;
  }
  if (!tableExists) {
    return { marked: false, demoMarker: null, companyId: null };
  }
  const rows = await db.query(
    "SELECT key, value FROM pf_demo_metadata WHERE key IN (?, ?)",
    [DEMO_MARKER_KEY, "company_id"],
  );
  const values = new Map<string, string>();
  for (const row of rows) values.set(str(row.key), str(row.value));
  const demoMarker = values.get(DEMO_MARKER_KEY) ?? null;
  const companyId = values.get("company_id") ?? null;
  return {
    marked: demoMarker === DEMO_MARKER_VALUE && companyId === expectedCompanyId,
    demoMarker,
    companyId,
  };
}

/**
 * Initialize the explicit demo-DB identity marker on an empty or demo-only
 * database. Any non-demo row across the 15 pf_* tables fails closed.
 */
export async function initializeDemoDatabase(driver: PfStoreDriver): Promise<{
  readonly initialized: true;
  readonly companyId: string;
  readonly demoMarker: string;
}> {
  if (!driver || typeof driver.withTransaction !== "function") {
    throw new PfError("E_PF_CLI_ARGS", "initializeDemoDatabase requires a store driver", {
      reason: "invalid_driver",
    });
  }
  await driver.withTransaction(async (tx) => {
    await assertNoNonDemoRows(tx);
    await writeDemoMetadata(tx);
  });
  return { initialized: true, companyId: PELICAN_COMPANY_ID, demoMarker: DEMO_MARKER_VALUE };
}

async function countRows(tx: PfStoreTransaction, table: string, where = "", params: readonly unknown[] = []): Promise<number> {
  const rows = await tx.query(`SELECT COUNT(*) AS n FROM ${table} ${where}`, params);
  return Number(rows[0]?.n ?? 0);
}

async function summarize(
  tx: PfStoreTransaction,
  companyId: string = PELICAN_COMPANY_ID,
  companyName: string = PELICAN_COMPANY_NAME,
  bookId: string = PELICAN_BOOK_ID,
): Promise<PelicanSeedSummary> {
  const agencies = await countRows(tx, "pf_agencies", "WHERE company_id = ?", [companyId]);
  const carriers = await countRows(tx, "pf_carriers", "WHERE company_id = ?", [companyId]);
  const borrowers = await countRows(tx, "pf_borrowers", "WHERE company_id = ?", [companyId]);
  const contracts = await countRows(tx, "pf_contracts", "WHERE company_id = ?", [companyId]);
  const policies = await countRows(tx, "pf_policies", "WHERE company_id = ?", [companyId]);
  const installments = await countRows(tx, "pf_installments", "WHERE company_id = ?", [companyId]);
  const disbursements = await countRows(tx, "pf_carrier_disbursements", "WHERE company_id = ?", [companyId]);
  const notices = await countRows(tx, "pf_notices", "WHERE company_id = ?", [companyId]);
  const achAuthorizations = await countRows(tx, "pf_ach_authorizations", "WHERE company_id = ?", [companyId]);
  const paymentNotices = await countRows(tx, "pf_payment_notices", "WHERE company_id = ?", [companyId]);
  const contactInquiries = await countRows(tx, "pf_contact_inquiries", "WHERE company_id = ?", [companyId]);
  const byJurisdiction: Record<string, number> = {};
  for (const row of await tx.query(
    "SELECT jurisdiction_code, COUNT(*) AS n FROM pf_contracts WHERE company_id = ? GROUP BY jurisdiction_code ORDER BY jurisdiction_code",
    [companyId],
  )) {
    byJurisdiction[str(row.jurisdiction_code)] = Number(row.n);
  }
  const lifecycle: Record<string, number> = {};
  for (const row of await tx.query(
    "SELECT status, COUNT(*) AS n FROM pf_contracts WHERE company_id = ? GROUP BY status ORDER BY status",
    [companyId],
  )) {
    lifecycle[str(row.status)] = Number(row.n);
  }
  const noticeTypes: Record<string, number> = {};
  for (const row of await tx.query(
    "SELECT notice_type, COUNT(*) AS n FROM pf_notices WHERE company_id = ? GROUP BY notice_type ORDER BY notice_type",
    [companyId],
  )) {
    noticeTypes[str(row.notice_type)] = Number(row.n);
  }
  const paymentNoticeStatuses: Record<string, number> = {};
  for (const row of await tx.query(
    "SELECT status, COUNT(*) AS n FROM pf_payment_notices WHERE company_id = ? GROUP BY status ORDER BY status",
    [companyId],
  )) {
    paymentNoticeStatuses[str(row.status)] = Number(row.n);
  }
  const disbursementStatuses: Record<string, number> = {};
  for (const row of await tx.query(
    "SELECT status, COUNT(*) AS n FROM pf_carrier_disbursements WHERE company_id = ? GROUP BY status ORDER BY status",
    [companyId],
  )) {
    disbursementStatuses[str(row.status)] = Number(row.n);
  }
  return {
    companyId,
    companyName,
    bookId,
    agencies,
    carriers,
    borrowers,
    contracts,
    policies,
    installments,
    disbursements,
    notices,
    achAuthorizations,
    paymentNotices,
    contactInquiries,
    byJurisdiction,
    lifecycle,
    noticeTypes,
    paymentNoticeStatuses,
    disbursementStatuses,
    deterministic: true,
  };
}

async function verifyCompleteness(
  tx: PfStoreTransaction,
  companyId: string = PELICAN_COMPANY_ID,
  bookId: string = PELICAN_BOOK_ID,
  accountingPorts?: PfAccountingPorts,
): Promise<void> {
  const summary = await summarize(tx, companyId);
  const fail = (reason: string, detail: Record<string, unknown>): never => {
    throw new PfError("E_PF_INTERNAL", "Demo sample dataset failed completeness verification", {
      reason,
      ...detail,
    });
  };
  if (summary.agencies !== 4) fail("agency_count", { actual: summary.agencies });
  if (summary.carriers !== 5) fail("carrier_count", { actual: summary.carriers });
  if (summary.contracts !== 28) fail("contract_count", { actual: summary.contracts });
  if (summary.byJurisdiction["US-LA"] !== 10) fail("jurisdiction_la", summary.byJurisdiction);
  if (summary.byJurisdiction["US-MS"] !== 6) fail("jurisdiction_ms", summary.byJurisdiction);
  if (summary.byJurisdiction["US-TX"] !== 6) fail("jurisdiction_tx", summary.byJurisdiction);
  if (summary.byJurisdiction["US-FL"] !== 6) fail("jurisdiction_fl", summary.byJurisdiction);
  if (summary.lifecycle.draft !== 2) fail("lifecycle_draft", summary.lifecycle);
  if (summary.lifecycle.pending_funding !== 3) fail("lifecycle_pending", summary.lifecycle);
  if (summary.lifecycle.active !== 14) fail("lifecycle_active", summary.lifecycle);
  if (summary.lifecycle.delinquent !== 3) fail("lifecycle_delinquent", summary.lifecycle);
  if (summary.lifecycle.notice_of_intent !== 2) fail("lifecycle_notice_of_intent", summary.lifecycle);
  if (summary.lifecycle.cancelled !== 2) fail("lifecycle_cancelled", summary.lifecycle);
  if (summary.lifecycle.paid_off !== 2) fail("lifecycle_paid_off", summary.lifecycle);
  for (const noticeType of ["agreement", "notice_of_acceptance", "coupon_sheet", "intent_to_cancel", "cancellation", "reinstatement_request"]) {
    if ((summary.noticeTypes[noticeType] ?? 0) < 1) fail("notice_type_missing", { noticeType, notices: summary.noticeTypes });
  }
  if (summary.paymentNotices !== 3) fail("payment_notice_count", { actual: summary.paymentNotices });
  for (const status of ["received", "applied", "rejected"]) {
    if ((summary.paymentNoticeStatuses[status] ?? 0) < 1) fail("payment_notice_status", { status, statuses: summary.paymentNoticeStatuses });
  }
  if (summary.contactInquiries !== 2) fail("contact_inquiry_count", { actual: summary.contactInquiries });
  if (summary.achAuthorizations < 2) fail("ach_authorization_count", { actual: summary.achAuthorizations });
  for (const status of ["pending", "approved", "paid"]) {
    if ((summary.disbursementStatuses[status] ?? 0) < 1) fail("disbursement_status", { status, statuses: summary.disbursementStatuses });
  }
  // Verify effective years span 2026 and 2027 and all contracts reconcile installments and policies.
  const yearRows = await tx.query(
    "SELECT DISTINCT effective_year FROM pf_contracts WHERE company_id = ? ORDER BY effective_year",
    [companyId],
  );
  const years = yearRows.map((row) => Number(row.effective_year));
  if (!years.includes(2026) || !years.includes(2027)) fail("effective_year_span", { years });
  const ctx = createPfExecutionContext(tx, {
    companyId: companyId,
    actorId: "seed_verify",
    actorRoles: ["pf_admin"],
    mfaVerifiedAt: DETERMINISTIC_NOW,
    operationId: "seed_verify",
    now: new Date(DETERMINISTIC_NOW),
  });
  const contractRows = await tx.query("SELECT * FROM pf_contracts WHERE company_id = ? ORDER BY id", [companyId]);
  for (const contract of contractRows) {
    const contractId = str(contract.id);
    const installments = await listContractInstallments(ctx, contractId);
    if (installments.length !== Number(contract.installment_count)) {
      fail("installment_count_mismatch", { contractId, expected: contract.installment_count, actual: installments.length });
    }
    let totalScheduled = rational(0n);
    for (const row of installments) totalScheduled = add(totalScheduled, row.scheduledTotal as Rational);
    if (!eq(totalScheduled, readRational(contract, "total_of_payments"))) {
      fail("installment_total_mismatch", { contractId, total: formatRationalDecimal(totalScheduled, 2) });
    }
    const policies = await listContractPolicies(ctx, contractId);
    if (policies.length < 1) fail("policy_missing", { contractId });
    let gross = rational(0n);
    let down = rational(0n);
    for (const policy of policies) {
      gross = add(gross, policy.grossPremium as Rational);
      down = add(down, policy.downPayment as Rational);
    }
    if (!eq(gross, readRational(contract, "gross_premium")) || !eq(down, readRational(contract, "down_payment"))) {
      fail("policy_premium_mismatch", { contractId });
    }
  }
}

async function seedInsideTransaction(
  tx: PfStoreTransaction,
  options: PelicanSeedOptions,
): Promise<{ summary: PelicanSeedSummary; alreadySeeded: boolean; forcedReseed: boolean }> {
  const companyId = options.companyId ?? PELICAN_COMPANY_ID;
  const companyName =
    options.companyName ??
    (companyId === PELICAN_COMPANY_ID ? PELICAN_COMPANY_NAME : EXAMPLE_PF_COMPANY_NAME);
  const bookId = options.bookId ?? PELICAN_BOOK_ID;
  const accountingPorts = options.accountingPorts;
  await assertNoNonDemoRows(tx, companyId);
  const demoRows = await countRows(tx, "pf_agencies", "WHERE company_id = ?", [companyId]);
  if (companyId === PELICAN_COMPANY_ID) {
    const marker = await readDemoMarker(tx);
    if (!marker.marked) {
      if (options.initDemo === true && demoRows === 0) {
        await writeDemoMetadata(tx);
      } else {
        conflict("Demo database is missing the explicit pf_demo_metadata marker; run initializeDemoDatabase / --init-demo on an empty database first", {
          reason: "demo_marker_missing",
        });
      }
    }
  }
  if (demoRows > 0) {
    if (options.ifAlreadySeeded === "verify") {
      await verifyCompleteness(tx, companyId, bookId, accountingPorts);
      return { summary: await summarize(tx, companyId, companyName, bookId), alreadySeeded: true, forcedReseed: false };
    }
    if (options.force !== true) {
      conflict("Pelican demo dataset is already seeded; pass force to re-seed", {
        reason: "demo_already_seeded",
      });
    }
    const cleanupOrder = [
      "pf_accounting_journal_links",
      "pf_contract_outbox_counters",
      "pf_contract_accounting_state",
      "pf_submission_audit_log",
      "pf_notices",
      "pf_payment_notices",
      "pf_contact_inquiries",
      "pf_ach_authorizations",
      "pf_servicing_events",
      "pf_carrier_disbursements",
      "pf_installments",
      "pf_policies",
      "pf_contracts",
      "pf_quotes",
      "pf_borrowers",
      "pf_carriers",
      "pf_agencies",
      "pf_jurisdiction_configs",
    ];
    for (const table of cleanupOrder) {
      await tx.execute(`DELETE FROM ${table} WHERE company_id = ?`, [companyId]);
    }
  }
  const baseNow = options.now ?? new Date(DETERMINISTIC_NOW);
  const vault = options.vault;
  let sequence = 0;
  const nextDate = (offsetSeconds = 0): Date => new Date(baseNow.getTime() + (sequence++) * 1000 + offsetSeconds * 1000);
  const demoExtras = { companyId, bookId, ...(accountingPorts !== undefined ? { accountingPorts } : {}) };
  const admin = (now: Date, idem?: string, mfa = true) =>
    demoCtx(tx, "demo_admin", ["pf_admin"], vault, now, { ...demoExtras, mfa, ...(idem ? { idempotencyKey: idem } : {}) });
  const underwriter = (now: Date, idem?: string) =>
    demoCtx(tx, "demo_underwriter", ["pf_underwriter"], vault, now, { ...demoExtras, ...(idem ? { idempotencyKey: idem } : {}) });
  const servicer = (now: Date, idem?: string, mfa = false) =>
    demoCtx(tx, "demo_servicer", ["pf_servicer"], vault, now, { ...demoExtras, mfa, ...(idem ? { idempotencyKey: idem } : {}) });

  const agencyIds: string[] = [];
  for (const agency of AGENCIES) {
    const created = await createAgency(admin(nextDate()), {
      agencyCode: agency.code,
      name: agency.name,
      stateCode: agency.state,
      licenseNumber: `DEMO-LIC-${agency.code}`,
      email: pelicanEmail(agency.code.toLowerCase()),
      phone: "555-0100",
      address: { line1: "100 Demo Plaza", city: agency.city, state: agency.state, zip: "00000" },
    });
    agencyIds.push(str(created.id));
  }
  const carrierIds: string[] = [];
  for (const carrier of CARRIERS) {
    const created = await createCarrier(admin(nextDate()), {
      carrierCode: carrier.code,
      name: carrier.name,
      carrierType: carrier.code === "CAR-ATCHAFALAYA" ? "mga" : "carrier",
      stateCode: carrier.state,
    });
    carrierIds.push(str(created.id));
  }

  const borrowers: string[] = [];
  const borrowersByAgency: string[][] = [[], [], [], []];
  for (let agencyIndex = 0; agencyIndex < AGENCIES.length; agencyIndex += 1) {
    const agency = AGENCIES[agencyIndex]!;
    for (let n = 1; n <= 7; n += 1) {
      const created = await createBorrower(admin(nextDate()), {
        agencyId: agencyIds[agencyIndex]!,
        borrowerCode: `${agency.code}-BR-${String(n).padStart(2, "0")}`,
        legalName: `Pelican Demo ${agency.state} Borrower ${String(n).padStart(2, "0")} LLC`,
        borrowerType: n % 2 === 0 ? "personal" : "commercial",
        stateCode: agency.state,
        tin: `DEMO-TIN-${agency.state}-${n}`,
        email: pelicanEmail(`borrower-${agency.state.toLowerCase()}-${n}`),
        phone: `555-02${String(n).padStart(2, "0")}`,
        address: { line1: `${n} Pelican Demo Way`, city: agency.city, state: agency.state, zip: "00000" },
      });
      borrowers.push(str(created.id));
      borrowersByAgency[agencyIndex]!.push(str(created.id));
    }
  }

  const createdByIndex = new Map<number, { quoteId: string; contractId: string; contractNumber: string; agencyId: string }>();
  const borrowerCursors = [0, 0, 0, 0];
  for (const spec of CONTRACT_SPECS) {
    const createdNow = nextDate();
    const agencyId = agencyIds[spec.agencyIndex]!;
    const agencyBorrowers = borrowersByAgency[spec.agencyIndex]!;
    const borrowerId = agencyBorrowers[borrowerCursors[spec.agencyIndex]! % agencyBorrowers.length]!;
    borrowerCursors[spec.agencyIndex]! += 1;
    const quoteInput = {
      jurisdictionCode: spec.jurisdictionCode,
      effectiveYear: spec.effectiveYear,
      effectiveDate: spec.effectiveDate,
      borrowerType: spec.borrowerType,
      grossPremium: money(spec.grossPremium),
      downPayment: money(spec.downPayment),
      installmentCount: spec.installmentCount,
      requestedAnnualRate: parseDecimalToRational(spec.requestedAnnualRate),
      originationFee: money(spec.originationFee),
      executionMode: "production",
      ...(spec.flExtra
        ? {
            instrumentClassification: spec.flExtra.instrumentClassification,
            ...(spec.flExtra.taxableObligation !== undefined
              ? { taxableObligation: money(spec.flExtra.taxableObligation) }
              : {}),
            ...(spec.flExtra.docStampTaxMode !== undefined
              ? { docStampTaxMode: spec.flExtra.docStampTaxMode }
              : {}),
          }
        : {}),
    };
    const quote = await createQuote(underwriter(createdNow), {
      ...quoteInput,
      agencyId,
      borrowerId,
      quoteNumber: `PEL-Q-${String(spec.index).padStart(3, "0")}`,
    });
    const quoteId = str(quote.id);
    const gross = money(spec.grossPremium);
    const down = money(spec.downPayment);
    const policies: Record<string, unknown>[] = [];
    const policyCount = spec.carrierIndexes.length;
    if (policyCount === 1) {
      policies.push({
        carrierId: carrierIds[spec.carrierIndexes[0]!],
        policyNumber: `PEL-POL-${String(spec.index).padStart(3, "0")}-A`,
        lineOfBusiness: spec.lineOfBusiness,
        effectiveDate: spec.effectiveDate,
        expirationDate: `${spec.effectiveYear}-12-31`,
        grossPremium: gross,
        downPayment: down,
        minimumEarnedPct: rational(0n),
      });
    } else {
      // Split cleanly in cents; specs with multi-policy use even-dollar amounts.
      const firstGross = rational(gross.num / 2n, gross.denom);
      const secondGross = rational(gross.num - firstGross.num, gross.denom);
      const firstDown = rational(down.num / 2n, down.denom);
      const secondDown = rational(down.num - firstDown.num, down.denom);
      spec.carrierIndexes.forEach((carrierIndex, idx) => {
        policies.push({
          carrierId: carrierIds[carrierIndex]!,
          policyNumber: `PEL-POL-${String(spec.index).padStart(3, "0")}-${idx === 0 ? "A" : "B"}`,
          lineOfBusiness: spec.lineOfBusiness,
          effectiveDate: spec.effectiveDate,
          expirationDate: `${spec.effectiveYear}-12-31`,
          grossPremium: idx === 0 ? firstGross : secondGross,
          downPayment: idx === 0 ? firstDown : secondDown,
          minimumEarnedPct: rational(0n),
        });
      });
    }
    const contractNumber = `PEL-C-${String(spec.index).padStart(3, "0")}`;
    const contract = await convertQuoteToContract(underwriter(nextDate()), {
      quoteId,
      contractNumber,
      idempotencyKey: `pelican-convert-${spec.index}`,
      policies,
    });
    const contractId = str(contract.id);
    createdByIndex.set(spec.index, { quoteId, contractId, contractNumber, agencyId });

    const fundedAt = new Date(`${spec.effectiveDate}T09:00:00.000Z`);
    const scheduledDisbursementDate = new Date(fundedAt.getTime() + 86_400_000).toISOString().slice(0, 10);

    if (spec.lifecycle !== "draft") {
      await submitContractForFunding(underwriter(nextDate()), contractId, Number(contract.version));
    }
    if (!["draft", "pending_funding"].includes(spec.lifecycle)) {
      await fundContract(
        servicer(nextDate(), `pelican-fund-${spec.index}`, true),
        {
          contractId,
          expectedVersion: Number(contract.version) + 1,
          fundedAt: fundedAt.toISOString(),
          disbursementMethod: spec.index % 3 === 0 ? "wire" : spec.index % 2 === 0 ? "check" : "ach",
          scheduledDisbursementDate,
        },
      );

      if (spec.lifecycle === "active_partial") {
        const partialAmounts: Record<number, string> = {
          6: "100.00",
          7: "120.00",
          8: "80.00",
          9: "70.00",
        };
        await postPayment(
          servicer(nextDate(), `pelican-partial-${spec.index}`),
          {
            contractId,
            amount: money(partialAmounts[spec.index] ?? "50.00"),
            effectiveDate: `${spec.effectiveDate.slice(0, 8)}20`,
            paymentMethod: "ach",
            reference: `DEMO-PARTIAL-${spec.index}`,
          },
        );
      }

      if (spec.lifecycle === "delinquent") {
        const lateAsOf: Record<number, string> = {
          10: "2026-03-20",
          11: "2026-03-15",
          12: "2026-03-25",
        };
        await assessLateFee(
          servicer(nextDate(), `pelican-late-${spec.index}`),
          {
            contractId,
            installmentNo: 1,
            asOfDate: lateAsOf[spec.index] ?? "2026-03-20",
          },
        );
      }

      if (spec.lifecycle === "intent_to_cancel" || spec.lifecycle === "cancelled") {
        await issueNotice(servicer(nextDate()), { contractId, noticeType: "intent_to_cancel" });
        await tx.execute(
          "UPDATE pf_contracts SET status = 'notice_of_intent', version = version + 1, updated_at = ? WHERE id = ? AND company_id = ?",
          [nextDate().toISOString(), contractId, companyId],
        );
      }

      if (spec.lifecycle === "cancelled") {
        await issueNotice(servicer(nextDate()), { contractId, noticeType: "cancellation" });
        const latest = (
          await tx.query("SELECT version FROM pf_contracts WHERE id = ? AND company_id = ?", [contractId, companyId])
        )[0]!;
        const cancellationDate = spec.index === 15 ? "2026-04-01" : "2026-08-01";
        const fee = money(spec.index === 15 ? "25.00" : "15.00");
        await cancelContract(admin(nextDate(), `pelican-cancel-${spec.index}`, true), {
          contractId,
          expectedVersion: Number(latest.version),
          cancellationDate,
          cancellationFee: fee,
        });
      }

      if (spec.lifecycle === "paid_off") {
        const latestContract = (
          await tx.query("SELECT * FROM pf_contracts WHERE id = ? AND company_id = ?", [contractId, companyId])
        )[0]!;
        const total = readRational(latestContract, "total_of_payments");
        await postPayment(servicer(nextDate(), `pelican-paidoff-${spec.index}`), {
          contractId,
          amount: total,
          effectiveDate: `${spec.effectiveDate.slice(0, 8)}28`,
          paymentMethod: "ach",
          reference: `DEMO-PAYOFF-${spec.index}`,
        });
      }
    }
  }

  // Issue all six statutory notice types on appropriate contracts.
  for (const notice of [
    { contractIndex: 19, type: "agreement" },
    { contractIndex: 20, type: "notice_of_acceptance" },
    { contractIndex: 23, type: "coupon_sheet" },
    { contractIndex: 16, type: "reinstatement_request" },
  ] as const) {
    const target = createdByIndex.get(notice.contractIndex)!;
    await issueNotice(servicer(nextDate()), { contractId: target.contractId, noticeType: notice.type });
  }

  // Approve one generated disbursement and pay another so all statuses appear.
  const targetDisbContract = createdByIndex.get(26)!;
  const disbursements = await listDisbursements(servicer(nextDate()), { contractId: targetDisbContract.contractId });
  if (disbursements.length >= 2) {
    const first = disbursements[0]!;
    const approved = await approveDisbursement(admin(nextDate()), {
      disbursementId: first.id,
      expectedVersion: first.version,
    });
    const second = disbursements[1]!;
    const approvedSecond = await approveDisbursement(admin(nextDate()), {
      disbursementId: second.id,
      expectedVersion: second.version,
    });
    await payDisbursement(
      admin(nextDate(), `pelican-disb-pay-${str(approvedSecond.id)}`, true),
      {
        disbursementId: approvedSecond.id,
        expectedVersion: approvedSecond.version,
        paidAt: "2026-09-01T12:00:00.000Z",
        referenceNumber: "DEMO-ACH-DISB-001",
      },
    );
    void approved;
  }

  // ACH authorizations: one active and one revoked.
  const authContract = createdByIndex.get(19)!;
  const activeAuth = await recordAchAuthorization(servicer(nextDate()), {
    contractId: authContract.contractId,
    authorizationMethod: "web_portal",
    consentVersion: "1.0",
    consentText: "Demo ACH authorization consent for scheduled premium finance payments.",
  });
  const revokeContract = createdByIndex.get(20)!;
  const revokedAuth = await recordAchAuthorization(servicer(nextDate()), {
    contractId: revokeContract.contractId,
    authorizationMethod: "signed_form",
    consentVersion: "1.0",
    consentText: "Demo ACH authorization consent later revoked.",
  });
  await revokeAchAuthorization(servicer(nextDate()), str(revokedAuth.id));

  // Three incoming payment notices: received, applied, rejected.
  const receivedTarget = createdByIndex.get(19)!;
  await submitPaymentNotice(servicer(nextDate()), {
    contractId: receivedTarget.contractId,
    dataClassification: "ach_payment_notice",
    amount: money("25.00"),
    routingNumber: "021000021",
    accountNumber: "1234567890",
    payerName: "Pelican Demo Payer One",
    achAuthorizationId: activeAuth.id,
    idempotencyKey: "pelican-payment-notice-received",
  });

  const appliedTarget = createdByIndex.get(7)!;
  const toApply = await submitPaymentNotice(servicer(nextDate()), {
    contractId: appliedTarget.contractId,
    dataClassification: "ach_payment_notice",
    amount: money("30.00"),
    routingNumber: "021000021",
    accountNumber: "1234567891",
    payerName: "Pelican Demo Payer Two",
    consentVersion: "1.0",
    consentText: "Demo ACH notice consent for one-time payment notice.",
    idempotencyKey: "pelican-payment-notice-applied",
  });
  await applyPaymentNotice(servicer(nextDate(), "pelican-apply-notice"), str(toApply.id), {
    effectiveDate: "2026-05-01",
    idempotencyKey: "pelican-apply-notice",
  });

  const rejectedTarget = createdByIndex.get(8)!;
  const toReject = await submitPaymentNotice(servicer(nextDate()), {
    contractId: rejectedTarget.contractId,
    dataClassification: "check_notice",
    amount: money("20.00"),
    payerName: "Pelican Demo Payer Three",
    idempotencyKey: "pelican-payment-notice-rejected",
  });
  await rejectPaymentNotice(servicer(nextDate()), str(toReject.id), {
    reason: "Demo rejection for queue coverage",
  });

  // Two encrypted contact inquiries.
  await submitContactInquiry(servicer(nextDate()), {
    inquiryType: "general",
    contactName: "Demo Contact One",
    email: pelicanEmail("contact-one"),
    phone: "555-0301",
    message: "Demo question about premium finance payment schedules.",
  });
  await submitContactInquiry(servicer(nextDate()), {
    inquiryType: "quote_request",
    contactName: "Demo Contact Two",
    email: pelicanEmail("contact-two"),
    phone: "555-0302",
    message: "Demo request for commercial property coverage financing.",
  });

  await verifyCompleteness(tx, companyId, bookId, accountingPorts);
  return { summary: await summarize(tx, companyId, companyName, bookId), alreadySeeded: false, forcedReseed: options.force === true };
}

/**
 * Seed the deterministic 28-contract Pelican Premium Finance demo dataset.
 * The whole operation is transactional: a failed or interrupted seed rolls back
 * cleanly. `force: true` is only permitted when every existing pf_* row belongs
 * to the demo company; any non-demo row fails closed.
 */
export async function seedPelicanSampleData(
  driver: PfStoreDriver,
  options: PelicanSeedOptions = {},
): Promise<PelicanSeedSummary> {
  if (!driver || typeof driver.withTransaction !== "function") {
    throw new PfError("E_PF_CLI_ARGS", "seedPelicanSampleData requires a store driver", {
      reason: "invalid_driver",
    });
  }
  const outcome = await withDeterministicIds(() =>
    driver.withTransaction(async (tx) => seedInsideTransaction(tx, options)),
  );
  return {
    ...outcome.summary,
    ...(outcome.alreadySeeded ? { alreadySeeded: true } : {}),
    ...(outcome.forcedReseed ? { forcedReseed: true } : {}),
  };
}

export interface SeedExamplePfResult extends PelicanSeedSummary {}

function adaptExampleDriver(input: any): { driver: PfStoreDriver; owns: boolean; accountingPorts?: PfAccountingPorts; bookId?: string; companyId?: string } {
  // A PF execution context: seed inside its existing transaction.
  if (input && typeof input === "object" && input.tx && typeof input.tx.query === "function" && typeof input.tx.execute === "function") {
    const driver: PfStoreDriver = {
      engineName: input.tx.engineName,
      query: (sql, params) => input.tx.query(sql, params),
      execute: (sql, params) => input.tx.execute(sql, params),
      withTransaction: async (fn) => fn(input.tx),
      close: async () => undefined,
    };
    return {
      driver,
      owns: false,
      ...(input.bookId !== undefined ? { bookId: String(input.bookId) } : {}),
      ...(input.companyId !== undefined ? { companyId: String(input.companyId) } : {}),
      ...(input.accountingPorts !== undefined ? { accountingPorts: input.accountingPorts as PfAccountingPorts } : {}),
    };
  }
  if (input && typeof input === "object" && typeof input.withTransaction === "function") {
    const looksLikeHostDriver =
      typeof (input as any).bindingName === "string" || typeof (input as any).schemaVersion === "function";
    if (looksLikeHostDriver) {
      const wrapped = wrapHostTransaction(input as Record<string, unknown>);
      const driver: PfStoreDriver = {
        engineName: wrapped.engineName,
        query: (sql, params) => wrapped.query(sql, params),
        execute: (sql, params) => wrapped.execute(sql, params),
        withTransaction: (fn) =>
          input.withTransaction(async (tx: any) => fn(wrapHostTransaction(tx))),
        close: async () => input.close?.(),
      };
      return { driver, owns: false };
    }
    const maybePorts =
      input.accountingPorts ??
      (typeof input.ledgerPost === "object" || typeof input.enqueueOutboxJournal === "function" || typeof input.enqueueOutboxJournal === "object"
        ? {
            ...(input.ledgerPost ? { ledgerPost: input.ledgerPost } : {}),
            ...(input.enqueueOutboxJournal ? { enqueueOutboxJournal: input.enqueueOutboxJournal } : {}),
          }
        : undefined);
    return {
      driver: input as PfStoreDriver,
      owns: false,
      ...(maybePorts ? { accountingPorts: maybePorts } : {}),
      ...(input.accountingBookId ? { bookId: String(input.accountingBookId) } : {}),
      ...(input.companyId ? { companyId: String(input.companyId) } : {}),
    };
  }
  if (input && typeof input === "object" && input.driver && typeof input.driver.withTransaction === "function") {
    const adapted = adaptExampleDriver(input.driver);
    return {
      ...adapted,
      ...(input.bookId !== undefined ? { bookId: String(input.bookId) } : {}),
      ...(input.companyId !== undefined ? { companyId: String(input.companyId) } : {}),
      ...(input.ports !== undefined
        ? { accountingPorts: input.ports as PfAccountingPorts }
        : input.accountingPorts !== undefined
          ? { accountingPorts: input.accountingPorts as PfAccountingPorts }
          : adapted.accountingPorts !== undefined
            ? { accountingPorts: adapted.accountingPorts }
            : {}),
    };
  }
  throw new PfError("E_PF_CLI_ARGS", "seedExamplePfCompany requires a store driver or execution context", {
    reason: "invalid_driver",
  });
}

/**
 * Seed the reserved Mode A demo company `example-pf-company` with the
 * deterministic 28-contract dataset, using the caller's PF database /
 * accounting ports (Mode A host ledgerPost or Mode B outbox). The caller is
 * responsible for creating the company/book and applying
 * `us-premium-finance-gaap` when invoked inside a Mode A host.
 */
export async function seedExamplePfCompany(
  ctxOrDriver: any,
  options: SeedExamplePfOptions = {},
): Promise<SeedExamplePfResult> {
  const adapted = adaptExampleDriver(ctxOrDriver);
  const companyId = options.companyId ?? adapted.companyId ?? EXAMPLE_PF_COMPANY_ID;
  if (companyId !== EXAMPLE_PF_COMPANY_ID) {
    throw new PfError("E_PF_CLI_ARGS", "seedExamplePfCompany must use the reserved example-pf-company id", {
      field: "companyId",
      reason: "invalid_demo_company_id",
    });
  }
  const accountingPorts = options.accountingPorts ?? adapted.accountingPorts;
  const bookId = options.bookId ?? adapted.bookId ?? PELICAN_BOOK_ID;
  const outcome = await withDeterministicIds(() =>
    adapted.driver.withTransaction(async (tx) =>
      seedInsideTransaction(tx, {
        ...options,
        companyId,
        companyName: options.companyName ?? EXAMPLE_PF_COMPANY_NAME,
        bookId,
        ...(accountingPorts !== undefined ? { accountingPorts } : {}),
      }),
    ),
  );
  return {
    ...outcome.summary,
    ...(outcome.alreadySeeded ? { alreadySeeded: true } : {}),
    ...(outcome.forcedReseed ? { forcedReseed: true } : {}),
  };
}
