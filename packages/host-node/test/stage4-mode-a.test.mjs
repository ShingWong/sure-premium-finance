// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 4 Mode A embedded integration, atomic transaction/WORM
// rollback, RBAC/F2 scopes, disable blockers, WORM restore and demo tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  add,
  cmp,
  eq,
  formatRationalDecimal,
  rational,
  sub,
} from "@shing.wong/sure-premium-finance-rules";
import {
  PF_MANIFEST,
  computePfControlAccountExpectations,
  formatPfRational,
  seedExamplePfCompany,
} from "../dist/index.js";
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
  buildSureAccounting(SA_ROOT, "on");
  saModules = await loadSureAccountingModules(SA_ROOT);
}

const ZERO = rational(0n);
const CONTROL_CODES = ["1200", "1210", "1220", "1230", "2100", "2200"];

function toRat(value) {
  if (value && typeof value === "object" && value.num !== undefined && value.denom !== undefined) {
    return rational(BigInt(String(value.num)), BigInt(String(value.denom)));
  }
  if (typeof value === "string" || typeof value === "number") return parseRationalText(String(value));
  throw new Error(`invalid rational value ${JSON.stringify(value)}`);
}

function decimal(value) {
  return formatRationalDecimal(toRat(value), 2);
}

function assertStatus(res, expected, label) {
  const list = Array.isArray(expected) ? expected : [expected];
  if (!list.includes(res.status)) {
    assert.fail(`${label}: expected HTTP ${list.join("/")} but got ${res.status}: ${res.text}`);
  }
  return res;
}

async function createModeAHost(t, options = {}) {
  if (!saModules) throw new Error(skipReason || "sure-accounting modules unavailable");
  const { sa, server } = saModules;
  const dir = makeTempDir(t, "sure-pf-stage4-modea-");
  const dbPath = options.dbPath ?? join(dir, "accounting.db");
  const companyId = options.companyId ?? "mode-a-co";
  const ownerEmail = options.ownerEmail ?? "owner-modea@example.test";
  const driver = await sa.openDriver({ engine: "sqlite", path: dbPath });
  const init = await sa.initCoreBook(driver, {
    companyId,
    legalName: options.legalName ?? "Mode A Premium Finance Co",
    bookName: options.bookName ?? "Mode A PF Book",
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const auth = await sa.createAccountingAuth({ driver });
  auth.registerVerticalPolicy("premium-finance", PF_MANIFEST.rbac);
  const owner = await auth.bootstrapOwner({
    email: ownerEmail,
    password: "StrongPass1A",
    companyId,
    displayName: "Mode A Owner",
  });
  await auth.assignRole({
    companyId,
    userId: owner.identity.id,
    role: "pf_admin",
    verticalId: "premium-finance",
    actorId: owner.identity.id,
  });
  const opsEmail = options.opsEmail ?? "ops-modea@example.test";
  const ops = await auth.createUser(opsEmail, "StrongPass1A", "Mode A Ops");
  await auth.assignRole({
    companyId,
    userId: ops.id,
    role: "pf_admin",
    verticalId: "premium-finance",
    actorId: owner.identity.id,
  });
  await driver.close();

  const wormHook =
    options.wormAppendHook ??
    ((info) => ({
      entryHash: createHash("sha256").update(`stage4-worm:${info.idempotencyKey}`).digest("hex"),
    }));
  const handle = await server.startAccountingServer({
    uiDir: join(SA_ROOT, "ui/dist"),
    path: dbPath,
    port: 0,
    noOpen: true,
    log: () => undefined,
    wormAppendHook: wormHook,
  });
  const client = makeClient(handle.uiUrl.replace(/\/$/, ""));
  const loggedIn = await client.login(ownerEmail, "StrongPass1A", { enableMfa: true });
  assertStatus(loggedIn, 200, "Mode A owner login");
  const opsClient = makeClient(handle.uiUrl.replace(/\/$/, ""));
  const opsLogin = await opsClient.login(opsEmail, "StrongPass1A", { enableMfa: true });
  assertStatus(opsLogin, 200, "Mode A ops login");
  const readDriver = await sa.openDriver({ engine: "sqlite", path: dbPath });
  const store = sa.createAccountingStore(readDriver);
  t.after(async () => {
    await readDriver.close().catch(() => undefined);
    await handle.close().catch(() => undefined);
  });

  const host = {
    dir,
    dbPath,
    companyId,
    bookId: init.bookId,
    base: handle.uiUrl.replace(/\/$/, ""),
    handle,
    client,
    opsClient,
    ownerId: owner.identity.id,
    ownerEmail,
    opsId: ops.id,
    opsEmail,
    readDriver,
    store,
    sa,
    async glSnapshot() {
      const report = await store.trialBalanceReport({
        companyId,
        bookId: init.bookId,
        statuses: ["posted"],
        includeZero: true,
      });
      assert.equal(report.balanced, true, "Mode A GL trial balance must stay balanced");
      const gl = Object.fromEntries(CONTROL_CODES.map((code) => [code, ZERO]));
      for (const account of report.accounts) {
        if (account.code && Object.prototype.hasOwnProperty.call(gl, account.code)) {
          gl[account.code] = toRat(account.value);
        }
      }
      return gl;
    },
    async pfExpectations() {
      return await computePfControlAccountExpectations(readDriver, companyId, init.bookId);
    },
  };
  return host;
}

async function preparePf(host) {
  const coa = await host.client.request("/api/coa/apply", {
    method: "POST",
    body: { templateId: "us-premium-finance-gaap" },
  });
  assertStatus(coa, 200, "apply us-premium-finance-gaap COA");
  const patched = await host.client.request(`/api/companies/${encodeURIComponent(host.companyId)}/modules`, {
    method: "PATCH",
    body: { verticals: { "premium-finance": true } },
  });
  assertStatus(patched, 200, "enable premium-finance module");
  return patched;
}

async function createCoreFixtures(host, suffix) {
  const agency = await host.client.request("/api/v/premium-finance/agencies", {
    method: "POST",
    body: {
      agencyCode: `AG-${suffix}`,
      name: `Agency ${suffix}`,
      stateCode: "FL",
      email: `agency-${suffix}@example.test`,
      phone: "555-0101",
    },
  });
  assertStatus(agency, 201, "create PF agency");
  const carrier = await host.client.request("/api/v/premium-finance/carriers", {
    method: "POST",
    body: {
      carrierCode: `CAR-${suffix}`,
      name: `Carrier ${suffix}`,
      carrierType: "carrier",
      stateCode: "FL",
    },
  });
  assertStatus(carrier, 201, "create PF carrier");
  const borrower = await host.client.request("/api/v/premium-finance/borrowers", {
    method: "POST",
    body: {
      agencyId: agency.body.data.id,
      borrowerCode: `BR-${suffix}`,
      legalName: `Sensitive Borrower ${suffix}`,
      borrowerType: "commercial",
      stateCode: "FL",
      tin: "99-9999999",
      email: `borrower-${suffix}-sensitive@example.test`,
      phone: "555-0199",
      address: { line1: "1 Private Way", city: "Miami", state: "FL", zip: "33101" },
    },
  });
  assertStatus(borrower, 201, "create PF borrower");
  return {
    agency: agency.body.data,
    carrier: carrier.body.data,
    borrower: borrower.body.data,
  };
}

async function createQuotedPendingContract(host, fixtures, suffix, options = {}) {
  const quoteBody = {
    agencyId: fixtures.agency.id,
    borrowerId: fixtures.borrower.id,
    quoteNumber: `Q-${suffix}`,
    jurisdictionCode: options.jurisdictionCode ?? "US-FL",
    effectiveYear: options.effectiveYear ?? 2026,
    effectiveDate: options.effectiveDate ?? "2026-01-01",
    borrowerType: "commercial",
    grossPremium: options.grossPremium ?? "5000",
    downPayment: "0",
    installmentCount: options.installmentCount ?? 6,
    requestedAnnualRate: options.requestedAnnualRate ?? "0.12",
    originationFee: options.originationFee ?? "20",
    instrumentClassification: "taxable_written_obligation",
    taxableObligation: options.taxableObligation ?? "800000",
    docStampTaxMode: options.docStampTaxMode ?? "financed",
    docStampItemizedAndDisclosed: true,
    ...(options.extraComponents ? { extraComponents: options.extraComponents } : {}),
  };
  const quoteRes = await host.client.request("/api/v/premium-finance/quotes", {
    method: "POST",
    body: quoteBody,
  });
  assertStatus(quoteRes, 201, "create PF quote");
  const quote = quoteRes.body.data.quote;
  const contractNumber = `C-${suffix}`;
  const convert = await host.client.request(
    `/api/v/premium-finance/quotes/${encodeURIComponent(quote.id)}/convert`,
    {
      method: "POST",
      body: {
        contractNumber,
        idempotencyKey: `convert-${suffix}`,
        policies: [
          {
            carrierId: fixtures.carrier.id,
            policyNumber: `POL-${suffix}`,
            lineOfBusiness: "commercial_property",
            effectiveDate: options.effectiveDate ?? "2026-01-01",
            expirationDate: `${options.effectiveYear ?? 2026}-12-31`,
            grossPremium: options.grossPremium ?? "5000",
            downPayment: "0",
          },
        ],
      },
    },
  );
  assertStatus(convert, 201, "convert PF quote");
  const contract = convert.body.data.contract;
  const submit = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contract.id)}/submit`,
    {
      method: "POST",
      body: { expectedVersion: contract.version },
    },
  );
  assertStatus(submit, 200, "submit PF contract");
  return { quote, contract: submit.body.data.contract, contractNumber };
}

async function fundViaHttp(host, contract, suffix, options = {}) {
  const before = await host.glSnapshot();
  const funded = await host.opsClient.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contract.id)}/fund`,
    {
      method: "POST",
      body: {
        expectedVersion: contract.version,
        fundedAt: options.fundedAt ?? "2026-01-15T00:00:00.000Z",
        disbursementMethod: "ach",
        scheduledDisbursementDate: "2026-01-16",
        idempotencyKey: options.idempotencyKey ?? `fund-${suffix}`,
      },
    },
  );
  assertStatus(funded, [200, 201], "fund PF contract");
  assert.ok(funded.body.data.journal, "fund must return its canonical journal");
  const after = await assertEventReconciled(host, before, funded.body.data.journal, "contract funded");
  return { ...funded.body.data, before, after };
}

async function assertEventReconciled(host, beforeGl, journal, label) {
  assert.ok(journal && Array.isArray(journal.splits), `${label}: journal missing`);
  const expectedGl = { ...beforeGl };
  for (const split of journal.splits) {
    const amount = parseRationalText(split.amount);
    const signed = split.direction === "debit" ? amount : sub(ZERO, amount);
    expectedGl[split.accountCode] = add(expectedGl[split.accountCode] ?? ZERO, signed);
  }
  const afterGl = await host.glSnapshot();
  const pf = await host.pfExpectations();
  for (const code of CONTROL_CODES) {
    assert.ok(
      eq(afterGl[code] ?? ZERO, expectedGl[code] ?? ZERO),
      `${label}: GL ${code} before + journal delta mismatch (${formatPfRational(afterGl[code] ?? ZERO)} vs ${formatPfRational(expectedGl[code] ?? ZERO)})`,
    );
    assert.ok(
      eq(afterGl[code] ?? ZERO, pf[code]),
      `${label}: control ${code} GL ${formatPfRational(afterGl[code] ?? ZERO)} != PF subledger ${formatPfRational(pf[code])}`,
    );
  }
  return afterGl;
}

async function seedScopedUser(dbPath, companyId, ownerId, options) {
  const { sa } = saModules;
  const driver = await sa.openDriver({ engine: "sqlite", path: dbPath });
  try {
    const auth = await sa.createAccountingAuth({ driver });
    auth.registerVerticalPolicy("premium-finance", PF_MANIFEST.rbac);
    const user = await auth.createUser(options.email, "StrongPass1A", options.displayName ?? "Stage 4 User");
    await auth.setRoles({
      companyId,
      userId: user.id,
      roles: options.roles.map((entry) => entry.role),
      actorId: ownerId,
    });
    const activeMemberships = await auth.activeMembershipsForUser(user.id, companyId);
    const memberships = options.roles.map((entry) => {
      const membership = activeMemberships.find(
        (candidate) =>
          candidate.role === entry.role &&
          (entry.verticalId ? candidate.verticalId === entry.verticalId : true),
      );
      assert.ok(membership?.id, `membership for ${entry.role} missing`);
      return { role: entry.role, membership };
    });
    for (const scope of options.scopes ?? []) {
      const membership = memberships.find((entry) => entry.role === scope.role)?.membership;
      assert.ok(membership?.id, `membership for ${scope.role} missing`);
      await driver.execute(
        "INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          randomBytes(16).toString("hex"),
          membership.id,
          companyId,
          user.id,
          scope.verticalId,
          scope.scopeKey,
          scope.scopeValue,
          ownerId,
          "2026-01-01T00:00:00.000Z",
        ],
      );
    }
    return { user, memberships };
  } finally {
    await driver.close();
  }
}

test("Mode A Flag-ON build, manifest/UI validation, boot, license and public legal routes", { skip: skipReason }, async (t) => {
  const { plugin } = saModules;
  const validated = plugin.assertHostCompatibility(plugin.validateVerticalManifest(PF_MANIFEST), {
    hostApiVersion: plugin.HOST_VERTICAL_API_VERSION,
  });
  assert.equal(validated.id, "premium-finance");
  assert.equal(validated.tables.length, 18);
  assert.deepEqual(validated.coaTemplates, [
    { id: "us-premium-finance-gaap", name: "US Premium Finance (GAAP)" },
  ]);
  assert.deepEqual(validated.demoContributor, {
    id: "premium-finance",
    reservedCompanyIds: ["example-pf-company"],
  });

  const host = await createModeAHost(t);
  const session = await host.client.request("/api/session");
  assertStatus(session, 200, "GET /api/session");
  assert.equal(session.body.data.licenses.distributionMode, "agpl-combined");
  assert.equal(session.body.data.licenses.hasCopyleft, true);
  const verticalMeta = session.body.data.verticals.find((entry) => entry.id === "premium-finance");
  assert.ok(verticalMeta, "premium-finance vertical metadata must be registered");
  assert.equal(verticalMeta.license, "AGPL-3.0-or-later OR LicenseRef-Commercial");
  assert.equal(verticalMeta.sourceUrl, "https://github.com/ShingWong/sure-premium-finance");
  assert.deepEqual(verticalMeta.demoContributor, {
    id: "premium-finance",
    reservedCompanyIds: ["example-pf-company"],
  });

  const license = await host.client.request("/api/license");
  assertStatus(license, 200, "GET /api/license");
  assert.equal(license.body.data.distributionMode, "agpl-combined");
  assert.ok(
    license.body.data.verticals.some(
      (entry) =>
        entry.id === "premium-finance" &&
        entry.license === "AGPL-3.0-or-later OR LicenseRef-Commercial" &&
        entry.sourceUrl === "https://github.com/ShingWong/sure-premium-finance",
    ),
  );
  for (const rawPath of [SA_ROOT, resolve(SA_ROOT, ".."), host.dir]) {
    assert.equal(license.text.includes(rawPath), false, "license must not leak local filesystem paths");
    assert.equal(session.text.includes(rawPath), false, "session must not leak local filesystem paths");
  }
  const legal = await host.client.request("/legal/license");
  assertStatus(legal, 200, "GET /legal/license");
  assert.match(legal.text, /AGPL-3\.0-or-later/);
  assert.match(legal.text, /https:\/\/github\.com\/ShingWong\/sure-premium-finance/);
  assert.equal(legal.text.includes(SA_ROOT), false);
  const terms = await host.client.request("/public/premium-finance/legal/terms");
  assertStatus(terms, 200, "GET /public/premium-finance/legal/terms");
  const coa = await host.client.request("/api/coa");
  assertStatus(coa, 200, "GET /api/coa");
  assert.ok(coa.body.data.templates.some((template) => template.id === "us-premium-finance-gaap"));
});

test("Mode A embedded full lifecycle with six-control GL/PF reconciliation and cash refund", { skip: skipReason }, async (t) => {
  const host = await createModeAHost(t);
  await preparePf(host);
  const suffix = "LIFE";
  const fixtures = await createCoreFixtures(host, suffix);
  const quoted = await createQuotedPendingContract(host, fixtures, suffix, {
    extraComponents: [
      {
        id: "upfront_service_fee",
        label: "Upfront service fee",
        amount: "10",
        classification: "finance_charge",
        fundingMode: "upfront",
      },
    ],
  });

  const funded = await fundViaHttp(host, quoted.contract, suffix);
  let gl = funded.after;
  const contractId = quoted.contract.id;
  const journals = [funded.journal];
  assert.equal(funded.contract.status, "active");
  assert.ok(funded.disbursements.length >= 1);

  // Upfront recognition vs. separate collection (DR 1010 / CR 1230).
  let before = gl;
  const upfront = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/upfront-collections`,
    {
      method: "POST",
      body: { amount: "30", effectiveDate: "2026-01-16", idempotencyKey: `upfront-${suffix}` },
    },
  );
  assertStatus(upfront, 201, "collect upfront fees");
  journals.push(upfront.body.data.journal);
  gl = await assertEventReconciled(host, before, upfront.body.data.journal, "upfront collection");
  assert.ok(eq(await host.pfExpectations().then((p) => p["1230"]), ZERO));
  const upfrontAgain = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/upfront-collections`,
    {
      method: "POST",
      body: { amount: "1", effectiveDate: "2026-01-17", idempotencyKey: `upfront-second-${suffix}` },
    },
  );
  assertStatus(upfrontAgain, 409, "second distinct upfront collection must fail closed");
  assert.ok(["E_PF_CONFLICT", "E_PF_INVALID_STATE"].includes(upfrontAgain.body.code));

  // Carrier disbursement approve + pay.
  const disbursement = funded.disbursements[0];
  const approved = await host.client.request(
    `/api/v/premium-finance/disbursements/${encodeURIComponent(disbursement.id)}/approve`,
    { method: "POST", body: { expectedVersion: disbursement.version } },
  );
  assertStatus(approved, 200, "approve disbursement");
  before = gl;
  const paidDisbursement = await host.client.request(
    `/api/v/premium-finance/disbursements/${encodeURIComponent(disbursement.id)}/pay`,
    {
      method: "POST",
      body: {
        expectedVersion: approved.body.data.version,
        paidAt: "2026-01-18T00:00:00.000Z",
        referenceNumber: "ACH-LIFE-1",
        idempotencyKey: `disb-pay-${suffix}`,
      },
    },
  );
  assertStatus(paidDisbursement, 200, "pay disbursement");
  journals.push(paidDisbursement.body.data.journal);
  gl = await assertEventReconciled(host, before, paidDisbursement.body.data.journal, "disbursement paid");
  assert.ok(eq(await host.pfExpectations().then((p) => p["2100"]), ZERO));

  // Partial payment.
  before = gl;
  const partial = await host.opsClient.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/payments`,
    {
      method: "POST",
      body: {
        amount: "100",
        effectiveDate: "2026-02-01",
        paymentMethod: "ach",
        idempotencyKey: `partial-${suffix}`,
      },
    },
  );
  assertStatus(partial, 201, "post partial payment");
  journals.push(partial.body.data.journal);
  gl = await assertEventReconciled(host, before, partial.body.data.journal, "partial payment");

  // Late fee assessment -> exact single 4120 recognition.
  before = gl;
  const late = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/late-fees`,
    {
      method: "POST",
      body: { installmentNo: 1, asOfDate: "2026-03-20", idempotencyKey: `late-${suffix}` },
    },
  );
  assertStatus(late, 200, "assess late fee");
  journals.push(late.body.data.journal);
  gl = await assertEventReconciled(host, before, late.body.data.journal, "late fee assessed");
  const feeAmount = decimal(late.body.data.feeAmount);
  assert.ok(cmp(parseRationalText(feeAmount), ZERO) > 0);

  // Payment covering late fee then interest/principal.
  before = gl;
  const payLate = await host.opsClient.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/payments`,
    {
      method: "POST",
      body: {
        amount: decimal(add(parseRationalText(feeAmount), rational(150n))),
        effectiveDate: "2026-03-21",
        targetInstallmentNo: 1,
        paymentMethod: "ach",
        idempotencyKey: `pay-late-${suffix}`,
      },
    },
  );
  assertStatus(payLate, 201, "post payment after late fee");
  journals.push(payLate.body.data.journal);
  gl = await assertEventReconciled(host, before, payLate.body.data.journal, "payment covers late fee");
  assert.equal(
    payLate.body.data.journal.splits.some(
      (split) => split.accountCode === "4120" && split.direction === "credit",
    ),
    false,
    "payment must never credit 4120",
  );

  // Reverse payment: restores 1220 without reversing 4120.
  before = gl;
  const reversed = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/payments/${encodeURIComponent(payLate.body.data.eventId)}/reverse`,
    {
      method: "POST",
      body: {
        effectiveDate: "2026-03-22",
        reason: "operator correction",
        idempotencyKey: `reverse-${suffix}`,
      },
    },
  );
  assertStatus(reversed, 200, "reverse payment");
  journals.push(reversed.body.data.journal);
  gl = await assertEventReconciled(host, before, reversed.body.data.journal, "payment reversed");
  assert.equal(
    reversed.body.data.journal.splits.some(
      (split) => split.accountCode === "4120" && split.direction === "credit",
    ),
    false,
  );

  // Cancel contract.
  const latest = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}`,
  );
  assertStatus(latest, 200, "get contract before cancel");
  before = gl;
  const canceled = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/cancel`,
    {
      method: "POST",
      body: {
        expectedVersion: latest.body.data.contract.version,
        cancellationDate: "2026-04-01",
        cancellationFee: "15",
        idempotencyKey: `cancel-${suffix}`,
      },
    },
  );
  assertStatus(canceled, 200, "cancel contract");
  journals.push(canceled.body.data.journal);
  gl = await assertEventReconciled(host, before, canceled.body.data.journal, "contract cancelled");
  assert.equal(canceled.body.data.contract.status, "cancelled");
  assert.ok(eq((await host.pfExpectations())["1210"], ZERO));

  // Second contract: overpayment credit -> cancellation surplus -> cash refund.
  const fixturesB = await createCoreFixtures(host, "REF");
  const quotedB = await createQuotedPendingContract(host, fixturesB, "REF", {
    grossPremium: "300",
    originationFee: "0",
    docStampTaxMode: "financed",
  });
  const fundedB = await fundViaHttp(host, quotedB.contract, "REF");
  gl = fundedB.after;
  journals.push(fundedB.journal);
  const totalB = toRat(fundedB.contract.totalOfPayments);
  before = gl;
  const overpay = await host.opsClient.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(quotedB.contract.id)}/payments`,
    {
      method: "POST",
      body: {
        amount: decimal(add(totalB, rational(25n))),
        effectiveDate: "2026-02-01",
        paymentMethod: "ach",
        idempotencyKey: "overpay-REF",
      },
    },
  );
  assertStatus(overpay, 201, "overpay contract B");
  journals.push(overpay.body.data.journal);
  gl = await assertEventReconciled(host, before, overpay.body.data.journal, "overpay creates 2200 credit");
  // Servicing adjustment reopens the fully prepaid contract for cancellation.
  await host.readDriver.execute(
    "UPDATE pf_contracts SET status = 'active', version = version + 1 WHERE id = ? AND company_id = ?",
    [quotedB.contract.id, host.companyId],
  );
  const latestB = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(quotedB.contract.id)}`,
  );
  before = gl;
  const canceledB = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(quotedB.contract.id)}/cancel`,
    {
      method: "POST",
      body: {
        expectedVersion: latestB.body.data.contract.version,
        cancellationDate: "2026-02-10",
        cancellationFee: "5",
        idempotencyKey: "cancel-REF",
      },
    },
  );
  assertStatus(canceledB, 200, "cancel contract B with surplus");
  journals.push(canceledB.body.data.journal);
  gl = await assertEventReconciled(host, before, canceledB.body.data.journal, "cancellation creates surplus");
  assert.ok(eq(toRat(canceledB.body.data.payoff.surplusDueBorrower), rational(20n)));
  assert.ok(eq((await host.pfExpectations())["2200"], rational(-20n)));
  before = gl;
  const refund = await host.client.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(quotedB.contract.id)}/refunds`,
    {
      method: "POST",
      body: { amount: "20", effectiveDate: "2026-02-11", idempotencyKey: "refund-REF" },
    },
  );
  assertStatus(refund, 201, "record borrower cash refund");
  journals.push(refund.body.data.journal);
  gl = await assertEventReconciled(host, before, refund.body.data.journal, "borrower cash refund");
  assert.ok(eq((await host.pfExpectations())["2200"], ZERO));

  // Non-PII confirmation across every canonical journal and GL description.
  const piiValues = [
    fixtures.borrower.legalName,
    fixtures.borrower.tin,
    fixtures.borrower.email,
    fixtures.borrower.phone,
    fixturesB.borrower.legalName,
    fixturesB.borrower.tin,
    fixturesB.borrower.email,
  ];
  for (const journal of journals) {
    const serialized = JSON.stringify(journal);
    for (const pii of piiValues) {
      if (pii) assert.equal(serialized.includes(String(pii)), false, `journal leaked PII ${pii}`);
    }
  }
  const txRows = await host.readDriver.query(
    "SELECT description FROM transactions WHERE company_id = ?",
    [host.companyId],
  );
  const descriptions = txRows.map((row) => String(row.description ?? "")).join("\n");
  for (const pii of piiValues) {
    if (pii) assert.equal(descriptions.includes(String(pii)), false, `GL transaction leaked PII ${pii}`);
  }
});

test("Mode A true shared underlying transaction, atomic visible-state proof and strict-WORM rollback", { skip: skipReason }, async (t) => {
  const state = { observe: false, fail: false, contractId: null, observations: null };
  let hostRef;
  const host = await createModeAHost(t, {
    wormAppendHook: async (info) => {
      if (state.fail) throw new Error("injected strict WORM failure");
      if (state.observe) {
        const sameTxTx = await info.tx.query(
          "SELECT COUNT(*) AS n FROM transactions WHERE company_id = ? AND idempotency_key = ?",
          [hostRef.companyId, info.idempotencyKey],
        );
        const sameTxPf = await info.tx.query("SELECT status FROM pf_contracts WHERE id = ?", [
          state.contractId,
        ]);
        const independent = await saModules.sa.openDriver({ engine: "sqlite", path: hostRef.dbPath });
        try {
          const indepTx = await independent.query(
            "SELECT COUNT(*) AS n FROM transactions WHERE company_id = ? AND idempotency_key = ?",
            [hostRef.companyId, info.idempotencyKey],
          );
          const indepPf = await independent.query("SELECT status FROM pf_contracts WHERE id = ?", [
            state.contractId,
          ]);
          state.observations = {
            sameTxTxCount: Number(sameTxTx[0]?.n ?? -1),
            sameTxPfStatus: String(sameTxPf[0]?.status ?? ""),
            indepTxCount: Number(indepTx[0]?.n ?? -1),
            indepPfStatus: String(indepPf[0]?.status ?? ""),
          };
        } finally {
          await independent.close();
        }
      }
      return { entryHash: createHash("sha256").update(`stage4-worm:${info.idempotencyKey}`).digest("hex") };
    },
  });
  hostRef = host;
  await preparePf(host);
  const fixtures = await createCoreFixtures(host, "ATOM");
  const pending = await createQuotedPendingContract(host, fixtures, "ATOM");

  state.observe = true;
  state.contractId = pending.contract.id;
  const funded = await host.opsClient.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(pending.contract.id)}/fund`,
    {
      method: "POST",
      body: {
        expectedVersion: pending.contract.version,
        fundedAt: "2026-01-15T00:00:00.000Z",
        disbursementMethod: "ach",
        scheduledDisbursementDate: "2026-01-16",
        idempotencyKey: "fund-ATOM",
      },
    },
  );
  assertStatus(funded, [200, 201], "fund under same-tx observation");
  assert.ok(state.observations, "worm hook must have observed the transaction");
  assert.equal(state.observations.sameTxTxCount, 1, "host GL row visible on the shared transaction handle");
  assert.equal(state.observations.sameTxPfStatus, "active", "PF row visible on the same transaction handle");
  assert.equal(state.observations.indepTxCount, 0, "independent connection must not see uncommitted GL row");
  assert.equal(
    state.observations.indepPfStatus,
    "pending_funding",
    "independent connection must not see uncommitted PF mutation",
  );

  // Fault injection after ledgerPost (strict-WORM append throws): both PF and GL roll back atomically.
  state.observe = false;
  const pending2 = await createQuotedPendingContract(host, fixtures, "ATOM2");
  const beforeCounts = {
    contracts: Number(
      (
        await host.readDriver.query(
          "SELECT COUNT(*) AS n FROM pf_contracts WHERE company_id = ?",
          [host.companyId],
        )
      )[0].n,
    ),
    events: Number(
      (
        await host.readDriver.query(
          "SELECT COUNT(*) AS n FROM pf_servicing_events WHERE company_id = ?",
          [host.companyId],
        )
      )[0].n,
    ),
    transactions: Number(
      (
        await host.readDriver.query(
          "SELECT COUNT(*) AS n FROM transactions WHERE company_id = ?",
          [host.companyId],
        )
      )[0].n,
    ),
    postings: Number(
      (
        await host.readDriver.query(
          "SELECT COUNT(*) AS n FROM service_journal_postings WHERE company_id = ?",
          [host.companyId],
        )
      )[0].n,
    ),
    states: Number(
      (
        await host.readDriver.query(
          "SELECT COUNT(*) AS n FROM pf_contract_accounting_state WHERE company_id = ?",
          [host.companyId],
        )
      )[0].n,
    ),
  };
  state.fail = true;
  const faulted = await host.opsClient.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(pending2.contract.id)}/fund`,
    {
      method: "POST",
      body: {
        expectedVersion: pending2.contract.version,
        fundedAt: "2026-01-15T00:00:00.000Z",
        disbursementMethod: "ach",
        scheduledDisbursementDate: "2026-01-16",
        idempotencyKey: "fund-ATOM2",
      },
    },
  );
  state.fail = false;
  assert.ok(faulted.status >= 500, `expected 5xx on WORM fault, got ${faulted.status}`);
  const contract2 = (
    await host.readDriver.query("SELECT status, version FROM pf_contracts WHERE id = ?", [
      pending2.contract.id,
    ])
  )[0];
  assert.equal(String(contract2.status), "pending_funding", "PF contract mutation rolled back");
  assert.equal(Number(contract2.version), pending2.contract.version, "PF optimistic version rolled back");
  const afterCounts = {
    contracts: Number(
      (await host.readDriver.query("SELECT COUNT(*) AS n FROM pf_contracts WHERE company_id = ?", [host.companyId]))[0].n,
    ),
    events: Number(
      (await host.readDriver.query("SELECT COUNT(*) AS n FROM pf_servicing_events WHERE company_id = ?", [host.companyId]))[0].n,
    ),
    transactions: Number(
      (await host.readDriver.query("SELECT COUNT(*) AS n FROM transactions WHERE company_id = ?", [host.companyId]))[0].n,
    ),
    postings: Number(
      (await host.readDriver.query("SELECT COUNT(*) AS n FROM service_journal_postings WHERE company_id = ?", [host.companyId]))[0].n,
    ),
    states: Number(
      (await host.readDriver.query("SELECT COUNT(*) AS n FROM pf_contract_accounting_state WHERE company_id = ?", [host.companyId]))[0].n,
    ),
  };
  assert.deepEqual(afterCounts, beforeCounts, "strict-WORM fault must roll back PF and GL rows together");
});

test("Mode A RBAC F2 scopes, portal-only isolation, mixed-role no-union and disable blockers", { skip: skipReason }, async (t) => {
  const host = await createModeAHost(t);
  await preparePf(host);
  const fixturesA = await createCoreFixtures(host, "A");
  const fixturesB = await createCoreFixtures(host, "B");
  const pendingA = await createQuotedPendingContract(host, fixturesA, "A", {
    grossPremium: "1000",
    originationFee: "0",
  });
  const pendingB = await createQuotedPendingContract(host, fixturesB, "B", {
    grossPremium: "1200",
    originationFee: "0",
  });
  const fundedA = await fundViaHttp(host, pendingA.contract, "A");
  const fundedB = await fundViaHttp(host, pendingB.contract, "B");

  const agentEmail = "agent-scope@example.test";
  const agentSeed = await seedScopedUser(host.dbPath, host.companyId, host.ownerId, {
    email: agentEmail,
    displayName: "Scoped Portal Agent",
    roles: [{ role: "pf_agent", verticalId: "premium-finance" }],
    scopes: [
      {
        role: "pf_agent",
        verticalId: "premium-finance",
        scopeKey: "agency_id",
        scopeValue: fixturesA.agency.id,
      },
    ],
  });
  const agentClient = makeClient(host.base);
  assertStatus(await agentClient.login(agentEmail, "StrongPass1A"), 200, "agent login");

  const list = await agentClient.request("/api/v/premium-finance/contracts");
  assertStatus(list, 200, "agent contract list");
  const listedIds = list.body.data.contracts.map((entry) => entry.id);
  assert.ok(listedIds.includes(fundedA.contract.id), "agent sees own agency contract");
  assert.equal(listedIds.includes(fundedB.contract.id), false, "agent must not see other agency contract");
  const wrongFilter = await agentClient.request(
    `/api/v/premium-finance/contracts?agencyId=${encodeURIComponent(fixturesB.agency.id)}`,
  );
  assertStatus(wrongFilter, 403, "agent cross-agency filter");
  assert.ok(["E_AUTH_DENIED", "E_PF_SCOPE_DENIED"].includes(wrongFilter.body.code));
  const idorContract = await agentClient.request(
    `/api/v/premium-finance/contracts/${encodeURIComponent(fundedB.contract.id)}`,
  );
  assertStatus(idorContract, 403, "agent cross-agency direct contract IDOR");
  assert.ok(["E_AUTH_DENIED", "E_PF_SCOPE_DENIED"].includes(idorContract.body.code));
  assertStatus(await agentClient.request("/api/accounts"), 403, "portal agent core accounts denied");
  assertStatus(await agentClient.request("/api/transactions"), 403, "portal agent core transactions denied");

  const mixedEmail = "mixed-role@example.test";
  await seedScopedUser(host.dbPath, host.companyId, host.ownerId, {
    email: mixedEmail,
    displayName: "Mixed Role User",
    roles: [
      { role: "pf_agent", verticalId: "premium-finance" },
      { role: "auditor" },
    ],
    scopes: [
      {
        role: "pf_agent",
        verticalId: "premium-finance",
        scopeKey: "agency_id",
        scopeValue: fixturesA.agency.id,
      },
    ],
  });
  const mixedClient = makeClient(host.base);
  assertStatus(await mixedClient.login(mixedEmail, "StrongPass1A"), 200, "mixed-role login");
  // Mixed pf_agent + non-PF core role (auditor) is still portal-only for PF:
  // it must be agency-scoped to Agency A and denied internal-only endpoints.
  const mixedList = await mixedClient.request(
    `/api/v/premium-finance/contracts?agencyId=${encodeURIComponent(fixturesA.agency.id)}`,
  );
  assertStatus(mixedList, 200, "mixed portal+core role remains portal-scoped");
  const mixedIds = mixedList.body.data.contracts.map((entry) => entry.id);
  assert.ok(mixedIds.includes(fundedA.contract.id), "mixed actor sees Agency A contract");
  assert.equal(mixedIds.includes(fundedB.contract.id), false, "mixed actor must not see Agency B contract");
  const mixedAgencies = await mixedClient.request(
    `/api/v/premium-finance/agencies?agencyId=${encodeURIComponent(fixturesA.agency.id)}`,
  );
  assertStatus(mixedAgencies, 200, "mixed actor agency query scoped to Agency A");
  assert.deepEqual(
    mixedAgencies.body.data.agencies.map((entry) => entry.id),
    [fixturesA.agency.id],
    "mixed actor must see only Agency A",
  );
  const mixedAgencyB = await mixedClient.request(
    `/api/v/premium-finance/agencies?agencyId=${encodeURIComponent(fixturesB.agency.id)}`,
  );
  assertStatus(mixedAgencyB, 403, "mixed actor cross-agency filter denied");
  for (const internalPath of [
    `/api/v/premium-finance/contact-inquiries?agencyId=${encodeURIComponent(fixturesA.agency.id)}`,
    `/api/v/premium-finance/reports/premium-finance:disbursements?format=json&agencyId=${encodeURIComponent(fixturesA.agency.id)}`,
  ]) {
    const denied = await mixedClient.request(internalPath);
    assertStatus(denied, 403, `mixed actor denied ${internalPath}`);
    assert.equal(denied.body.code, "E_PF_AUTH_DENIED");
  }
  assert.equal(agentSeed.user.id.length > 0, true);

  // In-flight disable blocker fails closed while active contracts/disbursements exist.
  const blocked = await host.client.request(
    `/api/companies/${encodeURIComponent(host.companyId)}/modules`,
    { method: "PATCH", body: { verticals: { "premium-finance": false } } },
  );
  assertStatus(blocked, 409, "disable vertical with in-flight PF records");
  assert.equal(blocked.body.code, "E_MODULE_DEPENDENCY_BLOCKED");

  // Resolve all in-flight records: void pending disbursements and cancel active contracts.
  for (const funded of [fundedA, fundedB]) {
    for (const disbursement of funded.disbursements) {
      const voided = await host.client.request(
        `/api/v/premium-finance/disbursements/${encodeURIComponent(disbursement.id)}/void`,
        { method: "POST", body: { expectedVersion: disbursement.version } },
      );
      assertStatus(voided, 200, "void pending disbursement");
    }
    const latest = await host.client.request(
      `/api/v/premium-finance/contracts/${encodeURIComponent(funded.contract.id)}`,
    );
    assertStatus(latest, 200, "get contract before cleanup cancel");
    const canceled = await host.client.request(
      `/api/v/premium-finance/contracts/${encodeURIComponent(funded.contract.id)}/cancel`,
      {
        method: "POST",
        body: {
          expectedVersion: latest.body.data.contract.version,
          cancellationDate: "2026-02-10",
          cancellationFee: "0",
          idempotencyKey: `cleanup-cancel-${funded.contract.id}`,
        },
      },
    );
    assertStatus(canceled, 200, "cancel contract for disable cleanup");
  }
  const enabledAgain = await host.client.request(
    `/api/companies/${encodeURIComponent(host.companyId)}/modules`,
    { method: "PATCH", body: { verticals: { "premium-finance": false } } },
  );
  assertStatus(enabledAgain, 200, "disable premium-finance after cleanup");
  assert.equal(enabledAgain.body.data.companyModules.verticals["premium-finance"], false);
  const disabledRoute = await host.client.request("/api/v/premium-finance/contracts");
  assertStatus(disabledRoute, 403, "disabled vertical route denied");
  assert.equal(disabledRoute.body.code, "E_MODULE_DISABLED");
});

test("Mode A WORM v2 snapshot/restore preserves PF, GL and scopes; audit events contain zero plaintext PII", { skip: skipReason }, async (t) => {
  const host = await createModeAHost(t);
  await preparePf(host);
  const fixtures = await createCoreFixtures(host, "WORM");
  const pending = await createQuotedPendingContract(host, fixtures, "WORM", {
    grossPremium: "900",
    originationFee: "0",
  });
  await fundViaHttp(host, pending.contract, "WORM");
  const agentEmail = "worm-agent@example.test";
  await seedScopedUser(host.dbPath, host.companyId, host.ownerId, {
    email: agentEmail,
    displayName: "WORM Agent",
    roles: [{ role: "pf_agent", verticalId: "premium-finance" }],
    scopes: [
      {
        role: "pf_agent",
        verticalId: "premium-finance",
        scopeKey: "agency_id",
        scopeValue: fixtures.agency.id,
      },
    ],
  });

  // Zero plaintext PII in audit events / WORM event payloads.
  const auditRows = await host.readDriver.query(
    "SELECT summary_json FROM audit_events WHERE company_id = ?",
    [host.companyId],
  );
  const auditText = auditRows.map((row) => String(row.summary_json ?? "")).join("\n");
  for (const value of [fixtures.borrower.tin, fixtures.borrower.email, fixtures.borrower.phone]) {
    assert.equal(auditText.includes(String(value)), false, `audit event leaked PII ${value}`);
  }
  // Service journal/WORM payloads are metadata-only (no borrower PII).
  const journalRows = await host.readDriver.query(
    "SELECT vertical_id, source_event_id, idempotency_key, payload_sha256 FROM service_journal_postings WHERE company_id = ?",
    [host.companyId],
  );
  const journalText = journalRows.map((row) => JSON.stringify(row)).join("\n");
  for (const value of [fixtures.borrower.tin, fixtures.borrower.email, fixtures.borrower.phone]) {
    assert.equal(journalText.includes(String(value)), false, `journal/WORM metadata leaked PII ${value}`);
  }

  const worm = await import(
    pathToFileURL(resolve(SA_ROOT, "packages/host-node/dist/worm.js")).href
  );
  const snapDriver = await host.sa.openDriver({ engine: "sqlite", path: host.dbPath });
  let snapshot;
  try {
    snapshot = await worm.snapshotDatabase(
      { driver: snapDriver },
      { createdAt: "2026-12-27T00:00:00.000Z" },
    );
  } finally {
    await snapDriver.close();
  }
  const parsed = JSON.parse(new TextDecoder().decode(snapshot.bytes));
  assert.equal(parsed.snapshotVersion, 2);
  assert.equal(parsed.verticalSchemaVersions["premium-finance"], 1);
  assert.ok(parsed.tables.some((table) => table.name === "pf_contracts"));
  assert.ok(parsed.tables.some((table) => table.name === "pf_contract_accounting_state"));
  assert.ok(parsed.tables.some((table) => table.name === "service_journal_postings"));

  const restoreDir = makeTempDir(t, "sure-pf-stage4-restore-");
  const restorePath = join(restoreDir, "restored.db");
  const restoreDriver = await host.sa.openDriver({ engine: "sqlite", path: restorePath });
  try {
    const restored = await worm.restoreDatabaseSnapshot({ driver: restoreDriver }, snapshot.bytes);
    assert.ok(restored.tables.includes("pf_contracts"));
    const contracts = await restoreDriver.query(
      "SELECT id, status FROM pf_contracts WHERE company_id = ?",
      [host.companyId],
    );
    assert.equal(contracts.length, 1);
    assert.equal(String(contracts[0].status), "active");
    const postings = await restoreDriver.query(
      "SELECT COUNT(*) AS n FROM service_journal_postings WHERE company_id = ?",
      [host.companyId],
    );
    assert.ok(Number(postings[0].n) >= 1, "restored GL postings present");
    const scopes = await restoreDriver.query(
      "SELECT scope_key, scope_value FROM user_role_scopes WHERE company_id = ? AND vertical_id = 'premium-finance'",
      [host.companyId],
    );
    assert.equal(scopes.length, 1);
    assert.equal(String(scopes[0].scope_key), "agency_id");
    assert.equal(String(scopes[0].scope_value), fixtures.agency.id);
    const versions = await restoreDriver.query(
      "SELECT schema_version FROM vertical_schema_migrations WHERE vertical_id = 'premium-finance' ORDER BY schema_version DESC LIMIT 1",
    );
    assert.equal(Number(versions[0].schema_version), 1);
  } finally {
    await restoreDriver.close().catch(() => undefined);
  }
});

test("Mode A seedExamplePfCompany provisions example-pf-company with PF subledger and balanced GL", { skip: skipReason }, async (t) => {
  const { sa } = saModules;
  const dir = makeTempDir(t, "sure-pf-stage4-example-");
  const dbPath = join(dir, "example.db");
  const driver = await sa.openDriver({ engine: "sqlite", path: dbPath });
  try {
    const companyId = "example-pf-company";
    const init = await sa.initCoreBook(driver, {
      companyId,
      legalName: "Example Premium Finance LLC (Demo)",
      bookName: "Example PF Book",
      baseCurrency: "USD",
      modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
    });
    const store = sa.createAccountingStore(driver);
    const applied = await sa.applyCoaTemplate(store, "us-premium-finance-gaap", {
      companyId,
      bookId: init.bookId,
    });
    assert.ok(applied.applied > 0);
    const registry = await sa.loadVerticalRegistry();
    assert.ok(registry.manifests.some((manifest) => manifest.id === "premium-finance"));
    await sa.applyVerticalMigrations(driver, registry.manifests, { appVersion: "0.1.0-rc.6" });
    const ports = sa.createVerticalHostPorts({
      manifest: PF_MANIFEST,
      driver,
      store,
      auth: null,
      companyId,
      bookId: init.bookId,
    });
    const summary = await seedExamplePfCompany(
      { driver, accountingPorts: ports, bookId: init.bookId, companyId },
      { now: new Date("2026-12-28T15:00:00.000Z") },
    );
    assert.equal(summary.companyId, companyId);
    assert.equal(summary.bookId, init.bookId);
    assert.equal(summary.contracts, 28);
    assert.equal(summary.byJurisdiction["US-FL"], 6);
    const postings = await driver.query(
      "SELECT COUNT(*) AS n FROM service_journal_postings WHERE company_id = ?",
      [companyId],
    );
    assert.ok(Number(postings[0].n) > 20, "Mode A demo seed must post GL journals");
    const trialBalance = await store.trialBalanceReport({
      companyId,
      bookId: init.bookId,
      statuses: ["posted"],
      includeZero: true,
    });
    assert.equal(trialBalance.balanced, true);
    const expectations = await computePfControlAccountExpectations(driver, companyId, init.bookId);
    const byCode = new Map(
      trialBalance.accounts.filter((account) => account.code).map((account) => [account.code, toRat(account.value)]),
    );
    for (const code of CONTROL_CODES) {
      assert.ok(
        eq(byCode.get(code) ?? ZERO, expectations[code]),
        `example-pf-company control ${code} mismatch`,
      );
    }
    const descriptions = (
      await driver.query("SELECT description FROM transactions WHERE company_id = ?", [companyId])
    )
      .map((row) => String(row.description ?? ""))
      .join("\n");
    assert.equal(descriptions.includes("DEMO-TIN"), false);
    assert.equal(descriptions.includes("@example.invalid"), false);
  } finally {
    await driver.close().catch(() => undefined);
  }
});
