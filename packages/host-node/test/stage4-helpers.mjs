// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Stage 4 cross-repo Mode A/B test helpers.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateTotp } from "@shing.wong/sure-state";

export const PF_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export function sureAccountingRoot() {
  const root = process.env.SURE_ACCOUNTING_LOCAL_PATH;
  return root ? resolve(root) : null;
}

export function makeTempDir(t, prefix = "sure-pf-stage4-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (t && typeof t.after === "function") {
    t.after(() => rmSync(dir, { recursive: true, force: true }));
  }
  return dir;
}

const LOCK_DIR = join(tmpdir(), "sure-pf-stage4-sa-build.lock");
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

export async function acquireSureAccountingLock(timeoutMs = 300_000) {
  const started = Date.now();
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = statSync(LOCK_DIR);
        if (Date.now() - stat.mtimeMs > 15 * 60_000) {
          rmSync(LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
        // lock removed concurrently
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error("timed out waiting for sure-accounting Stage 4 build lock");
      }
      await sleep(75);
    }
  }
  const release = () => {
    try {
      rmSync(LOCK_DIR, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  };
  process.once("exit", release);
  return release;
}

const FLAG_KEYS = [
  "SURE_ACCOUNTING_INVENTORY",
  "SURE_ACCOUNTING_PAYROLL",
  "SURE_ACCOUNTING_PROJECTS",
  "SURE_ACCOUNTING_ENTERPRISE_DEMO",
  "SURE_ACCOUNTING_VERTICALS",
  "SURE_ACCOUNTING_VERTICAL_DEMOS",
  "SURE_ACCOUNTING_VERTICAL_ROOTS",
];

export function buildSureAccounting(saRoot, mode = "off") {
  const env = { ...process.env };
  for (const key of FLAG_KEYS) delete env[key];
  if (mode === "on") {
    const rel = relative(saRoot, PF_ROOT).replaceAll("\\", "/") || ".";
    env.SURE_ACCOUNTING_VERTICALS = rel;
    env.SURE_ACCOUNTING_VERTICAL_DEMOS = "premium-finance";
    env.SURE_ACCOUNTING_VERTICAL_ROOTS = dirname(saRoot);
  }
  const result = spawnSync("npm", ["run", "build"], {
    cwd: saRoot,
    env,
    encoding: "utf8",
    timeout: 300_000,
  });
  if (result.status !== 0) {
    throw new Error(
      `sure-accounting Flag-${mode.toUpperCase()} build failed (${result.status}):\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
  }
  if (mode === "on") {
    const appJs = readFileSync(join(saRoot, "ui/dist/app.js"), "utf8");
    if (!appJs.includes("vertical:premium-finance:")) {
      throw new Error("Flag-ON UI bundle is missing vertical:premium-finance:* screen identifiers");
    }
    const meta = JSON.parse(readFileSync(join(saRoot, "ui/dist/app.metafile.json"), "utf8"));
    const inputs = Object.keys(meta.inputs ?? {}).map((entry) => entry.replaceAll("\\", "/"));
    if (!inputs.some((entry) => /vertical-modules\/premium[_-]finance\.ts$/.test(entry))) {
      throw new Error("Flag-ON UI metafile is missing the bundled premium-finance vertical UI module");
    }
  } else {
    const meta = JSON.parse(readFileSync(join(saRoot, "ui/dist/app.metafile.json"), "utf8"));
    const inputs = Object.keys(meta.inputs ?? {}).map((entry) => entry.replaceAll("\\", "/"));
    if (inputs.some((entry) => entry.includes("sure-premium-finance") || /vertical-modules\/premium[_-]finance\.ts$/.test(entry))) {
      throw new Error("Flag-OFF UI metafile leaked premium-finance inputs");
    }
  }
  return result;
}

export async function loadSureAccountingModules(saRoot) {
  const importDist = async (rel) => await import(pathToFileURL(resolve(saRoot, rel)).href);
  const sa = await importDist("packages/host-node/dist/index.js");
  const server = await importDist("packages/host-node/dist/server.js");
  const plugin = await importDist("packages/model/dist/plugin.js");
  return { sa, server, plugin };
}

export function makeClient(base) {
  const jar = {};
  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = { origin: base, ...(options.headers ?? {}) };
    const cookie = Object.entries(jar)
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
    if (cookie) headers.cookie = cookie;
    if (method !== "GET" && !options.noCsrf) {
      headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      if (options.body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.body !== undefined
        ? { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) }
        : {}),
    });
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) jar[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, headers: response.headers, body, text };
  }
  async function login(email, password, options = {}) {
    await request("/api/session");
    if (options.mfaCode) {
      return request("/api/auth/login", {
        method: "POST",
        body: { email, password, mfaCode: options.mfaCode },
      });
    }
    const loginResponse = await request("/api/auth/login", {
      method: "POST",
      body: { email, password },
    });
    if (!options.enableMfa) return loginResponse;
    if (loginResponse.status !== 200) return loginResponse;
    const enroll = await request("/api/mfa/enroll", { method: "POST", body: {} });
    if (enroll.status !== 200) return enroll;
    const code = generateTotp(enroll.body.data.secret, { time: Date.now() });
    const confirmed = await request("/api/mfa/confirm", { method: "POST", body: { code } });
    if (confirmed.status !== 200) return confirmed;
    return confirmed;
  }
  async function enableMfa() {
    const enroll = await request("/api/mfa/enroll", { method: "POST", body: {} });
    if (enroll.status !== 200) throw new Error(`MFA enroll failed: ${enroll.text}`);
    const code = generateTotp(enroll.body.data.secret, { time: Date.now() });
    const confirmed = await request("/api/mfa/confirm", { method: "POST", body: { code } });
    if (confirmed.status !== 200) throw new Error(`MFA confirm failed: ${confirmed.text}`);
    return confirmed;
  }
  return { request, login, enableMfa, jar };
}

export function parseRationalText(text) {
  if (typeof text !== "string") throw new Error("amount must be a string");
  const slash = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(text.trim());
  if (slash) {
    const num = BigInt(slash[1]);
    let den = BigInt(slash[2]);
    if (den < 0n) {
      return { num: -num, denom: -den };
    }
    return { num, denom: den };
  }
  const decimal = /^([+-]?)(\d+)(?:\.(\d*))?$/.exec(text.trim());
  if (!decimal) throw new Error(`invalid rational text ${text}`);
  const sign = decimal[1] === "-" ? -1n : 1n;
  const frac = decimal[3] ?? "";
  return { num: sign * BigInt(`${decimal[2]}${frac}`), denom: 10n ** BigInt(frac.length) };
}

export function ensureExists(path, label) {
  if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`);
}
