// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — manifest skeleton structural and local Track 1 plugin validation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  PF_ACTIONS,
  PF_LICENSE,
  PF_MANIFEST_SKELETON,
  PF_PACKAGE_NAME,
  PF_PACKAGE_VERSION,
  PF_REPORTS,
  PF_RBAC,
  PF_ROUTES,
  PF_SCHEMA_VERSION,
  PF_TABLE_PREFIX,
  PF_TABLE_NAMES,
  PF_TABLES,
  PF_VERTICAL_ID,
} from "../dist/index.js";

test("manifest skeleton structural contract and Track 1 plugin compatibility", async () => {
  assert.equal(PF_VERTICAL_ID, "premium-finance");
  assert.equal(PF_MANIFEST_SKELETON.id, "premium-finance");
  assert.equal(PF_MANIFEST_SKELETON.packageName, PF_PACKAGE_NAME);
  assert.equal(PF_PACKAGE_VERSION, "0.1.0-alpha.1");
  assert.equal(PF_MANIFEST_SKELETON.version, "0.1.0");
  assert.equal(PF_MANIFEST_SKELETON.tablePrefix, PF_TABLE_PREFIX);
  assert.equal(PF_MANIFEST_SKELETON.schemaVersion, PF_SCHEMA_VERSION);
  assert.equal(PF_MANIFEST_SKELETON.license, PF_LICENSE);
  assert.equal(PF_MANIFEST_SKELETON.tables, PF_TABLES);
  assert.equal(PF_MANIFEST_SKELETON.tables.length, 18);
  assert.deepEqual([...PF_MANIFEST_SKELETON.tables.map((table) => table.name)].sort(), [...PF_TABLE_NAMES].sort());
  assert.equal(PF_MANIFEST_SKELETON.rbac, PF_RBAC);
  assert.equal(PF_MANIFEST_SKELETON.routes, PF_ROUTES);
  assert.equal(PF_MANIFEST_SKELETON.reports, PF_REPORTS);
  assert.equal(PF_MANIFEST_SKELETON.compatibility.manifestVersion, 1);

  const actionRe = /^premium-finance:[a-z0-9_]+(:[a-z0-9_]+)?$/;
  for (const action of PF_ACTIONS) {
    assert.match(action, actionRe);
    assert.equal(action.includes("*"), false);
  }
  for (const role of PF_RBAC.roles) {
    assert.match(role.id, /^pf_[a-z0-9_]+$/);
    assert.ok(role.actions.length > 0);
    for (const action of role.actions) assert.ok(PF_ACTIONS.includes(action), `undeclared role action ${action}`);
  }
  const admin = PF_RBAC.roles.find((role) => role.id === "pf_admin");
  const agent = PF_RBAC.roles.find((role) => role.id === "pf_agent");
  assert.ok(admin && admin.audience === "internal" && admin.unscopedInternal === true);
  assert.ok(agent && agent.audience === "portal" && agent.unscopedInternal === false);
  assert.ok(PF_RBAC.roles.some((role) => role.id === "pf_underwriter" && role.audience === "internal"));
  assert.ok(PF_RBAC.roles.some((role) => role.id === "pf_servicer" && role.audience === "internal"));
  assert.ok(PF_RBAC.userScopeFields.some((field) => field.key === "agency_id" && field.required === true));

  assert.equal(PF_ROUTES.apiPrefix, "/api/v/premium-finance");
  assert.equal(PF_ROUTES.publicPrefix, "/public/premium-finance");
  const publicRoutes = PF_ROUTES.publicRoutes.map((route) => `${route.method} ${route.path}`);
  for (const required of [
    "POST /pay",
    "POST /contact",
    "GET /legal/terms",
    "GET /legal/privacy",
  ]) {
    assert.ok(publicRoutes.includes(required), `missing public route ${required}`);
  }
  assert.ok(PF_REPORTS.length >= 1);
  assert.ok(PF_MANIFEST_SKELETON.compatibility.requiredCapabilities.includes("audit.append"));
  assert.ok(PF_MANIFEST_SKELETON.compatibility.requiredCapabilities.includes("documents.render"));
  assert.ok(PF_MANIFEST_SKELETON.compatibility.requiredCapabilities.includes("vault.seal"));
  assert.ok(PF_MANIFEST_SKELETON.compatibility.optionalCapabilities.includes("ledger.post"));
  assert.equal(PF_MANIFEST_SKELETON.uiEntry, "./packages/ui/dist/vertical-ui.js");
  assert.deepEqual(PF_MANIFEST_SKELETON.migrations, []);
  assert.deepEqual(PF_MANIFEST_SKELETON.coaTemplates, [
    { id: "us-premium-finance-gaap", name: "US Premium Finance (GAAP)" },
  ]);
  assert.deepEqual(PF_MANIFEST_SKELETON.demoContributor, {
    id: "premium-finance",
    reservedCompanyIds: ["example-pf-company"],
  });

  const localRoot = process.env.SURE_ACCOUNTING_LOCAL_PATH;
  if (localRoot) {
    const pluginPath = resolve(localRoot, "packages", "model", "dist", "plugin.js");
    assert.ok(existsSync(pluginPath), `Track 1 plugin not built at ${pluginPath}`);
    const plugin = await import(pathToFileURL(pluginPath).href);
    const validated = plugin.validateVerticalManifest(PF_MANIFEST_SKELETON);
    assert.equal(validated.id, "premium-finance");
    assert.equal(validated.tables.length, 18);
    const compatible = plugin.assertHostCompatibility(validated, {
      hostApiVersion: plugin.HOST_VERTICAL_API_VERSION,
    });
    assert.equal(compatible.packageName, "@shing.wong/sure-premium-finance");
    const collisionChecked = plugin.assertNoVerticalCollisions([compatible]);
    assert.equal(collisionChecked.length, 1);
  }
});
