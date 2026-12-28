// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 2 security matrix: auth/MFA/SoD, ACH/PAN guard, PII vault and retention.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PF_TABLE_NAMES } from "@shing.wong/sure-premium-finance-model";
import {
  BANNED_CARD_FIELDS,
  PfPiiVault,
  approveDisbursement,
  assertNoPan,
  canRetirePiiKey,
  createRoutes,
  getJurisdictionConfig,
  invokePfRoute,
  isValidAbaRoutingNumber,
  issueNotice,
  payDisbursement,
  postPayment,
  recordAchAuthorization,
  redactExpiredSubmissions,
  retirePiiKey,
  reversePayment,
  revokeAchAuthorization,
  rotatePiiKeys,
  submitContactInquiry,
  submitPaymentNotice,
  upsertJurisdictionConfig,
} from "../dist/index.js";
import { ENGINES, assertPfError, inCtx, makeCtx, withEngine } from "./engine-fixture.mjs";
import { r, seedFundedContract, seedOrganization, seedPendingContract, uniqueSuffix } from "./seed.mjs";

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

for (const engine of ENGINES) {
  test(`REV-S3-001 state-transition authorization, MFA and SoD matrix (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const seeded = await seedPendingContract(driver, { suffix: uniqueSuffix("AUTH") });
      const pending = seeded.contract;
      // contract:fund unauthorized role / missing MFA / same-actor SoD
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "underwriter", actorRoles: ["pf_underwriter"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" }, (ctx) =>
            import("../dist/index.js").then((m) =>
              m.fundContract(ctx, {
                contractId: pending.id,
                expectedVersion: pending.version,
                fundedAt: "2026-01-15T00:00:00.000Z",
                disbursementMethod: "ach",
                scheduledDisbursementDate: "2026-01-16",
                idempotencyKey: `fund-unauth-${seeded.suffix}`,
              }),
            ),
          ),
        "E_PF_AUTH_DENIED",
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "funder", actorRoles: ["pf_admin"], mfaVerifiedAt: null }, (ctx) =>
            import("../dist/index.js").then((m) =>
              m.fundContract(ctx, {
                contractId: pending.id,
                expectedVersion: pending.version,
                fundedAt: "2026-01-15T00:00:00.000Z",
                disbursementMethod: "ach",
                scheduledDisbursementDate: "2026-01-16",
                idempotencyKey: `fund-nomfa-${seeded.suffix}`,
              }),
            ),
          ),
        "E_PF_MFA_REQUIRED",
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "creator_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" }, (ctx) =>
            import("../dist/index.js").then((m) =>
              m.fundContract(ctx, {
                contractId: pending.id,
                expectedVersion: pending.version,
                fundedAt: "2026-01-15T00:00:00.000Z",
                disbursementMethod: "ach",
                scheduledDisbursementDate: "2026-01-16",
                idempotencyKey: `fund-sod-${seeded.suffix}`,
              }),
            ),
          ),
        "E_PF_AUTH_DENIED",
        "sod_violation",
      );
      const funded = await inCtx(
        driver,
        {
          actorId: "funder_actor",
          actorRoles: ["pf_servicer"],
          mfaVerifiedAt: "2026-01-01T00:00:00.000Z",
          idempotencyKey: `fund-ok-${seeded.suffix}`,
        },
        (ctx) =>
          import("../dist/index.js").then((m) =>
            m.fundContract(ctx, {
              contractId: pending.id,
              expectedVersion: pending.version,
              fundedAt: "2026-01-15T00:00:00.000Z",
              disbursementMethod: "ach",
              scheduledDisbursementDate: "2026-01-16",
            }),
          ),
      );
      assert.equal(funded.contract.status, "active");
      assert.equal(funded.disbursements.length, 1);
      const disbursement = funded.disbursements[0];

      // contract:cancel unauthorized role and missing MFA
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "underwriter", actorRoles: ["pf_underwriter"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" }, (ctx) =>
            import("../dist/index.js").then((m) =>
              m.cancelContract(ctx, {
                contractId: funded.contract.id,
                expectedVersion: funded.contract.version,
                cancellationDate: "2026-01-20",
              }),
            ),
          ),
        "E_PF_AUTH_DENIED",
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "canceller", actorRoles: ["pf_admin"], mfaVerifiedAt: null }, (ctx) =>
            import("../dist/index.js").then((m) =>
              m.cancelContract(ctx, {
                contractId: funded.contract.id,
                expectedVersion: funded.contract.version,
                cancellationDate: "2026-01-20",
              }),
            ),
          ),
        "E_PF_MFA_REQUIRED",
      );

      // payment:reverse unauthorized, missing MFA, same-actor SoD
      const payment = await inCtx(
        driver,
        { actorId: "poster_actor", actorRoles: ["pf_servicer"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: `pay-auth-${seeded.suffix}` },
        (ctx) =>
          postPayment(ctx, {
            contractId: funded.contract.id,
            amount: r(50n),
            effectiveDate: "2026-02-01",
            paymentMethod: "ach",
          }),
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "underwriter", actorRoles: ["pf_underwriter"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: `rev-unauth-${seeded.suffix}` }, (ctx) =>
            reversePayment(ctx, {
              contractId: funded.contract.id,
              originalEventId: payment.eventId,
              effectiveDate: "2026-02-02",
              reason: "unauthorized",
            }),
          ),
        "E_PF_AUTH_DENIED",
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "reverser", actorRoles: ["pf_admin"], mfaVerifiedAt: null, idempotencyKey: `rev-nomfa-${seeded.suffix}` }, (ctx) =>
            reversePayment(ctx, {
              contractId: funded.contract.id,
              originalEventId: payment.eventId,
              effectiveDate: "2026-02-02",
              reason: "no mfa",
            }),
          ),
        "E_PF_MFA_REQUIRED",
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "poster_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: `rev-sod-${seeded.suffix}` }, (ctx) =>
            reversePayment(ctx, {
              contractId: funded.contract.id,
              originalEventId: payment.eventId,
              effectiveDate: "2026-02-02",
              reason: "sod",
            }),
          ),
        "E_PF_AUTH_DENIED",
        "sod_violation",
      );

      // disbursement approve SoD + pay unauthorized/MFA
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "underwriter", actorRoles: ["pf_underwriter"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" }, (ctx) =>
            approveDisbursement(ctx, { disbursementId: disbursement.id, expectedVersion: disbursement.version }),
          ),
        "E_PF_AUTH_DENIED",
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "funder_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" }, (ctx) =>
            approveDisbursement(ctx, { disbursementId: disbursement.id, expectedVersion: disbursement.version }),
          ),
        "E_PF_AUTH_DENIED",
        "sod_violation",
      );
      const approved = await inCtx(
        driver,
        { actorId: "approver_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" },
        (ctx) => approveDisbursement(ctx, { disbursementId: disbursement.id, expectedVersion: disbursement.version }),
      );
      assert.equal(approved.status, "approved");
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "payer_actor", actorRoles: ["pf_underwriter"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", idempotencyKey: `payd-unauth-${seeded.suffix}` }, (ctx) =>
            payDisbursement(ctx, { disbursementId: disbursement.id, expectedVersion: approved.version }),
          ),
        "E_PF_AUTH_DENIED",
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "payer_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: null, idempotencyKey: `payd-nomfa-${seeded.suffix}` }, (ctx) =>
            payDisbursement(ctx, { disbursementId: disbursement.id, expectedVersion: approved.version }),
          ),
        "E_PF_MFA_REQUIRED",
      );

      // config:approve unauthorized + missing MFA + success
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "underwriter", actorRoles: ["pf_underwriter"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" }, (ctx) =>
            upsertJurisdictionConfig(ctx, { jurisdictionCode: "US-LA", effectiveYear: 2026, config: {}, enabled: true }),
          ),
        "E_PF_AUTH_DENIED",
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "config_admin", actorRoles: ["pf_admin"], mfaVerifiedAt: null }, (ctx) =>
            upsertJurisdictionConfig(ctx, { jurisdictionCode: "US-LA", effectiveYear: 2026, config: {}, enabled: true }),
          ),
        "E_PF_MFA_REQUIRED",
      );
      const configResult = await inCtx(
        driver,
        { actorId: "config_admin", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" },
        (ctx) => upsertJurisdictionConfig(ctx, { jurisdictionCode: "US-LA", effectiveYear: 2026, config: {}, enabled: true }),
      );
      assert.equal(configResult.jurisdictionCode, "US-LA");

      // admin:manage unauthorized + missing MFA + success
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "underwriter", actorRoles: ["pf_underwriter"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" }, (ctx) =>
            rotatePiiKeys(ctx, { targetKeyId: "k2" }),
          ),
        "E_PF_AUTH_DENIED",
      );
      await assertPfError(
        () =>
          inCtx(driver, { actorId: "admin_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: null }, (ctx) =>
            rotatePiiKeys(ctx, { targetKeyId: "k2" }),
          ),
        "E_PF_MFA_REQUIRED",
      );
      const rotated = await inCtx(
        driver,
        { actorId: "admin_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" },
        (ctx) => rotatePiiKeys(ctx, { targetKeyId: "k2" }),
      );
      assert.equal(rotated.targetKeyId, "k2");

      // Authorized cancel succeeds
      const freshContract = await inCtx(
        driver,
        { actorId: "reader", actorRoles: ["pf_admin"] },
        (ctx) => import("../dist/index.js").then((m) => m.getContract(ctx, funded.contract.id)),
      );
      const cancelled = await inCtx(
        driver,
        { actorId: "canceller_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" },
        (ctx) =>
          import("../dist/index.js").then((m) =>
            m.cancelContract(ctx, {
              contractId: funded.contract.id,
              expectedVersion: freshContract.version,
              cancellationDate: "2026-01-20",
              cancellationFee: r(25n),
            }),
          ),
      );
      assert.equal(cancelled.contract.status, "cancelled");
    });
  });
}

for (const engine of ENGINES) {
  test(`ACH/PII security matrix: auth, PAN guard, zero plaintext, rotation, retention (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const suffix = uniqueSuffix("SEC");
      const vault = new PfPiiVault({ keys: { k1: "test-key-one-material", k2: "test-key-two-material" }, primaryKeyId: "k1" });
      const org = await seedOrganization(driver, {
        suffix,
        vault,
        agencyName: "Secure Agency",
        agencyEmail: "SEALED_AGENCY_EMAIL@example.test",
        agencyPhone: "SEALED-AGENCY-PHONE-555",
        agencyAddress: { line1: "SEALED-AGENCY-ADDRESS 1", city: "Baton Rouge", state: "LA", zip: "70801" },
        borrowerName: "Secure Borrower",
        email: "SEALED_BORROWER_EMAIL@example.test",
        phone: "SEALED-BORROWER-PHONE-777",
        tin: "SEALED-TIN-99988777",
        address: { line1: "SEALED-BORROWER-ADDRESS 2", city: "Baton Rouge", state: "LA", zip: "70802" },
      });
      const seeded = await seedFundedContract(driver, { org, suffix: uniqueSuffix("CSEC"), vault });
      const contract = seeded.contract;
      const companyId = org.companyId;
      const baseNotice = {
        contractId: contract.id,
        dataClassification: "ach_payment_notice",
        amount: r(125n),
        routingNumber: "021000021",
        accountNumber: "987654321012",
        payerName: "Secret Payer Name",
      };
      // Missing authorization -> 422; zero rows.
      await assertPfError(
        () => inCtx(driver, { companyId, actorId: "staff", actorRoles: ["pf_servicer"], vault }, (ctx) =>
          submitPaymentNotice(ctx, { ...baseNotice, idempotencyKey: `missing-auth-${suffix}` }),
        ),
        "E_PF_ACH_AUTH_REQUIRED",
      );
      // Revoked authorization -> 422.
      const auth = await inCtx(driver, { companyId, actorId: "staff", actorRoles: ["pf_servicer"], vault }, (ctx) =>
        recordAchAuthorization(ctx, { contractId: contract.id, authorizationMethod: "web_portal", consentVersion: "1.0", consentText: "I authorize ACH" }),
      );
      await inCtx(driver, { companyId, actorId: "staff", actorRoles: ["pf_servicer"], vault }, (ctx) =>
        revokeAchAuthorization(ctx, auth.id),
      );
      await assertPfError(
        () =>
          inCtx(driver, { companyId, actorId: "staff", actorRoles: ["pf_servicer"], vault }, (ctx) =>
            submitPaymentNotice(ctx, { ...baseNotice, achAuthorizationId: auth.id, idempotencyKey: `revoked-auth-${suffix}` }),
          ),
        "E_PF_ACH_AUTH_REQUIRED",
      );
      const beforePan = await driver.query("SELECT COUNT(*) AS n FROM pf_contact_inquiries");
      const beforeAudit = await driver.query("SELECT COUNT(*) AS n FROM pf_submission_audit_log");
      const testCards = {
        visa: ["4111", "1111", "1111", "1111"].join(""),
        mastercard: ["5555", "5555", "5555", "4444"].join(""),
        amex: ["3782", "8224", "6310", "005"].join(""),
        discover: ["6011", "1111", "1111", "1117"].join(""),
      };
      const panValues = [
        testCards.visa,
        ["4111", "1111", "1111", "1111"].join(" "),
        ["4111", "1111", "1111", "1111"].join("-"),
        testCards.mastercard,
        testCards.amex,
        testCards.discover,
      ];
      const capturedErrors = [];
      for (const card of panValues) {
        const err = await assertPfError(
          () =>
            inCtx(driver, { companyId, actorId: "public", actorRoles: [], vault }, (ctx) =>
              submitContactInquiry(ctx, {
                inquiryType: "general",
                contactName: "Ada Example",
                email: "ada@example.test",
                message: `Please charge card ${card}`,
              }),
            ),
          "E_PF_PAN_DETECTED",
        );
        capturedErrors.push(JSON.stringify({ message: err.message, details: err.details }));
      }
      for (const field of BANNED_CARD_FIELDS) {
        const err = await assertPfError(
          () =>
            inCtx(driver, { companyId, actorId: "public", actorRoles: [], vault }, (ctx) =>
              submitContactInquiry(ctx, {
                inquiryType: "general",
                contactName: "Ada Example",
                email: "ada@example.test",
                message: "clean message",
                [field]: testCards.visa,
              }),
            ),
          "E_PF_PAN_DETECTED",
        );
        capturedErrors.push(JSON.stringify({ message: err.message, details: err.details }));
      }
      const afterPan = await driver.query("SELECT COUNT(*) AS n FROM pf_contact_inquiries");
      const afterAudit = await driver.query("SELECT COUNT(*) AS n FROM pf_submission_audit_log");
      assert.equal(Number(afterPan[0].n), Number(beforePan[0].n));
      assert.equal(Number(afterAudit[0].n), Number(beforeAudit[0].n));
      assert.equal(isValidAbaRoutingNumber("021000021"), true);
      assert.equal(isValidAbaRoutingNumber("000000000"), false);
      assert.equal(isValidAbaRoutingNumber("021000022"), false);
      // Policy numbers, phone numbers, and valid ABA-ish strings accepted.
      const contacted = await inCtx(driver, { companyId, actorId: "public", actorRoles: [], vault }, (ctx) =>
        submitContactInquiry(ctx, {
          inquiryType: "general",
          contactName: "Secret Contact Name",
          email: "secret-contact@example.test",
          phone: "555-SECRET-PHONE",
          message: "Policy GL-2026-004192 and POL-88412093412; phone +1 (555) 123-4567; routing 021000021",
        }),
      );
      assert.equal(contacted.status, "new");
      // Inline consent creates ACH auth and seals PII.
      const notice = await inCtx(driver, { companyId, actorId: "staff", actorRoles: ["pf_servicer"], vault }, (ctx) =>
        submitPaymentNotice(ctx, {
          ...baseNotice,
          idempotencyKey: `inline-${suffix}`,
          consentVersion: "1.0",
          consentText: "I authorize recurring ACH debits",
          clientIp: "203.0.113.10",
        }),
      );
      assert.equal(notice.status, "received");
      assert.equal(notice.accountLast4, "1012");
      assert.equal(notice.accountLookupTokenHash, sha256(`sure-pf-account:${companyId}:987654321012`));
      const rawNotice = await driver.query("SELECT * FROM pf_payment_notices WHERE id = ?", [notice.id]);
      assert.ok(String(rawNotice[0].routing_enc).startsWith("v2:k1:"));
      assert.ok(String(rawNotice[0].account_enc).startsWith("v2:k1:"));
      assert.ok(String(rawNotice[0].payer_name_enc).startsWith("v2:k1:"));
      // Invalid ABA routing fails before DB write.
      await assertPfError(
        () =>
          inCtx(driver, { companyId, actorId: "staff", actorRoles: ["pf_servicer"], vault }, (ctx) =>
            submitPaymentNotice(ctx, {
              ...baseNotice,
              routingNumber: "021000022",
              idempotencyKey: `bad-aba-${suffix}`,
              consentVersion: "1.0",
              consentText: "I authorize",
            }),
          ),
        "E_PF_CLI_ARGS",
        "invalid_aba_routing_number",
      );

      // Issue an agreement notice; encrypted/sensitive fields must not enter snapshot_json.
      const noticeDoc = await inCtx(driver, { companyId, actorId: "issuer", actorRoles: ["pf_admin"], vault }, (ctx) =>
        issueNotice(ctx, { contractId: contract.id, noticeType: "agreement" }),
      );
      assert.ok(!noticeDoc.snapshotJson.includes("SEALED"));
      assert.ok(!noticeDoc.snapshotJson.includes("Secret Payer Name"));
      assert.ok(!noticeDoc.snapshotJson.includes("987654321012"));

      // Adversarial plaintext scan across all non-_enc columns and audit/event/notice tables.
      const sentinels = [
        "SEALED_AGENCY_EMAIL@example.test",
        "SEALED-AGENCY-PHONE-555",
        "SEALED-AGENCY-ADDRESS 1",
        "SEALED_BORROWER_EMAIL@example.test",
        "SEALED-BORROWER-PHONE-777",
        "SEALED-TIN-99988777",
        "SEALED-BORROWER-ADDRESS 2",
        "021000021",
        "987654321012",
        "Secret Payer Name",
        "Secret Contact Name",
        "secret-contact@example.test",
        "555-SECRET-PHONE",
        "203.0.113.10",
      ];
      for (const table of PF_TABLE_NAMES) {
        const rows = await driver.query(`SELECT * FROM ${table}`);
        for (const row of rows) {
          for (const [column, value] of Object.entries(row)) {
            if (column.endsWith("_enc")) continue;
            if (value === null || value === undefined) continue;
            const text = typeof value === "string" ? value : JSON.stringify(value);
            for (const sentinel of sentinels) {
              assert.ok(!text.includes(sentinel), `${table}.${column} leaked plaintext ${sentinel}`);
            }
          }
        }
      }
      for (const errorText of capturedErrors) {
        for (const sentinel of [testCards.visa, testCards.mastercard, testCards.amex, testCards.discover]) {
          assert.ok(!errorText.includes(sentinel));
        }
      }

      // PII rotation k1 -> k2, historical k1 decrypt, retirement guard.
      const agencyRowBefore = (await driver.query("SELECT * FROM pf_agencies WHERE id = ?", [org.agency.id]))[0];
      const borrowerRowBefore = (await driver.query("SELECT * FROM pf_borrowers WHERE id = ?", [org.borrower.id]))[0];
      const oldAgencyEmailEnvelope = String(agencyRowBefore.email_enc);
      const oldBorrowerTinEnvelope = String(borrowerRowBefore.tin_enc);
      const oldRoutingEnvelope = String(rawNotice[0].routing_enc);
      const contactRawBefore = (await driver.query("SELECT * FROM pf_contact_inquiries WHERE id = ?", [contacted.id]))[0];
      const oldContactEmailEnvelope = String(contactRawBefore.email_enc);
      const retireBlocked = await inCtx(driver, { companyId, actorId: "admin_actor", actorRoles: ["pf_admin"], vault }, (ctx) =>
        canRetirePiiKey(ctx, "k1"),
      );
      assert.equal(retireBlocked.canRetire, false);
      assert.ok(retireBlocked.activeRowCount >= 4);
      await assertPfError(
        () =>
          inCtx(driver, { companyId, actorId: "admin_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", vault }, (ctx) =>
            retirePiiKey(ctx, "k1"),
          ),
        "E_PF_CONFLICT",
      );
      const rotated = await inCtx(
        driver,
        { companyId, actorId: "admin_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", vault },
        (ctx) => rotatePiiKeys(ctx, { targetKeyId: "k2" }),
      );
      assert.equal(rotated.targetKeyId, "k2");
      assert.equal(vault.getPrimaryKeyId(), "k2");
      assert.ok(rotated.rotated.pf_agencies >= 1);
      assert.ok(rotated.rotated.pf_borrowers >= 1);
      assert.ok(rotated.rotated.pf_payment_notices >= 1);
      assert.ok(rotated.rotated.pf_contact_inquiries >= 1);
      // Historical k1 envelopes still decrypt until retired.
      assert.equal(vault.unseal(companyId, "pf_agencies", "email_enc", oldAgencyEmailEnvelope), "SEALED_AGENCY_EMAIL@example.test");
      assert.equal(vault.unseal(companyId, "pf_borrowers", "tin_enc", oldBorrowerTinEnvelope), "SEALED-TIN-99988777");
      assert.equal(vault.unseal(companyId, "pf_payment_notices", "routing_enc", oldRoutingEnvelope), "021000021");
      assert.equal(vault.unseal(companyId, "pf_contact_inquiries", "email_enc", oldContactEmailEnvelope), "secret-contact@example.test");
      const agencyAfter = (await driver.query("SELECT * FROM pf_agencies WHERE id = ?", [org.agency.id]))[0];
      assert.equal(agencyAfter.pii_key_id, "k2");
      assert.ok(String(agencyAfter.email_enc).startsWith("v2:k2:"));
      const afterRetire = await inCtx(driver, { companyId, actorId: "admin_actor", actorRoles: ["pf_admin"], vault }, (ctx) =>
        canRetirePiiKey(ctx, "k1"),
      );
      assert.deepEqual(afterRetire, { canRetire: true, activeRowCount: 0 });
      await inCtx(
        driver,
        { companyId, actorId: "admin_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", vault },
        (ctx) => retirePiiKey(ctx, "k1"),
      );
      assert.throws(
        () => vault.unseal(companyId, "pf_agencies", "email_enc", oldAgencyEmailEnvelope),
        (error) => error?.code === "E_PF_CLI_ARGS",
      );
      // Cross-company and cross-column AAD tamper rejection.
      const envelope = vault.seal("company_a", "pf_agencies", "email_enc", "aad-secret");
      assert.equal(vault.unseal("company_a", "pf_agencies", "email_enc", envelope), "aad-secret");
      assert.throws(
        () => vault.unseal("company_b", "pf_agencies", "email_enc", envelope),
        (error) => error?.code === "E_PF_CLI_ARGS" && error?.details?.reason === "pii_decrypt_failed",
      );
      assert.throws(
        () => vault.unseal("company_a", "pf_agencies", "phone_enc", envelope),
        (error) => error?.code === "E_PF_CLI_ARGS" && error?.details?.reason === "pii_decrypt_failed",
      );

      // Retention redaction: expired notices/inquiries redacted; nonexpired preserved; audit entries retained.
      const expiredNotice = await inCtx(driver, { companyId, actorId: "staff", actorRoles: ["pf_servicer"], vault }, (ctx) =>
        submitPaymentNotice(ctx, {
          ...baseNotice,
          idempotencyKey: `expired-notice-${suffix}`,
          retentionExpiresAt: "2020-01-01T00:00:00.000Z",
          consentVersion: "1.0",
          consentText: "I authorize",
        }),
      );
      const activeNotice = await inCtx(driver, { companyId, actorId: "staff", actorRoles: ["pf_servicer"], vault }, (ctx) =>
        submitPaymentNotice(ctx, {
          ...baseNotice,
          idempotencyKey: `active-notice-${suffix}`,
          retentionExpiresAt: "2999-01-01T00:00:00.000Z",
          consentVersion: "1.0",
          consentText: "I authorize",
        }),
      );
      const expiredInquiry = await inCtx(driver, { companyId, actorId: "public", actorRoles: [], vault }, (ctx) =>
        submitContactInquiry(ctx, {
          inquiryType: "general",
          contactName: "Expired Contact",
          email: "expired@example.test",
          message: "expire me",
          retentionExpiresAt: "2020-01-01T00:00:00.000Z",
        }),
      );
      const redaction = await inCtx(
        driver,
        { companyId, actorId: "admin_actor", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z", vault },
        (ctx) => redactExpiredSubmissions(ctx, "2030-01-01T00:00:00.000Z"),
      );
      assert.ok(redaction.paymentNoticesRedacted >= 1);
      assert.ok(redaction.contactInquiriesRedacted >= 1);
      const expiredNoticeRow = (await driver.query("SELECT * FROM pf_payment_notices WHERE id = ?", [expiredNotice.id]))[0];
      assert.equal(expiredNoticeRow.status, "redacted");
      assert.equal(expiredNoticeRow.routing_enc, null);
      assert.equal(expiredNoticeRow.account_enc, null);
      assert.equal(expiredNoticeRow.payer_name_enc, null);
      assert.equal(expiredNoticeRow.pii_key_id, null);
      assert.ok(expiredNoticeRow.redacted_at !== null);
      const activeNoticeRow = (await driver.query("SELECT * FROM pf_payment_notices WHERE id = ?", [activeNotice.id]))[0];
      assert.equal(activeNoticeRow.status, "received");
      assert.ok(String(activeNoticeRow.routing_enc).startsWith("v2:k2:"));
      const expiredInquiryRow = (await driver.query("SELECT * FROM pf_contact_inquiries WHERE id = ?", [expiredInquiry.id]))[0];
      assert.equal(expiredInquiryRow.status, "redacted");
      assert.equal(expiredInquiryRow.email_enc, null);
      assert.equal(expiredInquiryRow.message_enc, null);
      const auditRows = await driver.query(
        "SELECT * FROM pf_submission_audit_log WHERE event_type = 'retention.redacted' AND company_id = ?",
        [companyId],
      );
      assert.ok(auditRows.length >= 2);
      for (const audit of auditRows) {
        const text = JSON.stringify(audit.redacted_summary_json);
        assert.ok(!text.includes("021000021") && !text.includes("987654321012") && !text.includes("expired@example.test"));
      }
    });
  });
}
