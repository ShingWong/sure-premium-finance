// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 2 manifest, notice immutability and pf_agent IDOR matrix.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PF_MANIFEST_SKELETON, PF_RBAC, renderPfSchema } from "@shing.wong/sure-premium-finance-model";
import { NOTICE_TYPES, TEMPLATE_VERSION } from "@shing.wong/sure-premium-finance-documents";
import {
  PF_MANIFEST,
  createPublicRoutes,
  createRoutes,
  invokePfRoute,
  issueNotice,
  renderStoredNotice,
  updateAgency,
  updateBorrower,
  listContractNotices,
} from "../dist/index.js";
import { ENGINES, assertPfError, makeCtx, withEngine } from "./engine-fixture.mjs";
import { r, seedFundedContract, seedOrganization, uniqueSuffix } from "./seed.mjs";

function expectDeniedError(error) {
  const code = error?.code;
  const status = error?.httpStatus ?? error?.status;
  assert.ok(
    code === "E_PF_SCOPE_DENIED" || code === "E_PF_NOT_FOUND" || code === "E_PF_AUTH_DENIED",
    `expected scope/not-found/auth denial, got ${code}: ${error?.message}`,
  );
  assert.ok(status === 403 || status === 404, `expected 403/404 status, got ${status}`);
}

async function denied(fn) {
  let caught = null;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, "expected denial");
  expectDeniedError(caught);
  return caught;
}

test("PF_MANIFEST validates, exact RBAC MFA/SoD populated, partial index and ports fail closed", async () => {
  assert.equal(PF_MANIFEST.id, "premium-finance");
  assert.equal(PF_MANIFEST.createRoutes, PF_MANIFEST_SKELETON.createRoutes === undefined ? undefined : PF_MANIFEST.createRoutes);
  assert.equal(typeof PF_MANIFEST.createRoutes, "function");
  assert.equal(typeof PF_MANIFEST.createPublicRoutes, "function");
  assert.equal(typeof PF_MANIFEST.checkDisableBlockers, "function");
  const admin = PF_RBAC.roles.find((role) => role.id === "pf_admin");
  const servicer = PF_RBAC.roles.find((role) => role.id === "pf_servicer");
  assert.deepEqual(admin?.mfaStepUpActions, [
    "premium-finance:contract:fund",
    "premium-finance:contract:cancel",
    "premium-finance:payment:reverse",
    "premium-finance:disbursement:pay",
    "premium-finance:config:approve",
    "premium-finance:admin:manage",
  ]);
  assert.deepEqual(servicer?.mfaStepUpActions, [
    "premium-finance:contract:fund",
    "premium-finance:contract:cancel",
    "premium-finance:payment:reverse",
    "premium-finance:disbursement:pay",
  ]);
  const expectedSod = [
    ["premium-finance:contract:write", "premium-finance:contract:fund"],
    ["premium-finance:payment:post", "premium-finance:payment:reverse"],
  ];
  assert.deepEqual(admin?.sodPairs, expectedSod);
  assert.deepEqual(servicer?.sodPairs, expectedSod);
  for (const engine of ["sqlite", "turso", "postgres"]) {
    const schema = renderPfSchema(engine);
    const text = schema.statements.join("\n");
    assert.match(text, /pf_carrier_disbursements.*idempotency_key.*WHERE idempotency_key IS NOT NULL/is);
  }
  for (const route of ["POST /agencies", "POST /contracts", "GET /reports/:type", "POST /admin/pii/rotate"]) {
    assert.ok(PF_MANIFEST.createRoutes({ demoContribute: undefined })[route], `missing route ${route}`);
  }
  assert.ok(createPublicRoutes({ demoContribute: undefined })["POST /pay"]);
  assert.throws(() => createRoutes({ ledgerPost: () => undefined, demoContribute: undefined }));
  assert.equal(createRoutes({ demoContribute: undefined })["GET /agencies"] !== undefined, true);

  const localRoot = process.env.SURE_ACCOUNTING_LOCAL_PATH;
  if (localRoot) {
    const pluginPath = resolve(localRoot, "packages", "model", "dist", "plugin.js");
    assert.ok(existsSync(pluginPath));
    const plugin = await import(pathToFileURL(pluginPath).href);
    const validated = plugin.validateVerticalManifest(PF_MANIFEST);
    assert.equal(validated.id, "premium-finance");
    assert.equal(validated.tables.length, 18);
    const compatible = plugin.assertHostCompatibility(validated, {
      hostApiVersion: plugin.HOST_VERTICAL_API_VERSION,
    });
    const collisions = plugin.assertNoVerticalCollisions([compatible]);
    assert.equal(collisions.length, 1);
  }
});

for (const engine of ENGINES) {
  test(`immutable historical notices: all 6 re-render byte-identically after edits (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const org = await seedOrganization(driver, {
        suffix: uniqueSuffix("N"),
        agencyName: "Mutable Agency",
        borrowerName: "Mutable Borrower",
        email: "sealed-borrower@example.test",
        tin: "SECRET-TIN-12345",
        agencyEmail: "sealed-agency@example.test",
      });
      const seeded = await seedFundedContract(driver, {
        org,
        suffix: uniqueSuffix("NC"),
        installmentCount: 6,
      });
      const issued = await driver.withTransaction(async (tx) => {
        const ctx = makeCtx(tx, { actorId: "notice_issuer", actorRoles: ["pf_admin"] });
        const rows = [];
        for (const noticeType of NOTICE_TYPES) {
          rows.push(await issueNotice(ctx, { contractId: seeded.contract.id, noticeType }));
        }
        return rows;
      });
      const baseline = await driver.withTransaction(async (tx) => {
        const ctx = makeCtx(tx, { actorId: "notice_reader", actorRoles: ["pf_admin"] });
        const out = new Map();
        for (const row of issued) {
          const rendered = await renderStoredNotice(ctx, row.id);
          assert.equal(rendered.templateVersion, TEMPLATE_VERSION);
          assert.equal(rendered.renderedSha256, row.renderedSha256);
          assert.equal(rendered.sha256, row.renderedSha256);
          out.set(row.id, rendered.html);
          assert.ok(!row.snapshotJson.includes("sealed-borrower@example.test"));
          assert.ok(!row.snapshotJson.includes("sealed-agency@example.test"));
          assert.ok(!row.snapshotJson.includes("SECRET-TIN-12345"));
        }
        return out;
      });
      await driver.withTransaction(async (tx) => {
        const ctx = makeCtx(tx, { actorId: "mutator", actorRoles: ["pf_admin"] });
        const agency = await tx.query("SELECT * FROM pf_agencies WHERE id = ? AND company_id = ?", [org.agency.id, org.companyId]);
        await updateAgency(ctx, {
          id: org.agency.id,
          expectedVersion: Number(agency[0].version),
          name: "Changed Agency Name",
          email: "changed-agency@example.test",
        });
        const borrower = await tx.query("SELECT * FROM pf_borrowers WHERE id = ? AND company_id = ?", [org.borrower.id, org.companyId]);
        await updateBorrower(ctx, {
          id: org.borrower.id,
          expectedVersion: Number(borrower[0].version),
          legalName: "Changed Borrower Name",
          email: "changed-borrower@example.test",
        });
      });
      await driver.withTransaction(async (tx) => {
        const ctx = makeCtx(tx, { actorId: "notice_reader", actorRoles: ["pf_admin"] });
        for (const row of issued) {
          const again = await renderStoredNotice(ctx, row.id);
          assert.equal(again.html, baseline.get(row.id), `byte-identical re-render for ${row.noticeType}`);
          assert.equal(again.sha256, row.renderedSha256);
        }
        const notices = await listContractNotices(ctx, seeded.contract.id);
        assert.equal(notices.length, 6);
      });
      await driver.withTransaction(async (tx) => {
        const ctx = makeCtx(tx, { actorId: "admin", actorRoles: ["pf_admin"], mfaVerifiedAt: "2026-01-01T00:00:00.000Z" });
        const routes = createRoutes({ demoContribute: undefined });
        const result = await invokePfRoute(
          routes,
          "GET",
          "/reports/premium-finance:portfolio?format=csv",
          { executionContext: ctx, roles: ctx.actorRoles, companyId: ctx.companyId, actorId: ctx.actorId, query: { format: "csv" } },
          {},
        );
        assert.equal(result.status, 200);
        assert.ok(typeof result.data.content === "string" && result.data.content.length > 0);
      });
    });
  });
}

for (const engine of ENGINES) {
  test(`complete pf_agent portal IDOR matrix and agency-scoped reports (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const orgA = await seedOrganization(driver, { suffix: uniqueSuffix("A"), agencyName: "=AgencyAlpha" });
      const orgB = await seedOrganization(driver, { suffix: uniqueSuffix("B"), agencyName: "Agency Bravo" });
      const contractA = await seedFundedContract(driver, { org: orgA, suffix: uniqueSuffix("CA") });
      const contractB = await seedFundedContract(driver, { org: orgB, suffix: uniqueSuffix("CB") });
      const notices = await driver.withTransaction(async (tx) => {
        const ctx = makeCtx(tx, { actorId: "issuer", actorRoles: ["pf_admin"] });
        const noticeA = await issueNotice(ctx, { contractId: contractA.contract.id, noticeType: "agreement" });
        const noticeB = await issueNotice(ctx, { contractId: contractB.contract.id, noticeType: "agreement" });
        return { noticeA, noticeB };
      });
      const agentScopes = [orgA.agency.id];
      await driver.withTransaction(async (tx) => {
        const ctx = makeCtx(tx, {
          actorId: "agent_alpha",
          actorRoles: ["pf_agent"],
          agencyScopes: agentScopes,
          mfaVerifiedAt: null,
        });
        const req = {
          executionContext: ctx,
          roles: ctx.actorRoles,
          companyId: ctx.companyId,
          actorId: ctx.actorId,
          agencyScopes: agentScopes,
          method: "GET",
        };
        const routes = createRoutes({ demoContribute: undefined });
        // Own resources are readable.
        for (const path of [
          `/borrowers/${orgA.borrower.id}`,
          `/quotes/${contractA.quote.id}`,
          `/contracts/${contractA.contract.id}`,
          `/contracts/${contractA.contract.id}/policies`,
          `/contracts/${contractA.contract.id}/installments`,
          `/contracts/${contractA.contract.id}/notices`,
          `/notices/${notices.noticeA.id}/render`,
          `/contracts/${contractA.contract.id}/payoff?payoffDate=2026-02-01`,
        ]) {
          await invokePfRoute(routes, "GET", path, { ...req, query: { payoffDate: "2026-02-01" } }, {});
        }
        // Agency B resources denied across every endpoint.
        await denied(() =>
          invokePfRoute(routes, "GET", `/borrowers/${orgB.borrower.id}`, req, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "GET", `/quotes/${contractB.quote.id}`, req, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "GET", `/contracts/${contractB.contract.id}`, req, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "GET", `/contracts/${contractB.contract.id}/policies`, req, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "GET", `/contracts/${contractB.contract.id}/installments`, req, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "GET", `/contracts/${contractB.contract.id}/payoff`, { ...req, query: { payoffDate: "2026-02-01" } }, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "GET", `/contracts/${contractB.contract.id}/notices`, req, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "GET", `/notices/${notices.noticeB.id}/render`, req, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "PATCH", `/borrowers/${orgB.borrower.id}`, { ...req, method: "PATCH", body: { expectedVersion: 1, legalName: "Hijacked" } }, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "POST", `/borrowers`, { ...req, method: "POST", body: { agencyId: orgB.agency.id, borrowerCode: "HACK", legalName: "Hack", borrowerType: "personal", stateCode: "LA" } }, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "POST", `/quotes`, { ...req, method: "POST", body: { agencyId: orgB.agency.id, borrowerId: orgB.borrower.id, quoteInput: contractB.quoteInput } }, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "POST", `/contracts/${contractB.contract.id}/payments`, { ...req, method: "POST", body: { amount: r(10n), effectiveDate: "2026-02-01", idempotencyKey: "idem-agent-pay" } }, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "GET", "/borrowers", { ...req, query: { agencyId: orgB.agency.id } }, {}),
        );
        await denied(() =>
          invokePfRoute(routes, "GET", "/contracts", { ...req, query: { agencyId: orgB.agency.id } }, {}),
        );
        const ownBorrowers = await invokePfRoute(routes, "GET", "/borrowers", req, {});
        assert.equal(ownBorrowers.data.borrowers.length, 1);
        assert.equal(ownBorrowers.data.borrowers[0].id, orgA.borrower.id);
        // Portal reports: portfolio/aging scoped, disbursements 403.
        for (const report of ["portfolio", "aging"]) {
          for (const format of ["json", "html", "csv"]) {
            const res = await invokePfRoute(
              routes,
              "GET",
              `/reports/premium-finance:${report}?format=${format}`,
              { ...req, query: { format, asOfDate: "2026-02-15" } },
              {},
            );
            assert.equal(res.status, 200);
            const text = res.data.content;
            assert.ok(!text.includes(orgB.borrower.id) && !text.includes(contractB.contract.id));
            assert.ok(!text.includes("Agency Bravo"));
            if (report === "portfolio" && format === "csv") {
              assert.ok(text.includes("'=AgencyAlpha"));
            }
          }
        }
        await denied(() =>
          invokePfRoute(routes, "GET", "/reports/premium-finance:disbursements?format=json", { ...req, query: { format: "json" } }, {}),
        );
        await denied(() =>
          invokePfRoute(
            routes,
            "GET",
            "/reports/premium-finance:portfolio?format=json",
            { ...req, query: { format: "json", agencyId: orgB.agency.id } },
            {},
          ),
        );

        // Mixed PF portal role + non-PF core role (auditor) remains
        // portal-only for PF: scoped to Agency A, internal reports 403 even
        // when an in-scope agencyId query is supplied.
        const mixedCtx = makeCtx(tx, {
          actorId: "mixed_pf_auditor",
          actorRoles: ["pf_agent", "auditor"],
          agencyScopes: agentScopes,
          mfaVerifiedAt: null,
        });
        const mixedReq = {
          ...req,
          executionContext: mixedCtx,
          roles: ["pf_agent", "auditor"],
          actorId: "mixed_pf_auditor",
          agencyScopes: agentScopes,
        };
        const mixedAgencies = await invokePfRoute(
          routes,
          "GET",
          `/agencies?agencyId=${orgA.agency.id}`,
          { ...mixedReq, query: { agencyId: orgA.agency.id } },
          {},
        );
        assert.equal(mixedAgencies.status, 200);
        assert.deepEqual(
          mixedAgencies.data.agencies.map((entry) => entry.id),
          [orgA.agency.id],
          "mixed pf_agent+auditor must see only Agency A",
        );
        await denied(() =>
          invokePfRoute(
            routes,
            "GET",
            `/agencies?agencyId=${orgB.agency.id}`,
            { ...mixedReq, query: { agencyId: orgB.agency.id } },
            {},
          ),
        );
        const mixedContactDenied = await denied(() =>
          invokePfRoute(
            routes,
            "GET",
            `/contact-inquiries?agencyId=${orgA.agency.id}`,
            { ...mixedReq, query: { agencyId: orgA.agency.id } },
            {},
          ),
        );
        assert.equal(mixedContactDenied.code, "E_PF_AUTH_DENIED");
        assert.equal(mixedContactDenied.httpStatus, 403);
        const mixedDisbDenied = await denied(() =>
          invokePfRoute(
            routes,
            "GET",
            `/reports/premium-finance:disbursements?format=json&agencyId=${orgA.agency.id}`,
            { ...mixedReq, query: { format: "json", agencyId: orgA.agency.id } },
            {},
          ),
        );
        assert.equal(mixedDisbDenied.code, "E_PF_AUTH_DENIED");
        assert.equal(mixedDisbDenied.httpStatus, 403);
      });
      assert.ok(contractA.contract.id !== contractB.contract.id);
    });
  });
}
