<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# Statutory Rules Registry — `sure-premium-finance`

This document is the primary-source registry for Track 2 / Stage 1 statutory rule packs in
`@shing.wong/sure-premium-finance-rules`. All rule packs are exact-rational, fail-closed
calculation policies. They are not legal advice.

## Rule Metadata and Effective Windows

| Pack | `ruleVersion` | Effective window | `approvalStatus` | `verifiedAsOf` | `reviewRequiredAfter` |
|---|---|---|---|---|---|
| `US-LA` | `US-LA-2026.1` | `2026-01-01` .. `2026-12-31` | `verified` | `2026-12-28` | — |
| `US-LA` | `US-LA-2027.1` | `2027-01-01` .. `2027-12-31` | `verified` | `2026-12-28` | — |
| `US-MS` | `US-MS-2026.1` | `2026-01-01` .. `2026-12-31` | `verified` | `2026-12-28` | — |
| `US-MS` | `US-MS-2027.1` | `2027-01-01` .. `2027-12-31` | `verified` | `2026-12-28` | — |
| `US-TX` | `US-TX-2026H1.1` | `2026-01-01` .. `2026-06-30` | `verified` | `2026-12-28` | — |
| `US-TX` | `US-TX-2026H2.1` | `2026-07-01` .. `2027-06-30` | `verified` | `2026-12-28` | `2027-06-30` |
| `US-TX` | `US-TX-2027H2.1` | `2027-07-01` .. `2027-12-31` | `provisional` | `2026-12-28` | `2027-06-30` |
| `US-FL` | `US-FL-2026.1` | `2026-01-01` .. `2026-12-31` | `verified` | `2026-12-28` | — |
| `US-FL` | `US-FL-2027.1` | `2027-01-01` .. `2027-12-31` | `verified` | `2026-12-28` | — |
| `US-GENERIC` | `US-GENERIC-2026.1` | `2026-01-01` .. `2026-12-31` | `requires_review` | `2026-12-28` | — |
| `US-GENERIC` | `US-GENERIC-2027.1` | `2027-01-01` .. `2027-12-31` | `requires_review` | `2026-12-28` | — |

Every rule set embeds a `StatutoryRuleMetadata` record with `sourceUrls`,
`sourceRevision` (`sure-premium-finance-stage1-rev1.2.5`), and the values above.
Unsupported years (`< 2026` or `> 2027`) and unknown jurisdiction codes fail closed
with `422 E_PF_UNSUPPORTED_JURISDICTION`.

## Pinned Official Sources and Quoted Statutory Basis

### Louisiana — `US-LA`

- Sources: `https://www.legis.la.gov/Legis/Laws_Toc.aspx?folder=75&level=Parent`
- Quoted basis:
  - `La. R.S. 9:3519`: personal premium-finance stepped rate tiers — 36% up to `$1,400`,
    27% from `$1,400.01` to `$4,000`, 24% from `$4,000.01` to `$7,000`, and 21% above
    `$7,000`.
  - `La. R.S. 9:3509`: contractual commercial rate ceiling, default 36% with bounded
    company override.
  - `La. R.S. 9:3530(A)`: non-refundable origination fee cap `$50.00`.
  - `La. R.S. 9:3527`: delinquency fee — 10-day grace, 5% with `$10.00` minimum.
  - `La. R.S. 9:3550(F)` and `La. R.S. 9:3529`: cancellation fee `$25.00` and NSF fee
    `$25.00`.
  - `La. R.S. 9:3550(G)`: 10-day in-state or 14-day out-of-state intent-to-cancel notice;
    5-business-day forward-to-carrier timing.

### Mississippi — `US-MS`

- Sources: `https://www.dbcf.ms.gov/` and `https://www.legislature.ms.gov/`
- Quoted basis:
  - `Miss. Code Ann. § 81-21-15`: `contractPrincipal <= $10,000.00` inclusive hard annual
    statutory cap 24%; above `$10,000.00`, contractual default 36% with bounded override.
    Rule-of-78s refund with `$3.00` de minimis threshold.
  - `Miss. Code Ann. § 81-21-17`: delinquency fee — 5-day grace, 5%, `$15.00` personal
    cap; cancellation fee `$15.00`; NSF fee `$15.00`.
  - `Miss. Code Ann. § 81-21-19`: 10-day intent-to-cancel notice.
  - `Miss. Code Ann. § 81-21-21`: registry/statutory framework reference.

### Texas — `US-TX`

- Sources: `https://statutes.capitol.texas.gov/Docs/IN/htm/IN.651.htm`,
  `https://statutes.capitol.texas.gov/Docs/FI/htm/FI.342.htm`, and
  `https://occc.texas.gov/publications/interest-rates`
- OCCC Credit Letter windows:
  - **FY25-26 (`US-TX-2026H1.1`, `2026-01-01` .. `2026-06-30`, verified):** personal
    stepped brackets 30% up to `$4,500`, 24% from `$4,500.01` to `$9,450`, and 18% above
    `$9,450`.
  - **FY26-27 (`US-TX-2026H2.1`, `2026-07-01` .. `2027-06-30`, verified, review required
    after `2027-06-30`):** personal stepped brackets 30% up to `$4,600`, 24% from
    `$4,600.01` to `$9,660`, and 18% above `$9,660`.
  - **H2 2027 (`US-TX-2027H2.1`, `2027-07-01` .. `2027-12-31`, provisional):** carries the
    FY26-27 bracket baseline strictly as a provisional, date-bounded pack. It is ALWAYS
    rejected in `executionMode: "production"`, even when `allowProvisionalRules: true` is
    supplied, with `422 E_PF_UNSUPPORTED_JURISDICTION`
    (`reason: "provisional_rule_blocked_in_production"`). It is available only in
    `executionMode: "controlled_preview"` with `allowProvisionalRules: true`.
- Quoted basis:
  - `Tex. Fin. Code § 342.201(e)`: personal stepped rate brackets.
  - `Tex. Fin. Code § 342.201(f)` / `7 TAC § 83.503`: personal tiered administrative fee
    cap — `$25.00` at or below `$1,000`, `$100.00` above `$1,000`; commercial `$100.00`.
  - `Tex. Fin. Code § 651.159` / `§ 342.203`: 10-day grace, 5% delinquency fee.
  - `Tex. Ins. Code § 651.161`: strict 10-day intent-to-cancel notice from mailing.
  - `Tex. Ins. Code § 651.158` / Chapter 342 Subchapter H: actuarial refund, `$5.00`
    refund de minimis; separate `$5.00` surplus refund de minimis under `§ 651.162(g)`.

### Florida — `US-FL`

- Sources: `https://www.leg.state.fl.us/statutes/`,
  `https://www.flsenate.gov/Laws/Statutes`, and
  `https://floridarevenue.com/taxes/taxesfees/Pages/doc_stamp.aspx`
- Quoted basis:
  - `Fla. Stat. § 627.840`: add-on rate cap `$12.00` per `$100.00` per year (0.12 annual
    add-on rate); statutory interest base is strictly `netPremiumFinanced`, never
    inflated by a financed additional `$20.00` charge or financed documentary stamp tax.
    Additional non-refundable charge cap `$20.00`. Rule-of-78s default refund; actuarial
    override permitted only when at least as beneficial to the insured.
  - `Fla. Stat. § 627.841`: delinquency — 5-day grace, 5%, `$10.00` minimum and personal
    cap; cancellation fee `$15.00`; NSF fee `$15.00`.
  - `Fla. Stat. § 627.848`: 10-day intent-to-cancel notice.
  - `Fla. Stat. § 201.08(1)(a)`: documentary stamp tax `min(ceil(taxableObligation / 100)
    * $0.35, $2,450.00)` for `taxable_written_obligation`; otherwise `$0.00`. The exact
    sub-cent ceiling is computed with exact rational arithmetic.

### Generic — `US-GENERIC`

- Sources: `https://www.ecfr.gov/current/title-12/chapter-X/part-1026` and
  `https://www.consumerfinance.gov/rules-policy/regulations/1026/`
- Baseline: Regulation Z (`12 CFR Part 1026`) and Appendix J unit-period/APR convention.
- `US-GENERIC` is always `approvalStatus: "requires_review"` in Stage 1 and is restricted
  to `executionMode: "controlled_preview"` with `approvedConfigAcknowledged: true`.
  Missing/false acknowledgement fails closed in every mode with
  `422 E_PF_UNAPPROVED_GENERIC_CONFIG`. Production mode always rejects with
  `422 E_PF_UNSUPPORTED_JURISDICTION`
  (`reason: "generic_config_blocked_in_production"`), even when `approvedConfigAcknowledged`
  is true or `allowProvisionalRules` is true.

## Regulation Z Cash-Flow and Tax-Exclusion Policy

All Reg Z disclosure amounts are derived from explicitly classified `ChargeComponent`
records:

- `finance_charge`: included in `prepaidFinanceCharges` and `totalFinanceCharge`.
- `excluded_tax`: allowed only when `12 CFR § 1026.4(e)(1)` eligibility is satisfied:
  `itemizedAndDisclosed`, `prescribedByLaw`, and `payableToPublicOfficial` must all be
  `true`. An ineligible caller-supplied `"excluded_tax"` component fails closed with
  `400 E_PF_CLI_ARGS` (`reason: "ineligible_tax_exclusion"`). A non-itemized Florida
  documentary stamp tax is reclassified as `"finance_charge"` rather than silently
  excluded.
- `principal_disbursement`: extra non-premium principal disbursement. Reserved component
  IDs `"net_premium_financed"`, `"origination_fee"`, and `"doc_stamp_tax"` are rejected in
  `extraComponents` with `400 E_PF_CLI_ARGS` (`reason: "reserved_component_id"`).

Every quote returns an itemized `CashFlowLedger` and asserts
`regZAmountFinanced + totalFinanceCharge === totalScheduledPayments` to the exact cent.

## APR Certification Policy

The independent exact-rational Appendix J present-value evaluator is the certification
authority. Published 12-decimal approximations are illustrative until exact PV sign
bracketing `PV_exact(i_low) >= P_net >= PV_exact(i_high)` is reproduced. Production APR
solving uses bounded outward-rounded intervals at `INTERNAL_SCALE = 10^18`, certifies a
periodic error bound `<= 10^-10`, and reports normalized persistent operand bit lengths
(`<= 512`) and pre-rescale temporary bit lengths (`<= 1024`) through
`AprResult.diagnostics`. The `N = 60` benchmark is report-only in CI and documented on the
local reference environment in the Stage 1 Completion Report.

## Controlled Preview Disclaimer and Promotion Process

`controlled_preview` outputs are engineering and compliance-review previews only, not
production legal advice or a production lending authorization. Legal counsel must review
all source quotations, effective dates, and state-specific disclosures before use.

No pack may be promoted from `"provisional"` or `"requires_review"` to `"verified"` except
through a separate, reviewed approval record that:

1. pins the primary official source URL and revision date;
2. records the effective window and any `reviewRequiredAfter` boundary;
3. updates `StatutoryRuleMetadata` and this registry together with tests; and
4. re-runs all Stage 1 release gates, including the independent APR certification and
   GitHub security/CI gates.

## Stage 1 Servicing-State Restriction

Stage 1 `calculatePayoffQuote` is explicitly restricted to a sequential, fully paid
installment model. `paidInstallmentCount` represents exactly the first N installments paid
in full; partial payments, out-of-order payments, reversals, and unapplied cash allocation
are deferred to Stage 2 servicing, which must supply an independently reconciled
payment-allocation state.

## Related Documentation

- [Documentation Index](index.md)
- [Error Catalog](ERRORS.md)
- [Architecture](ARCHITECTURE.md)
- [Licensing Matrix](LICENSING.md)
