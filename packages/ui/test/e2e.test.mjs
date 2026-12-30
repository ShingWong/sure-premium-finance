// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 3 Playwright headless Chromium end-to-end acceptance suite.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startPreviewServer } from "../dist/index.js";
import { pelicanEmail } from "@shing.wong/sure-premium-finance-host-node";

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch {
    // fall through to system/cache candidates
  }
  for (const candidate of [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  const cacheRoot = join(homedir(), ".cache", "ms-playwright");
  if (existsSync(cacheRoot)) {
    const dirs = readdirSync(cacheRoot)
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        const candidate = join(cacheRoot, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error("No Chromium executable found; set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH");
}

const server = await startPreviewServer({ demoMode: true });
const browser = await chromium.launch({
  executablePath: resolveChromiumExecutable(),
  headless: true,
  args: ["--no-sandbox"],
});

after(async () => {
  await browser.close().catch(() => undefined);
  await server.close().catch(() => undefined);
});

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
  return prefix + String((10 - (sum % 10)) % 10);
}

function runtimeEmail(local) {
  return `${local}@${"example.test"}`;
}

async function newPage(viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport, acceptDownloads: true });
  const page = await context.newPage();
  const tracker = {
    errors: [],
    networkErrors: [],
    csp: [],
    requests: [],
  };
  page.on("request", (req) => tracker.requests.push(req.url()));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (/Failed to load resource/i.test(text)) tracker.networkErrors.push(text);
    else tracker.errors.push(`console: ${text}`);
  });
  page.on("pageerror", (error) => tracker.errors.push(`pageerror: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() >= 400) tracker.networkErrors.push(`${response.status()} ${response.url()}`);
  });
  await page.addInitScript(() => {
    window.__pfCspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__pfCspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  return { context, page, tracker };
}

async function assertClean(page, tracker, options = {}) {
  const allowNetwork = options.allowNetwork === true;
  assert.deepEqual(tracker.errors, [], `unexpected console/page errors: ${tracker.errors.join(" | ")}`);
  const csp = await page.evaluate(() => window.__pfCspViolations ?? []).catch(() => []);
  assert.deepEqual(csp, [], `CSP violations: ${csp.join(" | ")}`);
  if (!allowNetwork) {
    assert.deepEqual(tracker.networkErrors, [], `unexpected failed HTTP responses: ${tracker.networkErrors.join(" | ")}`);
  }
}

async function loginUi(page, email) {
  await page.goto(`${server.url}/`, { waitUntil: "networkidle" });
  await page.fill("#pf-login-email", email);
  await page.fill("#pf-login-password", server.credentials[email]);
  await page.click("#pf-login-submit");
  await page.waitForSelector("#pf-nav", { state: "attached" });
  await page.waitForSelector("#pf-main");
}

async function logoutUi(page) {
  await page.click("#pf-logout");
  await page.waitForSelector("#pf-login-form");
}

async function goScreen(page, screen) {
  await page.click(`#pf-nav a[data-screen="${screen}"]`);
  await page.waitForSelector(`.pf-screen[data-screen="${screen}"]`);
}

async function assertAccessible(page) {
  const h1Count = await page.locator("h1").count();
  assert.equal(h1Count, 1, "each page must expose exactly one h1");
  assert.ok((await page.locator("main").count()) >= 1, "page must include a main landmark");
  assert.ok((await page.locator("nav").count()) >= 1, "page must include a nav landmark");
  const unlabeled = await page.evaluate(() => {
    return Array.from(document.querySelectorAll("input, select, textarea"))
      .filter((element) => {
        const type = element.getAttribute("type") ?? "";
        if (type === "hidden" || type === "submit" || type === "button") return false;
        const labels = "labels" in element ? element.labels : null;
        return !(labels && labels.length > 0) && !element.getAttribute("aria-label") && !element.getAttribute("aria-labelledby");
      })
      .map((element) => `${element.tagName.toLowerCase()}#${element.id || element.getAttribute("name") || "?"}`);
  });
  assert.deepEqual(unlabeled, [], `form controls missing labels: ${unlabeled.join(", ")}`);
}

async function assertNoOverflow(page) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth,
    `horizontal overflow detected: scrollWidth=${metrics.scrollWidth} innerWidth=${metrics.innerWidth}`,
  );
}

async function assertZeroInlineStyle(page) {
  assert.equal(await page.locator("[style]").count(), 0, "inline style attributes are forbidden");
}

function cookieOnly(response) {
  const raw = response.headers.get("set-cookie");
  assert.ok(raw, "expected Set-Cookie header");
  return raw.split(";")[0];
}

async function apiLogin(email) {
  const response = await fetch(`${server.url}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: server.credentials[email] }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  return { cookie: cookieOnly(response), csrf: body.data.csrfToken };
}

async function apiGet(auth, path) {
  const response = await fetch(`${server.url}${path}`, { headers: { cookie: auth.cookie } });
  assert.equal(response.status, 200);
  return response.json();
}

async function publicNonce() {
  const response = await fetch(`${server.url}/public/premium-finance/nonce`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  return (await response.json()).data.nonce;
}

test("internal workbench: all 8 screens, 7 themes, 4 skins, accessibility, keyboard and zero console/CSP errors", async () => {
  const { context, page, tracker } = await newPage();
  try {
    await loginUi(page, pelicanEmail("admin"));
    await page.waitForSelector("#pf-overview-kpis");
    assert.equal(await page.locator("#pf-app").getAttribute("data-shell"), "internal");
    assert.ok((await page.locator("main").innerText()).includes("Total contracts: 28"));
    const breakdown = await page.locator("#pf-overview-jurisdictions").innerText();
    for (const token of ["US-LA", "US-MS", "US-TX", "US-FL", "10", "6", "28"]) {
      assert.ok(breakdown.includes(token), `jurisdiction breakdown missing ${token}`);
    }
    assert.ok(await page.locator("#pf-license-link").isVisible());
    assert.equal(await page.locator("#pf-toast-region").getAttribute("role"), "status");

    const themes = ["nord", "forest", "dracula", "dark", "positronic", "vision-system", "vision-atkinson"];
    const cssSignatures = new Set();
    for (const theme of themes) {
      const cssRes = await fetch(`${server.url}/themes/${theme}.css`);
      assert.equal(cssRes.status, 200);
      await page.selectOption("#pf-theme-select", theme);
      await page.waitForFunction((name) => {
        const link = document.getElementById("pf-theme-css");
        return Boolean(
          link &&
          link.getAttribute("href") === `/themes/${name}.css` &&
          link.sheet &&
          typeof link.sheet.href === "string" &&
          link.sheet.href.endsWith(`/themes/${name}.css`),
        );
      }, theme);
      assert.equal(await page.locator("#pf-app").getAttribute("data-theme"), theme);
      const signature = await page.evaluate(() => {
        const app = document.getElementById("pf-app");
        const style = getComputedStyle(app);
        return `${style.getPropertyValue("--bg").trim()}|${style.getPropertyValue("--accent").trim()}`;
      });
      assert.ok(signature !== "|", `theme ${theme} did not expose computed custom properties`);
      cssSignatures.add(signature);
      await assertZeroInlineStyle(page);
    }
    assert.ok(cssSignatures.size >= 4, `expected computed theme custom properties to change, got ${cssSignatures.size}`);

    const radii = new Set();
    for (const skin of ["classic", "compact", "ledger", "executive"]) {
      const cssRes = await fetch(`${server.url}/skins/${skin}.css`);
      assert.equal(cssRes.status, 200);
      await page.selectOption("#pf-skin-select", skin);
      await page.waitForFunction((name) => {
        const app = document.getElementById("pf-app");
        const link = document.getElementById("pf-skin-css");
        return (
          app?.getAttribute("data-skin") === name &&
          link?.getAttribute("href") === `/skins/${name}.css` &&
          Boolean(
            link &&
            link.sheet &&
            typeof link.sheet.href === "string" &&
            link.sheet.href.endsWith(`/skins/${name}.css`),
          )
        );
      }, skin);
      const radius = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--pf-radius").trim());
      assert.ok(radius.length > 0);
      radii.add(radius);
      await assertZeroInlineStyle(page);
    }
    assert.equal(radii.size, 4, "all 4 skins must expose distinct computed radius tokens");

    const screens = [
      ["vertical:premium-finance:overview", "#pf-overview-kpis"],
      ["vertical:premium-finance:quotes", "#pf-quote-calc-form"],
      ["vertical:premium-finance:contracts", "#pf-contracts-table"],
      ["vertical:premium-finance:disbursements", "#pf-disbursements-table"],
      ["vertical:premium-finance:notices-queue", "#pf-payment-notices-table"],
      ["vertical:premium-finance:directory", "#pf-agencies-table"],
      ["vertical:premium-finance:reports", "#pf-reports-panel"],
      ["vertical:premium-finance:admin", "#pf-admin-panel"],
    ];
    for (const [screen, selector] of screens) {
      await goScreen(page, screen);
      await page.waitForSelector(selector, { timeout: 15000 });
      await assertAccessible(page);
      await assertZeroInlineStyle(page);
    }

    await goScreen(page, "vertical:premium-finance:overview");
    await page.waitForSelector("#pf-overview-kpis");
    let focusVisible = false;
    for (let index = 0; index < 8 && !focusVisible; index += 1) {
      await page.keyboard.press("Tab");
      focusVisible = await page.evaluate(() => {
        const active = document.activeElement;
        if (!active || active === document.body) return false;
        const style = getComputedStyle(active);
        return style.outlineStyle !== "none" && style.outlineWidth !== "0px";
      });
    }
    assert.equal(focusVisible, true, "keyboard focus must show a visible :focus-visible outline");
    await assertClean(page, tracker);
  } finally {
    await context.close();
  }
});

test("responsive layout matrix: Desktop/Tablet/Phone × internal workbench, pf_agent portal and public pay", async () => {
  const viewports = [
    { name: "desktop", width: 1440, height: 900 },
    { name: "tablet", width: 768, height: 1024 },
    { name: "phone", width: 390, height: 844 },
  ];
  for (const viewport of viewports) {
    const internal = await newPage({ width: viewport.width, height: viewport.height });
    const portal = await newPage({ width: viewport.width, height: viewport.height });
    const publicCtx = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
    const publicPage = await publicCtx.newPage();
    const publicErrors = [];
    publicPage.on("console", (message) => {
      if (message.type() === "error" && !/Failed to load resource/i.test(message.text())) publicErrors.push(message.text());
    });
    publicPage.on("pageerror", (error) => publicErrors.push(error.message));
    try {
      await loginUi(internal.page, pelicanEmail("admin"));
      await internal.page.waitForSelector("#pf-overview-kpis");
      await assertNoOverflow(internal.page);
      await assertZeroInlineStyle(internal.page);
      if (viewport.name === "phone") {
        assert.equal(await internal.page.locator("#pf-nav-toggle").isVisible(), true);
        assert.equal(await internal.page.locator("#pf-nav").isVisible(), false);
        await internal.page.click("#pf-nav-toggle");
        assert.equal(await internal.page.locator("#pf-nav").isVisible(), true);
        assert.equal(await internal.page.locator("#pf-app").getAttribute("data-nav-open"), "true");
        await internal.page.click("#pf-nav-toggle");
        assert.equal(await internal.page.locator("#pf-nav").isVisible(), false);
        assert.equal(await internal.page.locator("#pf-app").getAttribute("data-nav-open"), "false");
      }
      await assertAccessible(internal.page);
      await assertClean(internal.page, internal.tracker);

      await loginUi(portal.page, pelicanEmail("agent-bayou"));
      await portal.page.waitForSelector("#pf-quote-calc-form");
      assert.equal(await portal.page.locator("#pf-app").getAttribute("data-shell"), "portal");
      await assertNoOverflow(portal.page);
      await assertZeroInlineStyle(portal.page);
      await assertAccessible(portal.page);
      await assertClean(portal.page, portal.tracker);

      await publicPage.goto(`${server.url}/public/premium-finance/pay`, { waitUntil: "networkidle" });
      await publicPage.waitForSelector("#pf-public-pay-form");
      await assertNoOverflow(publicPage);
      await assertZeroInlineStyle(publicPage);
      await assertAccessible(publicPage);
      assert.deepEqual(await publicCtx.cookies(), []);
      assert.deepEqual(publicErrors, []);
    } finally {
      await internal.context.close();
      await portal.context.close();
      await publicCtx.close();
    }
  }
});

test("internal end-to-end: FL quote $2,450 cap, convert, submit, SoD, MFA funding, payment, notice preview, reports CSV/HTML and license", async () => {
  const admin = await newPage();
  const servicer = await newPage();
  try {
    await loginUi(admin.page, pelicanEmail("admin"));
    await goScreen(admin.page, "vertical:premium-finance:quotes");
    await admin.page.waitForSelector("#pf-quote-calc-form");
    await admin.page.waitForSelector("#pf-regz-summary .pf-num");
    await admin.page.waitForFunction(() => document.getElementById("pf-regz-summary")?.textContent?.includes("2450.00"));
    assert.ok((await admin.page.locator("#pf-regz-summary").innerText()).includes("$2450.00"));
    assert.ok((await admin.page.locator("#pf-regz-summary").innerText()).includes("US-FL-2026.1"));

    await admin.page.selectOption("#pf-quote-jurisdiction", "US-GENERIC");
    await admin.page.waitForSelector("#pf-quote-generic-warning", { state: "visible" });
    assert.ok((await admin.page.locator("#pf-quote-generic-warning").innerText()).toLowerCase().includes("controlled preview"));
    await admin.page.selectOption("#pf-quote-jurisdiction", "US-FL");
    await admin.page.waitForFunction(() => document.getElementById("pf-regz-summary")?.textContent?.includes("2450.00"));

    await admin.page.click("#pf-quote-save");
    await admin.page.waitForFunction(() => document.getElementById("pf-toast-region")?.textContent?.includes("Quote saved"));
    await admin.page.waitForSelector("#pf-quotes-table button:has-text('Convert to Contract')");
    await admin.page.locator("#pf-quotes-table button:has-text('Convert to Contract')").first().click();
    await admin.page.waitForFunction(() => document.getElementById("pf-toast-region")?.textContent?.includes("Quote converted"));

    await goScreen(admin.page, "vertical:premium-finance:contracts");
    await admin.page.waitForSelector("#pf-contracts-table");
    const newContractRow = admin.page.locator("#pf-contracts-table tbody tr", { hasText: "UI-C-" }).first();
    await newContractRow.waitFor();
    const contractLabel = (await newContractRow.innerText()).split("\t")[0];
    assert.match(contractLabel, /^UI-C-/);
    assert.ok((await newContractRow.innerText()).includes("draft"));
    await newContractRow.locator("button").click();
    await admin.page.waitForSelector("#pf-contract-detail");
    await admin.page.click('[data-tab="servicing"]');
    await admin.page.waitForSelector("#pf-action-submit-funding");
    await admin.page.click("#pf-action-submit-funding");
    await admin.page.waitForSelector("#pf-action-fund");
    assert.ok((await admin.page.locator("#pf-contract-detail").innerText()).includes("pending_funding"));
    await admin.page.click("#pf-action-fund");
    await admin.page.waitForFunction(() => document.querySelector(".pf-action-result")?.textContent?.includes("E_PF_SOD_VIOLATION"));
    assert.equal(await admin.page.locator("#pf-mfa-dialog").evaluate((dialog) => dialog.open), false);
    await assertClean(admin.page, admin.tracker);

    await loginUi(servicer.page, pelicanEmail("servicer"));
    await goScreen(servicer.page, "vertical:premium-finance:contracts");
    await servicer.page.waitForSelector("#pf-contracts-table");
    const servicerRow = servicer.page.locator("#pf-contracts-table tbody tr", { hasText: contractLabel }).first();
    await servicerRow.locator("button").click();
    await servicer.page.waitForSelector("#pf-contract-detail");
    await servicer.page.click('[data-tab="servicing"]');
    await servicer.page.waitForSelector("#pf-action-fund");
    await servicer.page.click("#pf-action-fund");
    await servicer.page.waitForSelector("#pf-mfa-dialog[open]");
    assert.equal(await servicer.page.locator("#pf-mfa-dialog").getAttribute("aria-modal"), "true");
    assert.equal(await servicer.page.evaluate(() => document.activeElement?.id), "pf-mfa-code");
    await servicer.page.keyboard.press("Escape");
    await servicer.page.waitForFunction(() => !document.getElementById("pf-mfa-dialog")?.open);
    assert.equal(await servicer.page.evaluate(() => document.activeElement?.id), "pf-action-fund");
    await servicer.page.click("#pf-action-fund");
    await servicer.page.waitForSelector("#pf-mfa-dialog[open]");
    await servicer.page.fill("#pf-mfa-code", "123456");
    await servicer.page.click("#pf-mfa-verify");
    await servicer.page.waitForFunction(() => !document.getElementById("pf-mfa-dialog")?.open);
    await servicer.page.waitForFunction(() => document.getElementById("pf-toast-region")?.textContent?.includes("Contract funded"));
    await servicer.page.waitForFunction(() => document.querySelector("#pf-contract-detail .pf-badge")?.textContent === "active");

    await servicer.page.waitForSelector("#pf-payment-amount");
    await servicer.page.fill("#pf-payment-amount", "100.00");
    await servicer.page.click("#pf-action-post-payment");
    await servicer.page.waitForFunction(() => document.getElementById("pf-toast-region")?.textContent?.includes("Payment posted"));
    await servicer.page.click('[data-tab="installments"]');
    await servicer.page.waitForSelector("#pf-installments-table");
    const installmentText = await servicer.page.locator("#pf-installments-table").innerText();
    assert.ok(installmentText.includes("partial") || installmentText.includes("paid"));
    const numericFont = await servicer.page.locator("#pf-installments-table .pf-num").first().evaluate((el) => getComputedStyle(el).fontVariantNumeric);
    assert.ok(numericFont.includes("tabular-nums"));

    await servicer.page.click('[data-tab="notices"]');
    await servicer.page.waitForSelector("#pf-action-issue-notice");
    const noticeRowsBefore = await servicer.page.locator("#pf-contract-notices-table tbody tr").count();
    await servicer.page.selectOption("#pf-notice-type", "agreement");
    await servicer.page.click("#pf-action-issue-notice");
    await servicer.page.waitForFunction(() => document.querySelector("#pf-contract-notices-table")?.textContent?.includes("agreement"));
    await servicer.page.locator("#pf-contract-notices-table button").last().click();
    await servicer.page.waitForSelector("#pf-notice-preview iframe");
    const previewFrame = servicer.page.frameLocator("#pf-notice-preview iframe");
    await previewFrame.locator("body").waitFor({ timeout: 15000 });
    const noticeText = await previewFrame.locator("body").innerText();
    assert.ok(noticeText.includes("Premium Finance Agreement"));
    assert.ok(noticeText.includes("Power of Attorney"));
    assert.equal(await servicer.page.locator("#pf-notice-preview iframe").getAttribute("sandbox"), "");
    await assertClean(servicer.page, servicer.tracker, { allowNetwork: true });

    await goScreen(servicer.page, "vertical:premium-finance:reports");
    await servicer.page.waitForSelector("#pf-reports-panel");
    await servicer.page.waitForSelector("#pf-report-html-frame");
    const reportFrame = servicer.page.frameLocator("#pf-report-html-frame");
    await reportFrame.locator("body").waitFor({ timeout: 15000 });
    assert.ok((await reportFrame.locator("body").innerText()).includes("Premium Finance Portfolio"));
    const [download] = await Promise.all([
      servicer.page.waitForEvent("download"),
      servicer.page.click("#pf-report-csv-download"),
    ]);
    assert.match(download.suggestedFilename(), /premium-finance-portfolio\.csv$/);

    await goScreen(servicer.page, "vertical:premium-finance:admin").catch(async () => {
      // servicer lacks admin nav; use admin session for license check below.
    });
    await assertClean(servicer.page, servicer.tracker, { allowNetwork: true });

    await goScreen(admin.page, "vertical:premium-finance:admin");
    await admin.page.waitForSelector("#pf-admin-panel");
    await admin.page.click("#pf-admin-license-link");
    await admin.page.waitForURL(`${server.url}/legal/license`);
    const licenseText = await admin.page.locator("body").innerText();
    assert.ok(licenseText.includes("AGPL-3.0-or-later OR LicenseRef-Commercial"));
    assert.ok(licenseText.includes("https://github.com/ShingWong/sure-premium-finance"));
    assert.ok(licenseText.includes("0.1.0-alpha.1"));
    assert.ok(licenseText.includes("MIT"));
    assert.ok(!licenseText.includes(["", "usr", "local", ""].join("/")));
    await assertAccessible(admin.page);
    await assertClean(admin.page, admin.tracker, { allowNetwork: true });
  } finally {
    await admin.context.close();
    await servicer.context.close();
  }
});

test("pf_agent portal shell, scoped Quotes/Contracts/Reports and IDOR/403 isolation; mixed-role internal isolation", async () => {
  const adminAuth = await apiLogin(pelicanEmail("admin"));
  const agencies = (await apiGet(adminAuth, "/api/v/premium-finance/agencies")).data.agencies;
  const flAgency = agencies.find((agency) => agency.agencyCode === "AG-FL-01");
  assert.ok(flAgency);
  const allQuotes = (await apiGet(adminAuth, "/api/v/premium-finance/quotes")).data.quotes;
  const flQuote = allQuotes.find((quote) => quote.agencyId === flAgency.id);
  const allContracts = (await apiGet(adminAuth, "/api/v/premium-finance/contracts")).data.contracts;
  const flContract = allContracts.find((contract) => contract.agencyId === flAgency.id && contract.status === "active");
  const laActiveContract = allContracts.find((contract) => contract.jurisdictionCode === "US-LA" && contract.status === "active");
  assert.ok(flQuote && flContract && laActiveContract);

  const agent = await newPage();
  try {
    await loginUi(agent.page, pelicanEmail("agent-bayou"));
    await agent.page.waitForSelector("#pf-quote-calc-form");
    assert.equal(await agent.page.locator("#pf-app").getAttribute("data-shell"), "portal");
    assert.deepEqual(await agent.page.locator("#pf-nav a").allTextContents(), ["Quotes", "Contracts", "Reports"]);
    const navText = await agent.page.locator("#pf-nav").innerText();
    for (const forbidden of ["Overview", "Disbursements", "Public Submissions", "Directory", "Administration"]) {
      assert.ok(!navText.includes(forbidden), `portal nav must not include ${forbidden}`);
    }
    await agent.page.evaluate(() => { location.hash = "#vertical:premium-finance:admin"; });
    await agent.page.waitForFunction(() => location.hash === "#vertical:premium-finance:quotes");
    assert.equal(await agent.page.locator(".pf-screen[data-screen='vertical:premium-finance:quotes']").count(), 1);
    assert.ok(!agent.tracker.requests.some((url) => url.includes("/admin/")));

    // Agent can calculate and save a quote within its LA scope.
    await agent.page.selectOption("#pf-quote-jurisdiction", "US-LA");
    await agent.page.waitForTimeout(300);
    await agent.page.click("#pf-quote-save");
    await agent.page.waitForFunction(() => document.getElementById("pf-toast-region")?.textContent?.includes("Quote saved"));
    await agent.page.waitForSelector("#pf-quotes-table");
    const quoteRowsText = await agent.page.locator("#pf-quotes-table").innerText();
    assert.ok(quoteRowsText.includes("US-LA"));
    assert.ok(!quoteRowsText.includes("US-MS") && !quoteRowsText.includes("US-TX") && !quoteRowsText.includes("US-FL"));
    assert.equal(await agent.page.locator("#pf-quotes-table button:has-text('Convert to Contract')").count(), 0);

    await goScreen(agent.page, "vertical:premium-finance:contracts");
    await agent.page.waitForSelector("#pf-contracts-table");
    const scopedContractsText = await agent.page.locator("#pf-contracts-table").innerText();
    assert.ok(scopedContractsText.includes("US-LA"));
    assert.ok(!scopedContractsText.includes("US-MS") && !scopedContractsText.includes("US-TX") && !scopedContractsText.includes("US-FL"));
    await agent.page.locator("#pf-contracts-table tbody tr button").first().click();
    await agent.page.waitForSelector("#pf-contract-detail");
    await agent.page.click('[data-tab="servicing"]');
    for (const selector of ["#pf-action-fund", "#pf-action-post-payment", "#pf-action-reverse-payment", "#pf-action-cancel", "#pf-action-late-fee"]) {
      assert.equal(await agent.page.locator(selector).count(), 0, `portal must not render ${selector}`);
    }
    await agent.page.click('[data-tab="notices"]');
    assert.equal(await agent.page.locator("#pf-action-issue-notice").count(), 0);

    await goScreen(agent.page, "vertical:premium-finance:reports");
    await agent.page.waitForSelector("#pf-reports-panel");
    const reportText = await agent.page.locator("#pf-reports-panel").innerText();
    assert.ok(reportText.includes("Portfolio"));
    assert.ok(reportText.includes("Aging"));
    assert.ok(!reportText.includes("Carrier Disbursements"));
    await agent.page.waitForSelector("#pf-report-table-byAgency");
    const reportBody = await agent.page.locator("#pf-reports-panel").innerText();
    assert.ok(reportBody.includes("Bayou Coast Insurance Agency"));
    assert.ok(!reportBody.includes("Magnolia Risk Partners") && !reportBody.includes("Brazos Commercial"));

    const statuses = await agent.page.evaluate(async ({ flQuoteId, flContractId }) => {
      const paths = [
        ["GET", "/api/v/premium-finance/contact-inquiries"],
        ["GET", "/api/v/premium-finance/disbursements"],
        ["GET", "/api/v/premium-finance/reports/premium-finance:disbursements?format=json"],
        ["GET", `/api/v/premium-finance/quotes/${flQuoteId}`],
        ["GET", `/api/v/premium-finance/contracts/${flContractId}`],
      ];
      const out = {};
      for (const [method, path] of paths) {
        const response = await fetch(path, { method });
        const body = await response.json().catch(() => ({}));
        out[path] = { status: response.status, code: body.error?.code ?? body.code ?? "" };
      }
      return out;
    }, { flQuoteId: flQuote.id, flContractId: flContract.id });
    for (const [path, result] of Object.entries(statuses)) {
      assert.equal(result.status, 403, `${path} must be 403`);
      assert.ok(["E_PF_AUTH_DENIED", "E_PF_SCOPE_DENIED"].includes(result.code), `${path} returned ${result.code}`);
    }
    await assertAccessible(agent.page);
    await assertClean(agent.page, agent.tracker, { allowNetwork: true });
  } finally {
    await agent.context.close();
  }

  const mixed = await newPage();
  try {
    await loginUi(mixed.page, pelicanEmail("mixed"));
    await mixed.page.waitForSelector("#pf-overview-kpis");
    assert.equal(await mixed.page.locator("#pf-app").getAttribute("data-shell"), "internal");
    const mixedNav = await mixed.page.locator("#pf-nav a").allTextContents();
    for (const visible of ["Overview", "Quotes", "Contracts", "Directory", "Reports"]) {
      assert.ok(mixedNav.includes(visible), `mixed role should see ${visible}`);
    }
    assert.ok(!mixedNav.includes("Disbursements"));
    assert.ok(!mixedNav.includes("Administration"));
    await goScreen(mixed.page, "vertical:premium-finance:contracts");
    await mixed.page.waitForSelector("#pf-contracts-table");
    const pendingRow = mixed.page.locator("#pf-contracts-table tbody tr", { hasText: "pending_funding" }).first();
    await pendingRow.locator("button").click();
    await mixed.page.waitForSelector("#pf-contract-detail");
    await mixed.page.click('[data-tab="servicing"]');
    for (const selector of ["#pf-action-fund", "#pf-action-post-payment", "#pf-action-reverse-payment"]) {
      assert.equal(await mixed.page.locator(selector).count(), 0, `mixed role must not render ${selector}`);
    }
    const mixedStatuses = await mixed.page.evaluate(async (contractId) => {
      const sessionBody = await fetch("/api/session").then((r) => r.json());
      const csrf = sessionBody.data.csrfToken;
      const fundRes = await fetch(`/api/v/premium-finance/contracts/${contractId}/fund`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify({ expectedVersion: 1, fundedAt: "2026-12-28T16:00:00.000Z", disbursementMethod: "ach", scheduledDisbursementDate: "2026-12-29" }),
      });
      const fundJson = await fundRes.json();
      const rotateRes = await fetch("/api/v/premium-finance/admin/pii/rotate", {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify({ targetKeyId: "k2" }),
      });
      const rotateJson = await rotateRes.json();
      return {
        fund: { status: fundRes.status, code: fundJson.error?.code ?? fundJson.code },
        rotate: { status: rotateRes.status, code: rotateJson.error?.code ?? rotateJson.code },
      };
    }, laActiveContract.id);
    assert.equal(mixedStatuses.fund.status, 403);
    assert.equal(mixedStatuses.fund.code, "E_PF_AUTH_DENIED");
    assert.equal(mixedStatuses.rotate.status, 403);
    assert.equal(mixedStatuses.rotate.code, "E_PF_AUTH_DENIED");
    await assertAccessible(mixed.page);
    await assertClean(mixed.page, mixed.tracker, { allowNetwork: true });
  } finally {
    await mixed.context.close();
  }
});

test("public pages: ACH notice-only trust boundary, consent queue apply, PAN guard, honeypot/replay/rate limit, legal spoof and zero cookies", async () => {
  const adminAuth = await apiLogin(pelicanEmail("admin"));
  const contracts = (await apiGet(adminAuth, "/api/v/premium-finance/contracts")).data.contracts;
  const targetContract = contracts.find((contract) => contract.status === "active" && contract.jurisdictionCode === "US-LA");
  assert.ok(targetContract);
  const beforeContract = (await apiGet(adminAuth, `/api/v/premium-finance/contracts/${targetContract.id}`)).data;
  const beforePrincipal = JSON.stringify(beforeContract.principalBalance);

  const publicSession = await newPage();
  try {
    assert.deepEqual(await publicSession.context.cookies(), []);
    const payResponse = await publicSession.page.goto(`${server.url}/public/premium-finance/pay`, { waitUntil: "networkidle" });
    assert.equal(payResponse.status(), 200);
    await publicSession.page.waitForSelector("#pf-public-pay-form");
    await assertAccessible(publicSession.page);
    await assertZeroInlineStyle(publicSession.page);
    assert.ok(await publicSession.page.locator("#pf-public-pay-form").innerText().then((text) => text.toLowerCase().includes("card numbers are not accepted")));
    const hp = publicSession.page.locator('#pf-public-pay-form [name="_hp"]');
    assert.equal(await hp.getAttribute("tabindex"), "-1");
    assert.equal(await hp.getAttribute("autocomplete"), "off");
    assert.match(await hp.getAttribute("class"), /pf-hp/);
    assert.deepEqual(await publicSession.context.cookies(), []);

    // Client-side PAN guard rejects a Luhn-valid card number without submitting.
    const pan = testPan();
    await publicSession.page.fill("#pf-public-contract-id", targetContract.id);
    await publicSession.page.fill("#pf-public-amount", "42.50");
    await publicSession.page.fill("#pf-public-payer-name", "Public Payer");
    await publicSession.page.fill("#pf-public-routing-number", "021000021");
    await publicSession.page.fill("#pf-public-account-number", pan);
    await publicSession.page.check("#pf-public-consent-checkbox");
    await publicSession.page.click("#pf-public-pay-submit");
    await publicSession.page.waitForFunction(() => document.getElementById("pf-public-pay-error")?.textContent?.includes("E_PF_PAN_DETECTED"));
    assert.match(await publicSession.page.locator("#pf-public-pay-error").innerText(), /E_PF_PAN_DETECTED/);
    assert.ok(!(await publicSession.page.locator("#pf-public-receipt").innerText()).includes("Payment Notice Received"));

    // Valid ACH payment notice creates a pending notice only.
    const accountNumber = ["9988", "7766", "5544", "3321"].join("");
    await publicSession.page.fill("#pf-public-account-number", accountNumber);
    await publicSession.page.click("#pf-public-pay-submit");
    await publicSession.page.waitForSelector("#pf-public-receipt .pf-receipt");
    const receiptText = await publicSession.page.locator("#pf-public-receipt").innerText();
    assert.ok(receiptText.includes("Payment Notice Received"));
    assert.ok(receiptText.includes("Status: received"));
    const noticeIdMatch = /Notice ID:\s*(\S+)/.exec(receiptText);
    assert.ok(noticeIdMatch, "receipt must include notice ID");
    const noticeId = noticeIdMatch[1];
    assert.ok(!receiptText.includes(accountNumber) && !receiptText.includes("021000021"));
    assert.ok(!(await publicSession.page.locator("body").innerText()).includes(accountNumber));
    assert.deepEqual(await publicSession.context.cookies(), []);
    const afterPublicContract = (await apiGet(adminAuth, `/api/v/premium-finance/contracts/${targetContract.id}`)).data;
    assert.equal(JSON.stringify(afterPublicContract.principalBalance), beforePrincipal, "public notice must not post a payment or debit");

    // Pure portal agent cannot apply a payment notice.
    const agentAuth = await apiLogin(pelicanEmail("agent-bayou"));
    const agentApply = await fetch(`${server.url}/api/v/premium-finance/payment-notices/${encodeURIComponent(noticeId)}/apply`, {
      method: "POST",
      headers: { cookie: agentAuth.cookie, "content-type": "application/json", "x-csrf-token": agentAuth.csrf },
      body: JSON.stringify({ effectiveDate: "2026-12-28" }),
    });
    assert.equal(agentApply.status, 403);
    assert.equal((await agentApply.json()).error.code, "E_PF_AUTH_DENIED");

    // Public contact UI does not echo PII and sets no cookies.
    const contactEmail = runtimeEmail("public-contact");
    await publicSession.page.goto(`${server.url}/public/premium-finance/contact`, { waitUntil: "networkidle" });
    await publicSession.page.waitForSelector("#pf-public-contact-form");
    await assertAccessible(publicSession.page);
    await publicSession.page.fill("#pf-public-contact-name", "Public Contact Name");
    await publicSession.page.fill("#pf-public-contact-email", contactEmail);
    await publicSession.page.fill("#pf-public-contact-phone", "555-7070");
    await publicSession.page.fill("#pf-public-contact-subject", "Public test subject unique");
    await publicSession.page.fill("#pf-public-contact-message", "Public inquiry message body");
    await publicSession.page.click("#pf-public-contact-submit");
    await publicSession.page.waitForSelector("#pf-public-contact-receipt .pf-receipt");
    const contactReceipt = await publicSession.page.locator("#pf-public-contact-receipt").innerText();
    assert.ok(contactReceipt.includes("Reference ID:"));
    assert.ok(!contactReceipt.includes(contactEmail) && !contactReceipt.includes("Public Contact Name") && !contactReceipt.includes("Public test subject unique"));
    assert.deepEqual(await publicSession.context.cookies(), []);

    // Legal pages ignore spoofing query strings and expose license/terms/privacy.
    const legalTerms = await publicSession.page.goto(`${server.url}/public/premium-finance/legal/terms?companyName=Evil&supportEmail=phish%40evil.test`);
    assert.equal(legalTerms.status(), 200);
    const termsText = await publicSession.page.locator("body").innerText();
    assert.ok(termsText.includes("Pelican Premium Finance LLC"));
    assert.ok(!termsText.includes("Evil") && !termsText.includes("phish"));
    assert.ok(await publicSession.page.locator("#pf-license-link").isVisible());
    await assertAccessible(publicSession.page);
    const privacy = await publicSession.page.goto(`${server.url}/public/premium-finance/legal/privacy?companyName=Spoof`);
    assert.equal(privacy.status(), 200);
    const privacyText = await publicSession.page.locator("body").innerText();
    assert.ok(privacyText.includes("Pelican Premium Finance LLC"));
    assert.ok(!privacyText.includes("Spoof"));
    await assertAccessible(publicSession.page);
    await publicSession.page.goto(`${server.url}/legal/license`);
    const licenseText = await publicSession.page.locator("body").innerText();
    assert.ok(licenseText.includes("AGPL-3.0-or-later OR LicenseRef-Commercial"));
    assert.ok(licenseText.includes("https://github.com/ShingWong/sure-premium-finance"));
    assert.ok(licenseText.includes("0.1.0-alpha.1"));
    assert.ok(!licenseText.includes(["", "usr", "local", ""].join("/")));
    await assertAccessible(publicSession.page);
    assert.deepEqual(await publicSession.context.cookies(), []);
    await assertClean(publicSession.page, publicSession.tracker);
  } finally {
    await publicSession.context.close();
  }

  // Servicer queue masks bank data and shows recorded consent; explicit apply posts ledger.
  const servicer = await newPage();
  try {
    await loginUi(servicer.page, pelicanEmail("servicer"));
    await goScreen(servicer.page, "vertical:premium-finance:notices-queue");
    await servicer.page.waitForSelector("#pf-payment-notices-table");
    const row = servicer.page.locator("#pf-payment-notices-table tbody tr", { hasText: "$42.50" }).first();
    await row.waitFor();
    const rowText = await row.innerText();
    assert.ok(rowText.includes("••••3321"));
    assert.ok(rowText.includes("1.0"));
    assert.match(rowText, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    assert.ok(!rowText.includes("9988776655443321") && !rowText.includes("021000021"));
    assert.ok(!(await servicer.page.locator("body").innerText()).includes("9988776655443321"));
    await row.locator("button:has-text('Apply')").click();
    await servicer.page.waitForFunction(() => document.getElementById("pf-toast-region")?.textContent?.includes("Payment notice applied"));
    const afterApplyContract = (await apiGet(adminAuth, `/api/v/premium-finance/contracts/${targetContract.id}`)).data;
    assert.notEqual(JSON.stringify(afterApplyContract.principalBalance), beforePrincipal, "explicit apply must post servicing ledger entry");
    await assertClean(servicer.page, servicer.tracker);
  } finally {
    await servicer.context.close();
  }

  // Honeypot, replay, server-side PAN, and rate limit via direct public POSTs.
  const contactFields = {
    contactName: "Direct Contact",
    email: runtimeEmail("direct-contact"),
    subject: "Direct rate limit",
    message: "Direct public endpoint check",
  };
  const honeypotNonce = await publicNonce();
  const honeypotRes = await fetch(`${server.url}/public/premium-finance/contact`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...contactFields, nonce: honeypotNonce, _hp: "bot-filled" }),
  });
  assert.equal(honeypotRes.status, 400);

  const replayNonceValue = await publicNonce();
  const replayFirst = await fetch(`${server.url}/public/premium-finance/contact`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...contactFields, nonce: replayNonceValue }),
  });
  assert.equal(replayFirst.status, 201);
  const replaySecond = await fetch(`${server.url}/public/premium-finance/contact`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...contactFields, nonce: replayNonceValue }),
  });
  assert.equal(replaySecond.status, 409);

  const panNonce = await publicNonce();
  const panApi = await fetch(`${server.url}/public/premium-finance/pay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      nonce: panNonce,
      contractId: targetContract.id,
      dataClassification: "check_notice",
      amount: "5.00",
      payerName: "Direct PAN",
      cardNumber: testPan(),
    }),
  });
  assert.equal(panApi.status, 400);
  assert.equal((await panApi.json()).error.code, "E_PF_PAN_DETECTED");

  let rateLimited = null;
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const nonce = await publicNonce();
    const response = await fetch(`${server.url}/public/premium-finance/contact`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...contactFields, nonce }),
    });
    if (response.status === 429) {
      rateLimited = response;
      break;
    }
    assert.equal(response.status, 201);
  }
  assert.ok(rateLimited, "contact endpoint must rate limit after 10 requests/min");
  assert.ok(Number(rateLimited.headers.get("retry-after")) >= 1);
  assert.equal(rateLimited.headers.get("set-cookie"), null);
});
