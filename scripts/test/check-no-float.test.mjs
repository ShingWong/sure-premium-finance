// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — AST no-float lint unit tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { runNoFloatCheck, scanSource } from "../check-no-float.mjs";

function violationsFor(code, fileName = "packages/rules/src/example.ts") {
  return scanSource(fileName, code);
}

test("check-no-float detects forbidden floating-point syntax and APIs", () => {
  const forbidden = [
    "const x = 0.35;",
    "const x = 1e5;",
    "const x = parseFloat('1.2');",
    "const x = Math.round(1);",
    "const x = Number(y);",
    "const x = globalThis.Number(y);",
    "const x = globalThis.parseFloat(y);",
    "const x = Number.parseFloat(y);",
    "const x = isNaN(y);",
    "const x = isFinite(y);",
    "const x = globalThis.isNaN(y);",
    "const x = globalThis.isFinite(y);",
    "const x = +y;",
    "const x = `${0.1}`;",
    "const x = y.toFixed(2);",
    "const x = y.toPrecision(3);",
    "const x = y.toExponential(1);",
    "const x = new Float64Array(2);",
    "const x = new DataView(buffer);",
  ];
  for (const source of forbidden) {
    const found = violationsFor(source);
    assert.ok(found.length > 0, `expected violation for: ${source}`);
  }
});

test("check-no-float proves zero false positives on comments, strings and regex literals", () => {
  const safeSource = `
    // 0.35 Math.round Number(x) parseFloat(x) +y isNaN(y)
    /* 1e5 Number.parseFloat(x) .toFixed(2) */
    const text = "0.35 Math Number parseFloat";
    const regex = /\\d+\\.\\d+/;
    const template = \`literal 0.1 and Number without expression\`;
    const integer = 42;
    const sentinel = 9007199254740991;
  `;
  const found = violationsFor(safeSource);
  assert.deepEqual(found, []);
});

test("check-no-float enforces db-codec safe-integer allowlist and arithmetic ban", () => {
  const validDbCodec = `
    export function isSafeJsInteger(value: unknown): value is number {
      return typeof value === "number" && Number.isSafeInteger(value);
    }
    export function toDbRational(r: { num: bigint; denom: bigint }) {
      const minimum = BigInt(Number.MIN_SAFE_INTEGER);
      const maximum = BigInt(Number.MAX_SAFE_INTEGER);
      if (r.denom < 1n || r.num < minimum || r.num > maximum) throw new Error("overflow");
      return { num: Number(r.num), denom: Number(r.denom) };
    }
  `;
  assert.deepEqual(
    violationsFor(validDbCodec, "packages/rules/src/db-codec.ts"),
    [],
  );

  const arithmetic = `
    export function toDbRational(r: { num: bigint; denom: bigint }) {
      const x = r.num + r.denom;
      return { num: Number(r.num), denom: Number(x) };
    }
  `;
  assert.ok(violationsFor(arithmetic, "packages/rules/src/db-codec.ts").length > 0);

  const outsideConversion = `
    export function other() {
      return Number(1);
    }
  `;
  assert.ok(
    violationsFor(outsideConversion, "packages/rules/src/db-codec.ts").length > 0,
  );

  const floatLiteral = `
    export function toDbRational() {
      return 1.5;
    }
  `;
  assert.ok(violationsFor(floatLiteral, "packages/rules/src/db-codec.ts").length > 0);
});

test("check-no-float actual packages/rules/src scan is clean", () => {
  const result = runNoFloatCheck();
  assert.equal(result.ok, true, JSON.stringify(result.violations, null, 2));
  assert.ok(result.filesScanned >= 10);
  assert.equal(result.violations.length, 0);
});
