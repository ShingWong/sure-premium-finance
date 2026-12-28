// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — premium finance domain table specifications.
// All monetary and rate values use exact integer rational pairs (*_num / *_denom)
// with strictly positive denominators. No REAL or FLOAT columns exist.

export type PfCanonicalType = "text" | "bigint" | "integer" | "boolean" | "json" | "timestamp";

export interface PfColumnSpec {
  readonly name: string;
  readonly type: PfCanonicalType;
  readonly nullable?: boolean;
  readonly primaryKey?: boolean;
  readonly unique?: boolean;
  readonly default?: string | number | boolean;
  readonly references?: { readonly table: string; readonly column: string; readonly onDelete?: "CASCADE" | "RESTRICT" | "SET NULL" };
  readonly check?: string;
  readonly enumValues?: readonly string[];
  readonly comment?: string;
}

export interface PfIndexSpec {
  readonly columns: readonly string[];
  readonly unique?: boolean;
  readonly where?: string;
  readonly name?: string;
  readonly kind?: "btree" | "partial" | "expression" | "fts";
}

export interface PfTableSpec {
  readonly name: string;
  readonly module: "premium-finance";
  readonly description: string;
  readonly columns: readonly PfColumnSpec[];
  readonly indexes?: readonly PfIndexSpec[];
}

export const PF_TABLE_PREFIX = "pf_" as const;
export const PF_SCHEMA_VERSION = 1 as const;

const T = (name: string, extra: Partial<PfColumnSpec> = {}): PfColumnSpec => ({ name, type: "text", ...extra });
const BIG = (name: string, extra: Partial<PfColumnSpec> = {}): PfColumnSpec => ({ name, type: "bigint", ...extra });
const INT = (name: string, extra: Partial<PfColumnSpec> = {}): PfColumnSpec => ({ name, type: "integer", ...extra });
const JSONT = (name: string, extra: Partial<PfColumnSpec> = {}): PfColumnSpec => ({ name, type: "json", ...extra });
const TS = (name: string, extra: Partial<PfColumnSpec> = {}): PfColumnSpec => ({ name, type: "timestamp", ...extra });
const PK = (): PfColumnSpec => ({ name: "id", type: "text", primaryKey: true });
const VERSION = (): PfColumnSpec => ({ name: "version", type: "integer", default: 1 });
const CREATED = (): PfColumnSpec => TS("created_at");
const UPDATED = (): PfColumnSpec => TS("updated_at");

function rationalColumns(base: string): PfColumnSpec[] {
  return [
    BIG(`${base}_num`, { default: 0 }),
    BIG(`${base}_denom`, { default: 1, check: `${base}_denom > 0` }),
  ];
}

export const PF_TABLES: readonly PfTableSpec[] = Object.freeze([
  {
    name: "pf_agencies",
    module: "premium-finance",
    description: "Premium finance agency/tenant producer records.",
    columns: [
      PK(),
      T("company_id"),
      T("agency_code"),
      T("name"),
      T("license_number", { nullable: true }),
      T("state_code"),
      T("email_enc", { nullable: true }),
      T("phone_enc", { nullable: true }),
      T("address_json_enc", { nullable: true }),
      T("pii_key_id", { nullable: true }),
      T("status", { enumValues: ["active", "suspended", "inactive"] }),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [{ columns: ["company_id", "agency_code"], unique: true }],
  },
  {
    name: "pf_carriers",
    module: "premium-finance",
    description: "Insurance carrier, MGA and general-agent reference records.",
    columns: [
      PK(),
      T("company_id"),
      T("carrier_code"),
      T("name"),
      T("carrier_type", { enumValues: ["carrier", "mga", "general_agent"] }),
      T("naic_code", { nullable: true }),
      T("state_code", { nullable: true }),
      T("status", { enumValues: ["active", "inactive"] }),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [{ columns: ["company_id", "carrier_code"], unique: true }],
  },
  {
    name: "pf_borrowers",
    module: "premium-finance",
    description: "Insured borrower records with encrypted PII envelopes.",
    columns: [
      PK(),
      T("company_id"),
      T("agency_id", { references: { table: "pf_agencies", column: "id" } }),
      T("borrower_code"),
      T("legal_name"),
      T("borrower_type", { enumValues: ["commercial", "personal"] }),
      T("state_code"),
      T("tin_enc", { nullable: true }),
      T("email_enc", { nullable: true }),
      T("phone_enc", { nullable: true }),
      T("address_json_enc", { nullable: true }),
      T("pii_key_id", { nullable: true }),
      T("status", { enumValues: ["active", "inactive"] }),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [{ columns: ["company_id", "borrower_code"], unique: true }],
  },
  {
    name: "pf_jurisdiction_configs",
    module: "premium-finance",
    description: "Versioned approved statutory configuration per jurisdiction and effective year.",
    columns: [
      PK(),
      T("company_id"),
      T("jurisdiction_code", { enumValues: ["US-LA", "US-MS", "US-TX", "US-FL", "US-GENERIC"] }),
      INT("effective_year"),
      INT("approved_config_acknowledged", { default: 0 }),
      JSONT("config_json"),
      INT("enabled", { default: 1 }),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [{ columns: ["company_id", "jurisdiction_code", "effective_year"], unique: true }],
  },
  {
    name: "pf_quotes",
    module: "premium-finance",
    description: "Premium finance quote calculations with frozen rule snapshots and APR.",
    columns: [
      PK(),
      T("company_id"),
      T("agency_id", { references: { table: "pf_agencies", column: "id" } }),
      T("borrower_id", { nullable: true, references: { table: "pf_borrowers", column: "id" } }),
      T("quote_number"),
      T("jurisdiction_code"),
      INT("effective_year"),
      T("rule_version"),
      JSONT("rule_params_snapshot_json"),
      T("instrument_classification", {
        enumValues: ["taxable_written_obligation", "exempt_instrument", "non_fl_execution"],
      }),
      ...rationalColumns("gross_premium"),
      ...rationalColumns("down_payment"),
      ...rationalColumns("amount_financed"),
      ...rationalColumns("taxable_obligation"),
      ...rationalColumns("doc_stamp_tax"),
      ...rationalColumns("origination_fee"),
      ...rationalColumns("finance_charge"),
      ...rationalColumns("total_of_payments"),
      ...rationalColumns("apr"),
      INT("installment_count"),
      T("first_due_date"),
      T("status", { enumValues: ["draft", "quoted", "converted", "expired"] }),
      T("created_by", { nullable: true }),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [{ columns: ["company_id", "quote_number"], unique: true }],
  },
  {
    name: "pf_contracts",
    module: "premium-finance",
    description: "Financed premium contracts with exact rational balances and status lifecycle.",
    columns: [
      PK(),
      T("company_id"),
      T("agency_id", { references: { table: "pf_agencies", column: "id" } }),
      T("borrower_id", { references: { table: "pf_borrowers", column: "id" } }),
      T("quote_id", { nullable: true, references: { table: "pf_quotes", column: "id" } }),
      T("contract_number"),
      T("jurisdiction_code"),
      INT("effective_year"),
      T("rule_version"),
      JSONT("rule_params_snapshot_json"),
      T("instrument_classification", {
        enumValues: ["taxable_written_obligation", "exempt_instrument", "non_fl_execution"],
      }),
      ...rationalColumns("gross_premium"),
      ...rationalColumns("down_payment"),
      ...rationalColumns("amount_financed"),
      ...rationalColumns("doc_stamp_tax"),
      ...rationalColumns("origination_fee"),
      ...rationalColumns("finance_charge"),
      ...rationalColumns("total_of_payments"),
      ...rationalColumns("apr"),
      ...rationalColumns("principal_balance"),
      ...rationalColumns("unearned_interest"),
      INT("installment_count"),
      T("first_due_date"),
      T("effective_date"),
      T("funded_at", { nullable: true }),
      T("status", {
        enumValues: [
          "draft",
          "pending_funding",
          "active",
          "delinquent",
          "notice_of_intent",
          "cancelled",
          "paid_off",
          "defaulted",
        ],
      }),
      T("idempotency_key", { nullable: true }),
      T("created_by", { nullable: true }),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [
      { columns: ["company_id", "contract_number"], unique: true },
      { columns: ["company_id", "idempotency_key"], unique: true, where: "idempotency_key IS NOT NULL", kind: "partial" },
    ],
  },
  {
    name: "pf_policies",
    module: "premium-finance",
    description: "Insurance policies financed under a premium finance contract.",
    columns: [
      PK(),
      T("company_id"),
      T("contract_id", { references: { table: "pf_contracts", column: "id" } }),
      T("carrier_id", { references: { table: "pf_carriers", column: "id" } }),
      T("mga_carrier_id", { nullable: true, references: { table: "pf_carriers", column: "id" } }),
      T("policy_number"),
      T("line_of_business"),
      T("effective_date"),
      T("expiration_date"),
      ...rationalColumns("gross_premium"),
      ...rationalColumns("down_payment"),
      ...rationalColumns("minimum_earned_pct"),
      T("status", { enumValues: ["active", "endorsed", "cancelled", "reinstated"] }),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [{ columns: ["company_id", "contract_id"] }],
  },
  {
    name: "pf_installments",
    module: "premium-finance",
    description: "Scheduled and paid installment lines for premium finance contracts.",
    columns: [
      PK(),
      T("company_id"),
      T("contract_id", { references: { table: "pf_contracts", column: "id" } }),
      INT("installment_no"),
      T("due_date"),
      ...rationalColumns("scheduled_principal"),
      ...rationalColumns("scheduled_interest"),
      ...rationalColumns("scheduled_total"),
      ...rationalColumns("paid_principal"),
      ...rationalColumns("paid_interest"),
      ...rationalColumns("late_fee"),
      T("status", { enumValues: ["scheduled", "partial", "paid", "late", "waived", "cancelled"] }),
      T("paid_at", { nullable: true }),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [
      { columns: ["contract_id", "installment_no"], unique: true },
      { columns: ["company_id", "due_date", "status"] },
    ],
  },
  {
    name: "pf_servicing_events",
    module: "premium-finance",
    description: "Idempotent servicing event ledger with GL transaction linkage.",
    columns: [
      PK(),
      T("company_id"),
      T("contract_id", { references: { table: "pf_contracts", column: "id" } }),
      T("event_type", {
        enumValues: [
          "contract.funded",
          "payment.received",
          "payment.reversed",
          "late_fee.assessed",
          "interest.earned",
          "cancellation.refund",
          "payoff.settled",
          "disbursement.paid",
          "upfront.collected",
          "borrower.refund",
        ],
      }),
      T("source_event_id"),
      T("idempotency_key"),
      T("effective_date"),
      ...rationalColumns("amount"),
      JSONT("payload_json"),
      T("gl_tx_id", { nullable: true }),
      T("created_by", { nullable: true }),
      CREATED(),
    ],
    indexes: [
      { columns: ["company_id", "source_event_id"], unique: true },
      { columns: ["company_id", "idempotency_key"], unique: true },
      { columns: ["company_id", "contract_id", "effective_date"] },
    ],
  },
  {
    name: "pf_carrier_disbursements",
    module: "premium-finance",
    description: "Carrier premium disbursement instructions and status.",
    columns: [
      PK(),
      T("company_id"),
      T("contract_id", { references: { table: "pf_contracts", column: "id" } }),
      T("carrier_id", { references: { table: "pf_carriers", column: "id" } }),
      T("disbursement_method", { enumValues: ["ach", "check", "wire"] }),
      ...rationalColumns("amount"),
      T("scheduled_date"),
      T("paid_at", { nullable: true }),
      T("reference_number", { nullable: true }),
      T("status", { enumValues: ["pending", "approved", "paid", "voided"] }),
      T("idempotency_key", { nullable: true }),
      T("created_by", { nullable: true }),
      T("approved_by", { nullable: true }),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [
      {
        columns: ["company_id", "idempotency_key"],
        unique: true,
        where: "idempotency_key IS NOT NULL",
        kind: "partial",
      },
    ],
  },
  {
    name: "pf_ach_authorizations",
    module: "premium-finance",
    description: "Consent and revocation records for ACH payment authorizations.",
    columns: [
      PK(),
      T("company_id"),
      T("contract_id", { references: { table: "pf_contracts", column: "id" } }),
      T("borrower_id", { references: { table: "pf_borrowers", column: "id" } }),
      T("authorization_method", { enumValues: ["web_portal", "public_notice", "signed_form"] }),
      T("consent_version"),
      T("consent_text_sha256"),
      T("authorized_at"),
      T("client_ip_hash"),
      T("revoked_at", { nullable: true }),
      CREATED(),
    ],
    indexes: [{ columns: ["company_id", "contract_id"] }],
  },
  {
    name: "pf_payment_notices",
    module: "premium-finance",
    description: "ACH/check payment notices with encrypted bank details and retention controls.",
    columns: [
      PK(),
      T("company_id"),
      T("contract_id", { nullable: true, references: { table: "pf_contracts", column: "id" } }),
      T("account_lookup_token_hash"),
      T("ach_authorization_id", { nullable: true, references: { table: "pf_ach_authorizations", column: "id" } }),
      T("data_classification", { enumValues: ["ach_payment_notice", "check_notice"] }),
      ...rationalColumns("amount"),
      T("routing_enc", { nullable: true }),
      T("account_enc", { nullable: true }),
      T("account_last4", { nullable: true }),
      T("payer_name_enc", { nullable: true }),
      T("pii_key_id", { nullable: true }),
      T("retention_expires_at"),
      T("redacted_at", { nullable: true }),
      T("status", { enumValues: ["received", "verified", "applied", "rejected", "redacted"] }),
      T("idempotency_key"),
      CREATED(),
      UPDATED(),
    ],
    indexes: [
      { columns: ["company_id", "idempotency_key"], unique: true },
      { columns: ["company_id", "status", "retention_expires_at"] },
    ],
  },
  {
    name: "pf_notices",
    module: "premium-finance",
    description: "Rendered statutory notices and corresponding jurisdiction snapshots.",
    columns: [
      PK(),
      T("company_id"),
      T("contract_id", { references: { table: "pf_contracts", column: "id" } }),
      T("notice_type", {
        enumValues: [
          "agreement",
          "notice_of_acceptance",
          "coupon_sheet",
          "intent_to_cancel",
          "cancellation",
          "reinstatement_request",
        ],
      }),
      T("template_version"),
      T("jurisdiction_code"),
      JSONT("snapshot_json"),
      T("rendered_sha256"),
      T("issued_at"),
      T("sent_at", { nullable: true }),
      T("created_by", { nullable: true }),
      CREATED(),
    ],
    indexes: [{ columns: ["company_id", "contract_id", "notice_type"] }],
  },
  {
    name: "pf_contact_inquiries",
    module: "premium-finance",
    description: "Encrypted and retention-bounded public contact inquiries.",
    columns: [
      PK(),
      T("company_id"),
      T("inquiry_type", { enumValues: ["general", "quote_request", "agency_onboarding", "billing"] }),
      T("contact_name_enc", { nullable: true }),
      T("email_enc", { nullable: true }),
      T("phone_enc", { nullable: true }),
      T("message_enc", { nullable: true }),
      T("pii_key_id", { nullable: true }),
      T("retention_expires_at"),
      T("redacted_at", { nullable: true }),
      T("status", { enumValues: ["new", "reviewed", "closed", "redacted"] }),
      CREATED(),
      UPDATED(),
    ],
    indexes: [{ columns: ["company_id", "status", "retention_expires_at"] }],
  },
  {
    name: "pf_submission_audit_log",
    module: "premium-finance",
    description: "PII-redacted public submission audit trail.",
    columns: [
      PK(),
      T("company_id"),
      T("submission_type", { enumValues: ["payment_notice", "contact_inquiry", "account_lookup"] }),
      T("submission_id", { nullable: true }),
      T("client_ip_hash"),
      T("event_type"),
      JSONT("redacted_summary_json"),
      CREATED(),
    ],
    indexes: [{ columns: ["company_id", "created_at"] }],
  },
  {
    name: "pf_contract_accounting_state",
    module: "premium-finance",
    description: "Authoritative persisted PF subledger control balances for double-entry accounting reconciliation.",
    columns: [
      PK(),
      T("company_id"),
      T("book_id"),
      T("contract_id"),
      ...rationalColumns("receivable"),
      ...rationalColumns("unearned_interest"),
      ...rationalColumns("late_fees"),
      ...rationalColumns("upfront_receivable"),
      ...rationalColumns("upfront_collected"),
      ...rationalColumns("carrier_payable"),
      ...rationalColumns("credit_payable"),
      VERSION(),
      CREATED(),
      UPDATED(),
    ],
    indexes: [{ columns: ["company_id", "book_id", "contract_id"], unique: true }],
  },
  {
    name: "pf_contract_outbox_counters",
    module: "premium-finance",
    description: "Atomic per-contract journal sequence counters for deterministic ordered outbox delivery.",
    columns: [
      PK(),
      T("company_id"),
      T("book_id"),
      T("contract_id"),
      INT("last_seq", { default: 0 }),
      UPDATED(),
    ],
    indexes: [{ columns: ["company_id", "book_id", "contract_id"], unique: true }],
  },
  {
    name: "pf_accounting_journal_links",
    module: "premium-finance",
    description: "Mapping from PF servicing journal events to canonical GL/outbox source events and per-contract sequence numbers.",
    columns: [
      PK(),
      T("company_id"),
      T("book_id"),
      T("vertical_id"),
      T("source_event_id"),
      T("idempotency_key"),
      T("payload_sha256"),
      T("contract_id"),
      INT("contract_seq"),
      T("transaction_id", { nullable: true }),
      CREATED(),
    ],
    indexes: [
      { columns: ["company_id", "book_id", "vertical_id", "source_event_id"], unique: true },
      { columns: ["company_id", "book_id", "idempotency_key"], unique: true },
      { columns: ["company_id", "book_id", "contract_id", "contract_seq"], unique: true },
    ],
  },
]);

export const PF_TABLE_NAMES: readonly string[] = Object.freeze(PF_TABLES.map((table) => table.name));
