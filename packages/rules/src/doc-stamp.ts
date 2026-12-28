// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Florida documentary stamp tax exact sub-cent ceiling.

import { ceilRational, centsToRational, cmp, div, rational, type Rational } from "./rational.js";
import { assertBoundedRational } from "./validation.js";
import type { DocStampTaxInput, DocStampTaxResult } from "./types.js";

const FL_DOC_STAMP_CITATION = "Fla. Stat. § 201.08(1)(a)";

function zeroResult(statuteCitation: string | null): DocStampTaxResult {
  return {
    taxAmount: rational(0n),
    uncappedTaxAmount: rational(0n),
    capApplied: false,
    hundredDollarUnits: 0n,
    statuteCitation,
  };
}

export function calculateDocStampTax(input: DocStampTaxInput): DocStampTaxResult {
  assertBoundedRational(input.taxableObligation, "taxableObligation");
  const isFlorida = input.jurisdictionCode === "US-FL";
  const citation = isFlorida ? FL_DOC_STAMP_CITATION : null;
  if (
    !isFlorida ||
    input.instrumentClassification !== "taxable_written_obligation" ||
    cmp(input.taxableObligation, rational(0n)) <= 0
  ) {
    return zeroResult(citation);
  }
  const hundredDollarUnits = ceilRational(div(input.taxableObligation, rational(100n)));
  const uncappedTaxCents = hundredDollarUnits * 35n;
  const capApplied = uncappedTaxCents > 245000n;
  const taxCents = capApplied ? 245000n : uncappedTaxCents;
  const uncappedTaxAmount: Rational = centsToRational(uncappedTaxCents);
  return {
    taxAmount: centsToRational(taxCents),
    uncappedTaxAmount,
    capApplied,
    hundredDollarUnits,
    statuteCitation: citation,
  };
}
