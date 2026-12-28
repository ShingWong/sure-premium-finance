// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — stable premium-finance error catalog tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PF_ERROR_CATALOG,
  PF_ERROR_CODES,
  PfError,
  asPfError,
  isPfError,
} from "../dist/index.js";

const EXPECTED = {
  E_PF_CLI_ARGS: 400,
  E_PF_AUTH_UNAUTHENTICATED: 401,
  E_PF_MFA_REQUIRED: 401,
  E_PF_AUTH_DENIED: 403,
  E_PF_SCOPE_DENIED: 403,
  E_PF_NOT_FOUND: 404,
  E_PF_CONFLICT: 409,
  E_PF_INVALID_STATE: 409,
  E_PF_UNSUPPORTED_JURISDICTION: 422,
  E_PF_STATUTORY_CAP_EXCEEDED: 422,
  E_PF_UNAPPROVED_GENERIC_CONFIG: 422,
  E_PF_PAN_DETECTED: 422,
  E_PF_ACH_AUTH_REQUIRED: 422,
  E_PF_RATE_LIMITED: 429,
  E_PF_INTERNAL: 500,
};

test("E_PF_* catalog is stable with HTTP statuses and CLI exit codes", () => {
  assert.deepEqual([...PF_ERROR_CODES].sort(), Object.keys(EXPECTED).sort());
  for (const [code, status] of Object.entries(EXPECTED)) {
    const meta = PF_ERROR_CATALOG[code];
    assert.ok(meta, `missing meta for ${code}`);
    assert.equal(meta.httpStatus, status);
    assert.equal(Number.isInteger(meta.exitCode), true);
    assert.ok(meta.exitCode >= 0);
    assert.ok(meta.description.length > 10);
    const error = new PfError(code, `message for ${code}`, { field: "x" });
    assert.equal(error.name, "PfError");
    assert.equal(error.code, code);
    assert.equal(error.httpStatus, status);
    assert.equal(error.status, status);
    assert.equal(error.exitCode, meta.exitCode);
    assert.equal(isPfError(error), true);
    assert.equal(asPfError(error), error);
  }
  const fallback = asPfError(new Error("boom"));
  assert.equal(fallback.code, "E_PF_INTERNAL");
  assert.equal(fallback.httpStatus, 500);
});
