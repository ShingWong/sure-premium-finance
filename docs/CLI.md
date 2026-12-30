<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# CLI Reference — `pf`

The `pf` binary is provided by `@shing.wong/sure-premium-finance-cli` and
supports a strict JSON agent envelope (`--agent`) plus human-readable output.

## Global Flags

| Flag | Meaning |
|---|---|
| `--db <path>` | SQLite database path or `:memory:` (default `:memory:`) |
| `--engine <sqlite\|turso\|postgres>` | Optional engine override (default `sqlite`) |
| `--company <id>` | Company/tenant id for execution context |
| `--actor <id>` | Actor id used for audit fields and separation-of-duties checks |
| `--role <role>` | Role id (comma-separated allowed; e.g. `pf_admin`) |
| `--agency-scope <id>` | Agency scope id(s), comma-separated; server/CLI-derived scope only |
| `--mfa` | Marks the execution context MFA-verified for privileged actions |
| `--idempotency-key <key>` | Explicit idempotency key for idempotent/event operations |
| `--input <json>` | Inline JSON payload, or `@path` to read a JSON file |
| `--input-file <path>` | Read JSON payload from a file |
| `--agent` | Emit one JSON envelope `{ ok, data?, error? }` |
| `--version` | Print the package version (`0.1.0-alpha.1`); with `--agent` emits `{ ok: true, data: { version, name } }` |
| `--license` | Print dual license, MIT SDK notice (all 7 MIT Sure SDK packages) and Corresponding Source URL |
| `--help` | Print usage summary |

Additional command-specific flags map to camelCase input fields, for example
`--payoff-date 2026-02-01`, `--expected-version 2`, `--notice-type agreement`,
`--target-key-id k2`, `--as-of 2030-01-01T00:00:00.000Z`, `--format csv`.

## Agent Envelope and Exit Codes

With `--agent`:

```json
{ "ok": true, "data": { } }
```

Errors use the stable `E_PF_*` catalog:

```json
{ "ok": false, "error": { "code": "E_PF_CLI_ARGS", "message": "...", "details": { } } }
```

The process exit code is the `PfError.exitCode` (`2` for `E_PF_CLI_ARGS`, `1`
for most domain/internal errors, `3` for authentication/authorization, etc.).
Human mode writes human-readable JSON or document content to stdout and errors
to stderr without the agent envelope.

## Commands

### Reconciliation

```bash
pf --db ./pf.db --company co_1 --book book-main reconcile
```

Computes the exact persisted PF subledger control-account expectations for
accounts `1200`, `1210`, `1220`, `1230`, `2100`, and `2200` and reports the
journal link count. With `--agent` the JSON envelope contains the per-company
signed control balances.

### Schema

```bash
pf --db ./pf.db schema apply
```

Applies the idempotent `pf_*` schema plus all indexes across the
selected SQLite database.

### Quotes

```bash
pf --agent quote calc --input '{"jurisdictionCode":"US-LA","effectiveYear":2026,"effectiveDate":"2026-01-01","borrowerType":"commercial","grossPremium":"1000","downPayment":"0","installmentCount":6,"requestedAnnualRate":"0.12","executionMode":"production"}'
pf --company co_1 --actor actor_1 --role pf_admin --db ./pf.db quote create --input '...'
```

`quote calc` (alias `quote calculate`) is pure Stage 1 calculation; `quote create`
persists the frozen quote and schedule.

### Contracts

```bash
pf --company co_1 --actor creator --role pf_admin --db ./pf.db contract create --idempotency-key key-1 --input '...'
pf ... contract convert <quoteId> --idempotency-key key-2 --input '{"policies":[...]}'
pf ... contract submit <contractId> --expected-version 1
pf ... --actor funder --role pf_servicer --mfa contract fund <contractId> --expected-version 2 --idempotency-key fund-1 --input '{"fundedAt":"2026-01-15T00:00:00.000Z","disbursementMethod":"ach","scheduledDisbursementDate":"2026-01-16"}'
pf ... --role pf_admin --mfa contract cancel <contractId> --expected-version 3 --input '{"cancellationDate":"2026-01-20","cancellationFee":"25"}'
pf ... contract payoff <contractId> --payoff-date 2026-02-01
pf ... contract get <contractId>
pf ... contract list
```

### Payments

```bash
pf --company co_1 --actor poster --role pf_servicer --db ./pf.db payment post <contractId> --idempotency-key pay-1 --input '{"amount":"50","effectiveDate":"2026-02-01","paymentMethod":"ach"}'
pf --company co_1 --actor reverser --role pf_admin --mfa --db ./pf.db payment reverse <contractId> <eventId> --idempotency-key rev-1 --input '{"effectiveDate":"2026-02-02","reason":"correction"}'
```

### Disbursements

```bash
pf ... disbursement list
pf ... --actor approver --role pf_admin disbursement approve <disbursementId> --expected-version 1
pf ... --actor payer --role pf_admin --mfa disbursement pay <disbursementId> --expected-version 2 --idempotency-key payd-1 --input '{"paidAt":"2026-01-18T00:00:00.000Z","referenceNumber":"ACH-1"}'
pf ... disbursement void <disbursementId>
```

### Notices

```bash
pf ... --role pf_admin notice issue <contractId> --notice-type agreement
pf ... notice render <noticeId>
```

Notice snapshots are immutable; `notice render` re-renders from the stored
snapshot and verifies `rendered_sha256`.

### Reports

```bash
pf ... report portfolio --format json
pf ... report aging --format csv --as-of 2026-02-15
pf ... report disbursements --format html
```

Formats are `json`, `html`, and `csv`. CSV cells are formula-injection
sanitized. `pf_agent` role is denied the internal disbursements report.

### PII and Retention

```bash
pf ... --role pf_admin --mfa pii rotate --target-key-id k2
pf ... --role pf_admin --mfa retention redact --as-of 2030-01-01T00:00:00.000Z
```

### License

```bash
pf --license
pf --agent --license
```

Prints the dual `AGPL-3.0-or-later OR LicenseRef-Commercial` notice, the MIT SDK
notice for all 7 MIT Sure SDK packages (`@shing.wong/sure-document`,
`@shing.wong/sure-factor`, `@shing.wong/sure-state`, `@shing.wong/sure-store`,
`@shing.wong/sure-ui`, `@shing.wong/sure-wasm-helper`, `@shing.wong/sure-worm`),
and the Corresponding Source URL (`https://github.com/ShingWong/sure-premium-finance`).

## Security Notes

- `--agency-scope` is local execution context metadata; it never substitutes for
  server-side authorization in HTTP routes.
- Card data is forbidden. The CLI inherits the Stage 2 PAN guard and fails closed
  with `E_PF_PAN_DETECTED`.
- Error messages and agent envelopes omit raw PII and card values.
- Benchmark numbers (`--agent` CLI startup/invocation on SQLite) are report-only
  in CI and documented in the Stage 2 Completion Report.


## Preview Server

```bash
pf preview --db /path/outside/repo/demo.db --init-demo --host 127.0.0.1 --port 0
```

Boots the Stage 3 demo-guarded preview server (loopback-only by default,
`NODE_ENV=production` refusal, explicit demo marker or `--init-demo` on an
empty database). Prints one ready line `PREVIEW_READY {"url":"http://127.0.0.1:<port>","port":<port>}`
and exits `0` after closing the HTTP server and database on `SIGINT`/`SIGTERM`.
In Node 22 SEA builds, static UI assets are served strictly from the extracted
`SURE_APP_UI_DIR` embedded asset root with no source-tree fallback.

## Demo Seed

```bash
sure-pf --agent demo seed --db /path/outside/repo/demo.db [--init-demo] [--force]
```

Seeds the deterministic 28-contract Pelican Premium Finance LLC (Demo) dataset into a SQLite database outside the repository working tree. The guard is SEA-safe: it rejects databases inside `SURE_APP_UI_DIR`, any detected git checkout root, or the source repository while allowing temporary/external paths. An unmarked empty database requires `--init-demo`; without it seeding fails closed with `409 E_PF_CONFLICT` (`demo_marker_missing`). `--init-demo` writes the explicit portable `pf_demo_metadata` rows (`demo_marker = sure-pf-demo-v1`, `company_id = demo-pelican-pf`) before seeding. Repeating without `--force` returns `409 E_PF_CONFLICT` (`demo_already_seeded`). `--force` is permitted only when all existing `pf_*` rows belong to `demo-pelican-pf`; any non-demo company row returns `409 E_PF_CONFLICT` (`non_demo_data_present`) and is never deleted.

## Universal `--dry-run`

Every CLI route accepts `--dry-run` in human and `--agent` modes. Modes and envelopes match `sure-accounting/docs/CLI-DRY-RUN.md` independently (standalone `packages/cli/src/dry-run.ts`, zero `sure-accounting` runtime imports):

- `rollback_tx`: pinned single-connection transaction with savepoints and PostgreSQL depth-1 micro-savepoints; returns `preview` after unconditional rollback (`dryRun`, `dryRunMode`, `wouldMutate`, `rolledBack`, `sideEffectsSuppressed`).
- `plan_only`: `schema apply` and `demo seed` return read-only plans with `planPrecision`/`planMechanism`, `plan.command`, `plan.actions`, command-specific fields and `warnings`; no DB files/directories are created.
- `read_noop`: `quote calc`/`quote calculate`, `reconcile`, `contract get/list`, `disbursement list`, `report`, `--license`/`--help`/`--version` return `{ dryRun: true, dryRunMode: "read_noop", wouldMutate: false, ... }`.
- `preflight`: `preview --dry-run` validates DB/port/UI configuration and exits without binding/listening or creating files.

Missing SQLite/Turso `--db` paths fail closed with `E_PF_NOT_FOUND` and zero files created. Human mode prefixes output with `[DRY RUN — no changes written]`.
