// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Mode-A VerticalUiModule contract for premium-finance.

import {
  PORTAL_SCREEN_IDS,
  SCREEN_IDS,
  SCREEN_TITLES,
  renderInternalScreen,
  renderPortalScreen as renderPortalImpl,
  type ScreenContext,
  type ScreenHandle,
} from "./screens.js";

export const id = "premium-finance" as const;
export const screenIds = SCREEN_IDS;

interface SessionLike {
  readonly portalOnly?: boolean;
  readonly roles?: readonly string[];
  readonly actions?: readonly string[];
  readonly verticals?: readonly { readonly id?: string; readonly enabled?: boolean }[];
  readonly standalone?: boolean;
  readonly user?: unknown;
  readonly company?: unknown;
  readonly agencyScopes?: readonly string[];
  readonly mfaFresh?: boolean;
  readonly csrfToken?: string;
}

interface NavLeaf {
  readonly screen: string;
  readonly label: string;
  readonly title: string;
}

interface NavGroup {
  readonly id: string;
  readonly label: string;
  readonly icon: string;
  readonly title: string;
  readonly items: readonly NavLeaf[];
}

function enabled(session: SessionLike | null | undefined): boolean {
  if (!session) return false;
  if (session.standalone === true) return true;
  return Array.isArray(session.verticals)
    ? session.verticals.some((entry) => entry?.id === "premium-finance" && entry.enabled === true)
    : false;
}

const FALLBACK_ROLE_ACTIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  pf_admin: [
    "premium-finance:agency:read", "premium-finance:agency:write",
    "premium-finance:quote:read", "premium-finance:quote:write",
    "premium-finance:contract:read", "premium-finance:contract:write",
    "premium-finance:contract:fund", "premium-finance:contract:cancel",
    "premium-finance:payment:read", "premium-finance:payment:post", "premium-finance:payment:reverse",
    "premium-finance:disbursement:read", "premium-finance:disbursement:pay",
    "premium-finance:policy:read", "premium-finance:policy:write", "premium-finance:servicing:write",
    "premium-finance:notice:read", "premium-finance:notice:issue", "premium-finance:report:read",
    "premium-finance:config:read", "premium-finance:config:approve", "premium-finance:admin:manage",
    "premium-finance:public:pay", "premium-finance:public:contact",
  ],
  pf_underwriter: [
    "premium-finance:agency:read", "premium-finance:quote:read", "premium-finance:quote:write",
    "premium-finance:contract:read", "premium-finance:contract:write",
    "premium-finance:policy:read", "premium-finance:policy:write",
    "premium-finance:notice:read", "premium-finance:report:read", "premium-finance:config:read",
  ],
  pf_servicer: [
    "premium-finance:contract:read", "premium-finance:contract:fund", "premium-finance:contract:cancel",
    "premium-finance:payment:read", "premium-finance:payment:post", "premium-finance:payment:reverse",
    "premium-finance:disbursement:read", "premium-finance:disbursement:pay",
    "premium-finance:policy:read", "premium-finance:policy:write", "premium-finance:servicing:write",
    "premium-finance:notice:read", "premium-finance:notice:issue", "premium-finance:report:read",
  ],
  pf_agent: [
    "premium-finance:agency:read", "premium-finance:quote:read", "premium-finance:quote:write",
    "premium-finance:contract:read", "premium-finance:policy:read", "premium-finance:payment:read",
    "premium-finance:notice:read", "premium-finance:report:read",
    "premium-finance:public:pay", "premium-finance:public:contact",
  ],
});

function actionsForSession(session: SessionLike): readonly string[] {
  if (Array.isArray(session.actions) && session.actions.length > 0) return session.actions;
  const roles = Array.isArray(session.roles) ? session.roles : [];
  const set = new Set<string>();
  for (const roleId of roles) {
    for (const action of FALLBACK_ROLE_ACTIONS[roleId] ?? []) set.add(action);
  }
  return [...set];
}

function hasAll(actions: readonly string[], required: readonly string[]): boolean {
  return required.every((action) => actions.includes(action));
}

function hasAny(actions: readonly string[], required: readonly string[]): boolean {
  return required.some((action) => actions.includes(action));
}

const INTERNAL_ITEMS: readonly (NavLeaf & { readonly requires?: readonly string[]; readonly anyOf?: readonly string[] })[] = Object.freeze([
  { screen: "vertical:premium-finance:overview", label: "Overview", title: "Overview", requires: ["premium-finance:contract:read"] },
  { screen: "vertical:premium-finance:quotes", label: "Quotes", title: "Quotes & Calculator", requires: ["premium-finance:quote:read"] },
  { screen: "vertical:premium-finance:contracts", label: "Contracts", title: "Contracts & Servicing", requires: ["premium-finance:contract:read"] },
  { screen: "vertical:premium-finance:disbursements", label: "Disbursements", title: "Carrier Disbursements", requires: ["premium-finance:disbursement:read"] },
  { screen: "vertical:premium-finance:notices-queue", label: "Public Submissions", title: "Public Submissions", requires: ["premium-finance:payment:post"] },
  { screen: "vertical:premium-finance:directory", label: "Directory", title: "Directory", requires: ["premium-finance:agency:read"] },
  { screen: "vertical:premium-finance:reports", label: "Reports", title: "Reports", requires: ["premium-finance:report:read"] },
  { screen: "vertical:premium-finance:admin", label: "Administration", title: "Administration", requires: ["premium-finance:admin:manage"] },
]);

const PORTAL_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "vertical:premium-finance:quotes": "Quotes",
  "vertical:premium-finance:contracts": "Contracts",
  "vertical:premium-finance:reports": "Reports",
});

const SCREEN_REQUIREMENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "vertical:premium-finance:overview": ["premium-finance:contract:read"],
  "vertical:premium-finance:quotes": ["premium-finance:quote:read"],
  "vertical:premium-finance:contracts": ["premium-finance:contract:read"],
  "vertical:premium-finance:disbursements": ["premium-finance:disbursement:read"],
  "vertical:premium-finance:notices-queue": ["premium-finance:payment:post"],
  "vertical:premium-finance:directory": ["premium-finance:agency:read"],
  "vertical:premium-finance:reports": ["premium-finance:report:read"],
  "vertical:premium-finance:admin": ["premium-finance:admin:manage"],
});

export function screenTitle(screen: string): string | null {
  if (!screen || !screen.startsWith("vertical:premium-finance:")) return null;
  return SCREEN_TITLES[screen] ?? null;
}

export function navGroups(sessionInput: SessionLike | null | undefined): NavGroup[] {
  if (!sessionInput || !enabled(sessionInput)) return [];
  const actions = actionsForSession(sessionInput);
  const items: NavLeaf[] = [];
  for (const item of INTERNAL_ITEMS) {
    if (item.requires && !hasAll(actions, item.requires)) continue;
    if (item.anyOf && !hasAny(actions, item.anyOf)) continue;
    items.push({ screen: item.screen, label: item.label, title: item.title });
  }
  if (items.length === 0) return [];
  return [
    {
      id: "premium-finance",
      label: "Premium Finance",
      icon: "ledger",
      title: "Premium Finance",
      items,
    },
  ];
}

export function portalNavItems(sessionInput: SessionLike | null | undefined): NavLeaf[] {
  if (!sessionInput || !enabled(sessionInput)) return [];
  return PORTAL_SCREEN_IDS.map((screen) => ({
    screen,
    label: PORTAL_LABELS[screen] ?? screen,
    title: SCREEN_TITLES[screen] ?? screen,
  }));
}

function isAllowedInternalScreen(sessionInput: SessionLike, screen: string): boolean {
  const required = SCREEN_REQUIREMENTS[screen];
  if (!required) return false;
  if (sessionInput.portalOnly === true) return PORTAL_SCREEN_IDS.includes(screen);
  return hasAll(actionsForSession(sessionInput), required);
}

function normalizeContext(ctx: any): ScreenContext {
  const session = (ctx?.session ?? ctx ?? {}) as SessionLike;
  const actions = actionsForSession(session);
  const roles = Array.isArray(session.roles) ? session.roles : [];
  const normalized = {
    user: session.user ?? { id: "unknown", email: "", name: "" },
    company: session.company ?? { id: "demo-pelican-pf", name: "Pelican Premium Finance LLC (Demo)", bookId: "book-main" },
    portalOnly: session.portalOnly === true,
    roles,
    actions,
    ...(Array.isArray(session.agencyScopes) ? { agencyScopes: session.agencyScopes } : {}),
    verticals: Array.isArray(session.verticals) ? session.verticals : [],
    mfaFresh: session.mfaFresh === true,
    csrfToken: session.csrfToken ?? "",
  };
  return {
    session: normalized as any,
    portal: normalized.portalOnly,
    ...(typeof ctx?.notify === "function" ? { notify: ctx.notify } : {}),
    ...(typeof ctx?.onRoute === "function" ? { onRoute: ctx.onRoute } : {}),
  };
}

export function renderScreen(screen: string, ctx: any): ScreenHandle | null {
  if (!screen || !SCREEN_IDS.includes(screen)) return null;
  const normalized = normalizeContext(ctx);
  if (normalized.session.portalOnly) {
    return PORTAL_SCREEN_IDS.includes(screen) ? renderPortalImpl(screen, normalized) : null;
  }
  if (!isAllowedInternalScreen(normalized.session as any, screen)) return null;
  return renderInternalScreen(screen, normalized);
}

export function renderPortalScreen(screen: string, ctx: any): ScreenHandle | null {
  if (!PORTAL_SCREEN_IDS.includes(screen)) return null;
  const normalized = normalizeContext(ctx);
  return renderPortalImpl(screen, normalized);
}

export default {
  id,
  screenIds,
  screenTitle,
  navGroups,
  portalNavItems,
  renderScreen,
  renderPortalScreen,
};
