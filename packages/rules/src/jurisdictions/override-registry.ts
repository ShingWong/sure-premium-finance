// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — internal registry preserving company override provenance on rule sets.

import type { CompanyRuleOverrides, JurisdictionRuleSet } from "../types.js";

const registry = new WeakMap<JurisdictionRuleSet, CompanyRuleOverrides>();

export function registerCompanyOverrides(
  ruleSet: JurisdictionRuleSet,
  overrides: CompanyRuleOverrides,
): void {
  registry.set(ruleSet, overrides);
}

export function getRegisteredCompanyOverrides(
  ruleSet: JurisdictionRuleSet,
): CompanyRuleOverrides | undefined {
  return registry.get(ruleSet);
}
