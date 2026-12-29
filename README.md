<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# Project Sure — `sure-premium-finance`

**Status:** Track 2 / Stage 3 — UI workbench, `pf_agent` portal shell, public pages, deterministic 28-contract sample database and Playwright E2E on top of the statutory rules, certified APR, versioned notices/reports, servicing host and dual-mode CLI for the clean-room, dual-licensed premium finance vertical.

`sure-premium-finance` is an insurance premium finance vertical built as a clean-room Sure modular vertical. It is designed to run in either host mode:

- **Mode A — Embedded:** compiled into `sure-accounting` as a registry-backed vertical with host-owned RBAC, SQL, WORM, documents and ledger ports.
- **Mode B — Standalone sidecar:** hosted by the reusable MIT `StandaloneVerticalHost` SDK with Ed25519 delegated SSO, signed push revocation and a transactional GL outbox into `sure-accounting`.

## Delivered Scope

Stage 0 delivered the repository foundation:

- Cross-engine `pf_*` model of 18 domain tables for SQLite, Turso and PostgreSQL using exact integer rational pairs (`*_num` / `*_denom`, strictly positive denominators; zero `REAL`/`FLOAT` columns).
- Portable DDL renderer and transactional idempotent `applyPfSchema(driver)`.
- Stable `E_PF_*` error catalog with HTTP statuses and CLI exit codes.
- Generic vertical manifest metadata skeleton for `premium-finance` with explicit RBAC actions and public/API route declarations.
- Dual licensing (`AGPL-3.0-or-later OR LicenseRef-Commercial`), security gate, docs verification and CI workflows.

Stage 2 adds the servicing host, statutory document/report package and dual-mode CLI:

- `packages/documents` (`@shing.wong/sure-premium-finance-documents`): six versioned statutory notice templates with immutable `rendered_sha256` re-rendering, plus portfolio/aging/disbursement reports in JSON, HTML and sanitized CSV.
- `packages/host-node` (`@shing.wong/sure-premium-finance-host-node`): transaction-scoped SQLite/Turso/PostgreSQL driver, servicing store and reconciled payment allocation/payoffs, carrier disbursements, `v2` AES-256-GCM PII vault with rotation/retirement, paired PAN guard, ACH authorization, retention redaction, full `SureVerticalManifest` routes and checked capability ports.
- `packages/cli` (`@shing.wong/sure-premium-finance-cli`): `pf` binary with strict `--agent` JSON envelope, human mode, exit codes, `--license`, and report/notice/PII/retention commands.
- Security and CLI references: [docs/ACH-SECURITY.md](docs/ACH-SECURITY.md), [docs/CLI.md](docs/CLI.md).

Stage 3 adds the UI and demo verification layer:

- `packages/ui` (`@shing.wong/sure-premium-finance-ui`): `sure-factor`-generated form/data-table components, all 7 `sure-ui` themes, 4 presentation skins, zero-hydration ESM bundles, 8-screen internal workbench, focused `pf_agent` portal shell, unauthenticated public pay/contact/legal/license pages, Mode-A `VerticalUiModule` contract, and a fail-closed preview/demo HTTP server with strict CSP, CSRF/Origin checks, MFA step-up, atomic public nonces and rate limits.
- `packages/host-node` sample data: deterministic clean-room 28-contract `Pelican Premium Finance LLC (Demo)` dataset across LA/MS/TX/FL and 2026/2027, all lifecycle states, all 6 notice types, carrier disbursements, ACH authorizations, payment notices and contact inquiries, seeded transactionally through real Stage 1/2 domain functions.
- `packages/cli`: `sure-pf demo seed --db <path> [--init-demo] [--force]` with non-demo protection and deterministic `--agent` summary.
- `docs/UI-ARCHITECTURE.md` — architecture, security boundaries, sample database and E2E coverage.

Stage 1 adds the pure calculation package `@shing.wong/sure-premium-finance-rules`:

- Exact-rational canonical primitives, bounded validators, safe-integer DB codec, Gregorian calendar helpers and TypeScript AST no-float lint.
- Statutory rule packs for `US-LA`, `US-MS`, `US-TX`, `US-FL`, and explicitly acknowledged `US-GENERIC` across 2026 and 2027, with pinned official sources, effective windows, provisional H2 2027 Texas gating and governed `controlled_preview` mode.
- Classified Reg Z `ChargeComponent` cash-flow ledger with explicit `12 CFR § 1026.4(e)(1)` tax-exclusion checks and exact Florida documentary stamp tax ceiling.
- Certified exact-rational Regulation Z Appendix J APR solver with independent reference-vector tests, boundary matrices, property sweeps and report-only 60-installment benchmarks.
- See [docs/STATUTORY-RULES.md](docs/STATUTORY-RULES.md) for statutory provenance, rules and legal-review disclaimers.

## Workspace

```text
packages/model/        @shing.wong/sure-premium-finance-model
  src/tables.ts        canonical pf_* TableSpec definitions
  src/ddl.ts           SQLite / Turso / PostgreSQL DDL renderer + applyPfSchema
  src/errors.ts        E_PF_* catalog and PfError
  src/manifest-meta.ts manifest skeleton metadata (ID, RBAC, routes, reports)
packages/documents/    @shing.wong/sure-premium-finance-documents
  src/notices.ts       versioned statutory notice templates + immutable snapshots
  src/reports.ts       portfolio, aging and disbursement reports
  src/csv.ts           formula-injection-safe CSV projection
packages/host-node/    @shing.wong/sure-premium-finance-host-node
  src/driver.ts        SQLite/Turso/PostgreSQL transaction-scoped driver
  src/store-*.ts       reference data, contracts, payments, PII/ACH/notices
  src/sample-data.ts   deterministic 28-contract Pelican demo dataset
  src/pii-vault.ts     v2 AES-256-GCM PII sealing and key rotation
  src/pan-guard.ts     paired field + Luhn/IIN PAN guard and ABA validator
  src/routes.ts        full authenticated/public route tables + disable blockers
packages/cli/          @shing.wong/sure-premium-finance-cli
  src/cli.ts           pf agent/human CLI + demo seed
packages/ui/           @shing.wong/sure-premium-finance-ui
  scripts/build.mjs    sure-factor generation, themes, skins, esbuild bundles
  src/app.ts           internal workbench + portal shell browser entry
  src/public.ts        unauthenticated public pages entry
  src/screens.ts       internal/portal screens
  src/vertical-ui.ts   Mode-A VerticalUiModule contract
  src/preview-server.ts standalone demo HTTP server
packages/rules/        @shing.wong/sure-premium-finance-rules
  src/rational.ts      canonical exact-rational BigInt arithmetic
  src/validation.ts    bounded input-domain and money-cent validators
  src/db-codec.ts      safe-integer database rational codec
  src/calendar.ts      pure ISO date and business-day helpers
  src/jurisdictions/   2026/2027 statutory rule packs and provenance
  src/engine.ts        premium balance, fees, schedules, Reg Z ledger, quote orchestrator
  src/apr.ts           Appendix J unit periods and certified APR solver
  src/refund.ts        Rule-of-78s, statutory refunds and sequential payoff quotes
  src/delinquency.ts   delinquency fees and cancellation timing
scripts/               check-no-float, security-check, verify-docs and tests
docs/                  architecture, statutory rules, licensing matrix, schema and errors
```

## Development Gates

```bash
npm ci --no-audit --no-fund
npm run build
npm run check:no-float
npm test
npm run test:e2e
npm run verify:docs
npm run security:check
```

CI runs the same gates on Node 22 with PostgreSQL 16, installs Playwright Chromium for `npm run test:e2e`, and also runs the pinned `sure-ci-gate` security workflow with full history scanning.

## Licensing

Dual-licensed under `AGPL-3.0-or-later OR LicenseRef-Commercial`. See [LICENSE.md](LICENSE.md), [docs/LICENSING.md](docs/LICENSING.md), [docs/LICENSE-COMPLIANCE-R8.md](docs/LICENSE-COMPLIANCE-R8.md), [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/SCHEMA-DESIGN.md](docs/SCHEMA-DESIGN.md), [docs/STATUTORY-RULES.md](docs/STATUTORY-RULES.md), [docs/ACH-SECURITY.md](docs/ACH-SECURITY.md), [docs/CLI.md](docs/CLI.md), [docs/UI-ARCHITECTURE.md](docs/UI-ARCHITECTURE.md), and [docs/ERRORS.md](docs/ERRORS.md).

## Clean-Room Security Posture

This repository is clean-room: no legacy product names, legacy databases, credentials, logos or copied source files are included. Security checks enforce dual SPDX headers, zero tracked project-brain or database files, zero host filesystem paths, zero secrets/keys, and an optional external runtime denylist that is never embedded in tracked files.
