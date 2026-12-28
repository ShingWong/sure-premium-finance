// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — the ONLY module permitted to cross the BigInt / JS safe integer boundary.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import { normalizeRational, rational, type Rational } from "./rational.js";

export interface DbRational {
  readonly num: number;
  readonly denom: number;
}

export function isSafeJsInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function toDbRational(r: Rational): DbRational {
  const normalized = normalizeRational(r);
  const minimum = BigInt(Number.MIN_SAFE_INTEGER);
  const maximum = BigInt(Number.MAX_SAFE_INTEGER);
  if (normalized.denom < 1n || normalized.num < minimum || normalized.num > maximum || normalized.denom > maximum) {
    throw new PfError("E_PF_INTERNAL", "Rational value exceeds safe integer storage bounds", {
      reason: "db_rational_overflow",
    });
  }
  return {
    num: Number(normalized.num),
    denom: Number(normalized.denom),
  };
}

export function fromDbRational(num: number, denom: number): Rational {
  if (!isSafeJsInteger(num) || !isSafeJsInteger(denom) || denom < 1) {
    throw new PfError("E_PF_CLI_ARGS", "Invalid database rational pair", {
      field: "dbRational",
      reason: "invalid_db_rational",
    });
  }
  return rational(BigInt(num), BigInt(denom));
}
