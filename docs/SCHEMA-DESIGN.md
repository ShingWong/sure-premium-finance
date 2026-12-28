<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# Schema Design — `pf_*` Cross-Engine Model

All 18 domain tables use the `pf_` prefix, `company_id` tenant scoping, exact integer rational pairs for every monetary and rate value (`*_num` / `*_denom`, `CHECK (*_denom > 0)`), enum `CHECK` constraints and no `REAL`/`FLOAT` columns. Mutable aggregate tables carry optimistic `version` columns where required.

## Tables

1. **`pf_agencies`** — agency code unique per company, license/state, encrypted contact fields and PII key id, status `active|suspended|inactive`.
2. **`pf_carriers`** — carrier/MGA/general-agent reference code and type, optional NAIC code, status `active|inactive`.
3. **`pf_borrowers`** — borrower code, agency reference, legal name/type/state, encrypted TIN/contact/address and PII key id.
4. **`pf_jurisdiction_configs`** — jurisdiction (`US-LA|US-MS|US-TX|US-FL|US-GENERIC`), effective year, approval acknowledgement, config JSON and enabled flag; unique per company/jurisdiction/year.
5. **`pf_quotes`** — quote number, rule snapshot, instrument classification and exact-rational premium, down payment, financed amount, taxable obligation, doc stamp tax, origination fee, finance charge, total payments and APR.
6. **`pf_contracts`** — converted contract with quote link, rule snapshot, exact-rational balances/unearned interest, lifecycle status, partial unique idempotency key and contract number uniqueness.
7. **`pf_policies`** — financed policies linked to contract and carrier/MGA with premium, down payment and minimum earned percentage rationals.
8. **`pf_installments`** — scheduled/paid principal, interest, total and late fee rationals with due date/status and unique contract installment number.
9. **`pf_servicing_events`** — idempotent event ledger with event type, source event/idempotency uniqueness, amount rational, payload JSON and optional GL transaction id.
10. **`pf_carrier_disbursements`** — ACH/check/wire premium disbursement instructions with amount rational, schedule, references, approval and status.
11. **`pf_ach_authorizations`** — borrower ACH consent version/hash, authorized/revoked timestamps and hashed client IP.
12. **`pf_payment_notices`** — ACH/check payment notices with lookup token hash, encrypted bank details, last4, retention expiry, redaction timestamp and idempotency key.
13. **`pf_notices`** — rendered notice snapshots for agreements, acceptance, coupon sheets, cancellation and reinstatement notices.
14. **`pf_contact_inquiries`** — encrypted contact form inquiries with PII key id, retention expiry and status.
15. **`pf_submission_audit_log`** — PII-redacted public submission audit entries with hashed client IP and summary JSON.
16. **`pf_contract_accounting_state`** — persisted per-contract PF subledger control balances (`1200`/`1210`/`1220`/`1230`/`2100`/`2200`) used for authoritative cancellation and reconciliation.
17. **`pf_contract_outbox_counters`** — atomic per-contract sequence counter (`company_id`, `book_id`, `contract_id`).
18. **`pf_accounting_journal_links`** — journal linkage with unique per-contract sequence (`UNIQUE (company_id, book_id, contract_id, contract_seq)`) and source-event/idempotency mapping.

## Constraints and Indexes

- Every `_denom` column is `BIGINT NOT NULL DEFAULT 1` with `CHECK (<column> > 0)`.
- Status/type columns use inline enum checks rendered identically for SQLite, Turso and PostgreSQL.
- Unique indexes enforce company-scoped business keys, idempotency keys and contract installment numbering; partial unique idempotency index applies only when the key is not null.
- DDL is emitted from one canonical `PF_TABLES` definition and applied transactionally and idempotently by `applyPfSchema(driver)`.
