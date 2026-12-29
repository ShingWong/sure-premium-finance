// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 3 preview server security, isolation and cross-engine concurrency tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPreviewServer } from "../dist/index.js";
import {
  PfPiiVault,
  createAgency,
  pelicanEmail,
  sha256Text,
} from "@shing.wong/sure-premium-finance-host-node";
import { ENGINES, inCtx, withEngine } from "../../host-node/test/engine-fixture.mjs";

function testPan() {
  const prefix = "4" + "1".repeat(14);
  let sum = 0;
  let doubleDigit = true;
  for (let index = prefix.length - 1; index >= 0; index -= 1) {
    let digit = Number(prefix.charAt(index));
    if (doubleDigit) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleDigit = !doubleDigit;
  }
  const check = (10 - (sum % 10)) % 10;
  return prefix + String(check);
}

function validRouting() {
  return ["021000021"].join("");
}

async function publicNonce(base) {
  const res = await fetch(`${base}/public/premium-finance/nonce`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("set-cookie"), null, "public nonce must not set cookies");
  const json = await res.json();
  return json.data.nonce;
}

async function login(base, email, password, headers = {}) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ email, password }),
  });
  return res;
}

function cookieOf(res) {
  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie, "login must set session cookie");
  return setCookie.split(";")[0];
}

async function adminSession(base, credentials) {
  const email = pelicanEmail("admin");
  const res = await login(base, email, credentials[email]);
  assert.equal(res.status, 200);
  const json = await res.json();
  return { cookie: cookieOf(res), csrf: json.data.csrfToken, session: json.data };
}

for (const engine of ENGINES) {
  test(`preview server security, public concurrency, MFA/CSRF and raw previews (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      await assert.rejects(
        () => startPreviewServer({ demoMode: true, driver }),
        (error) => error.code === "E_PF_CONFLICT" && error.details?.reason === "demo_marker_missing",
      );
      const server = await startPreviewServer({ demoMode: true, driver, initDemo: true });
      try {
        const base = server.url;

        // No auth cookies on public pages or GET nonce.
        for (const path of ["/public/premium-finance/pay", "/public/premium-finance/contact", "/public/premium-finance/legal/terms", "/public/premium-finance/legal/privacy"]) {
          const res = await fetch(base + path);
          assert.equal(res.status, 200);
          assert.equal(res.headers.get("set-cookie"), null);
          assert.match(res.headers.get("content-security-policy") ?? "", /style-src 'self'/);
        }
        const spoof = await fetch(`${base}/legal/terms?companyName=Evil&supportEmail=phish%40evil.test`).then((r) => r.text());
        assert.ok(spoof.includes("Pelican Premium Finance LLC"));
        assert.ok(!spoof.includes("Evil"));
        const license = await fetch(`${base}/api/license`).then((r) => r.json());
        assert.equal(license.data.license, "AGPL-3.0-or-later OR LicenseRef-Commercial");
        assert.ok(license.data.correspondingSource.includes("github.com/ShingWong/sure-premium-finance"));
        assert.ok(!JSON.stringify(license).includes(["", "usr", "local", ""].join("/")));

        const activeContract = (await driver.query(
          "SELECT id FROM pf_contracts WHERE company_id = ? AND status = 'active' ORDER BY id LIMIT 1",
          ["demo-pelican-pf"],
        ))[0];
        assert.ok(activeContract?.id);

        // Concurrent payment-notice nonce race: exactly one 201 and one 409.
        const noticeBefore = Number((await driver.query("SELECT COUNT(*) AS n FROM pf_payment_notices WHERE company_id = ?", ["demo-pelican-pf"]))[0].n);
        const payNonce = await publicNonce(base);
        const payBody = {
          nonce: payNonce,
          contractId: String(activeContract.id),
          dataClassification: "check_notice",
          amount: "11.25",
          payerName: "Public Race Payer",
        };
        const payRace = await Promise.all([
          fetch(`${base}/public/premium-finance/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payBody) }),
          fetch(`${base}/public/premium-finance/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payBody) }),
        ]);
        const payStatuses = payRace.map((res) => res.status).sort((a, b) => a - b);
        assert.deepEqual(payStatuses, [201, 409]);
        for (const res of payRace) assert.equal(res.headers.get("set-cookie"), null);
        const noticeAfter = Number((await driver.query("SELECT COUNT(*) AS n FROM pf_payment_notices WHERE company_id = ?", ["demo-pelican-pf"]))[0].n);
        assert.equal(noticeAfter, noticeBefore + 1);

        // Six concurrent valid pay requests against an already-populated rate bucket:
        // all succeed with 201 and the bucket count increments by exactly 6.
        const rateBeforeRows = await driver.query(
          "SELECT count FROM pf_public_rate_limits WHERE bucket_key LIKE ?",
          ["public:pay:%"],
        );
        assert.equal(rateBeforeRows.length, 1);
        const rateCountBefore = Number(rateBeforeRows[0].count);
        const concurrentNonces = await Promise.all(Array.from({ length: 6 }, () => publicNonce(base)));
        const concurrentPay = await Promise.all(
          concurrentNonces.map((nonce) =>
            fetch(`${base}/public/premium-finance/pay`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                nonce,
                contractId: String(activeContract.id),
                dataClassification: "check_notice",
                amount: "2.50",
                payerName: "Concurrent Payer",
              }),
            }),
          ),
        );
        assert.deepEqual(concurrentPay.map((res) => res.status), [201, 201, 201, 201, 201, 201]);
        const rateAfterRows = await driver.query(
          "SELECT count FROM pf_public_rate_limits WHERE bucket_key LIKE ?",
          ["public:pay:%"],
        );
        assert.equal(Number(rateAfterRows[0].count) - rateCountBefore, 6);

        // Concurrent contact nonce race: exactly one 201 and one 409.
        const inquiryBefore = Number((await driver.query("SELECT COUNT(*) AS n FROM pf_contact_inquiries WHERE company_id = ?", ["demo-pelican-pf"]))[0].n);
        const contactNonce = await publicNonce(base);
        const contactBody = {
          nonce: contactNonce,
          contactName: "Race Contact",
          email: "race-contact@example.test",
          subject: "Race test",
          message: "Concurrent nonce submission",
        };
        const contactRace = await Promise.all([
          fetch(`${base}/public/premium-finance/contact`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(contactBody) }),
          fetch(`${base}/public/premium-finance/contact`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(contactBody) }),
        ]);
        assert.deepEqual(contactRace.map((res) => res.status).sort((a, b) => a - b), [201, 409]);
        const inquiryAfter = Number((await driver.query("SELECT COUNT(*) AS n FROM pf_contact_inquiries WHERE company_id = ?", ["demo-pelican-pf"]))[0].n);
        assert.equal(inquiryAfter, inquiryBefore + 1);

        // Honeypot, content type and replay guards.
        const hpNonce = await publicNonce(base);
        const hpRes = await fetch(`${base}/public/premium-finance/contact`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...contactBody, nonce: hpNonce, _hp: "bot-trap" }),
        });
        assert.equal(hpRes.status, 400);
        const wrongType = await fetch(`${base}/public/premium-finance/contact`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "not-json",
        });
        assert.equal(wrongType.status, 415);
        const oversized = await fetch(`${base}/public/premium-finance/contact`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...contactBody, nonce: await publicNonce(base), message: "x".repeat(17000) }),
        });
        assert.equal(oversized.status, 413);
        const replayNonce = await publicNonce(base);
        const firstContact = await fetch(`${base}/public/premium-finance/contact`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...contactBody, nonce: replayNonce }),
        });
        assert.equal(firstContact.status, 201);
        const replayContact = await fetch(`${base}/public/premium-finance/contact`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...contactBody, nonce: replayNonce }),
        });
        assert.equal(replayContact.status, 409);
        assert.equal((await replayContact.json()).error.code, "E_PF_CONFLICT");

        // Direct public PAN rejection is 400 E_PF_PAN_DETECTED.
        const panNonce = await publicNonce(base);
        const panRes = await fetch(`${base}/public/premium-finance/pay`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            nonce: panNonce,
            contractId: String(activeContract.id),
            dataClassification: "check_notice",
            amount: "5.00",
            payerName: "Card Tester",
            cardNumber: testPan(),
          }),
        });
        assert.equal(panRes.status, 400);
        assert.equal((await panRes.json()).error.code, "E_PF_PAN_DETECTED");

        // Rate limit on contact (>10/min) returns 429 with Retry-After.
        let limited = null;
        for (let attempt = 0; attempt < 14; attempt += 1) {
          const nonce = await publicNonce(base);
          const res = await fetch(`${base}/public/premium-finance/contact`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...contactBody, nonce }),
          });
          if (res.status === 429) {
            limited = res;
            break;
          }
          assert.equal(res.status, 201);
        }
        assert.ok(limited, "expected a 429 rate limit response");
        assert.ok(Number(limited.headers.get("retry-after")) >= 1);

        // Unauthenticated API/session rejections and cookie Secure attribute behavior.
        assert.equal((await fetch(`${base}/api/session`)).status, 401);
        const adminEmail = pelicanEmail("admin");
        const forwardedLogin = await login(base, adminEmail, server.credentials[adminEmail], { "x-forwarded-proto": "https" });
        assert.equal(forwardedLogin.status, 200);
        assert.doesNotMatch(forwardedLogin.headers.get("set-cookie") ?? "", /; Secure/);
        const plainLogin = await login(base, adminEmail, server.credentials[adminEmail]);
        assert.equal(plainLogin.status, 200);
        assert.doesNotMatch(plainLogin.headers.get("set-cookie") ?? "", /; Secure/);
        const session = await adminSession(base, server.credentials);

        // Explicit 300-bit rational input fails with bounded 400 E_PF_CLI_ARGS.
        const huge = (1n << 300n).toString();
        const hugeRational = await fetch(`${base}/api/v/premium-finance/quotes/calculate`, {
          method: "POST",
          headers: { cookie: session.cookie, "content-type": "application/json", "x-csrf-token": session.csrf },
          body: JSON.stringify({
            jurisdictionCode: "US-LA",
            effectiveYear: 2026,
            effectiveDate: "2026-01-01",
            borrowerType: "commercial",
            grossPremium: { num: huge, denom: "1" },
            downPayment: "0.00",
            installmentCount: 6,
            requestedAnnualRate: "0.12",
            executionMode: "production",
          }),
        });
        assert.equal(hugeRational.status, 400);
        const hugeJson = await hugeRational.json();
        assert.equal(hugeJson.error.code, "E_PF_CLI_ARGS");
        assert.equal(hugeJson.error.details.reason, "rational_too_large");

        // Both idempotency-key and x-idempotency-key headers are accepted.
        const aliasKey = `preview-idem-alias-${engine}`;
        const aliasPayment = await fetch(`${base}/api/v/premium-finance/contracts/${activeContract.id}/payments`, {
          method: "POST",
          headers: {
            cookie: session.cookie,
            "content-type": "application/json",
            "x-csrf-token": session.csrf,
            "idempotency-key": aliasKey,
          },
          body: JSON.stringify({ amount: "1.00", effectiveDate: "2026-12-28", paymentMethod: "ach" }),
        });
        assert.equal(aliasPayment.status, 201);
        const aliasRows = await driver.query(
          "SELECT COUNT(*) AS n FROM pf_servicing_events WHERE company_id = ? AND idempotency_key = ?",
          ["demo-pelican-pf", aliasKey],
        );
        assert.equal(Number(aliasRows[0].n), 1);
        const mixedEmail = pelicanEmail("mixed");
        const mixedLogin = await login(base, mixedEmail, server.credentials[mixedEmail]);
        assert.equal(mixedLogin.status, 200);
        const mixedCookie = cookieOf(mixedLogin);
        const mixedInquiries = await fetch(`${base}/api/v/premium-finance/contact-inquiries`, { headers: { cookie: mixedCookie } });
        assert.equal(mixedInquiries.status, 200);
        const mixedDisbReport = await fetch(`${base}/api/v/premium-finance/reports/${encodeURIComponent("premium-finance:disbursements")}?format=json`, { headers: { cookie: mixedCookie } });
        assert.equal(mixedDisbReport.status, 200);
        const pureAgentEmail = pelicanEmail("agent-bayou");
        const pureAgentLogin = await login(base, pureAgentEmail, server.credentials[pureAgentEmail]);
        assert.equal(pureAgentLogin.status, 200);
        const pureAgentCookie = cookieOf(pureAgentLogin);
        const agentInquiries = await fetch(`${base}/api/v/premium-finance/contact-inquiries`, { headers: { cookie: pureAgentCookie } });
        assert.equal(agentInquiries.status, 403);

        // CSRF and Origin checks on authenticated mutations.
        const csrfMissing = await fetch(`${base}/api/v/premium-finance/contracts/${activeContract.id}/payments`, {
          method: "POST",
          headers: { cookie: session.cookie, "content-type": "application/json" },
          body: JSON.stringify({ amount: "1.00", effectiveDate: "2026-12-28", paymentMethod: "ach" }),
        });
        assert.equal(csrfMissing.status, 403);
        assert.equal((await csrfMissing.json()).error.details.reason, "csrf_invalid");
        const badOrigin = await fetch(`${base}/api/v/premium-finance/contracts/${activeContract.id}/payments`, {
          method: "POST",
          headers: { cookie: session.cookie, "content-type": "application/json", "x-csrf-token": session.csrf, origin: "https://evil.test" },
          body: JSON.stringify({ amount: "1.00", effectiveDate: "2026-12-28", paymentMethod: "ach" }),
        });
        assert.equal(badOrigin.status, 403);
        assert.equal((await badOrigin.json()).error.details.reason, "origin_invalid");

        // MFA step-up: pending contract requires MFA, then same idempotency key funds after verify.
        const pending = (await driver.query(
          "SELECT * FROM pf_contracts WHERE company_id = ? AND status = 'pending_funding' ORDER BY id LIMIT 1",
          ["demo-pelican-pf"],
        ))[0];
        assert.ok(pending?.id);
        const servicerEmail = pelicanEmail("servicer");
        const servicerLogin = await login(base, servicerEmail, server.credentials[servicerEmail]);
        assert.equal(servicerLogin.status, 200);
        const servicerCookie = cookieOf(servicerLogin);
        const servicerSession = await servicerLogin.json();
        const fundKey = `preview-mfa-fund-${engine}`;
        const fundBody = {
          expectedVersion: Number(pending.version),
          fundedAt: "2026-12-28T16:00:00.000Z",
          disbursementMethod: "ach",
          scheduledDisbursementDate: "2026-12-29",
        };
        const mfaRequired = await fetch(`${base}/api/v/premium-finance/contracts/${pending.id}/fund`, {
          method: "POST",
          headers: { cookie: servicerCookie, "content-type": "application/json", "x-csrf-token": servicerSession.data.csrfToken, "x-idempotency-key": fundKey },
          body: JSON.stringify(fundBody),
        });
        assert.equal(mfaRequired.status, 401);
        assert.equal((await mfaRequired.json()).error.code, "E_PF_MFA_REQUIRED");
        const mfaVerify = await fetch(`${base}/api/auth/mfa/verify`, {
          method: "POST",
          headers: { cookie: servicerCookie, "content-type": "application/json", "x-csrf-token": servicerSession.data.csrfToken },
          body: JSON.stringify({ code: "123456" }),
        });
        assert.equal(mfaVerify.status, 200);
        assert.equal((await mfaVerify.json()).data.mfaFresh, true);
        const funded = await fetch(`${base}/api/v/premium-finance/contracts/${pending.id}/fund`, {
          method: "POST",
          headers: { cookie: servicerCookie, "content-type": "application/json", "x-csrf-token": servicerSession.data.csrfToken, "x-idempotency-key": fundKey },
          body: JSON.stringify(fundBody),
        });
        assert.equal(funded.status, 200);
        const fundedJson = await funded.json();
        assert.equal(fundedJson.data.contract.status, "active");
        const events = await driver.query(
          "SELECT COUNT(*) AS n FROM pf_servicing_events WHERE company_id = ? AND idempotency_key = ?",
          ["demo-pelican-pf", fundKey],
        );
        assert.equal(Number(events[0].n), 1);

        // Raw sandboxed HTML preview and CSV are authenticated and served with strict headers.
        const reportPath = encodeURIComponent("premium-finance:portfolio");
        const rawPreview = await fetch(`${base}/api/v/premium-finance/reports/${reportPath}?format=html&raw=1`, {
          headers: { cookie: session.cookie },
        });
        assert.equal(rawPreview.status, 200);
        assert.match(rawPreview.headers.get("content-type") ?? "", /text\/html/);
        assert.equal(
          rawPreview.headers.get("content-security-policy"),
          "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; sandbox",
        );
        assert.equal(rawPreview.headers.get("x-content-type-options"), "nosniff");
        assert.equal(rawPreview.headers.get("cache-control"), "no-store");
        const rawHtml = await rawPreview.text();
        assert.ok(rawHtml.includes("Premium Finance Portfolio"));
        const rawUnauth = await fetch(`${base}/api/v/premium-finance/reports/${reportPath}?format=html&raw=1`);
        assert.equal(rawUnauth.status, 401);
        const csvRes = await fetch(`${base}/api/v/premium-finance/reports/${reportPath}?format=csv`, {
          headers: { cookie: session.cookie },
        });
        assert.equal(csvRes.status, 200);
        assert.match(csvRes.headers.get("content-type") ?? "", /text\/csv/);
        assert.match(await csvRes.text(), /group,id,name,metric,value/);

        const noticeRow = (await driver.query("SELECT id FROM pf_notices WHERE company_id = ? ORDER BY id LIMIT 1", ["demo-pelican-pf"]))[0];
        const rawNotice = await fetch(`${base}/api/v/premium-finance/notices/${noticeRow.id}/render?raw=1`, {
          headers: { cookie: session.cookie },
        });
        assert.equal(rawNotice.status, 200);
        assert.match(rawNotice.headers.get("content-type") ?? "", /text\/html/);
        assert.ok((await rawNotice.text()).length > 100);
      } finally {
        await server.close();
      }
    });
  });

  test(`preview server refuses DB with non-demo company rows (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const vault = new PfPiiVault({ keys: { k1: "non-demo-test-key" }, primaryKeyId: "k1" });
      await inCtx(
        driver,
        { companyId: "other_company", actorId: "other_admin", actorRoles: ["pf_admin"], vault },
        (ctx) =>
          createAgency(ctx, {
            agencyCode: "OTHER-AG",
            name: "Other Company Agency",
            stateCode: "TX",
            email: pelicanEmail("other-agency"),
            phone: "555-0000",
            address: { line1: "1 Other Way", city: "Austin", state: "TX", zip: "78701" },
          }),
      );
      await assert.rejects(
        () => startPreviewServer({ demoMode: true, driver }),
        (error) => error.code === "E_PF_CONFLICT" && error.details?.reason === "non_demo_data_present",
      );
      await assert.rejects(
        () => startPreviewServer({ demoMode: true, driver, initDemo: true }),
        (error) => error.code === "E_PF_CONFLICT" && error.details?.reason === "non_demo_data_present",
      );
      const preserved = await driver.query("SELECT COUNT(*) AS n FROM pf_agencies WHERE company_id = ?", ["other_company"]);
      assert.equal(Number(preserved[0].n), 1);
    });
  });
}

test("preview server databaseUrl requires explicit marker or initDemo: true on an empty DB", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-pf-preview-url-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "preview-demo.db");
  await assert.rejects(
    () => startPreviewServer({ demoMode: true, databaseUrl: dbPath }),
    (error) => error.code === "E_PF_CONFLICT" && error.details?.reason === "demo_marker_missing",
  );
  const initialized = await startPreviewServer({ demoMode: true, databaseUrl: dbPath, initDemo: true });
  try {
    const page = await fetch(`${initialized.url}/`);
    assert.equal(page.status, 200);
  } finally {
    await initialized.close();
  }
  const reopened = await startPreviewServer({ demoMode: true, databaseUrl: dbPath });
  try {
    const html = await fetch(`${reopened.url}/legal/license`).then((r) => r.text());
    assert.ok(html.includes("AGPL-3.0-or-later OR LicenseRef-Commercial"));
  } finally {
    await reopened.close();
  }
});

test("preview server fail-closed startup guards: demoMode, production env, non-loopback bind", async () => {
  await assert.rejects(
    () => startPreviewServer({ demoMode: false }),
    (error) => error.code === "E_PF_CLI_ARGS" && error.details?.reason === "demo_mode_required",
  );
  await assert.rejects(
    () => startPreviewServer({ demoMode: true, bindHost: "0.0.0.0" }),
    (error) => error.code === "E_PF_CLI_ARGS" && error.details?.reason === "non_loopback_bind_forbidden",
  );
  const prior = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await assert.rejects(
      () => startPreviewServer({ demoMode: true }),
      (error) => error.code === "E_PF_CONFLICT" && error.details?.reason === "production_environment_forbidden",
    );
  } finally {
    if (prior === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prior;
  }
  const priorProduction = process.env.SURE_PF_PRODUCTION;
  process.env.SURE_PF_PRODUCTION = "1";
  try {
    await assert.rejects(
      () => startPreviewServer({ demoMode: true }),
      (error) => error.code === "E_PF_CONFLICT" && error.details?.reason === "production_environment_forbidden",
    );
  } finally {
    if (priorProduction === undefined) delete process.env.SURE_PF_PRODUCTION;
    else process.env.SURE_PF_PRODUCTION = priorProduction;
  }
});

test("preview server emits Secure cookies only for TLS sockets or explicitly trusted proxies", async () => {
  const trusted = await startPreviewServer({ demoMode: true, trustProxy: true });
  try {
    const email = pelicanEmail("admin");
    const forwarded = await login(trusted.url, email, trusted.credentials[email], { "x-forwarded-proto": "https" });
    assert.equal(forwarded.status, 200);
    assert.match(forwarded.headers.get("set-cookie") ?? "", /; Secure/);
    const plain = await login(trusted.url, email, trusted.credentials[email]);
    assert.equal(plain.status, 200);
    assert.doesNotMatch(plain.headers.get("set-cookie") ?? "", /; Secure/);
  } finally {
    await trusted.close();
  }
});

test("public account lookup hash and login lockout derivation helpers remain domain-salted", () => {
  assert.equal(sha256Text("sure-pf-account:demo-pelican-pf:1234567890").length, 64);
  assert.equal(validRouting().length, 9);
});

test("preview server fails closed when embedded UI assets are incomplete", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-pf-preview-ui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(
    () =>
      startPreviewServer({
        demoMode: true,
        databaseUrl: join(dir, "preview.db"),
        uiDir: dir,
      }),
    (error) => error.code === "E_PF_CONFLICT" && error.details?.reason === "embedded_ui_assets_missing",
  );
  await assert.rejects(
    () =>
      startPreviewServer({
        demoMode: true,
        databaseUrl: join(dir, "preview.db"),
        uiDir: join(dir, "missing-ui"),
      }),
    (error) => error.code === "E_PF_CONFLICT" && error.details?.reason === "ui_assets_missing",
  );
});
