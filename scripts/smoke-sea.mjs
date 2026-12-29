// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — isolated standalone SEA smoke, independence proof and
// report-only cold-start benchmark.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
function argValue(name) {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? undefined : argv[at + 1];
}
const binary = resolve(
  argValue("binary") ??
    resolve(ROOT, "dist", process.platform === "win32" ? "sure-premium-finance.exe" : "sure-premium-finance"),
);
if (!existsSync(binary)) {
  console.error(`smoke:sea FAILED — packaged binary not found at ${binary}`);
  process.exit(1);
}

const DEV_ROOT = ["", "usr", "local", "devel", ""].join("/");
const DEV_ROOT_PREFIX = DEV_ROOT.slice(0, -1);
const USR_LOCAL = ["", "usr", "local", ""].join("/");
const PACKAGE_VERSION = "0.1.0-alpha.1";
const LICENSE = "AGPL-3.0-or-later OR LicenseRef-Commercial";
const SOURCE_URL = "https://github.com/ShingWong/sure-premium-finance";
const MIT_SDKS = [
  "@shing.wong/sure-document",
  "@shing.wong/sure-factor",
  "@shing.wong/sure-state",
  "@shing.wong/sure-store",
  "@shing.wong/sure-ui",
  "@shing.wong/sure-wasm-helper",
  "@shing.wong/sure-worm",
];
const CONTROL_ACCOUNTS = ["1200", "1210", "1220", "1230", "2100", "2200"];
const FL_QUOTE_INPUT = JSON.stringify({
  jurisdictionCode: "US-FL",
  effectiveYear: 2026,
  effectiveDate: "2026-01-01",
  borrowerType: "commercial",
  grossPremium: "5000",
  downPayment: "0",
  installmentCount: 6,
  requestedAnnualRate: "0.12",
  originationFee: "20",
  originationFeeMode: "financed",
  instrumentClassification: "taxable_written_obligation",
  taxableObligation: "800000",
  docStampTaxMode: "financed",
  docStampItemizedAndDisclosed: true,
  executionMode: "production",
});

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function checkEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const base = mkdtempSync(join(tmpdir(), "sure-pf-sea-smoke-"));
chmodSync(base, 0o700);
const readOnlyCwd = join(base, "cwd");
const privateRoot = join(base, "private");
const privateHome = join(privateRoot, "home");
const privateCache = join(privateRoot, "cache");
const privateTmp = join(privateRoot, "tmp");
for (const dir of [readOnlyCwd, privateRoot, privateHome, privateCache, privateTmp]) {
  mkdirSync(dir, { recursive: true });
}
chmodSync(privateRoot, 0o700);
chmodSync(privateHome, 0o700);
chmodSync(privateCache, 0o700);
chmodSync(privateTmp, 0o700);

function makeEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (key === "NODE_PATH" || key.startsWith("npm_") || key.startsWith("SURE_ACCOUNTING_")) continue;
    if (
      [
        "SURE_APP_UI_DIR",
        "SURE_APP_BUILD",
        "SURE_APP_LAUNCH_ARGS",
        "SURE_APP_CORE_WASM",
        "NODE_ENV",
        "SURE_PF_PRODUCTION",
        "SURE_PF_PII_KEY",
        "SURE_ACCOUNTING_SERVICE_TOKEN",
      ].includes(key)
    ) {
      continue;
    }
    if (value.includes(DEV_ROOT) || value.includes(DEV_ROOT_PREFIX)) continue;
    env[key] = value;
  }
  return {
    ...env,
    TMPDIR: privateTmp,
    HOME: privateHome,
    XDG_CACHE_HOME: privateCache,
    ...extra,
  };
}

const env = makeEnv();

function runCli(args, runEnv = env, timeout = 30000) {
  const res = spawnSync(binary, args, {
    cwd: readOnlyCwd,
    env: runEnv,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw new Error(`spawn ${args.join(" ")} failed: ${res.error.message}`);
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function parseAgent(result, label) {
  checkEqual(result.status, 0, `${label} exit status`);
  let parsed;
  try {
    parsed = JSON.parse(result.stdout.trim());
  } catch {
    throw new Error(`${label}: invalid JSON envelope: ${result.stdout.slice(0, 400)}`);
  }
  checkEqual(parsed.ok, true, `${label} ok`);
  return parsed;
}

function spawnPreview(args, runEnv = env) {
  const child = spawn(binary, args, {
    cwd: readOnlyCwd,
    env: runEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = {
    child,
    stdout: "",
    stderr: "",
    listeners: new Set(),
  };
  const notify = () => {
    for (const listener of [...state.listeners]) listener();
  };
  child.stdout.on("data", (chunk) => {
    state.stdout += String(chunk);
    notify();
  });
  child.stderr.on("data", (chunk) => {
    state.stderr += String(chunk);
    notify();
  });
  return state;
}

function waitForReady(state, timeoutMs = 20000) {
  return new Promise((resolveReady, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      state.listeners.delete(checkReady);
      state.child.off("exit", onExit);
      fn(value);
    };
    const checkReady = () => {
      const match = /^PREVIEW_READY (\{.*\})$/m.exec(state.stdout);
      if (!match) return;
      try {
        finish(resolveReady, {
          payload: JSON.parse(match[1]),
          line: match[0],
        });
      } catch (error) {
        finish(reject, new Error(`preview printed invalid ready line: ${match[0]} (${error.message})`));
      }
    };
    const onExit = (code, signal) => {
      finish(
        reject,
        new Error(
          `preview exited (${String(code)}/${String(signal)}) before PREVIEW_READY\nstdout:\n${state.stdout}\nstderr:\n${state.stderr}`,
        ),
      );
    };
    const timer = setTimeout(() => {
      finish(
        reject,
        new Error(
          `preview did not print PREVIEW_READY within ${timeoutMs}ms\nstdout:\n${state.stdout}\nstderr:\n${state.stderr}`,
        ),
      );
    }, timeoutMs);
    state.listeners.add(checkReady);
    state.child.once("exit", onExit);
    checkReady();
  });
}

function waitForExit(child, timeoutMs = 10000) {
  return new Promise((resolveExit, reject) => {
    if (child.exitCode !== null) {
      resolveExit({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      reject(new Error(`preview did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    });
  });
}

function assertNoLocalPaths(text, label) {
  check(!text.includes(DEV_ROOT), `${label} leaked development path`);
  check(!text.includes(DEV_ROOT_PREFIX), `${label} leaked development path prefix`);
  check(!text.includes(USR_LOCAL), `${label} leaked local host path`);
}

let previewState = null;
let passed = false;
try {
  // 1. Binary string scan.
  const binaryBytes = readFileSync(binary);
  const binarySha256 = sha256(binaryBytes);
  const binarySize = statSync(binary).size;
  const forbiddenBinaryStrings = [
    `${DEV_ROOT}sure-premium-finance`,
    `${DEV_ROOT}sure-accounting`,
    `${DEV_ROOT}sure-master`,
    DEV_ROOT,
    "sun-portal",
    ".positronic/",
    ".env.local",
    "-----BEGIN " + "PRIVATE KEY-----",
  ];
  for (const needle of forbiddenBinaryStrings) {
    check(
      !binaryBytes.includes(Buffer.from(needle, "utf8")),
      `binary contains forbidden string ${JSON.stringify(needle)}`,
    );
  }

  // 2. CLI envelope, exit code and license verification.
  const versionHuman = runCli(["--version"]);
  checkEqual(versionHuman.status, 0, "--version status");
  checkEqual(versionHuman.stdout.trim(), PACKAGE_VERSION, "--version output");

  const versionAgent = parseAgent(runCli(["--agent", "--version"]), "--agent --version");
  checkEqual(versionAgent.data?.version, PACKAGE_VERSION, "--agent --version version");
  checkEqual(versionAgent.data?.name, "sure-premium-finance", "--agent --version name");

  const licenseHuman = runCli(["--license"]);
  checkEqual(licenseHuman.status, 0, "--license status");
  check(licenseHuman.stdout.includes(LICENSE), "--license missing dual license");
  check(licenseHuman.stdout.includes(SOURCE_URL), "--license missing Corresponding Source URL");
  for (const sdk of MIT_SDKS) {
    check(licenseHuman.stdout.includes(sdk), `--license missing MIT SDK ${sdk}`);
  }
  assertNoLocalPaths(licenseHuman.stdout, "--license");

  const licenseAgent = parseAgent(runCli(["--agent", "--license"]), "--agent --license");
  const licenseAgentText = JSON.stringify(licenseAgent);
  checkEqual(licenseAgent.data?.license, LICENSE, "--agent --license license");
  check(licenseAgentText.includes(SOURCE_URL), "--agent --license missing Corresponding Source URL");
  for (const sdk of MIT_SDKS) {
    check(licenseAgentText.includes(sdk), `--agent --license missing MIT SDK ${sdk}`);
  }
  assertNoLocalPaths(licenseAgentText, "--agent --license");

  const invalidInput = runCli(["--agent", "quote", "calc", "--input", "{"]);
  checkEqual(invalidInput.status, 2, "invalid CLI input exit code");
  const invalidParsed = JSON.parse(invalidInput.stdout.trim());
  checkEqual(invalidParsed.ok, false, "invalid CLI input ok");
  checkEqual(invalidParsed.error?.code, "E_PF_CLI_ARGS", "invalid CLI input error code");

  const invalidCommand = runCli(["--agent", "not-a-command"]);
  checkEqual(invalidCommand.status, 2, "unknown CLI command exit code");
  const invalidCommandParsed = JSON.parse(invalidCommand.stdout.trim());
  checkEqual(invalidCommandParsed.error?.code, "E_PF_CLI_ARGS", "unknown CLI command error code");

  const quoteCalc = parseAgent(
    runCli(["--agent", "quote", "calc", "--input", FL_QUOTE_INPUT]),
    "quote calc",
  );
  checkEqual(quoteCalc.data?.docStampTax?.taxAmount?.num, "2450", "quote calc FL doc stamp numerator");
  checkEqual(quoteCalc.data?.docStampTax?.taxAmount?.denom, "1", "quote calc FL doc stamp denominator");
  checkEqual(quoteCalc.data?.docStampTax?.uncappedTaxAmount?.num, "2800", "quote calc FL uncapped numerator");
  checkEqual(quoteCalc.data?.docStampTax?.capApplied, true, "quote calc FL doc stamp capApplied");

  const quoteAlias = parseAgent(
    runCli(["--agent", "quote", "calculate", "--input", FL_QUOTE_INPUT]),
    "quote calculate alias",
  );
  checkEqual(quoteAlias.data?.docStampTax?.taxAmount?.num, "2450", "quote calculate FL doc stamp");
  checkEqual(quoteAlias.data?.docStampTax?.taxAmount?.denom, "1", "quote calculate FL denominator");

  const demoDb = join(privateTmp, "demo.db");
  const seed = parseAgent(
    runCli(["--agent", "demo", "seed", "--db", demoDb, "--init-demo", "--force"], env, 60000),
    "demo seed",
  );
  checkEqual(seed.data?.contracts, 28, "demo seed contracts");
  checkEqual(seed.data?.companyId, "demo-pelican-pf", "demo seed companyId");

  const reconcile = parseAgent(
    runCli(["--agent", "reconcile", "--db", demoDb, "--company", "demo-pelican-pf"], env, 60000),
    "reconcile",
  );
  const reconciledCompany = (reconcile.data?.companies ?? []).find(
    (entry) => entry.companyId === "demo-pelican-pf",
  );
  check(reconciledCompany, "reconcile missing demo-pelican-pf company");
  for (const account of CONTROL_ACCOUNTS) {
    check(
      Object.prototype.hasOwnProperty.call(reconciledCompany.accounts ?? {}, account),
      `reconcile missing control account ${account}`,
    );
  }
  checkEqual(reconciledCompany.controls?.length, 6, "reconcile control account count");

  // 3. Canonical Stage 3 routes and embedded asset manifest verification.
  previewState = spawnPreview(["preview", "--db", demoDb, "--host", "127.0.0.1", "--port", "0"]);
  const ready = await waitForReady(previewState);
  const baseUrl = String(ready.payload.url).replace(/\/$/, "");
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl), `unexpected preview URL ${ready.payload.url}`);

  async function http(path, options = {}) {
    const response = await fetch(`${baseUrl}${path}`, options);
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      headers: response.headers,
      buffer,
      text: buffer.toString("utf8"),
    };
  }

  const appCacheRoot = join(privateCache, "sure-premium-finance");
  check(existsSync(appCacheRoot), "embedded UI cache directory was not created under private XDG_CACHE_HOME");
  const uiDirs = readdirSync(appCacheRoot).filter((name) => name.startsWith("ui-"));
  checkEqual(uiDirs.length, 1, "extracted UI cache directory count");
  const extractedUi = join(appCacheRoot, uiDirs[0]);
  const manifestText = readFileSync(join(extractedUi, "asset-manifest.json"), "utf8");
  assertNoLocalPaths(manifestText, "embedded asset-manifest.json");
  check(!manifestText.includes(".."), "asset-manifest.json contains unsafe relative path");
  const manifest = JSON.parse(manifestText);
  check(manifest.assets && typeof manifest.assets === "object", "asset-manifest.json missing assets map");

  const homeRes = await http("/");
  checkEqual(homeRes.status, 200, "GET / status");
  check(/text\/html/i.test(homeRes.headers.get("content-type") ?? ""), "GET / content-type");
  const csp = homeRes.headers.get("content-security-policy") ?? "";
  check(csp.includes("default-src 'self'"), "GET / CSP default-src");
  check(csp.includes("script-src 'self'"), "GET / CSP script-src");
  check(csp.includes("style-src 'self'"), "GET / CSP style-src");
  check(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(homeRes.text), "GET / contains an inline script");

  for (const [urlPath, manifestKey] of [
    ["/app.js", "app.js"],
    ["/public.js", "public.js"],
    ["/app.css", "app.css"],
    ["/themes/positronic.css", "themes/positronic.css"],
    ["/skins/classic.css", "skins/classic.css"],
  ]) {
    const asset = await http(urlPath);
    checkEqual(asset.status, 200, `GET ${urlPath} status`);
    const expected = manifest.assets[manifestKey]?.sha256;
    check(typeof expected === "string", `asset-manifest missing ${manifestKey}`);
    checkEqual(sha256(asset.buffer), expected, `GET ${urlPath} SHA-256`);
  }

  for (const route of [
    "/public/premium-finance/pay",
    "/public/premium-finance/contact",
    "/public/premium-finance/legal/terms",
    "/public/premium-finance/legal/privacy",
  ]) {
    const res = await http(route);
    checkEqual(res.status, 200, `GET ${route} status`);
    check(/text\/html/i.test(res.headers.get("content-type") ?? ""), `GET ${route} content-type`);
    check(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(res.text), `GET ${route} contains an inline script`);
  }

  const nonce = await http("/public/premium-finance/nonce");
  checkEqual(nonce.status, 200, "GET nonce status");
  const nonceJson = JSON.parse(nonce.text);
  check(typeof nonceJson.data?.nonce === "string" && nonceJson.data.nonce.length > 10, "nonce payload invalid");

  const legalLicense = await http("/legal/license");
  checkEqual(legalLicense.status, 200, "GET /legal/license status");
  check(legalLicense.text.includes(LICENSE), "/legal/license missing dual license");
  check(legalLicense.text.includes(SOURCE_URL), "/legal/license missing Corresponding Source URL");
  assertNoLocalPaths(legalLicense.text, "/legal/license");

  const apiLicense = await http("/api/license");
  checkEqual(apiLicense.status, 200, "GET /api/license status");
  const apiLicenseJson = JSON.parse(apiLicense.text);
  checkEqual(apiLicenseJson.data?.license, LICENSE, "/api/license license");
  checkEqual(apiLicenseJson.data?.correspondingSource, SOURCE_URL, "/api/license source URL");
  checkEqual(apiLicenseJson.data?.version, PACKAGE_VERSION, "/api/license version");
  for (const sdk of MIT_SDKS) {
    check(JSON.stringify(apiLicenseJson).includes(sdk), `/api/license missing MIT SDK ${sdk}`);
  }
  assertNoLocalPaths(apiLicense.text, "/api/license");

  const exitPromise = waitForExit(previewState.child, 10000);
  previewState.child.kill("SIGTERM");
  const previewExit = await exitPromise;
  checkEqual(previewExit.code, 0, "preview SIGTERM exit code");
  checkEqual(previewExit.signal, null, "preview SIGTERM signal");
  previewState = null;

  // Refusals: unmarked non-demo DB without --init-demo and NODE_ENV=production.
  const unmarkedDb = join(privateTmp, "unmarked.db");
  const unmarked = runCli(["preview", "--db", unmarkedDb, "--host", "127.0.0.1", "--port", "0"], env, 15000);
  check(unmarked.status !== 0, "preview must refuse an unmarked DB without --init-demo");
  check(!unmarked.stdout.includes("PREVIEW_READY"), "unmarked preview must not print PREVIEW_READY");
  check(
    /demo_marker_missing|E_PF_CONFLICT/.test(`${unmarked.stderr}\n${unmarked.stdout}`),
    `unmarked preview refusal did not report demo marker failure: ${unmarked.stderr}`,
  );

  const production = runCli(
    ["preview", "--db", demoDb, "--host", "127.0.0.1", "--port", "0"],
    makeEnv({ NODE_ENV: "production" }),
    15000,
  );
  check(production.status !== 0, "preview must refuse NODE_ENV=production");
  check(!production.stdout.includes("PREVIEW_READY"), "production preview must not print PREVIEW_READY");
  check(
    /production|E_PF_CONFLICT/i.test(`${production.stderr}\n${production.stdout}`),
    `production preview refusal did not report production guard: ${production.stderr}`,
  );

  // 4. Separated startup vs command cold-start benchmark (report-only).
  function benchmark(args, samples = 10) {
    const durations = [];
    for (let index = 0; index < samples; index += 1) {
      const started = performance.now();
      const res = runCli(args, env, 30000);
      const elapsed = performance.now() - started;
      checkEqual(res.status, 0, `benchmark ${args.join(" ")} status`);
      durations.push(elapsed);
    }
    durations.sort((a, b) => a - b);
    const medianMs = durations[Math.floor(durations.length / 2)];
    const maxMs = durations[durations.length - 1];
    return { samples, medianMs, maxMs };
  }
  const startupBench = benchmark(["--version", "--agent"]);
  const commandBench = benchmark(["quote", "calc", "--agent", "--input", FL_QUOTE_INPUT]);
  const cpu = cpus()[0]?.model ?? "unknown";
  const sizeMB = (binarySize / 1024 / 1024).toFixed(2);
  console.log(
    `SEA_BENCHMARK_STARTUP node=${process.version} cpu="${cpu}" sizeMB=${sizeMB} artifactSha256=${binarySha256} samples=${startupBench.samples} medianMs=${startupBench.medianMs.toFixed(3)} maxMs=${startupBench.maxMs.toFixed(3)}`,
  );
  console.log(
    `SEA_BENCHMARK_COMMAND node=${process.version} cpu="${cpu}" sizeMB=${sizeMB} artifactSha256=${binarySha256} samples=${commandBench.samples} medianMs=${commandBench.medianMs.toFixed(3)} maxMs=${commandBench.maxMs.toFixed(3)}`,
  );

  const cwdEntries = readdirSync(readOnlyCwd);
  checkEqual(cwdEntries.length, 0, "read-only cwd received unexpected files");

  console.log(
    `smoke:sea OK — standalone SEA ${PACKAGE_VERSION}, ${sizeMB} MB, ${binarySha256}, ${MIT_SDKS.length} MIT SDKs, routes/manifest/refusals/benchmark passed`,
  );
  passed = true;
} finally {
  if (previewState) {
    try {
      previewState.child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  try {
    chmodSync(readOnlyCwd, 0o755);
  } catch {
    // best effort cleanup
  }
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    // best effort cleanup
  }
  const resolvedBinary = resolve(binary);
  const tmpRoot = resolve(tmpdir());
  if (resolvedBinary.startsWith(`${tmpRoot}${sep}`) || resolvedBinary.startsWith(`${sep}tmp${sep}`)) {
    try {
      rmSync(resolvedBinary, { force: true });
    } catch {
      // best effort cleanup
    }
  }
}

if (!passed) process.exit(1);
