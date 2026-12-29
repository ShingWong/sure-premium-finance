<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# Integrating Premium Finance with Sure Accounting

`@shing.wong/sure-premium-finance` supports two integration modes against the
MIT-licensed `sure-accounting` host. In both modes premium-finance owns domain
servicing state (`pf_*` tables) while `sure-accounting` owns accounting
integrity, GL posting, periods, audit and WORM evidence.

## Mode A — Embedded Vertical (single transaction)

1. Provision `sure-accounting` with the vertical path (see
   `docs/examples/mode-a.env.local.example`; in production, prefer
   `<NAME>_FILE` `0600`/`0400` files or systemd `LoadCredential=` /
   `CREDENTIALS_DIRECTORY` over raw secret env vars so keys stay out of
   `/proc/<pid>/environ`):

   ```bash
   SURE_ACCOUNTING_VERTICALS=../sure-premium-finance \
     SURE_ACCOUNTING_VERTICAL_DEMOS=premium-finance \
     npm run build
   ```

   The manifest entry is `./plugin.mjs` and the compiled UI entry is
   `./packages/ui/dist/vertical-ui.js`.

2. Apply the pure-MIT GAAP chart of accounts `us-premium-finance-gaap`
   (`POST /api/coa/apply` with `{ "templateId": "us-premium-finance-gaap" }`).
3. Enable the `premium-finance` vertical for the company via
   `PATCH /api/companies/:id/modules`.
4. Assign premium-finance roles (`pf_admin`, `pf_underwriter`, `pf_servicer`,
   `pf_agent`) with `agency_id` assignment-level scopes for portal agents.

Every authenticated PF route passes the host `authorize` bridge and executes
inside the host transaction (`runInExecutionContext`). The host adapter wraps
the raw `sure-store` transaction handle with `? -> $1...` placeholder
translation on PostgreSQL, so the PF mutation and the GL journal post share
one underlying database transaction and roll back atomically on any domain,
GL or strict-WORM failure. Disabling the vertical is blocked with
`409 E_MODULE_DEPENDENCY_BLOCKED` while active contracts, pending/approved
disbursements or unresolved payment notices exist.

The reserved Mode A demo company id is `example-pf-company`; the helper
`seedExamplePfCompany` provisions the deterministic 28-contract dataset for
that company when `SURE_ACCOUNTING_VERTICAL_DEMOS=premium-finance`.

## Mode B — Standalone Sidecar

Run `startPfStandaloneHost` from `@shing.wong/sure-premium-finance-host-node`
with its own database, `SsoKeyRing` Ed25519 keys, `HttpAccountingAdapter`
service token and public-route origin allowlist. See
`docs/examples/mode-b.env.local.example`.

- Browser login uses `POST /api/auth/sso-code` on `sure-accounting`, then a
  body-only `POST /api/auth/sso-exchange` on the sidecar. Codes/assertions
  never travel in URLs.
- `strict` mutations call live `POST /api/auth/sso-check` and fail closed with
  `503 E_AUTH_UNAVAILABLE` when the accounting host is unreachable.
- `standard` reads support signed `POST /api/auth/sso-revoke` push callbacks
  with a bounded fallback `sso-check` refresh (`<= 60s`).
- The sidecar writes `vertical_accounting_outbox` rows in the same transaction
  as PF mutations. `flushOutbox()` delivers strictly in per-contract sequence
  order (`pf_contract_outbox_counters` + `pf_accounting_journal_links` unique
  `(company_id, book_id, contract_id, contract_seq)`). A dead-letter event
  blocks later events for that contract only; unrelated contracts continue.
- Replay a dead-letter event with admin MFA via
  `replayDeadLetter(entryId, { actorId, actorRoles: ["pf_admin"], mfaVerified: true })`, then flush again.
- `reconcile()` validates source events, outbox, GL postings, optional WORM
  receipts and all six control accounts with zero discrepancies.

## Control-Account Mapping

| Account | Name | Normal balance | PF subledger source |
| :--- | :--- | :--- | :--- |
| `1200` | Premium Finance Contracts Receivable | Debit | Remaining gross contract receivable (net of rebates, cancellation fees and applied credits) |
| `1210` | Unearned Interest / Finance Charge | Credit | Remaining unearned interest contra-asset |
| `1220` | Accrued Late Fees Receivable | Debit | Unpaid assessed late fees |
| `1230` | Upfront Fees & Taxes Receivable | Debit | Recognized upfront fees/taxes not yet collected |
| `2100` | Carrier Premiums Payable | Credit | Unpaid carrier/third-party disbursements |
| `2200` | Borrower Credit / Surplus Refunds Payable | Credit | Unapplied borrower credits and unpaid cancellation surplus |

Every financial event posts an exact-rational zero-sum journal with non-PII
descriptions/memos:

- **Funding:** `DR 1200` total of payments; `DR 1230` upfront receivable;
  `CR 1210` unearned interest; `CR 4110` origination/service fees; `CR 2210`
  documentary stamp tax; `CR 2100` carrier/principal disbursements.
- **Upfront collection:** `DR 1010 / CR 1230` (separate idempotent event;
  over-collection fails `409`).
- **Disbursement paid:** `DR 2100 / CR 1010`.
- **Late fee assessed:** `DR 1220 / CR 4120` once.
- **Payment posted:** `DR 1010`; `CR 1200`, `CR 1220`, `CR 2200`; plus
  `DR 1210 / CR 4100` for earned interest. Payment never credits `4120`.
- **Payment reversed:** exact mirror of the payment journal; restores `1220`
  without reversing `4120`.
- **Cancellation:** derived from persisted pre/post state; clears `1210` via
  statutory rebate and retained earned interest, bills cancellation fee to
  `4130`, applies borrower credit against `1200`/`1220`, and retains de
  minimis surplus to `4130` where applicable.
- **Borrower refund:** distinct `DR 2200 / CR 1010` event bounded by the
  persisted refundable credit balance.

All charge components in the frozen quote snapshot use the Stage 1
`ChargeClassification` union verbatim (`principal_disbursement`,
`excluded_tax`, `finance_charge`) and funding modes (`financed`, `upfront`).
Unsupported components fail closed with `400 E_PF_CLI_ARGS`.

## Reconciliation & Recovery

`computePfControlAccountExpectations(tx, companyId, bookId?)` returns signed
trial-balance debit-positive expectations for `1200`, `1210`, `1220`, `1230`,
`2100`, `2200`. After every lifecycle event:

```text
GL balance before event + journal delta === PF subledger balance after event
```

CLI helper:

```bash
sure-pf reconcile --db ./pf.db --company <companyId> --book <bookId>
```

The command prints the six control-account expectations per company and exits
non-zero on invalid arguments.

## WORM Restore

Mode A WORM v2 snapshots include PF tables and `verticalSchemaVersions`
(`premium-finance: 1`). Restoring a Mode A snapshot into a Flag-ON Mode A
instance restores PF subledger, accounting state, links and GL data. Restoring
the same snapshot into a Flag-OFF `sure-accounting` build fails closed because
the `premium-finance` vertical tables/version are not installed.

## Licensing (AGPL §13)

Premium-finance is `AGPL-3.0-or-later OR LicenseRef-Commercial`. The combined
distribution exposes `/api/license` and `/legal/license` (or the standalone
sidecar equivalents) with the vertical license, Corresponding Source URL
`https://github.com/ShingWong/sure-premium-finance`, and no local filesystem
paths or secrets. Operators distributing a combined build must preserve the
Corresponding Source offer required by AGPL §13.
