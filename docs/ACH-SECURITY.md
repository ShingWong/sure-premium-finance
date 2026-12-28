<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# ACH and Payment-Notice Security — `sure-premium-finance`

This document describes the Stage 2 security architecture for ACH payment notices,
bank-detail handling, PII sealing and retention redaction.

## Scope and Honest Card-Data Position

The premium-finance vertical does **not** request, accept, process, or store
payment-card data. ACH and check payment notices carry bank-account details and
payer contact information only.

The paired field-name and Luhn/Issuer-Identification-Number (IIN) PAN guard in
`packages/host-node/src/pan-guard.ts` is **defense-in-depth against accidental
card entry**. It is **not** a PCI-DSS exclusion or a substitute for a formal
PCI-DSS scope assessment if card processing were ever added later. No card data
belongs in this system.

## Paired Field + Luhn/IIN PAN Guard

Before any database write or audit-log entry, submissions are scanned for:

- banned card field names anywhere in the payload (`cardNumber`, `card_number`,
  `pan`, `cvv`, `cvc`, `cvv2`, `expiry`, `expMonth`, `exp_month`, `expYear`,
  `exp_year`, `track1`, `track2`, `cardholderName`);
- strings containing 13–19 digit sequences (spaces/hyphens allowed) that both
  pass the Luhn checksum and match known card IIN prefixes (Visa, Mastercard,
  Amex, Discover, Diners, JCB).

Matches fail closed with `422 E_PF_PAN_DETECTED` before any persistence.
Error messages and details never echo the matched card value.

The guard is tuned to avoid false positives on valid 9-digit ABA routing
numbers (validated with the ABA weighted checksum and rejecting `000000000`),
insurance policy numbers, contract numbers and US phone numbers.

## ACH Authorization Gate

ACH payment notices require either:

1. an existing active, unrevoked row in `pf_ach_authorizations`; or
2. inline consent (`consentVersion` + `consentText`) accepted atomically in the
   same database transaction, with only the SHA-256 consent hash persisted.

Missing or revoked authorization fails closed with
`422 E_PF_ACH_AUTH_REQUIRED`. ABA routing numbers are checksum-validated before
any database write.

## PII Sealing (`v2:<keyId>`) and Key Rotation

Sensitive fields are sealed with AES-256-GCM using the envelope:

```text
v2:<keyId>:<base64url(iv12)>.<base64url(ciphertext)>.<base64url(tag16)>
```

Additional authenticated data (AAD) binds each ciphertext to
`${companyId}:${table}:${column}`, so cross-company or cross-column ciphertext
substitution fails authentication.

The keyring supports a primary key plus historical keys. `rotatePiiKeys` re-encrypts
all non-redacted rows in `pf_agencies`, `pf_borrowers`, `pf_payment_notices` and
`pf_contact_inquiries` to the target key. `canRetirePiiKey` reports live row
counts; `retirePiiKey` fails with `409 E_PF_CONFLICT` while any active encrypted
row remains and succeeds only after rotation.

## Zero-Plaintext Invariant

Plaintext bank, tax, contact or message values are stored only inside `*_enc`
columns. They must never appear in non-`_enc` columns, `pf_submission_audit_log`,
`pf_servicing_events`, `pf_notices`, error messages, or diagnostic logs. Payment
notices store only `account_last4`, a one-way account lookup hash and salted
client-IP hashes in clear metadata columns.

## Retention Redaction

Public payment notices default to a 90-day retention expiry; public contact
inquiries default to 180 days. `redactExpiredSubmissions(ctx, asOfIso)` clears
encrypted blobs and `pii_key_id`, stamps `redacted_at`, marks the submission
`redacted`, and writes a PII-redacted audit entry that records only submission
metadata.

## Storage Engines

All Stage 2 security and servicing tests execute with
`SURE_PF_REQUIRE_ALL_ENGINES=1` against SQLite (`node:sqlite`), Turso
(`@tursodatabase/database`) and PostgreSQL (`pg`).
