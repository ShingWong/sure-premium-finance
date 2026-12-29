<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# Licensing & Distribution Compliance Review (R8 — Stage 5)

**Engineering License Compliance: PASS** — automated artifact, source, notice and
third-party checks passed for the tested Stage 5 artifacts listed below.
**Legal Review: Pending** — this document records engineering evidence only; it
is not formal legal advice or legal clearance.

The canonical license matrix remains [LICENSING.md](LICENSING.md). The direct
and transitive dependency inventory is [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md).

**Non-circular commit provenance:** All tested artifacts in this report were
built from **`PF_BUILD_SHA = 4a00bc7`** (commit 1: Stage 5 code, SEA packaging,
CLI surface, smoke harness and third-party inventory). This document is added
in the separate docs-only commit 2 that becomes `PF_STAGE5_SHA`; that commit
makes **zero code, `package-lock.json`, embedded-asset or build-input changes**,
so the artifact hashes below remain tied to `PF_BUILD_SHA`.

---

## 1. Pure-MIT `sure-accounting` Non-Contamination Proof

Verified on clean `sure-accounting` `HEAD = 2f949ab` (`0.1.0-rc.6`, MIT), Flag-OFF
with all optional and vertical build environment variables unset and
`git status --short` empty.

| Evidence | Measured result |
|---|---|
| `ui/dist/app.metafile.json` | `53` inputs · **`0` vertical/premium-finance inputs** · **`0` optional-module inputs** |
| `ui/dist/app.metafile.json` SHA-256 | `c6ef49be5b978ab2fbfb8af217a01b05f8e970d7e21da0051bddffb18b8cbf53` |
| `ui/dist/app.js` | `313,152` bytes · **`0` occurrences of `premium-finance`** · **`0` occurrences of `vertical-modules`** |
| `ui/dist/app.js` SHA-256 | `b29a9db7de5c6483f2a85d934ac5d90e34097841bf2c09a2ecff27c9bcfa6c6a` |
| `package.json` vertical/optional dependency hits | **`0`** (`sure-premium-finance`, `premium-finance`) |
| `package.json` SHA-256 | `03a0edc6e7aa408e64b0b6d1fc6f2f7dcfe4afe9d1c3128bc71c63570147cc45` |
| `package-lock.json` vertical/optional dependency hits | **`0`** (`sure-premium-finance`, `premium-finance`) |
| `package-lock.json` SHA-256 | `f84ee460be1a8c5b2f1633ab136f2d562c9b2117d8ffcf355f36b63c80d9ec79` |
| Live isolated Flag-OFF `GET /api/license` | HTTP `200`, `distributionMode: "mit-only"`, `hasCopyleft: false`, `verticals: []`, host `sure-accounting 0.1.0-rc.6` MIT |
| Flag-OFF tests | `ui/test/optional-isolation.test.mjs` + `packages/host-node/test/p0a-vertical-kernel.test.mjs`: **13 passed, 0 failed, 0 skipped** |

The pure-MIT kernel bundle contains zero vertical bytes and declares zero
vertical dependencies. The temporary combined Flag-ON build used for the
artifact proof in §3 was immediately cleaned up and the repository restored to
the clean Flag-OFF state above (`HEAD = 2f949ab`, zero tracked edits).

---

## 2. Dual-License Boundary & Combined-Distribution Precision

`sure-premium-finance` is dual-licensed under
`AGPL-3.0-or-later OR LicenseRef-Commercial`. The MIT-licensed
`sure-accounting` kernel and the MIT `StandaloneVerticalHost` SDK remain under
their own MIT terms.

- **Mode A — AGPL-enabled combined binary:** a combined distribution contains
  MIT kernel components (`sure-accounting`) together with
  `AGPL-3.0-or-later` vertical components (`sure-premium-finance`). The combined
  artifact carries the applicable AGPL §13 Corresponding Source obligations
  (`https://github.com/ShingWong/sure-premium-finance`) alongside the MIT host
  notice. This does **not** relicense or contaminate the MIT kernel's own
  upstream source; it remains MIT in its separate pure-MIT distribution.
- **Mode B — standalone sidecar:** `sure-premium-finance` runs as a separate
  sidecar process with its own AGPL/commercial vertical license and its own
  Corresponding Source URL, alongside the MIT host SDK notice. Process,
  repository and license isolation are preserved.
- **Pure-MIT `sure-accounting` kernel:** remains `mit-only` with zero bundled
  verticals, as proven in §1.

---

## 3. Artifact-Specific Source-to-Artifact Provenance (Clause B)

Every tested distribution artifact is recorded with its exact artifact hash,
size, source commit, lockfile hash, build configuration, Node patch version,
build timestamp and Corresponding Source URL. All three artifacts were verified
to contain **zero local development filesystem paths and zero secrets** in
`--license`, `/api/license`, `/legal/license` and embedded asset manifests.

| Distribution | Artifact SHA-256 | Size | Source Commit SHA(s) | Dependency lock SHA-256 | Build configuration / flags | Exact Node version | Build timestamp (UTC) | Corresponding Source | Local paths / secrets |
|---|---|---|---|---|---|---|---|---|---|
| **Standalone `sure-premium-finance` SEA** (`/tmp/sure-pf-stage5-sea`) | `c4ae5155d06d4403369efdeef0496248f9d338297802ccea65ab48043b105c82` | `126,160,064` bytes (120.316 MiB) | `PF_BUILD_SHA = 4a00bc7` (`4a00bc7970c1adda0c5fd7ff4e5b58ff0505da60`) | `421fe29365eee54d08ca46333bed83e33264af5fcf5b90c342761047f2764dc5` | `npm run package:sea -- --out /tmp/sure-pf-stage5-sea`; upstream `packageApp`; target `node22`; `minify: true`; `useCodeCache: true`; 18 staged UI assets + `asset-manifest.json` + `contracts/engines.json`; externals `pg`, `@tursodatabase/database`, `@tursodatabase/database/compat` | `v22.23.5` | `2026-12-29T00:16:52.068Z` | `https://github.com/ShingWong/sure-premium-finance` | `0` / `0` |
| **Combined Flag-ON `sure-accounting` + `sure-premium-finance` SEA** (`/tmp/sa-pf-stage5-combined-sea`) | `8fe1077cb25fe6045c3a32a9b9fb658a1be7c7b076ac195599dc660cd74da3db` | `128,322,752` bytes (122.378 MiB) | `sure-accounting = 2f949ab` + `PF_BUILD_SHA = 4a00bc7` | PF `421fe29365eee54d08ca46333bed83e33264af5fcf5b90c342761047f2764dc5`; sure-accounting `f84ee460be1a8c5b2f1633ab136f2d562c9b2117d8ffcf355f36b63c80d9ec79` | `SURE_ACCOUNTING_VERTICALS=../sure-premium-finance SURE_ACCOUNTING_VERTICAL_DEMOS=premium-finance npm run build` then the same env with `node scripts/package-sea.mjs --out /tmp/sa-pf-stage5-combined-sea`; Flag-ON metafile + `agpl-combined` license mode | `v22.23.5` | `2026-12-29T00:18:20.000Z` | `https://github.com/ShingWong/sure-premium-finance` | `0` / `0` |
| **Mode B Sidecar Distribution** (`shing.wong-sure-premium-finance-host-node-0.1.0-alpha.1.tgz`, temp tarball deleted after hashing; plus live Mode B sidecar `/api/license` and `/legal/license` proof) | `a945650978232d7f59a8ba1ec5a46939500243f0eeced2fbb205c8ff850dda47` | `122,081` bytes (119.2 KiB) | `PF_BUILD_SHA = 4a00bc7` | `421fe29365eee54d08ca46333bed83e33264af5fcf5b90c342761047f2764dc5` | `npm pack --workspace @shing.wong/sure-premium-finance-host-node --pack-destination /tmp`; live sidecar `startPfStandaloneHost` on loopback: `/api/license` HTTP `200` (`schema: sure-standalone-license/1`, `distributionMode: "agpl-vertical"`, `hasCopyleft: true`, vertical `premium-finance` `AGPL-3.0-or-later OR LicenseRef-Commercial`, host SDK `MIT` `0.1.0-rc.6`) and `/legal/license` HTTP `200` with AGPL/Corresponding Source | `v22.23.5` | `2026-12-29T00:17:12.000Z` | `https://github.com/ShingWong/sure-premium-finance` | `0` / `0` |

**Standalone artifact runtime verification (smoke):**

- `--version` → `0.1.0-alpha.1`; `--agent --version` → `{ ok: true, data: { version: "0.1.0-alpha.1", name: "sure-premium-finance" } }`; exit `0`.
- `--license` / `--agent --license` → dual license, all 7 MIT Sure SDK package names, Corresponding Source URL, **0** local filesystem paths.
- Invalid CLI args → exit `2` with `E_PF_CLI_ARGS`.
- `quote calc` and `quote calculate` on FL `$800,000` taxable obligation → exact `$2,450.00` documentary stamp cap (`2450/1`, `capApplied: true`).
- `demo seed --db <temp>/demo.db --init-demo --force` → `28` contracts; `reconcile --db <temp>/demo.db --company demo-pelican-pf` → all 6 control accounts (`1200`/`1210`/`1220`/`1230`/`2100`/`2200`).
- Isolated SEA preview from read-only `0555` cwd and private `0700` temp cache: canonical Stage 3 routes `/`, `/app.js`, `/public.js`, `/app.css`, `/themes/positronic.css`, `/skins/classic.css`, `/public/premium-finance/pay`, `/public/premium-finance/contact`, `/public/premium-finance/nonce`, `/public/premium-finance/legal/terms`, `/public/premium-finance/legal/privacy`, `/legal/license`, `/api/license` all pass; embedded asset SHA-256 values match `asset-manifest.json`; `SIGTERM` exits `0`; unmarked DB and `NODE_ENV=production` refusals verified.
- Isolated smoke reports: startup `--version --agent` median `118.781 ms` / max `131.329 ms`; `quote calc --agent` median `127.878 ms` / max `148.672 ms` (10 samples each).
- Packaged output does not contain any development filesystem path; binary string scan found zero forbidden paths/legacy/secret strings.

**Combined artifact license proof:** `--license` prints `Distribution mode: agpl-combined`, MIT kernel notice and `premium-finance` vertical `AGPL-3.0-or-later OR LicenseRef-Commercial` + `https://github.com/ShingWong/sure-premium-finance`; live `/api/license` returns `distributionMode: "agpl-combined"`, `hasCopyleft: true`, one vertical entry; `/legal/license` returns HTTP `200` with AGPL/Corresponding Source and zero local paths.

**Mode B sidecar license proof:** live `/api/license` returns `distributionMode: "agpl-vertical"`, `hasCopyleft: true`, vertical license/source URL and MIT host SDK notice; `/legal/license` returns HTTP `200` with AGPL/Corresponding Source; zero local filesystem paths. The temporary `.tgz` and combined SEA binary were deleted after hashing; no binary artifacts are committed.

---

## 4. SPDX & Clean-Room Hygiene Proof (`B7`)

- `npm run security:check` — **PASS**, 100% dual SPDX
  (`SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial`)
  coverage across all tracked files, zero private IPs, zero local host paths,
  zero secrets and zero tracked `.positronic/`, `*.db`/`.sqlite*` or
  `.env.local` files.
- `npm run verify:docs` — **PASS** (relative Markdown links, SPDX and hygiene
  checks across tracked files).
- Pinned reusable gate: `.github/workflows/ci-gate.yml` uses
  `ShingWong/sure-ci-gate/.github/workflows/security-gate.yml@2d4e04655f4891ca44d2da9495a7347aed59fe17`
  with the identical `gate-ref` and `history: true`.
- Clean-room literals: zero legacy brand literals (`sun-portal` or legacy
  database/credential artifacts) in tracked source or packaged artifacts.
- Positronic brain provenance: `.positronic/config.json` records brain
  `sure-premium-finance` UUID `8553a1e1-5fc8-4fbd-8123-a68a7f10c7b6`, profile
  `retention: long_term`, and remains gitignored (`.gitignore` rule
  `.positronic/`) and untracked.

---

## 5. Direct AND Transitive Third-Party Dependency License Inventory

The programmatic inventory in [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md)
is derived directly from `package-lock.json` (SHA-256
`421fe29365eee54d08ca46333bed83e33264af5fcf5b90c342761047f2764dc5`):

- **71** lockfile package entries accounted for: **65 third-party packages**
  (**14 direct**, **51 transitive**) plus **6 first-party workspace packages**
  (`AGPL-3.0-or-later OR LicenseRef-Commercial`).
- Third-party license distribution: MIT 61, Apache-2.0 2, ISC 2. All are
  permissive and compatible with both `AGPL-3.0-or-later` and
  `LicenseRef-Commercial`; **zero incompatible licenses** (no copyleft-only,
  SSPL, Commons Clause or proprietary third-party terms) and zero entries with
  missing license metadata.
- Every package entry records package name, version, SPDX license,
  repository URL and author/attribution (or `—` where upstream package metadata
  provides no author name).
- `LICENSE.md` carries the full AGPL-3.0-or-later text and commercial terms;
  `THIRD_PARTY_LICENSES.md` is tracked and linked from this report and from
  `docs/index.md` / `README.md`.

---

## 6. Compliance Status & Non-Release Boundary

| R8 engineering status row | Status |
|---|---|
| License notice present | **PASS** |
| Corresponding Source location available | **PASS** |
| Source-to-artifact mapping verified | **PASS** |
| Third-party notices included (direct + transitive) | **PASS** |
| Engineering License Compliance | **PASS** |
| Legal Review | **Pending** (explicitly separate from automated engineering checks) |

- `sure-premium-finance` remains version **`0.1.0-alpha.1`** — a pre-release
  controlled preview. **No `v1.0.0` tag, no npm publish and no release bump
  occurred in Stage 5.**
- `sure-accounting` remains **`0.1.0-rc.6`** (MIT), clean Flag-OFF at `2f949ab`.
- Statutory jurisdiction tables carry their documented review provenance and
  controlled-preview status in [STATUTORY-RULES.md](STATUTORY-RULES.md).
- Live deployment (including refreshing the production website output and/or
  deploying any updated SEA binary) remains strictly gated behind a separate,
  explicit **`GO FOR LIVE DEPLOY`** authorization.
