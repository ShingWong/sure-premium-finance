<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# UI Architecture — Premium Finance Workbench, Portal Shell & Public Pages

Stage 3 adds `packages/ui` (`@shing.wong/sure-premium-finance-ui`) as a zero-hydration, server-hosted client for the Premium Finance vertical. It is built from the existing stage 1/2 packages and the fixed `sure-factor`/`sure-ui` SDKs without vendoring or editing upstream code.

## Packages and Build Pipeline

`packages/ui/scripts/build.mjs` runs on every `npm run build`:

1. Generates `src/generated/form.ts` and `src/generated/data-table.ts` with `@shing.wong/sure-factor` `generateClientComponent` from `PF_TABLES` (`buildPfSchemaInfo()`), prepending the dual SPDX header.
2. Compiles TypeScript declarations/modules with `tsc`.
3. Composes all seven `@shing.wong/sure-ui@0.6.0` themes (`nord`, `forest`, `dracula`, `dark`, `positronic`, `vision-system`, `vision-atkinson`) into `dist/themes/*.css` with mail-only components excluded.
4. Emits four presentation skins (`classic`, `compact`, `ledger`, `executive`) into `dist/skins/*.css`.
5. Bundles `dist/app.js` and `dist/public.js` with `esbuild` (`platform: "browser"`, `format: "esm"`, `target: ["es2022"]`, `metafile: true`) and writes `app.metafile.json` and `public.metafile.json`.
6. Copies `dist/app.css` and `sure-ui` fonts.

The Mode-A-compatible `VerticalUiModule` contract is exported from `packages/ui/src/vertical-ui.ts` and re-exported by the package entry point:

- `id = "premium-finance"`
- `screenIds` — all 8 `vertical:premium-finance:*` screen IDs
- `screenTitle`, `navGroups`, `portalNavItems`, `renderScreen`, `renderPortalScreen`, and default export.
- `navGroups` returns no navigation unless the `premium-finance` vertical is enabled (or standalone mode is requested), and filters items by granted actions.
- `portalNavItems` returns only the 3 `pf_agent` portal screens (`quotes`, `contracts`, `reports`).
- `renderPortalScreen` fails closed (`null`) for every non-portal screen.

## Screens and Shells

### Internal Workbench (8 screens)

| Screen ID | Purpose |
| --- | --- |
| `vertical:premium-finance:overview` | Six portfolio KPIs, jurisdiction breakdown (LA/MS/TX/FL), quick links |
| `vertical:premium-finance:quotes` | Live quote calculator, Reg Z summary, FL stamp-tax display, `US-GENERIC` controlled-preview badge, save/convert |
| `vertical:premium-finance:contracts` | Contract filters/list, detail tabs for Summary, Policies, Installments, Servicing Actions, Statutory Notices with sandboxed iframe preview |
| `vertical:premium-finance:disbursements` | Carrier disbursement list/create/approve/pay/void |
| `vertical:premium-finance:notices-queue` | Incoming payment notices (masked bank data + consent metadata) and contact inquiries |
| `vertical:premium-finance:directory` | Generated `sure-factor` tables/forms for agencies, borrowers and carriers with optimistic conflict banners |
| `vertical:premium-finance:reports` | Portfolio, aging and carrier-disbursement JSON tables, CSV download and sandboxed HTML print preview |
| `vertical:premium-finance:admin` | Jurisdiction configs, PII key rotation, retention redaction and AGPL §13 license/corresponding-source summary |

All screens are built with `h`, `replaceChildren`, `clear` and `showNotification` from `@shing.wong/sure-ui`, plus generated `sure-factor` renderers. There are zero HTML sinks, zero manual DOM factories, zero blocking dialogs and zero inline style mutations. Themes and skins are switched exclusively by swapping `<link>` hrefs and `data-theme`/`data-skin` attributes under strict `style-src 'self'`.

### `pf_agent` Portal Shell

A pure `pf_agent` session renders `#pf-app[data-shell="portal"]` with only `Quotes`, `Contracts` and `Reports`. Invalid hash navigation (including admin/disbursement/admin hashes) fails closed to the portal home quote screen without issuing privileged API calls. Quote/contract/report listings are agency-scoped by the server; mutation buttons are absent and direct API calls remain server-authorized.

Mixed-role sessions (for example `pf_underwriter` + `pf_agent`) are not portal-only: they receive the internal workbench restricted to their granted actions and do not receive funding, payment posting/reversal, disbursement pay or administration actions.

### Public Pages

`/public/premium-finance/pay`, `/public/premium-finance/contact`, `/public/premium-finance/legal/terms`, `/public/premium-finance/legal/privacy` and `/legal/license` are unauthenticated pages that load only `/public.js`, `/app.css` and the active theme CSS. They never read or set auth cookies and include `#pf-license-link`.

- **ACH trust boundary:** public payment submissions create pending `received` payment notices only. No bank debit is initiated and no payment is posted until an internal `pf_servicer`/`pf_admin` explicitly applies the notice.
- **Banking data:** routing/account numbers are encrypted through the `v2` PII vault before persistence, never logged, never placed in URLs/storage, cleared from the form after submission and omitted from receipts. Credit/debit card numbers are rejected by client and server PAN/Luhn/IIN guards; card fields are prohibited.
- **Consent:** ACH notice consent records the explicit authorization text, version `1.0` and server UTC timestamp on the ACH authorization record.
- **Anti-spam:** server-issued single-use nonces (`pf_public_nonces`), visually hidden `_hp` honeypot, JSON content-type allowlist, 16 KiB body cap and transactional rate limits (`pf_public_rate_limits`) return `400`, `409`, `413`, `415` or `429` with `Retry-After` as appropriate. Rate-limit increments use an atomic conditional `UPDATE ... SET count = count + 1 WHERE bucket_key = ? AND expires_at_ms > ? AND count < ?`, with bounded transactional retries for concurrent window creation/reset so parallel valid requests cannot cause 500s.
- **Legal pages:** company name and support email come only from server configuration; spoofed query parameters are ignored.

## Preview / Demo Server

`startPreviewServer(options)` is the Stage 3 standalone demo server:

- `demoMode: true` is required; startup fails closed on `NODE_ENV=production`, production credential env vars, non-loopback binds without `allowNonLoopback: true`, or any database row whose `company_id` is not `demo-pelican-pf`.
- Demo identity uses the portable demo-only `pf_demo_metadata` table (`key TEXT PRIMARY KEY, value TEXT NOT NULL`, outside `PF_TABLES`) containing `demo_marker = sure-pf-demo-v1` and `company_id = demo-pelican-pf`. External drivers/database URLs must already carry this marker or start with `initDemo: true` on an empty DB; unmarked DBs fail with `409 E_PF_CONFLICT` (`demo_marker_missing`). Self-created ephemeral temp DBs initialize the marker automatically.
- Uses a runtime-only `PfPiiVault` (`k1` + `k2` for rotation E2E) and six runtime-generated scrypt-hashed demo passwords returned only to the caller (printed once to stdout only when launched directly).
- Strict HTML CSP, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.
- `HttpOnly; SameSite=Lax; Path=/` session cookie, with `Secure` added only for a real TLS socket (`req.socket.encrypted`) or, when `trustProxy: true` is explicitly configured, `X-Forwarded-Proto: https`. Untrusted forwarded-proto headers are ignored by default.
- CSRF token validation and Origin checks on authenticated non-GET requests; time-bounded MFA step-up with `POST /api/auth/mfa/verify`; the client retries the pending mutation with the exact same `Idempotency-Key`.
- Raw notice/report HTML previews run through full route authorization before being served as `text/html` with `default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; sandbox` and are embedded only via `<iframe sandbox="">`.
- CSV report downloads are authenticated and returned as `text/csv`.

## Deterministic 28-Contract Demo Data

`packages/host-node/src/sample-data.ts` exports `seedPelicanSampleData(driver, options)` and `packages/cli` exposes `sure-pf demo seed --db <path> [--init-demo] [--force]`.

- Clean-room fictional company `Pelican Premium Finance LLC (Demo)` (`demo-pelican-pf`), 4 agencies, 5 carriers, 28 borrowers and 28 contracts: LA 10, MS 6, TX 6, FL 6 across 2026 and 2027.
- Explicit demo marker: `initializeDemoDatabase(driver)` validates zero non-demo rows and writes `pf_demo_metadata` (`demo_marker = sure-pf-demo-v1`, `company_id = demo-pelican-pf`). `seedPelicanSampleData` fails closed with `409 E_PF_CONFLICT` (`demo_marker_missing`) unless the marker is present, or `initDemo: true` is explicitly passed on an empty DB.
- Lifecycle coverage: `draft` 2, `pending_funding` 3, `active` 14 (10 current + 4 partial installment payments), `delinquent` 3, `notice_of_intent` 2 (issued intent-to-cancel notices), `cancelled` 2 (issued cancellation notice + statutory refund), `paid_off` 2.
- Operational records include all 6 statutory notice types, 25 carrier disbursements in `pending`/`approved`/`paid` states, 3 ACH authorizations (active/revoked), 3 payment notices (`received`/`applied`/`rejected`) and 2 encrypted contact inquiries.
- All contracts are created through the real Stage 1/2 domain functions with deterministic IDs, dates and exact amounts. Seeding runs in one transaction with a post-seed completeness/reconciliation pass; failure rolls back cleanly.
- Repeating a seed without `force` fails with `409 E_PF_CONFLICT` (`demo_already_seeded`); `ifAlreadySeeded: "verify"` verifies idempotently. `force: true` is allowed only when every `pf_*` row belongs to `demo-pelican-pf`; any other company row fails closed with `non_demo_data_present` and is never deleted.
- CLI seeding refuses database paths inside the git repository and requires `--init-demo` to mark an empty DB before first seed; it returns a deterministic JSON summary in `--agent` mode.

## End-to-End Verification

`npm run test:e2e` launches headless Chromium via pinned `playwright-core` and verifies:

- Zero unexpected console/page/CSP violations.
- All 7 themes and 4 skins (stylesheet 200s, changed computed custom properties, zero inline style attributes).
- Desktop `1440×900`, Tablet `768×1024`, Phone `390×844` layout with zero horizontal overflow and working mobile nav drawer.
- Internal quote → contract → submit → SoD/MFA funding → payment → notice preview → reports/CSV/HTML → license flow.
- `pf_agent` portal nav/scope/IDOR isolation and mixed-role restrictions.
- Public ACH notice-only boundary, masked servicing queue with explicit apply, PAN guard, honeypot/replay/rate-limit behavior, legal spoof resistance, legal/license pages and zero public cookies.
- Label, h1, main/nav landmark and keyboard focus-visible checks.

## Known Demo-Only Notes

- Demo MFA accepts any 6-digit code and demo passwords are runtime-only in memory.
- `US-GENERIC` is a controlled preview only and is never approved for production execution.
- The preview server is a Stage 3 demo surface; Stage 4 accounting/SSO integration and Stage 5 packaging are out of scope.
