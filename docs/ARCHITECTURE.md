<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# Architecture — `sure-premium-finance`

## Position in the Sure Vertical Architecture

`sure-premium-finance` is a clean-room vertical for Project Sure. It supplies premium finance domain tables, exact-rational accounting rules, servicing workflows, documents and UI in later stages while reusing host-owned platform primitives from `@shing.wong/sure-store`, `@shing.wong/sure-accounting-model`, `@shing.wong/sure-accounting-host-node`, `@shing.wong/sure-document`, `@shing.wong/sure-state`, `@shing.wong/sure-worm`, `@shing.wong/sure-ui`, `@shing.wong/sure-factor` and `@shing.wong/sure-wasm-helper`.

The vertical never reimplements host authentication, RBAC, MFA, SQL migrations, WORM or accounting ledger posting in its own schema.

## Hosting Modes

### Mode A — Embedded in `sure-accounting`

The vertical is compiled into the host build through the trusted vertical registry. It receives capability-scoped ports (`ledger.post`, `ledger.read`, `subledger.invoice`, `documents.render`, `vault.seal`, `audit.append`, `trust.assert`, optional demo contribution). All persistent writes occur inside host `ExecutionContext` transactions.

### Mode B — Standalone sidecar

The same vertical manifest and domain package run inside the MIT `StandaloneVerticalHost` SDK. The sidecar owns its `pf_*` tables, receives Ed25519-delegated SSO assertions through single-use backend exchange codes, applies strict or standard live authorization checks, and delivers financial journals to `sure-accounting` through the transactional GL outbox with idempotent service-journal posting.

Public routes are protected by the shared host SQL middleware: strict manifest route matching, streaming body caps, SQL rate limits, anti-spam nonce replay protection, no cookies, strict security headers and PII-redacted audit logging.

## Stage 0 Components

```text
packages/model/
  src/tables.ts        15 pf_* TableSpec definitions (canonical source)
  src/ddl.ts           SQLite/Turso/PostgreSQL renderer and applyPfSchema
  src/errors.ts        stable E_PF_* catalog + PfError
  src/manifest-meta.ts PF_MANIFEST_SKELETON, PF_RBAC, PF_ROUTES, PF_REPORTS
```

The Stage 0 manifest derives from `PF_VERTICAL_ID = "premium-finance"`, `PF_TABLE_PREFIX = "pf_"`, schema version `1`, explicit role/action declarations and no wildcards. It is structurally compatible with the Track 1 `@shing.wong/sure-accounting-model/plugin` contract; local builds can validate against the local plugin via `SURE_ACCOUNTING_LOCAL_PATH`, while public CI validates the same structural contract without coupling to local filesystem paths.

## Planned Jurisdictions (Later Stages)

Stage 1 will implement exact-rational statutory rules and APR calculations for:

- `US-LA`
- `US-MS`
- `US-TX`
- `US-FL`
- `US-GENERIC` (requires explicit config approval acknowledgement)

Stage 0 defines the jurisdiction config and contract tables but intentionally does not implement statutory rule engines, APR math, servicing, documents, UI or launch flows.

## Clean-Room Security Posture

- Every tracked file carries `SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial`.
- Runtime data is tenant-scoped by `company_id`; mutable aggregates carry optimistic `version` columns.
- Monetary and rate values are exact integers in `*_num` / `*_denom` columns with `CHECK (*_denom > 0)`. Floating-point columns are forbidden.
- Sensitive PII fields use encrypted envelope columns and `pii_key_id`; public submissions use hashed lookup tokens and retention timestamps.
- `.positronic/` project brain data and all `*.db` database files are ignored and never tracked.
- Security gates reject tracked brain/database files, host filesystem paths, private IP literals, secrets/private keys and optional external denylist matches supplied only at runtime.
