// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — reusable cross-engine test fixtures.

import { randomBytes } from "node:crypto";
import { rational } from "@shing.wong/sure-premium-finance-rules";
import {
  convertQuoteToContract,
  createAgency,
  createBorrower,
  createCarrier,
  createQuote,
  createContract,
  fundContract,
  submitContractForFunding,
} from "../dist/index.js";
import { makeCtx } from "./engine-fixture.mjs";

export const r = rational;

export function uniqueSuffix(prefix = "T") {
  return `${prefix}${randomBytes(3).toString("hex")}`;
}

export async function seedOrganization(driver, options = {}) {
  const suffix = options.suffix ?? uniqueSuffix();
  const companyId = options.companyId ?? "co_1";
  return driver.withTransaction(async (tx) => {
    const ctx = makeCtx(tx, {
      companyId,
      actorId: options.actorId ?? "setup_actor",
      actorRoles: ["pf_admin"],
      now: options.now,
      ...(options.vault !== undefined ? { vault: options.vault } : {}),
    });
    const agency = await createAgency(ctx, {
      agencyCode: `AG-${suffix}`,
      name: options.agencyName ?? `Agency ${suffix}`,
      stateCode: "LA",
      licenseNumber: `LIC-${suffix}`,
      email: options.agencyEmail ?? `agency-${suffix}@example.test`,
      phone: options.agencyPhone ?? "555-0100",
      address: options.agencyAddress ?? { line1: "100 Main St", city: "Baton Rouge", state: "LA", zip: "70801" },
    });
    const carrier = await createCarrier(ctx, {
      carrierCode: `CAR-${suffix}`,
      name: options.carrierName ?? `Carrier ${suffix}`,
      carrierType: "carrier",
      stateCode: "LA",
    });
    const borrower = await createBorrower(ctx, {
      agencyId: agency.id,
      borrowerCode: `BR-${suffix}`,
      legalName: options.borrowerName ?? `Borrower ${suffix}`,
      borrowerType: options.borrowerType ?? "commercial",
      stateCode: "LA",
      tin: options.tin ?? `TIN-${suffix}`,
      email: options.email ?? `borrower-${suffix}@example.test`,
      phone: options.phone ?? "555-0199",
      address: options.address ?? { line1: "200 Oak Ave", city: "Baton Rouge", state: "LA", zip: "70802" },
    });
    return { suffix, companyId, agency, carrier, borrower };
  });
}

export async function seedContract(driver, options = {}) {
  const suffix = options.suffix ?? uniqueSuffix();
  const companyId = options.companyId ?? "co_1";
  const org =
    options.org ??
    (await seedOrganization(driver, {
      ...options,
      companyId,
      suffix,
    }));
  const quoteInput = {
    jurisdictionCode: options.jurisdictionCode ?? "US-LA",
    effectiveYear: options.effectiveYear ?? 2026,
    effectiveDate: options.effectiveDate ?? "2026-01-01",
    borrowerType: options.borrowerType ?? "commercial",
    grossPremium: options.grossPremium ?? r(1000n),
    downPayment: options.downPayment ?? r(0n),
    installmentCount: options.installmentCount ?? 6,
    requestedAnnualRate: options.requestedAnnualRate ?? r(12n, 100n),
    originationFee: options.originationFee ?? r(0n),
    executionMode: "production",
    ...(options.quoteInput ?? {}),
  };
  const policies =
    options.policies ??
    [
      {
        carrierId: org.carrier.id,
        policyNumber: `POL-${suffix}`,
        lineOfBusiness: "commercial_auto",
        effectiveDate: "2026-01-01",
        expirationDate: "2026-12-31",
        grossPremium: quoteInput.grossPremium,
        downPayment: quoteInput.downPayment,
      },
    ];
  const idempotencyKey = options.idempotencyKey ?? `convert-${suffix}-${randomBytes(3).toString("hex")}`;
  const contractNumber = options.contractNumber ?? `C-${suffix}-${randomBytes(2).toString("hex")}`;
  const result = await driver.withTransaction(async (tx) => {
    const creator = makeCtx(tx, {
      companyId,
      actorId: options.creatorId ?? "creator_actor",
      actorRoles: options.creatorRoles ?? ["pf_admin"],
      now: options.now,
      mfaVerifiedAt: options.creatorMfa ?? "2026-01-01T00:00:00.000Z",
      ...(options.vault !== undefined ? { vault: options.vault } : {}),
    });
    const quote = await createQuote(creator, {
      ...quoteInput,
      agencyId: org.agency.id,
      borrowerId: org.borrower.id,
      quoteNumber: `Q-${suffix}-${randomBytes(2).toString("hex")}`,
    });
    const contract = await convertQuoteToContract(creator, {
      quoteId: quote.id,
      contractNumber,
      idempotencyKey,
      policies,
    });
    return { quote, contract };
  });
  return { ...org, ...result, quoteInput, policies };
}

export async function seedPendingContract(driver, options = {}) {
  const seeded = await seedContract(driver, options);
  const pending = await driver.withTransaction(async (tx) => {
    const submitter = makeCtx(tx, {
      companyId: seeded.companyId,
      actorId: options.submitterId ?? "submitter_actor",
      actorRoles: options.submitterRoles ?? ["pf_admin"],
      now: options.now,
      mfaVerifiedAt: options.creatorMfa ?? "2026-01-01T00:00:00.000Z",
      ...(options.vault !== undefined ? { vault: options.vault } : {}),
    });
    return submitContractForFunding(submitter, seeded.contract.id, seeded.contract.version);
  });
  return { ...seeded, contract: pending };
}

export async function seedFundedContract(driver, options = {}) {
  const seeded = await seedPendingContract(driver, options);
  const funded = await driver.withTransaction(async (tx) => {
    const funder = makeCtx(tx, {
      companyId: seeded.companyId,
      actorId: options.funderId ?? "funder_actor",
      actorRoles: options.funderRoles ?? ["pf_servicer"],
      now: options.fundNow,
      mfaVerifiedAt: options.funderMfa ?? "2026-01-01T00:00:00.000Z",
      idempotencyKey: options.fundKey ?? `fund-${seeded.suffix}-${randomBytes(3).toString("hex")}`,
      ...(options.vault !== undefined ? { vault: options.vault } : {}),
    });
    return fundContract(funder, {
      contractId: seeded.contract.id,
      expectedVersion: seeded.contract.version,
      fundedAt: options.fundedAt ?? "2026-01-15T00:00:00.000Z",
      disbursementMethod: "ach",
      scheduledDisbursementDate: options.scheduledDisbursementDate ?? "2026-01-16",
    });
  });
  return {
    ...seeded,
    contract: funded.contract,
    disbursements: funded.disbursements,
    fundResult: funded,
  };
}

export async function seedDirectContract(driver, options = {}) {
  const suffix = options.suffix ?? uniqueSuffix();
  const org = options.org ?? (await seedOrganization(driver, { ...options, suffix }));
  const quoteInput = {
    jurisdictionCode: options.jurisdictionCode ?? "US-LA",
    effectiveYear: 2026,
    effectiveDate: options.effectiveDate ?? "2026-01-01",
    borrowerType: options.borrowerType ?? "commercial",
    grossPremium: options.grossPremium ?? r(1000n),
    downPayment: options.downPayment ?? r(0n),
    installmentCount: options.installmentCount ?? 6,
    requestedAnnualRate: options.requestedAnnualRate ?? r(12n, 100n),
    originationFee: r(0n),
    executionMode: "production",
    ...(options.quoteInput ?? {}),
  };
  const contract = await driver.withTransaction(async (tx) => {
    const creator = makeCtx(tx, {
      companyId: options.companyId ?? "co_1",
      actorId: "creator_actor",
      actorRoles: ["pf_admin"],
      now: options.now,
      ...(options.vault !== undefined ? { vault: options.vault } : {}),
    });
    return createContract(creator, {
      ...quoteInput,
      agencyId: org.agency.id,
      borrowerId: org.borrower.id,
      contractNumber: `DC-${suffix}-${randomBytes(2).toString("hex")}`,
      idempotencyKey: options.idempotencyKey ?? `direct-${suffix}-${randomBytes(3).toString("hex")}`,
      policies: [
        {
          carrierId: org.carrier.id,
          policyNumber: `POL-${suffix}`,
          lineOfBusiness: "commercial_auto",
          effectiveDate: "2026-01-01",
          expirationDate: "2026-12-31",
          grossPremium: quoteInput.grossPremium,
          downPayment: quoteInput.downPayment,
        },
      ],
    });
  });
  return { ...org, contract, quoteInput };
}
