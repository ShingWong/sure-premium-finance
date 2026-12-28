// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — generic Sure vertical manifest metadata for premium-finance.
// These objects are structurally compatible with the Track 1 host plugin manifest.

import { PF_SCHEMA_VERSION, PF_TABLE_PREFIX, PF_TABLES } from "./tables.js";

export const PF_VERTICAL_ID = "premium-finance" as const;
export const PF_PACKAGE_NAME = "@shing.wong/sure-premium-finance" as const;
export const PF_PACKAGE_VERSION = "0.1.0-alpha.1" as const;
export const PF_MANIFEST_VERSION = "0.1.0" as const;
export const PF_SOURCE_URL = "https://github.com/ShingWong/sure-premium-finance" as const;
export const PF_LICENSE = "AGPL-3.0-or-later OR LicenseRef-Commercial" as const;

export const PF_ACTIONS = Object.freeze([
  "premium-finance:agency:read",
  "premium-finance:agency:write",
  "premium-finance:quote:read",
  "premium-finance:quote:write",
  "premium-finance:contract:read",
  "premium-finance:contract:write",
  "premium-finance:contract:fund",
  "premium-finance:contract:cancel",
  "premium-finance:payment:read",
  "premium-finance:payment:post",
  "premium-finance:payment:reverse",
  "premium-finance:disbursement:read",
  "premium-finance:disbursement:pay",
  "premium-finance:policy:read",
  "premium-finance:policy:write",
  "premium-finance:servicing:write",
  "premium-finance:notice:read",
  "premium-finance:notice:issue",
  "premium-finance:report:read",
  "premium-finance:config:read",
  "premium-finance:config:approve",
  "premium-finance:admin:manage",
  "premium-finance:public:pay",
  "premium-finance:public:contact",
] as const);

export interface PfRoleDefinition {
  readonly id: string;
  readonly audience: "internal" | "portal";
  readonly actions: readonly string[];
  readonly unscopedInternal?: boolean;
  readonly sodPairs?: readonly (readonly [string, string])[];
  readonly mfaStepUpActions?: readonly string[];
}

export interface PfScopeField {
  readonly key: string;
  readonly label?: string;
  readonly required?: boolean;
}

export interface PfRbacPolicy {
  readonly actions: readonly string[];
  readonly roles: readonly PfRoleDefinition[];
  readonly userScopeFields?: readonly PfScopeField[];
}

export const PF_RBAC: PfRbacPolicy = Object.freeze({
  actions: PF_ACTIONS,
  roles: Object.freeze([
    Object.freeze({
      id: "pf_admin",
      audience: "internal" as const,
      actions: PF_ACTIONS,
      unscopedInternal: true,
      sodPairs: Object.freeze([
        Object.freeze([
          "premium-finance:contract:write",
          "premium-finance:contract:fund",
        ] as const),
        Object.freeze([
          "premium-finance:payment:post",
          "premium-finance:payment:reverse",
        ] as const),
      ]),
      mfaStepUpActions: Object.freeze([
        "premium-finance:contract:fund",
        "premium-finance:contract:cancel",
        "premium-finance:payment:reverse",
        "premium-finance:disbursement:pay",
        "premium-finance:config:approve",
        "premium-finance:admin:manage",
      ]),
    }),
    Object.freeze({
      id: "pf_underwriter",
      audience: "internal" as const,
      actions: Object.freeze([
        "premium-finance:agency:read",
        "premium-finance:quote:read",
        "premium-finance:quote:write",
        "premium-finance:contract:read",
        "premium-finance:contract:write",
        "premium-finance:policy:read",
        "premium-finance:policy:write",
        "premium-finance:notice:read",
        "premium-finance:report:read",
        "premium-finance:config:read",
      ]),
      unscopedInternal: true,
      sodPairs: Object.freeze([]),
      mfaStepUpActions: Object.freeze([]),
    }),
    Object.freeze({
      id: "pf_servicer",
      audience: "internal" as const,
      actions: Object.freeze([
        "premium-finance:contract:read",
        "premium-finance:contract:fund",
        "premium-finance:contract:cancel",
        "premium-finance:payment:read",
        "premium-finance:payment:post",
        "premium-finance:payment:reverse",
        "premium-finance:disbursement:read",
        "premium-finance:disbursement:pay",
        "premium-finance:policy:read",
        "premium-finance:policy:write",
        "premium-finance:servicing:write",
        "premium-finance:notice:read",
        "premium-finance:notice:issue",
        "premium-finance:report:read",
      ]),
      unscopedInternal: true,
      sodPairs: Object.freeze([
        Object.freeze([
          "premium-finance:contract:write",
          "premium-finance:contract:fund",
        ] as const),
        Object.freeze([
          "premium-finance:payment:post",
          "premium-finance:payment:reverse",
        ] as const),
      ]),
      mfaStepUpActions: Object.freeze([
        "premium-finance:contract:fund",
        "premium-finance:contract:cancel",
        "premium-finance:payment:reverse",
        "premium-finance:disbursement:pay",
      ]),
    }),
    Object.freeze({
      id: "pf_agent",
      audience: "portal" as const,
      actions: Object.freeze([
        "premium-finance:agency:read",
        "premium-finance:quote:read",
        "premium-finance:quote:write",
        "premium-finance:contract:read",
        "premium-finance:policy:read",
        "premium-finance:payment:read",
        "premium-finance:notice:read",
        "premium-finance:report:read",
        "premium-finance:public:pay",
        "premium-finance:public:contact",
      ]),
      unscopedInternal: false,
      sodPairs: Object.freeze([]),
      mfaStepUpActions: Object.freeze([]),
    }),
  ]),
  userScopeFields: Object.freeze([
    Object.freeze({ key: "agency_id", label: "Agency", required: true }),
  ]),
});

export interface PfPublicRoute {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly maxBodyBytes: number;
  readonly contentTypes: readonly string[];
  readonly rateLimit: { readonly max: number; readonly windowMs: number };
  readonly antiSpam: boolean;
}

export interface PfRoutes {
  readonly apiPrefix: string;
  readonly publicPrefix: string;
  readonly publicRoutes: readonly PfPublicRoute[];
}

export const PF_ROUTES: PfRoutes = Object.freeze({
  apiPrefix: "/api/v/premium-finance",
  publicPrefix: "/public/premium-finance",
  publicRoutes: Object.freeze([
    Object.freeze({
      method: "POST" as const,
      path: "/pay",
      maxBodyBytes: 16 * 1024,
      contentTypes: Object.freeze(["application/json"]),
      rateLimit: Object.freeze({ max: 20, windowMs: 60_000 }),
      antiSpam: true,
    }),
    Object.freeze({
      method: "POST" as const,
      path: "/contact",
      maxBodyBytes: 16 * 1024,
      contentTypes: Object.freeze(["application/json"]),
      rateLimit: Object.freeze({ max: 10, windowMs: 60_000 }),
      antiSpam: true,
    }),
    Object.freeze({
      method: "GET" as const,
      path: "/legal/terms",
      maxBodyBytes: 1_024,
      contentTypes: Object.freeze(["application/json", "text/html"]),
      rateLimit: Object.freeze({ max: 60, windowMs: 60_000 }),
      antiSpam: false,
    }),
    Object.freeze({
      method: "GET" as const,
      path: "/legal/privacy",
      maxBodyBytes: 1_024,
      contentTypes: Object.freeze(["application/json", "text/html"]),
      rateLimit: Object.freeze({ max: 60, windowMs: 60_000 }),
      antiSpam: false,
    }),
  ]),
});

export interface PfReportMetadata {
  readonly type: string;
  readonly title: string;
  readonly description: string;
  readonly formats: readonly ("html" | "json" | "csv")[];
  readonly portalAllowed: boolean;
}

export const PF_REPORTS: readonly PfReportMetadata[] = Object.freeze([
  Object.freeze({
    type: "premium-finance:portfolio",
    title: "Premium Finance Portfolio",
    description: "Contract, policy and receivable portfolio summary grouped by agency and carrier.",
    formats: Object.freeze(["json", "html", "csv"] as const),
    portalAllowed: true,
  }),
  Object.freeze({
    type: "premium-finance:aging",
    title: "Premium Finance Aging",
    description: "Installment receivable aging by due-date bucket for servicing and collections.",
    formats: Object.freeze(["json", "html", "csv"] as const),
    portalAllowed: true,
  }),
  Object.freeze({
    type: "premium-finance:disbursements",
    title: "Carrier Disbursements",
    description: "Scheduled, approved and paid carrier premium disbursement register.",
    formats: Object.freeze(["json", "html", "csv"] as const),
    portalAllowed: false,
  }),
]);

export const PF_COMPATIBILITY = Object.freeze({
  manifestVersion: 1 as const,
  minHostApiVersion: "1.0.0",
  maxHostApiVersion: "1.9.9",
  requiredCapabilities: Object.freeze([
    "documents.render",
    "vault.seal",
    "audit.append",
  ] as const),
  optionalCapabilities: Object.freeze([
    "ledger.post",
    "ledger.read",
    "subledger.invoice",
    "trust.assert",
    "demo.contribute",
  ] as const),
});

export const PF_MANIFEST_SKELETON = Object.freeze({
  compatibility: PF_COMPATIBILITY,
  id: PF_VERTICAL_ID,
  packageName: PF_PACKAGE_NAME,
  version: PF_MANIFEST_VERSION,
  commitSha: "0000000",
  sourceUrl: PF_SOURCE_URL,
  license: PF_LICENSE,
  schemaVersion: PF_SCHEMA_VERSION,
  displayName: "Premium Finance",
  tablePrefix: PF_TABLE_PREFIX,
  requiredCoreModules: Object.freeze(["auth", "subledgers", "advanced-gl"] as const),
  tables: PF_TABLES,
  rbac: PF_RBAC,
  routes: PF_ROUTES,
  reports: PF_REPORTS,
  uiEntry: "./packages/ui/dist/vertical-ui.js",
  migrations: Object.freeze([]),
  coaTemplates: Object.freeze([
    Object.freeze({ id: "us-premium-finance-gaap", name: "US Premium Finance (GAAP)" }),
  ]),
  demoContributor: Object.freeze({
    id: "premium-finance",
    reservedCompanyIds: Object.freeze(["example-pf-company"]),
  }),
  createRoutes: () => Object.freeze({}),
  createPublicRoutes: () => Object.freeze({}),
});

export type PfManifestSkeleton = typeof PF_MANIFEST_SKELETON;
