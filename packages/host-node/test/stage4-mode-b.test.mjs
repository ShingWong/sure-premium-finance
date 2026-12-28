// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 4 Mode B standalone sidecar + outbox + Ed25519 SSO
// integration, failure-injection, ordering, replay and reconciliation tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PF_MANIFEST } from "../dist/index.js";
import {
  acquireSureAccountingLock,
  buildSureAccounting,
  loadSureAccountingModules,
  makeClient,
  makeTempDir,
  parseRationalText,
  sureAccountingRoot,
} from "./stage4-helpers.mjs";

if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}
if (!process.env.SURE_ACCOUNTING_VAULT_KEY) {
  process.env.SURE_ACCOUNTING_VAULT_KEY = randomBytes(32).toString("hex");
}

const SA_ROOT = sureAccountingRoot();
const skipReason = SA_ROOT ? false : "SURE_ACCOUNTING_LOCAL_PATH is not set";
let saModules = null;

if (SA_ROOT) {
  await acquireSureAccountingLock();
  buildSureAccounting(SA_ROOT, "off");
  saModules = await loadSureAccountingModules(SA_ROOT);
}

function assertStatus(res, expected, label) {
  const list = Array.isArray(expected) ? expected : [expected];
  if (!list.includes(res.status)) {
    assert.fail(`${label}: expected HTTP ${list.join("/")} but got ${res.status}: ${res.text ?? JSON.stringify(res.body)}`);
  }
  return res;
}

async function httpJson(url, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  let body = options.rawBody;
  if (options.body !== undefined) {
    if (typeof options.body === "string") body = options.body;
    else {
      if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
      body = JSON.stringify(options.body);
    }
  }
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return {
    status: response.status,
    headers: response.headers,
    setCookies: response.headers.getSetCookie?.() ?? [],
    body: parsed,
    text,
  };
}

function makeStandaloneClient(base, cookieHeader, csrfToken) {
  return async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = {
      origin: base,
      cookie: options.cookie ?? cookieHeader,
      ...(options.headers ?? {}),
    };
    if (method !== "GET" && csrfToken) {
      headers["x-csrf-token"] = options.csrfToken ?? csrfToken;
    }
    if (options.body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
    return await httpJson(base + path, {
      method,
      headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
    });
  };
}

function sessionFromExchange(exchange) {
  assertStatus(exchange, 200, "SSO exchange");
  const sessionCookie = exchange.setCookies.find((line) => line.startsWith("sure_vertical_session="));
  const csrfCookie = exchange.setCookies.find((line) => line.startsWith("sure_vertical_csrf="));
  assert.ok(sessionCookie, "standalone session cookie missing");
  assert.ok(csrfCookie, "standalone csrf cookie missing");
  const csrfToken = exchange.body.csrfToken ?? exchange.body.data?.csrfToken;
  assert.equal(typeof csrfToken, "string");
  return {
    cookieHeader: `${sessionCookie.split(";")[0]}; ${csrfCookie.split(";")[0]}`,
    csrfToken,
  };
}

async function createSidecarEnv(t, options = {}) {
  const { sa, server } = saModules;
  const pf = await import("../dist/index.js");
  const dir = makeTempDir(t, "sure-pf-stage4-modeb-");
  const hostDbPath = options.hostDbPath ?? join(dir, "accounting.db");
  const standaloneDbPath = options.standaloneDbPath ?? join(dir, "standalone.db");
  const companyId = options.companyId ?? "sidecar-co";
  const ownerEmail = options.ownerEmail ?? "owner-sidecar@example.test";
  const opsEmail = options.opsEmail ?? "ops-sidecar@example.test";
  const portal1Email = options.portal1Email ?? "portal1-sidecar@example.test";
  const portal2Email = options.portal2Email ?? "portal2-sidecar@example.test";

  const seedDriver = await sa.openDriver({ engine: "sqlite", path: hostDbPath });
  let init;
  let owner;
  let ops;
  let portal1;
  let portal2;
  let sp;
  let ownerId;
  try {
    init = await sa.initCoreBook(seedDriver, {
      companyId,
      legalName: options.legalName ?? "Sidecar Premium Finance Co",
      bookName: options.bookName ?? "Sidecar PF Book",
      baseCurrency: "USD",
      modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
    });
    const store = sa.createAccountingStore(seedDriver);
    const applied = await sa.applyCoaTemplate(store, "us-premium-finance-gaap", {
      companyId,
      bookId: init.bookId,
    });
    assert.ok(applied.applied > 0);
    const auth = await sa.createAccountingAuth({ driver: seedDriver });
    owner = await auth.bootstrapOwner({
      email: ownerEmail,
      password: "StrongPass1A",
      companyId,
      displayName: "Sidecar Owner",
    });
    ownerId = owner.identity.id;
    ops = await auth.createUser(opsEmail, "StrongPass1A", "Sidecar Ops");
    portal1 = await auth.createUser(portal1Email, "StrongPass1A", "Sidecar Portal One");
    portal2 = await auth.createUser(portal2Email, "StrongPass1A", "Sidecar Portal Two");
    const addMembership = async (userId, role) => {
      await seedDriver.execute(
        "INSERT INTO company_memberships (id, company_id, user_id, role, vertical_id, assigned_by, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          randomBytes(16).toString("hex"),
          companyId,
          userId,
          role,
          "premium-finance",
          ownerId,
          1,
          "2026-01-01T00:00:00.000Z",
        ],
      );
    };
    await addMembership(ownerId, "pf_admin");
    await addMembership(ops.id, "pf_admin");
    await addMembership(portal1.id, "pf_agent");
    await addMembership(portal2.id, "pf_agent");
    sp = await auth.createServicePrincipal({
      companyId,
      name: "Stage 4 Sidecar Service Principal",
      allowedVerticalIds: ["premium-finance"],
      actorId: ownerId,
    });
    await seedDriver.execute("UPDATE companies SET enabled_modules_json = ? WHERE id = ?", [
      JSON.stringify({
        inventory: false,
        payroll: false,
        projects: false,
        selfEmployedTax: false,
        verticals: { "premium-finance": true },
      }),
      companyId,
    ]);
  } finally {
    await seedDriver.close();
  }
  const serviceToken = `sa_sp_${sp.keyId}.${sp.secret}`;
  const ssoKey = sa.generateSsoKeyPair("stage4b_key_01", {
    activatedAt: new Date(Date.now() - 120_000).toISOString(),
  });
  const keyring = new sa.SsoKeyRing([ssoKey.entry], { clockSkewSeconds: 30 });
  const issuer = "https://sure-accounting.test";
  const audience = "http://127.0.0.1:4100";
  const revocationTargets = [];
  const hostHandle = await server.startAccountingServer({
    uiDir: join(SA_ROOT, "ui/dist"),
    path: hostDbPath,
    port: 0,
    noOpen: true,
    trustProxy: true,
    log: () => undefined,
    wormAppendHook: (info) => ({
      entryHash: createHash("sha256").update(`stage4b-worm:${info.idempotencyKey}`).digest("hex"),
    }),
    sso: {
      keyring,
      issuer,
      audience,
      mfaMaxAgeSeconds: 900,
      revocationTargets,
    },
  });
  const hostBase = hostHandle.uiUrl.replace(/\/$/, "");
  const realAdapter = new sa.HttpAccountingAdapter({
    baseUrl: hostBase,
    serviceToken,
    timeoutMs: 10_000,
  });
  const adapterHooks = {
    timeoutAfterCommitKey: null,
    postCalls: [],
    getCalls: [],
  };
  const proxyAdapter = {
    async postJournal(input) {
      const key = String(input.idempotencyKey);
      adapterHooks.postCalls.push(key);
      if (adapterHooks.timeoutAfterCommitKey === key) {
        await realAdapter.postJournal(input);
        const error = new Error("simulated ambiguous socket timeout after commit");
        error.code = "ETIMEDOUT";
        throw error;
      }
      return await realAdapter.postJournal(input);
    },
    async getJournalByIdempotencyKey(input) {
      adapterHooks.getCalls.push(String(input.idempotencyKey));
      return await realAdapter.getJournalByIdempotencyKey(input);
    },
  };
  const standaloneNow = { current: Date.now() };
  const standalone = await pf.startPfStandaloneHost({
    manifest: PF_MANIFEST,
    engine: "sqlite",
    path: standaloneDbPath,
    host: "127.0.0.1",
    port: 0,
    bookId: init.bookId,
    now: () => new Date(standaloneNow.current),
    sso: {
      keyring,
      issuer,
      audience,
      ssoCheckUrl: `${hostBase}/api/auth/sso-check`,
      ssoRedeemUrl: `${hostBase}/api/auth/sso-redeem`,
      serviceToken,
      fallbackCheckIntervalMs: 30_000,
      mfaMaxAgeSeconds: 900,
    },
    accountingAdapter: proxyAdapter,
    log: () => undefined,
  });
  const standaloneBase = standalone.url.replace(/\/$/, "");
  revocationTargets.push({
    url: `${standaloneBase}/api/auth/sso-revoke`,
    companyId,
    verticalId: "premium-finance",
  });
  const readHostDriver = await sa.openDriver({ engine: "sqlite", path: hostDbPath });
  const hostStore = sa.createAccountingStore(readHostDriver);
  t.after(async () => {
    await readHostDriver.close().catch(() => undefined);
    await standalone.close().catch(() => undefined);
    await hostHandle.close().catch(() => undefined);
  });

  const env = {
    sa,
    pf,
    dir,
    hostDbPath,
    standaloneDbPath,
    companyId,
    bookId: init.bookId,
    ownerId,
    ownerEmail,
    opsEmail,
    portal1Email,
    portal2Email,
    owner,
    ops,
    portal1,
    portal2,
    portal1Id: portal1.id,
    portal2Id: portal2.id,
    serviceToken,
    keyring,
    issuer,
    audience,
    revocationTargets,
    hostHandle,
    hostBase,
    standalone,
    standaloneBase,
    standaloneNow,
    readHostDriver,
    hostStore,
    realAdapter,
    proxyAdapter,
    adapterHooks,
    async ssoLogin(email, password, opts = {}) {
      const hostClient = makeClient(hostBase);
      const login = await hostClient.login(email, password, {
        ...(opts.enableMfa ? { enableMfa: true } : {}),
      });
      assertStatus(login, 200, `host login ${email}`);
      const codeResponse = await hostClient.request("/api/auth/sso-code", {
        method: "POST",
        body: { verticalId: "premium-finance", audience, companyId },
      });
      assertStatus(codeResponse, 200, `sso-code ${email}`);
      const code = codeResponse.body.data.code;
      const exchange = await httpJson(`${standaloneBase}/api/auth/sso-exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { code },
      });
      const session = sessionFromExchange(exchange);
      return {
        hostClient,
        request: makeStandaloneClient(standaloneBase, session.cookieHeader, session.csrfToken),
        cookieHeader: session.cookieHeader,
        csrfToken: session.csrfToken,
        code,
        codeResponse,
        exchange,
      };
    },
    async issueSsoCode(email, password) {
      const hostClient = makeClient(hostBase);
      assertStatus(await hostClient.login(email, password), 200, `host login ${email}`);
      const codeResponse = await hostClient.request("/api/auth/sso-code", {
        method: "POST",
        body: { verticalId: "premium-finance", audience, companyId },
      });
      assertStatus(codeResponse, 200, `sso-code ${email}`);
      return { hostClient, code: codeResponse.body.data.code, codeResponse };
    },
    async addAgencyScope(userId, agencyId) {
      const driver = await sa.openDriver({ engine: "sqlite", path: hostDbPath });
      try {
        const membershipRows = await driver.query(
          "SELECT id FROM company_memberships WHERE company_id = ? AND user_id = ? AND role = 'pf_agent' AND vertical_id = 'premium-finance'",
          [companyId, userId],
        );
        assert.ok(membershipRows[0]?.id, "portal membership missing");
        await driver.execute(
          "INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            randomBytes(16).toString("hex"),
            String(membershipRows[0].id),
            companyId,
            userId,
            "premium-finance",
            "agency_id",
            agencyId,
            ownerId,
            "2026-01-01T00:00:00.000Z",
          ],
        );
      } finally {
        await driver.close();
      }
    },
    async hostDriver() {
      return await sa.openDriver({ engine: "sqlite", path: hostDbPath });
    },
    async countOutboxStatus(idempotencyKey) {
      const rows = await standalone.driver.query(
        "SELECT status, attempts, lease_owner, lease_expires_at FROM vertical_accounting_outbox WHERE company_id = ? AND idempotency_key = ?",
        [companyId, idempotencyKey],
      );
      return rows[0] ?? null;
    },
    async countHostPostings(idempotencyKey) {
      const rows = await readHostDriver.query(
        "SELECT COUNT(*) AS n FROM service_journal_postings WHERE company_id = ? AND idempotency_key = ?",
        [companyId, idempotencyKey],
      );
      return Number(rows[0]?.n ?? 0);
    },
  };
  return env;
}

async function createAgencyViaStandalone(env, client, suffix) {
  const res = await client("/api/v/premium-finance/agencies", {
    method: "POST",
    body: {
      agencyCode: `SB-AG-${suffix}`,
      name: `Sidecar Agency ${suffix}`,
      stateCode: "FL",
      email: `agency-${suffix}@example.test`,
    },
  });
  assertStatus(res, 201, "standalone create agency");
  return res.body.data;
}

async function createCarrierViaStandalone(env, client, suffix) {
  const res = await client("/api/v/premium-finance/carriers", {
    method: "POST",
    body: {
      carrierCode: `SB-CAR-${suffix}`,
      name: `Sidecar Carrier ${suffix}`,
      carrierType: "carrier",
      stateCode: "FL",
    },
  });
  assertStatus(res, 201, "standalone create carrier");
  return res.body.data;
}

async function createBorrowerViaStandalone(env, client, agencyId, suffix) {
  const res = await client("/api/v/premium-finance/borrowers", {
    method: "POST",
    body: {
      agencyId,
      borrowerCode: `SB-BR-${suffix}`,
      legalName: `Sidecar Sensitive Borrower ${suffix}`,
      borrowerType: "commercial",
      stateCode: "FL",
      tin: "99-9999999",
      email: `borrower-${suffix}-sensitive@example.test`,
      phone: "555-0199",
      address: { line1: "9 Sidecar Way", city: "Miami", state: "FL", zip: "33101" },
    },
  });
  assertStatus(res, 201, "standalone create borrower");
  return res.body.data;
}

async function createPendingContractViaStandalone(env, client, fixtures, suffix, options = {}) {
  const quoteRes = await client("/api/v/premium-finance/quotes", {
    method: "POST",
    body: {
      agencyId: fixtures.agency.id,
      borrowerId: fixtures.borrower.id,
      quoteNumber: `SB-Q-${suffix}`,
      jurisdictionCode: options.jurisdictionCode ?? "US-FL",
      effectiveYear: 2026,
      effectiveDate: options.effectiveDate ?? "2026-01-01",
      borrowerType: "commercial",
      grossPremium: options.grossPremium ?? "1000",
      downPayment: "0",
      installmentCount: options.installmentCount ?? 3,
      requestedAnnualRate: options.requestedAnnualRate ?? "0.12",
      originationFee: options.originationFee ?? "0",
      instrumentClassification: "taxable_written_obligation",
      taxableObligation: options.taxableObligation ?? "800000",
      docStampTaxMode: options.docStampTaxMode ?? "financed",
      docStampItemizedAndDisclosed: true,
      ...(options.extraComponents ? { extraComponents: options.extraComponents } : {}),
    },
  });
  assertStatus(quoteRes, 201, "standalone create quote");
  const quote = quoteRes.body.data.quote;
  const convert = await client(
    `/api/v/premium-finance/quotes/${encodeURIComponent(quote.id)}/convert`,
    {
      method: "POST",
      body: {
        contractNumber: `SB-C-${suffix}`,
        idempotencyKey: `sb-convert-${suffix}`,
        policies: [
          {
            carrierId: fixtures.carrier.id,
            policyNumber: `SB-POL-${suffix}`,
            lineOfBusiness: "commercial_property",
            effectiveDate: options.effectiveDate ?? "2026-01-01",
            expirationDate: "2026-12-31",
            grossPremium: options.grossPremium ?? "1000",
            downPayment: "0",
          },
        ],
      },
    },
  );
  assertStatus(convert, 201, "standalone convert quote");
  const contract = convert.body.data.contract;
  const submit = await client(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contract.id)}/submit`,
    { method: "POST", body: { expectedVersion: contract.version } },
  );
  assertStatus(submit, 200, "standalone submit contract");
  return { quote, contract: submit.body.data.contract };
}

async function fundViaStandalone(env, opsClient, contract, suffix) {
  const res = await opsClient(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contract.id)}/fund`,
    {
      method: "POST",
      body: {
        expectedVersion: contract.version,
        fundedAt: "2026-01-15T00:00:00.000Z",
        disbursementMethod: "ach",
        scheduledDisbursementDate: "2026-01-16",
        idempotencyKey: `sb-fund-${suffix}`,
      },
    },
  );
  assertStatus(res, [200, 201], "standalone fund contract");
  return res.body.data;
}

test("Mode B pure-MIT Flag-OFF host + Ed25519 SSO, strict partition, standard revocation/fallback, pf_agent IDOR and outbox reconcile", { skip: skipReason }, async (t) => {
  const env = await createSidecarEnv(t);
  const { sa } = env;

  // Pure-MIT Flag-OFF host proof.
  const registry = await sa.loadVerticalRegistry({ fresh: true });
  assert.equal(registry.manifests.length, 0);
  assert.equal(registry.hasCopyleft, false);
  const hostLicense = await httpJson(`${env.hostBase}/api/license`);
  assertStatus(hostLicense, 200, "GET Flag-OFF host license");
  assert.equal(hostLicense.body.data.distributionMode, "mit-only");
  assert.equal(hostLicense.body.data.verticals.length, 0);

  const owner = await env.ssoLogin(env.ownerEmail, "StrongPass1A", { enableMfa: true });
  const ops = await env.ssoLogin(env.opsEmail, "StrongPass1A", { enableMfa: true });
  assert.equal(owner.codeResponse.text.includes("eyJ"), false);
  assert.equal(owner.codeResponse.text.includes("assertion"), false);

  // Zero-URL-assertion constraints on sso-exchange.
  const freshCodeRes = await owner.hostClient.request("/api/auth/sso-code", {
    method: "POST",
    body: { verticalId: "premium-finance", audience: env.audience, companyId: env.companyId },
  });
  assertStatus(freshCodeRes, 200, "issue fresh SSO code");
  const freshCode = { code: freshCodeRes.body.data.code };
  const getExchange = await httpJson(
    `${env.standaloneBase}/api/auth/sso-exchange?code=${encodeURIComponent(freshCode.code)}`,
  );
  assertStatus(getExchange, 400, "GET sso-exchange rejected");
  assert.equal(getExchange.body.code, "E_CLI_ARGS");
  const queryPost = await httpJson(
    `${env.standaloneBase}/api/auth/sso-exchange?assertion=fake`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { code: freshCode.code },
    },
  );
  assertStatus(queryPost, 400, "query string assertion rejected");
  assert.equal(queryPost.body.code, "E_CLI_ARGS");
  const validExchange = await httpJson(`${env.standaloneBase}/api/auth/sso-exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { code: freshCode.code },
  });
  sessionFromExchange(validExchange);
  const consumedExchange = await httpJson(`${env.standaloneBase}/api/auth/sso-exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { code: freshCode.code },
  });
  assertStatus(consumedExchange, 401, "single-use SSO code replay rejected");

  // Standalone sidecar legal/license surfaces.
  const sidecarLicense = await httpJson(`${env.standaloneBase}/api/license`);
  assertStatus(sidecarLicense, 200, "GET sidecar license");
  assert.equal(sidecarLicense.body.data.vertical.id, "premium-finance");
  assert.equal(sidecarLicense.body.data.host.license, "MIT");
  assert.equal(sidecarLicense.body.data.hasCopyleft, true);
  assert.equal(
    sidecarLicense.body.data.agplSection13.correspondingSourceUrl,
    "https://github.com/ShingWong/sure-premium-finance",
  );
  const sidecarLegal = await httpJson(`${env.standaloneBase}/legal/license`);
  assertStatus(sidecarLegal, 200, "GET sidecar legal license");
  assert.match(sidecarLegal.text, /AGPL/);
  assert.equal(sidecarLegal.text.includes(SA_ROOT), false);
  const publicTerms = await httpJson(`${env.standaloneBase}/public/premium-finance/legal/terms`);
  assertStatus(publicTerms, 200, "GET sidecar public legal terms");

  // Accounts, scoped agents and contracts.
  const agencyA = await createAgencyViaStandalone(env, owner.request, "A");
  const agencyB = await createAgencyViaStandalone(env, owner.request, "B");
  const carrier = await createCarrierViaStandalone(env, owner.request, "A");
  const borrowerA = await createBorrowerViaStandalone(env, owner.request, agencyA.id, "A");
  const borrowerB = await createBorrowerViaStandalone(env, owner.request, agencyB.id, "B");
  await env.addAgencyScope(env.portal1.id, agencyA.id);
  await env.addAgencyScope(env.portal2.id, agencyA.id);
  const contractA = await createPendingContractViaStandalone(
    env,
    owner.request,
    { agency: agencyA, carrier, borrower: borrowerA },
    "A",
  );
  const contractB = await createPendingContractViaStandalone(
    env,
    owner.request,
    { agency: agencyB, carrier, borrower: borrowerB },
    "B",
  );
  const fundedA = await fundViaStandalone(env, ops.request, contractA.contract, "A");
  assert.ok(fundedA.journal);
  assert.equal(await env.countOutboxStatus(fundedA.journal.idempotencyKey).then((row) => row?.status), "pending");

  // pf_agent scoped list + cross-agency IDOR 403.
  const portal1 = await env.ssoLogin(env.portal1Email, "StrongPass1A");
  const scopedList = await portal1.request(
    `/api/v/premium-finance/contracts?agencyId=${encodeURIComponent(agencyA.id)}`,
  );
  assertStatus(scopedList, 200, "pf_agent scoped list");
  const scopedIds = scopedList.body.data.contracts.map((entry) => entry.id);
  assert.ok(scopedIds.includes(contractA.contract.id));
  assert.equal(scopedIds.includes(contractB.contract.id), false);
  const crossFilter = await portal1.request(
    `/api/v/premium-finance/contracts?agencyId=${encodeURIComponent(agencyB.id)}`,
  );
  assertStatus(crossFilter, 403, "pf_agent cross-agency filter");
  const crossIdor = await portal1.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractB.contract.id)}`,
  );
  assertStatus(crossIdor, 403, "pf_agent cross-agency IDOR");

  // Strict network partition fails closed with 503 E_AUTH_UNAVAILABLE.
  const faultHost = await env.pf.startPfStandaloneHost({
    manifest: PF_MANIFEST,
    engine: "sqlite",
    path: join(env.dir, "fault.db"),
    host: "127.0.0.1",
    port: 0,
    bookId: env.bookId,
    now: () => new Date(env.standaloneNow.current),
    sso: {
      keyring: env.keyring,
      issuer: env.issuer,
      audience: env.audience,
      ssoCheckUrl: "http://127.0.0.1:1/api/auth/sso-check",
      ssoRedeemUrl: `${env.hostBase}/api/auth/sso-redeem`,
      serviceToken: env.serviceToken,
      fallbackCheckIntervalMs: 30_000,
      mfaMaxAgeSeconds: 900,
    },
    log: () => undefined,
  });
  t.after(() => faultHost.close());
  const faultBase = faultHost.url.replace(/\/$/, "");
  const freshFaultCodeRes = await owner.hostClient.request("/api/auth/sso-code", {
    method: "POST",
    body: { verticalId: "premium-finance", audience: env.audience, companyId: env.companyId },
  });
  assertStatus(freshFaultCodeRes, 200, "issue fault SSO code");
  const faultExchange = await httpJson(`${faultBase}/api/auth/sso-exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { code: freshFaultCodeRes.body.data.code },
  });
  const faultSession = sessionFromExchange(faultExchange);
  const faultClient = makeStandaloneClient(faultBase, faultSession.cookieHeader, faultSession.csrfToken);
  const outage = await faultClient(
    "/api/v/premium-finance/contracts/ct_missing/payments",
    {
      method: "POST",
      body: {
        amount: "1",
        effectiveDate: "2026-02-01",
        paymentMethod: "ach",
        idempotencyKey: "fault-pay",
      },
    },
  );
  assertStatus(outage, 503, "strict payment mutation with unreachable host");
  assert.equal(outage.body.code, "E_AUTH_UNAVAILABLE");

  // Standard push revocation: immediate signed callback revokes portal1 session.
  const adminDriver = await env.hostDriver();
  try {
    const adminAuth = await sa.createAccountingAuth({
      driver: adminDriver,
      ssoRevocationTargets: env.revocationTargets,
      ssoRevocationDelivery: {
        keyring: env.keyring,
        fetch: globalThis.fetch.bind(globalThis),
        timeoutMs: 5000,
      },
    });
    adminAuth.registerVerticalPolicy("premium-finance", PF_MANIFEST.rbac);
    await adminAuth.revokeRole({
      companyId: env.companyId,
      userId: env.portal1.id,
      role: "pf_agent",
      actorId: env.ownerId,
    });
  } finally {
    await adminDriver.close();
  }
  const afterPush = await portal1.request(
    `/api/v/premium-finance/contracts?agencyId=${encodeURIComponent(agencyA.id)}`,
  );
  assertStatus(afterPush, 401, "push revocation invalidates Mode B session");
  assert.equal(afterPush.body.code, "E_AUTH_UNAUTHENTICATED");

  // Lost-callback retry outbox + <=60s fallback sso-check revocation.
  const portal2 = await env.ssoLogin(env.portal2Email, "StrongPass1A");
  assertStatus(
    await portal2.request(`/api/v/premium-finance/contracts?agencyId=${encodeURIComponent(agencyA.id)}`),
    200,
    "portal2 initial read",
  );
  const queueDriver = await env.hostDriver();
  try {
    const queueAuth = await sa.createAccountingAuth({
      driver: queueDriver,
      ssoRevocationTargets: env.revocationTargets,
    });
    queueAuth.registerVerticalPolicy("premium-finance", PF_MANIFEST.rbac);
    await queueAuth.revokeRole({
      companyId: env.companyId,
      userId: env.portal2.id,
      role: "pf_agent",
      actorId: env.ownerId,
    });
    const queued = await queueDriver.query(
      "SELECT status, attempts FROM sso_revocation_outbox WHERE user_id = ? ORDER BY created_at DESC LIMIT 1",
      [env.portal2.id],
    );
    assert.equal(String(queued[0]?.status), "pending");
    assert.equal(Number(queued[0]?.attempts ?? 0), 0);
    // Still within fallback interval: local session remains until bounded refresh.
    assertStatus(
      await portal2.request(`/api/v/premium-finance/contracts?agencyId=${encodeURIComponent(agencyA.id)}`),
      200,
      "portal2 read before fallback interval",
    );
    env.standaloneNow.current += 31_000;
    const afterFallback = await portal2.request(
      `/api/v/premium-finance/contracts?agencyId=${encodeURIComponent(agencyA.id)}`,
    );
    assertStatus(afterFallback, 401, "fallback sso-check denies revoked portal2");
    assert.equal(afterFallback.body.code, "E_AUTH_UNAUTHENTICATED");
    const failedBatch = await sa.deliverSsoRevocationBatch(queueDriver, {
      workerId: "stage4-lost-1",
      keyring: env.keyring,
      fetch: async () => new Response(JSON.stringify({ ok: false }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
      maxAttempts: 5,
      baseBackoffMs: 1000,
      now: new Date(),
    });
    assert.equal(failedBatch.length, 1);
    assert.equal(failedBatch[0].status, "failed");
    assert.equal(failedBatch[0].attempts, 1);
    const deliveredBatch = await sa.deliverSsoRevocationBatch(queueDriver, {
      workerId: "stage4-lost-2",
      keyring: env.keyring,
      fetch: globalThis.fetch.bind(globalThis),
      maxAttempts: 5,
      baseBackoffMs: 1000,
      now: new Date(Date.now() + 5000),
    });
    assert.equal(deliveredBatch.length, 1);
    assert.equal(deliveredBatch[0].status, "delivered");
  } finally {
    await queueDriver.close();
  }

  // Outbox flush posts the journal, payload has zero PII, reconcile is clean.
  const flushResult = await env.standalone.flushOutbox();
  assert.ok(flushResult.some((entry) => entry.status === "posted"));
  assert.equal(await env.countHostPostings(fundedA.journal.idempotencyKey), 1);
  const outboxRow = await env.countOutboxStatus(fundedA.journal.idempotencyKey);
  assert.equal(outboxRow?.status, "posted");
  const rawOutbox = await env.standalone.driver.query(
    "SELECT payload_json FROM vertical_accounting_outbox WHERE company_id = ? AND idempotency_key = ?",
    [env.companyId, fundedA.journal.idempotencyKey],
  );
  const outboxText = String(rawOutbox[0]?.payload_json ?? "");
  for (const value of [borrowerA.tin, borrowerA.email, borrowerA.phone, borrowerA.legalName]) {
    assert.equal(outboxText.includes(String(value)), false, `outbox payload leaked PII ${value}`);
  }
  await assert.rejects(
    () => env.standalone.reconcile({ companyId: env.companyId, bookId: env.bookId }),
    (error) => error?.code === "E_PF_CLI_ARGS" && error?.httpStatus === 400,
  );
  const reconciled = await env.standalone.reconcile({
    companyId: env.companyId,
    bookId: env.bookId,
    store: env.hostStore,
  });
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
  assert.equal(reconciled.deadLetterCount, 0);
  assert.equal(reconciled.controlAccountVariances.length, 0);
});

test("Mode B ordered per-contract outbox, dead-letter head-of-line isolation, MFA replay and reconcile", { skip: skipReason }, async (t) => {
  const env = await createSidecarEnv(t);
  const { sa } = env;
  const owner = await env.ssoLogin(env.ownerEmail, "StrongPass1A", { enableMfa: true });
  const ops = await env.ssoLogin(env.opsEmail, "StrongPass1A", { enableMfa: true });
  const agency = await createAgencyViaStandalone(env, owner.request, "ORD");
  const carrier = await createCarrierViaStandalone(env, owner.request, "ORD");
  const borrower = await createBorrowerViaStandalone(env, owner.request, agency.id, "ORD");

  // Contract A funding first, flush so A payment becomes its next sequence.
  const contractA = await createPendingContractViaStandalone(
    env,
    owner.request,
    { agency, carrier, borrower },
    "ORD-A",
  );
  const fundA = await fundViaStandalone(env, ops.request, contractA.contract, "ORD-A");
  await env.standalone.flushOutbox();
  assert.equal(await env.countOutboxStatus(fundA.journal.idempotencyKey).then((r) => r?.status), "posted");

  // Contract B fund remains queued.
  const contractB = await createPendingContractViaStandalone(
    env,
    owner.request,
    { agency, carrier, borrower },
    "ORD-B",
  );
  const fundB = await fundViaStandalone(env, ops.request, contractB.contract, "ORD-B");

  // Contract A payment (closed date) + reversal (open date) queued.
  const payment = await ops.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractA.contract.id)}/payments`,
    {
      method: "POST",
      body: {
        amount: "50",
        effectiveDate: "2026-02-01",
        paymentMethod: "ach",
        idempotencyKey: "ord-pay-A",
      },
    },
  );
  assertStatus(payment, 201, "standalone payment A");
  const reversal = await owner.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractA.contract.id)}/payments/${encodeURIComponent(payment.body.data.eventId)}/reverse`,
    {
      method: "POST",
      body: {
        effectiveDate: "2026-03-01",
        reason: "ordered reversal",
        idempotencyKey: "ord-reverse-A",
      },
    },
  );
  assertStatus(reversal, 200, "standalone reverse payment A");
  const payKey = payment.body.data.journal.idempotencyKey;
  const revKey = reversal.body.data.journal.idempotencyKey;
  const fundBKey = fundB.journal.idempotencyKey;

  // Close period only around Contract A payment date.
  const periodDriver = await env.hostDriver();
  let reopened = false;
  try {
    const periodStore = sa.createAccountingStore(periodDriver);
    const opened = await periodStore.openPeriod({
      companyId: env.companyId,
      bookId: env.bookId,
      name: "Stage4-Closed-Day",
      startDate: "2026-02-01",
      endDate: "2026-02-01",
    });
    await periodStore.closePeriod({
      companyId: env.companyId,
      bookId: env.bookId,
      periodId: opened.id,
      status: "hard_closed",
      actor: env.ownerId,
      actorRoles: ["company_owner"],
      expectedVersion: opened.version,
    });

    const firstFlush = await env.standalone.flushOutbox();
    assert.ok(firstFlush.some((entry) => entry.status === "dead_letter"));
    assert.equal(await env.countOutboxStatus(fundBKey).then((r) => r?.status), "posted");
    const payRow = await env.countOutboxStatus(payKey);
    assert.equal(payRow?.status, "dead_letter");
    const revRow = await env.countOutboxStatus(revKey);
    assert.equal(revRow?.status, "pending", "successor event must remain blocked behind dead-letter head");
    assert.equal(Number(revRow?.attempts ?? 0), 0, "blocked successor must never be dispatched");
    assert.equal(await env.countHostPostings(payKey), 0);
    assert.equal(await env.countHostPostings(revKey), 0);

    // Reopen period.
    const periods = await periodStore.listPeriods(env.bookId, env.companyId);
    const closedPeriod = periods.find((period) => period.name === "Stage4-Closed-Day");
    assert.ok(closedPeriod);
    await periodStore.openPeriod({
      companyId: env.companyId,
      bookId: env.bookId,
      name: closedPeriod.name,
      startDate: closedPeriod.startDate,
      endDate: closedPeriod.endDate,
      reopen: true,
      actor: env.ownerId,
      actorRoles: ["company_owner"],
    });
    reopened = true;
  } finally {
    await periodDriver.close();
  }
  assert.equal(reopened, true);

  const payDead = await env.standalone.driver.query(
    "SELECT id FROM vertical_accounting_outbox WHERE company_id = ? AND idempotency_key = ?",
    [env.companyId, payKey],
  );
  const payEntryId = String(payDead[0].id);
  await assert.rejects(
    () => env.standalone.replayDeadLetter(payEntryId, { actorId: env.ownerId, mfaVerified: false }),
    (error) => error?.code === "E_MFA_REQUIRED" && error?.httpStatus === 401,
  );
  await assert.rejects(
    () =>
      env.standalone.replayDeadLetter(payEntryId, {
        actorId: env.portal1Id,
        actorRoles: ["pf_agent"],
        mfaVerified: true,
      }),
    (error) => error?.code === "E_PF_AUTH_DENIED" && error?.httpStatus === 403,
  );
  await assert.rejects(
    () => env.standalone.replayDeadLetter(payEntryId, { actorId: env.ownerId, mfaVerified: true }),
    (error) => error?.code === "E_PF_AUTH_DENIED" && error?.httpStatus === 403,
  );
  assert.equal(await env.countOutboxStatus(payKey).then((r) => r?.status), "dead_letter");
  const replayed = await env.standalone.replayDeadLetter(payEntryId, {
    actorId: env.ownerId,
    actorRoles: ["pf_admin"],
    mfaVerified: true,
  });
  assert.equal(replayed.status, "pending");

  const secondFlush = await env.standalone.flushOutbox();
  assert.ok(secondFlush.length >= 2);
  assert.equal(await env.countOutboxStatus(payKey).then((r) => r?.status), "posted");
  assert.equal(await env.countOutboxStatus(revKey).then((r) => r?.status), "posted");
  assert.equal(await env.countHostPostings(payKey), 1);
  assert.equal(await env.countHostPostings(revKey), 1);
  const postOrder = env.adapterHooks.postCalls;
  assert.ok(
    postOrder.indexOf(payKey) < postOrder.indexOf(revKey),
    "payment must be dispatched before its reversal",
  );
  const reconciled = await env.standalone.reconcile({
    companyId: env.companyId,
    bookId: env.bookId,
    store: env.hostStore,
  });
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
  assert.equal(reconciled.deadLetterCount, 0);
  assert.equal(reconciled.missingInGl.length, 0);
  assert.equal(reconciled.controlAccountVariances.length, 0);
});

test("Mode B crash recovery, ambiguous timeout/G Worker-2 GET-before-repost and Flag-OFF restore fail-closed", { skip: skipReason }, async (t) => {
  const env = await createSidecarEnv(t);
  const { sa } = env;
  const owner = await env.ssoLogin(env.ownerEmail, "StrongPass1A", { enableMfa: true });
  const ops = await env.ssoLogin(env.opsEmail, "StrongPass1A", { enableMfa: true });
  const agency = await createAgencyViaStandalone(env, owner.request, "RCV");
  const carrier = await createCarrierViaStandalone(env, owner.request, "RCV");
  const borrower = await createBorrowerViaStandalone(env, owner.request, agency.id, "RCV");

  // 1) Worker crash before post: claim with Worker 1, expire lease, Worker 2 delivers once.
  const c1 = await createPendingContractViaStandalone(
    env,
    owner.request,
    { agency, carrier, borrower },
    "RCV-1",
  );
  const f1 = await fundViaStandalone(env, ops.request, c1.contract, "RCV-1");
  const key1 = f1.journal.idempotencyKey;
  const claimed = await sa.claimOutboxBatch(env.standalone.driver, {
    workerId: "crash-worker-1",
    leaseMs: 1,
    limit: 50,
    now: new Date(env.standaloneNow.current),
  });
  assert.ok(claimed.some((entry) => entry.idempotencyKey === key1 && entry.status === "sending"));
  env.standaloneNow.current += 5_000;
  const crashFlush = await env.standalone.flushOutbox();
  assert.ok(crashFlush.some((entry) => entry.idempotencyKey === key1 && entry.status === "posted"));
  assert.equal(await env.countHostPostings(key1), 1, "no duplicate GL rows after crash recovery");
  assert.ok(env.adapterHooks.postCalls.filter((key) => key === key1).length === 1);

  // 2) Ambiguous timeout after host commit: GET probe detects receipt without reposting.
  const c2 = await createPendingContractViaStandalone(
    env,
    owner.request,
    { agency, carrier, borrower },
    "RCV-2",
  );
  const f2 = await fundViaStandalone(env, ops.request, c2.contract, "RCV-2");
  const key2 = f2.journal.idempotencyKey;
  env.adapterHooks.timeoutAfterCommitKey = key2;
  const timeoutFlush = await env.standalone.flushOutbox();
  env.adapterHooks.timeoutAfterCommitKey = null;
  assert.ok(timeoutFlush.some((entry) => entry.idempotencyKey === key2 && entry.status === "posted"));
  assert.equal(env.adapterHooks.postCalls.filter((key) => key === key2).length, 1);
  assert.ok(env.adapterHooks.getCalls.filter((key) => key === key2).length >= 1);
  assert.equal(await env.countHostPostings(key2), 1);
  assert.equal(await env.countOutboxStatus(key2).then((row) => row?.status), "posted");

  // 3) Worker 1 posted remotely then crashed before local status update; Worker 2 must GET first.
  const c3 = await createPendingContractViaStandalone(
    env,
    owner.request,
    { agency, carrier, borrower },
    "RCV-3",
  );
  const f3 = await fundViaStandalone(env, ops.request, c3.contract, "RCV-3");
  const key3 = f3.journal.idempotencyKey;
  const outbox3 = (
    await env.standalone.driver.query(
      "SELECT * FROM vertical_accounting_outbox WHERE company_id = ? AND idempotency_key = ?",
      [env.companyId, key3],
    )
  )[0];
  const payload3 = JSON.parse(String(outbox3.payload_json));
  const remoteReceipt = await env.realAdapter.postJournal({
    ...payload3,
    companyId: env.companyId,
    bookId: env.bookId,
    verticalId: "premium-finance",
    sourceEventId: String(outbox3.source_event_id),
    idempotencyKey: key3,
  });
  assert.equal(typeof remoteReceipt.transactionId, "string");
  const nowIso = new Date(env.standaloneNow.current).toISOString();
  const expired = new Date(env.standaloneNow.current - 1000).toISOString();
  await env.standalone.driver.execute(
    "UPDATE vertical_accounting_outbox SET status = ?, lease_owner = ?, lease_expires_at = ?, attempts = ?, updated_at = ? WHERE id = ?",
    ["sending", "crashed-worker-1", expired, 1, nowIso, String(outbox3.id)],
  );
  const postsBeforeRecovery = env.adapterHooks.postCalls.filter((key) => key === key3).length;
  const getsBeforeRecovery = env.adapterHooks.getCalls.filter((key) => key === key3).length;
  const recoveryFlush = await env.standalone.flushOutbox();
  assert.ok(recoveryFlush.some((entry) => entry.idempotencyKey === key3 && entry.status === "posted"));
  assert.equal(
    env.adapterHooks.postCalls.filter((key) => key === key3).length,
    postsBeforeRecovery,
    "Worker 2 must not POST after GET-before-repost found the remote journal",
  );
  assert.ok(
    env.adapterHooks.getCalls.filter((key) => key === key3).length > getsBeforeRecovery,
    "Worker 2 must GET by idempotency key before any repost",
  );
  assert.equal(await env.countHostPostings(key3), 1, "no duplicate GL rows after GET-before-repost");
  assert.equal(await env.countOutboxStatus(key3).then((row) => row?.status), "posted");

  const reconciled = await env.standalone.reconcile({
    companyId: env.companyId,
    bookId: env.bookId,
    store: env.hostStore,
  });
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
  assert.equal(reconciled.controlAccountVariances.length, 0);

  // Flag-OFF pure-MIT restore rejects a snapshot requiring the premium-finance vertical.
  const worm = await import(
    pathToFileURL(resolve(SA_ROOT, "packages/host-node/dist/worm.js")).href
  );
  const snapDriver = await env.hostDriver();
  let snapshotBytes;
  try {
    const snap = await worm.snapshotDatabase(
      { driver: snapDriver },
      { createdAt: "2026-12-27T00:00:00.000Z" },
    );
    const parsed = JSON.parse(new TextDecoder().decode(snap.bytes));
    parsed.verticalSchemaVersions = { "premium-finance": 1 };
    snapshotBytes = new TextEncoder().encode(JSON.stringify(parsed));
  } finally {
    await snapDriver.close();
  }
  const restorePath = join(env.dir, "flag-off-restore.db");
  const restoreDriver = await env.sa.openDriver({ engine: "sqlite", path: restorePath });
  try {
    await assert.rejects(
      () => worm.restoreDatabaseSnapshot({ driver: restoreDriver }, snapshotBytes),
      (error) =>
        error?.code === "E_WORM_BACKUP_FAILED" && /not compiled into this build/.test(error.message),
    );
  } finally {
    await restoreDriver.close().catch(() => undefined);
  }
});


test("Mode B reconcile requires authoritative GL store and detects out-of-band 1200 drift", { skip: skipReason }, async (t) => {
  const env = await createSidecarEnv(t);
  const owner = await env.ssoLogin(env.ownerEmail, "StrongPass1A", { enableMfa: true });
  const ops = await env.ssoLogin(env.opsEmail, "StrongPass1A", { enableMfa: true });
  const agency = await createAgencyViaStandalone(env, owner.request, "DRIFT");
  const carrier = await createCarrierViaStandalone(env, owner.request, "DRIFT");
  const borrower = await createBorrowerViaStandalone(env, owner.request, agency.id, "DRIFT");
  const pending = await createPendingContractViaStandalone(
    env,
    owner.request,
    { agency, carrier, borrower },
    "DRIFT",
  );
  const funded = await fundViaStandalone(env, ops.request, pending.contract, "DRIFT");
  await env.standalone.flushOutbox();
  assert.equal(await env.countOutboxStatus(funded.journal.idempotencyKey).then((r) => r?.status), "posted");

  await assert.rejects(
    () => env.standalone.reconcile({ companyId: env.companyId, bookId: env.bookId }),
    (error) =>
      error?.code === "E_PF_CLI_ARGS" &&
      error?.httpStatus === 400 &&
      error?.details?.reason === "missing_trial_balance_source",
  );

  const clean = await env.standalone.reconcile({
    companyId: env.companyId,
    bookId: env.bookId,
    store: env.hostStore,
  });
  assert.equal(clean.ok, true, JSON.stringify(clean));
  assert.equal(clean.controlAccountVariances.length, 0);

  const accountRows = await env.readHostDriver.query(
    "SELECT id, code FROM accounts WHERE company_id = ? AND book_id = ? AND code IN ('1200', '1010')",
    [env.companyId, env.bookId],
  );
  const acct1200 = accountRows.find((row) => String(row.code) === "1200");
  const acct1010 = accountRows.find((row) => String(row.code) === "1010");
  assert.ok(acct1200?.id && acct1010?.id, "host COA accounts 1200/1010 must exist");
  const commodity = await env.hostStore.getDefaultCommodity(env.companyId);
  const driftTx = await env.hostStore.createTransaction({
    companyId: env.companyId,
    bookId: env.bookId,
    currencyId: commodity.id,
    postDate: "2026-01-15",
    description: "Out-of-band GL drift on 1200",
    status: "posted",
    idempotencyKey: "stage4-modeb-drift-1200",
    splits: [
      {
        accountId: String(acct1200.id),
        valueNum: 100n,
        valueDenom: 1n,
        memo: "unexplained debit to 1200",
      },
      {
        accountId: String(acct1010.id),
        valueNum: -100n,
        valueDenom: 1n,
        memo: "balancing credit to 1010",
      },
    ],
  });
  assert.equal(driftTx.status, "posted");

  const drifted = await env.standalone.reconcile({
    companyId: env.companyId,
    bookId: env.bookId,
    store: env.hostStore,
  });
  assert.equal(drifted.ok, false, JSON.stringify(drifted));
  const variance = drifted.controlAccountVariances.find((entry) => entry.accountCode === "1200");
  assert.ok(variance, `expected 1200 variance, got ${JSON.stringify(drifted.controlAccountVariances)}`);
  assert.deepEqual(variance.variance, { num: "100", denom: "1" });
});
