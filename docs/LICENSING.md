<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# Licensing and Distribution Compliance Matrix (R8)

`sure-premium-finance` is dual-licensed under:

```text
SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
```

The MIT-licensed `sure-accounting` kernel and MIT `StandaloneVerticalHost` SDK remain under their own MIT terms. This document freezes the four supported licensing and distribution modes.

## Mode 1 — MIT-only `sure-accounting` Kernel

- **Contents:** `sure-accounting` kernel only, no compiled vertical packages, registry or UI input.
- **Build profile:** Flag-OFF; zero optional/vertical inputs and zero optional/vertical sentinels in the UI bundle and SEA binary.
- **License:** MIT for the kernel.
- **Runtime surface:** `--license` reports `mit-only`; `/api/license` and `/legal/license` state the MIT kernel distribution with zero bundled verticals.

## Mode 2 — AGPL-enabled Combined Binary

- **Contents:** `sure-accounting` (MIT kernel components) compiled with `sure-premium-finance` (AGPL-3.0-or-later vertical component).
- **License obligations:** combined distribution contains MIT kernel components and AGPL-3.0-or-later vertical components subject to applicable combined-distribution license obligations; the MIT kernel's own upstream source remains MIT.
- **Required compliance surfaces:**
  - Corresponding Source URL and the exact commit SHA of the vertical and host;
  - reproducible build scripts and license metadata;
  - `/api/license` JSON with distribution mode and vertical metadata;
  - `/legal/license` HTML listing source links and notices;
  - AGPL §13 footer link on the UI shell;
  - `--license` CLI output reporting `agpl-combined` and the vertical's Corresponding Source URL.

## Mode 3 — Commercially Licensed Combined Binary

- **Contents:** `sure-accounting` MIT kernel combined with `sure-premium-finance` under a commercial license.
- **License:** `LicenseRef-Commercial` for the vertical plus preserved MIT kernel notice and upstream MIT license terms.
- **Required compliance surfaces:** commercial license notice, preserved MIT kernel notice/source attribution, and the standard `--license`/`/api/license` metadata path with commercial-combined distribution mode.
- **Commercial contact:** Shing Wong / Project Sure.

## Mode 4 — Standalone `sure-premium-finance`

- **Contents:** `sure-premium-finance` hosted by the MIT `StandaloneVerticalHost` SDK.
- **License:** `AGPL-3.0-or-later OR LicenseRef-Commercial` for the vertical, plus the MIT `StandaloneVerticalHost` SDK notice and upstream MIT source attribution.
- **Required compliance surfaces:** Corresponding Source URL, standalone `/api/license` and `/legal/license` routes with SDK and vertical notices, AGPL §13 footer link on the standalone shell, and `--license` / discovery metadata.

## Summary Matrix

| Mode | Distribution | Host Kernel | Vertical License | Key Compliance Surface |
|---|---|---|---|---|
| 1 | MIT-only `sure-accounting` | MIT | none | `mit-only`; zero vertical inputs/sentinels |
| 2 | Combined binary | MIT | AGPL-3.0-or-later | Corresponding Source, commit SHA, `/api/license`, `/legal/license`, AGPL §13 footer, `--license` → `agpl-combined` |
| 3 | Combined binary | MIT | LicenseRef-Commercial | Commercial notice + preserved MIT kernel notice |
| 4 | Standalone host | MIT SDK notice | AGPL-3.0-or-later OR LicenseRef-Commercial | Standalone license/legal routes, SDK notice, Corresponding Source URL |
