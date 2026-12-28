<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# Project Sure — `sure-premium-finance`

**Status:** Track 2 / Stage 0 repository bootstrap — clean-room, dual-licensed premium finance vertical for the Project Sure modular vertical architecture.

`sure-premium-finance` is an insurance premium finance vertical built as a clean-room Sure modular vertical. It is designed to run in either host mode:

- **Mode A — Embedded:** compiled into `sure-accounting` as a registry-backed vertical with host-owned RBAC, SQL, WORM, documents and ledger ports.
- **Mode B — Standalone sidecar:** hosted by the reusable MIT `StandaloneVerticalHost` SDK with Ed25519 delegated SSO, signed push revocation and a transactional GL outbox into `sure-accounting`.

## Stage 0 Scope

Stage 0 delivers the repository foundation only:

- Cross-engine `pf_*` model of 15 domain tables for SQLite, Turso and PostgreSQL using exact integer rational pairs (`*_num` / `*_denom`, strictly positive denominators; zero `REAL`/`FLOAT` columns).
- Portable DDL renderer and transactional idempotent `applyPfSchema(driver)`.
- Stable `E_PF_*` error catalog with HTTP statuses and CLI exit codes.
- Generic vertical manifest metadata skeleton for `premium-finance` with explicit RBAC actions and public/API route declarations.
- Dual licensing (`AGPL-3.0-or-later OR LicenseRef-Commercial`), security gate, docs verification and CI workflows.

Planned rule-engine jurisdictions for later stages: `US-LA`, `US-MS`, `US-TX`, `US-FL`, and explicitly acknowledged `US-GENERIC`. Stage 1 (statutory rules and APR math) is intentionally not started in Stage 0.

## Workspace

```text
packages/model/        @shing.wong/sure-premium-finance-model
  src/tables.ts        canonical pf_* TableSpec definitions
  src/ddl.ts           SQLite / Turso / PostgreSQL DDL renderer + applyPfSchema
  src/errors.ts        E_PF_* catalog and PfError
  src/manifest-meta.ts manifest skeleton metadata (ID, RBAC, routes, reports)
scripts/               security-check, verify-docs and synthetic denylist test
docs/                  architecture, licensing matrix, schema and errors
```

## Development Gates

```bash
npm ci --no-audit --no-fund
npm run build
npm test
npm run verify:docs
npm run security:check
```

CI runs the same gates on Node 22 with PostgreSQL 16, plus the pinned `sure-ci-gate` security workflow with full history scanning.

## Licensing

Dual-licensed under `AGPL-3.0-or-later OR LicenseRef-Commercial`. See [LICENSE.md](LICENSE.md), [docs/LICENSING.md](docs/LICENSING.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/SCHEMA-DESIGN.md](docs/SCHEMA-DESIGN.md), and [docs/ERRORS.md](docs/ERRORS.md).

## Clean-Room Security Posture

This repository is clean-room: no legacy product names, legacy databases, credentials, logos or copied source files are included. Security checks enforce dual SPDX headers, zero tracked project-brain or database files, zero host filesystem paths, zero secrets/keys, and an optional external runtime denylist that is never embedded in tracked files.
