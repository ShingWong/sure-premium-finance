// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Premium Finance browser shell (internal workbench + pf_agent portal).

import { h, replaceChildren, showNotification } from "@shing.wong/sure-ui";
import {
  errorText,
  fetchSession,
  login,
  logout,
  setCsrfToken,
  setMfaHandler,
  verifyMfa,
  type SessionData,
} from "./client.js";
import * as verticalUi from "./vertical-ui.js";

const THEMES = ["nord", "forest", "dracula", "dark", "positronic", "vision-system", "vision-atkinson"];
const SKINS = ["classic", "compact", "ledger", "executive"];
const THEME_KEY = "sure-premium-finance-theme";
const SKIN_KEY = "sure-premium-finance-skin";

function readStored(key: string, fallback: string, allowed: readonly string[]): string {
  try {
    const value = localStorage.getItem(key);
    if (value && allowed.includes(value)) return value;
  } catch {
    // storage unavailable
  }
  return fallback;
}

let currentTheme = readStored(THEME_KEY, "nord", THEMES);
let currentSkin = readStored(SKIN_KEY, "classic", SKINS);
let session: SessionData | null = null;
let screenCleanup: (() => void) | null = null;
let mfaController: {
  dialog: HTMLDialogElement;
  open: () => Promise<void>;
} | null = null;
let hashListener: (() => void) | null = null;

function appRoot(): HTMLElement {
  const root = document.getElementById("pf-app");
  if (!root) throw new Error("Missing #pf-app root");
  return root;
}

function applyAppearance(): void {
  const root = appRoot();
  root.dataset.theme = currentTheme;
  root.dataset.skin = currentSkin;
  document.documentElement.dataset.theme = currentTheme;
  document.documentElement.dataset.skin = currentSkin;
  const themeLink = document.getElementById("pf-theme-css") as HTMLLinkElement | null;
  if (themeLink) themeLink.setAttribute("href", `/themes/${currentTheme}.css`);
  const skinLink = document.getElementById("pf-skin-css") as HTMLLinkElement | null;
  if (skinLink) skinLink.setAttribute("href", `/skins/${currentSkin}.css`);
}

function buildAppearanceControls(): HTMLElement {
  const themeSelect = h("select", { id: "pf-theme-select", "aria-label": "Theme" }) as HTMLSelectElement;
  for (const theme of THEMES) themeSelect.append(h("option", { value: theme }, theme));
  themeSelect.value = currentTheme;
  themeSelect.addEventListener("change", () => {
    currentTheme = themeSelect.value;
    try { localStorage.setItem(THEME_KEY, currentTheme); } catch { /* ignore */ }
    applyAppearance();
  });
  const skinSelect = h("select", { id: "pf-skin-select", "aria-label": "Skin" }) as HTMLSelectElement;
  for (const skin of SKINS) skinSelect.append(h("option", { value: skin }, skin));
  skinSelect.value = currentSkin;
  skinSelect.addEventListener("change", () => {
    currentSkin = skinSelect.value;
    try { localStorage.setItem(SKIN_KEY, currentSkin); } catch { /* ignore */ }
    applyAppearance();
  });
  return h("div", { class: "pf-shell-controls" },
    h("label", { class: "pf-control", for: "pf-theme-select" }, "Theme", themeSelect),
    h("label", { class: "pf-control", for: "pf-skin-select" }, "Skin", skinSelect),
  );
}

function footerElement(): HTMLElement {
  return h("footer", { class: "pf-license-footer" },
    h("a", { id: "pf-license-link", href: "/legal/license" }, "License & Corresponding Source (AGPL-3.0-or-later OR LicenseRef-Commercial)"),
  );
}

function toastRegion(): HTMLElement {
  return h("div", { id: "pf-toast-region", role: "status", "aria-live": "polite" });
}

function showToast(message: string, isError = false): void {
  const region = document.getElementById("pf-toast-region");
  if (!region) return;
  const node = h("div", { class: `pf-toast${isError ? " pf-toast-error" : ""}`, role: isError ? "alert" : "status" }, message);
  region.append(node);
  setTimeout(() => node.remove(), 6000);
  if (!isError) {
    try {
      showNotification({ id: `pf-toast-${Date.now()}`, mode: "toast", message, level: "success", duration: 3500 });
    } catch {
      // optional sure-ui notification container
    }
  }
}

function validateScreen(sessionData: SessionData, hash: string): string {
  const raw = hash.replace(/^#/, "");
  const portal = sessionData.portalOnly;
  if (portal) {
    const portalHome = "vertical:premium-finance:quotes";
    if (raw === "vertical:premium-finance:quotes" || raw === "vertical:premium-finance:contracts" || raw === "vertical:premium-finance:reports") {
      return raw;
    }
    return portalHome;
  }
  const candidate = raw.startsWith("vertical:premium-finance:") ? raw : `vertical:premium-finance:${raw}`;
  if (verticalUi.screenIds.includes(candidate)) {
    const groups = verticalUi.navGroups({ ...sessionData, verticals: sessionData.verticals, standalone: true });
    if (groups.some((group) => group.items.some((item) => item.screen === candidate))) return candidate;
  }
  const first = verticalUi.navGroups({ ...sessionData, verticals: sessionData.verticals, standalone: true })[0]?.items[0]?.screen;
  return first ?? "vertical:premium-finance:overview";
}

function buildMfaDialog(): { dialog: HTMLDialogElement; open: () => Promise<void> } {
  const codeInput = h("input", { id: "pf-mfa-code", name: "code", inputmode: "numeric", autocomplete: "one-time-code", maxlength: "6", placeholder: "6-digit code" }) as HTMLInputElement;
  const errorHost = h("div", { id: "pf-mfa-error", role: "alert" });
  const verifyButton = h("button", { id: "pf-mfa-verify", class: "pf-button", type: "submit" }, "Verify MFA");
  const cancelButton = h("button", { id: "pf-mfa-cancel", class: "pf-button pf-button-secondary", type: "button" }, "Cancel");
  const form = h("form", { id: "pf-mfa-form", class: "pf-stack" },
    h("h2", null, "MFA Step-Up Verification"),
    h("p", { class: "pf-muted" }, "Enter the 6-digit verification code to authorize this action. Demo mode accepts any 6 digits."),
    h("div", { class: "pf-field" },
      h("label", { for: "pf-mfa-code" }, "Verification code"),
      codeInput,
    ),
    errorHost,
    h("div", { class: "pf-row" }, verifyButton, cancelButton),
  );
  const dialog = h("dialog", { id: "pf-mfa-dialog", class: "pf-dialog", "aria-modal": "true" }, form) as HTMLDialogElement;
  let pendingResolve: (() => void) | null = null;
  let pendingReject: ((error: unknown) => void) | null = null;
  let previousFocus: HTMLElement | null = null;

  const cleanup = () => {
    pendingResolve = null;
    pendingReject = null;
    if (previousFocus && typeof previousFocus.focus === "function") {
      previousFocus.focus();
    }
    previousFocus = null;
  };
  const closeWithCancel = () => {
    if (dialog.open) dialog.close();
    if (pendingReject) {
      const reject = pendingReject;
      cleanup();
      reject(new Error("MFA verification cancelled"));
    }
  };
  cancelButton.addEventListener("click", closeWithCancel);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeWithCancel();
  });
  dialog.addEventListener("close", () => {
    if (pendingReject) {
      const reject = pendingReject;
      cleanup();
      reject(new Error("MFA verification cancelled"));
    }
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      const code = codeInput.value.trim();
      if (!/^\d{6}$/.test(code)) {
        replaceChildren(errorHost, h("div", { class: "pf-error" }, "Enter a 6-digit verification code."));
        return;
      }
      try {
        const updated = await verifyMfa(code);
        session = updated;
        setCsrfToken(updated.csrfToken);
        codeInput.value = "";
        replaceChildren(errorHost);
        const resolve = pendingResolve;
        cleanup();
        if (dialog.open) dialog.close();
        if (resolve) resolve();
      } catch (error) {
        replaceChildren(errorHost, h("div", { class: "pf-error" }, errorText(error)));
      }
    })();
  });

  return {
    dialog,
    open: () =>
      new Promise<void>((resolve, reject) => {
        pendingResolve = resolve;
        pendingReject = reject;
        previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        replaceChildren(errorHost);
        codeInput.value = "";
        if (!dialog.open) dialog.showModal();
        codeInput.focus();
      }),
  };
}

function buildHeader(sessionData: SessionData, navItems: readonly { screen: string; label: string }[]): HTMLElement {
  const root = appRoot();
  const navToggle = h("button", {
    id: "pf-nav-toggle",
    class: "pf-button pf-button-secondary",
    type: "button",
    "aria-controls": "pf-nav",
    "aria-expanded": "false",
    "aria-label": "Toggle navigation",
  }, "Menu") as HTMLButtonElement;
  navToggle.addEventListener("click", () => {
    const open = root.dataset.navOpen !== "true";
    root.dataset.navOpen = open ? "true" : "false";
    navToggle.setAttribute("aria-expanded", open ? "true" : "false");
  });
  const nav = h("nav", { id: "pf-nav", "aria-label": "Primary" },
    ...navItems.map((item) =>
      h("a", { href: `#${item.screen}`, "data-screen": item.screen }, item.label),
    ),
  );
  const logoutButton = h("button", { id: "pf-logout", class: "pf-button pf-button-secondary", type: "button" }, "Sign out");
  logoutButton.addEventListener("click", () => {
    void (async () => {
      try { await logout(); } catch { /* clear local auth anyway */ }
      session = null;
      renderLogin();
    })();
  });
  const controls = buildAppearanceControls();
  controls.append(h("span", { class: "pf-user-chip" }, `${sessionData.user.email} · ${sessionData.roles.join(", ")}`), logoutButton);
  return h("header", { class: "pf-shell-header" },
    h("span", { class: "pf-brand" }, "Pelican Premium Finance"),
    navToggle,
    nav,
    controls,
  );
}

function navigateToHash(screen: string): void {
  if (location.hash !== `#${screen}`) {
    history.replaceState(null, "", `#${screen}`);
  }
}

function renderShell(sessionData: SessionData): void {
  const root = appRoot();
  session = sessionData;
  setCsrfToken(sessionData.csrfToken);
  root.dataset.shell = sessionData.portalOnly ? "portal" : "internal";
  root.dataset.navOpen = "false";
  applyAppearance();

  const navSource = sessionData.portalOnly
    ? verticalUi.portalNavItems({ ...sessionData, standalone: true })
    : verticalUi.navGroups({ ...sessionData, standalone: true }).flatMap((group) => group.items);
  const navItems = navSource.map((item) => ({ screen: item.screen, label: item.label }));
  const header = buildHeader(sessionData, navItems);
  const main = h("main", { id: "pf-main", class: "pf-stack", tabindex: "-1" });
  const toast = toastRegion();
  const mfa = buildMfaDialog();
  mfaController = mfa;
  setMfaHandler(() => mfa.open());
  replaceChildren(root, header, main, footerElement(), toast, mfa.dialog);

  let activeScreen = "";
  const renderScreen = () => {
    const hash = location.hash || (sessionData.portalOnly ? "#vertical:premium-finance:quotes" : "#vertical:premium-finance:overview");
    const screen = validateScreen(sessionData, hash);
    const expectedHash = `#${screen}`;
    if (location.hash !== expectedHash) {
      if (sessionData.portalOnly) history.replaceState(null, "", expectedHash);
      else navigateToHash(screen);
    }
    if (activeScreen === screen && main.querySelector(".pf-screen")) {
      return;
    }
    if (screenCleanup) {
      screenCleanup();
      screenCleanup = null;
    }
    activeScreen = screen;
    root.dataset.navOpen = "false";
    const toggle = document.getElementById("pf-nav-toggle");
    if (toggle) toggle.setAttribute("aria-expanded", "false");
    for (const link of Array.from(document.querySelectorAll("#pf-nav a"))) {
      if (link.getAttribute("data-screen") === screen) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    const actionsHost = h("div", { class: "pf-screen-actions" });
    const sectionHeader = h("div", { class: "pf-screen-header" },
      h("h1", null, verticalUi.screenTitle(screen) ?? screen),
      actionsHost,
    );
    const screenHost = h("div", { class: "pf-screen-host" });
    replaceChildren(main, sectionHeader, screenHost);
    const screenContext = {
      session,
      portal: sessionData.portalOnly,
      notify: (message: string, isError?: boolean) => showToast(message, isError === true),
    };
    const handle = sessionData.portalOnly
      ? verticalUi.renderPortalScreen(screen, screenContext)
      : verticalUi.renderScreen(screen, screenContext);
    if (handle) {
      screenHost.append(handle.element);
      screenCleanup = handle.destroy ?? null;
    } else {
      screenHost.append(h("div", { class: "pf-error", role: "alert" }, "Screen is not authorized for this session."));
    }
  };

  if (hashListener) window.removeEventListener("hashchange", hashListener);
  hashListener = () => renderScreen();
  window.addEventListener("hashchange", hashListener);
  renderScreen();
}

function renderLogin(errorMessage?: string): void {
  const root = appRoot();
  root.dataset.shell = "internal";
  applyAppearance();
  if (screenCleanup) {
    screenCleanup();
    screenCleanup = null;
  }
  if (hashListener) {
    window.removeEventListener("hashchange", hashListener);
    hashListener = null;
  }
  setMfaHandler(null);
  const emailInput = h("input", { id: "pf-login-email", name: "email", type: "email", autocomplete: "username", required: true }) as HTMLInputElement;
  const passwordInput = h("input", { id: "pf-login-password", name: "password", type: "password", autocomplete: "current-password", required: true }) as HTMLInputElement;
  const errorHost = h("div", { id: "pf-login-error", role: "alert" }, errorMessage ? h("div", { class: "pf-error" }, errorMessage) : "");
  const submitButton = h("button", { id: "pf-login-submit", class: "pf-button", type: "submit" }, "Sign in");
  const form = h("form", { id: "pf-login-form", class: "pf-panel pf-stack" },
    h("h1", null, "Premium Finance Sign In"),
    h("div", { class: "pf-field" }, h("label", { for: "pf-login-email" }, "Email"), emailInput),
    h("div", { class: "pf-field" }, h("label", { for: "pf-login-password" }, "Password"), passwordInput),
    errorHost,
    h("div", { class: "pf-row" }, submitButton),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      submitButton.disabled = true;
      try {
        const sessionData = await login(emailInput.value.trim(), passwordInput.value);
        renderShell(sessionData);
      } catch (error) {
        replaceChildren(errorHost, h("div", { class: "pf-error" }, errorText(error)));
      } finally {
        submitButton.disabled = false;
      }
    })();
  });
  replaceChildren(
    root,
    h("header", { class: "pf-shell-header" },
      h("span", { class: "pf-brand" }, "Pelican Premium Finance"),
      buildAppearanceControls(),
    ),
    h("main", { id: "pf-main", class: "pf-stack" }, form),
    footerElement(),
    toastRegion(),
  );
}

async function boot(): Promise<void> {
  applyAppearance();
  if (appRoot().dataset.authenticated === "false") {
    renderLogin();
    return;
  }
  try {
    const sessionData = await fetchSession();
    renderShell(sessionData);
  } catch {
    renderLogin();
  }
}

void boot();
