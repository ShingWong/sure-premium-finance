// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — mandatory transaction-bound execution context for servicing.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import type { PfStoreTransaction } from "./driver.js";
import { requireTransactionScoped } from "./driver.js";
import type { PfPiiVault } from "./pii-vault.js";

export interface PfExecutionContext {
  readonly tx: PfStoreTransaction;
  readonly engine: "sqlite" | "turso" | "postgres";
  readonly companyId: string;
  readonly actorId: string | null;
  readonly actorRoles?: readonly string[];
  readonly agencyScopes?: readonly string[];
  readonly mfaVerifiedAt?: string | null;
  readonly idempotencyKey?: string;
  readonly operationId: string;
  readonly now: Date;
  readonly vault?: PfPiiVault;
}

export function assertPfExecutionContext(ctx: PfExecutionContext): void {
  if (!ctx || typeof ctx !== "object") {
    throw new PfError("E_PF_CLI_ARGS", "Execution context is required", {
      field: "ctx",
      reason: "missing_context",
    });
  }
  if (!ctx.tx) {
    throw new PfError("E_PF_CLI_ARGS", "Execution context requires a transaction handle", {
      field: "ctx.tx",
      reason: "transaction_scope_required",
    });
  }
  requireTransactionScoped(ctx.tx);
  if (typeof ctx.companyId !== "string" || ctx.companyId.length === 0) {
    throw new PfError("E_PF_CLI_ARGS", "Execution context requires companyId", {
      field: "ctx.companyId",
      reason: "missing_company_id",
    });
  }
  if (ctx.tx.engineName !== ctx.engine) {
    throw new PfError("E_PF_CLI_ARGS", "Execution context engine does not match transaction", {
      field: "ctx.engine",
      reason: "engine_mismatch",
    });
  }
}

export function createPfExecutionContext(
  tx: PfStoreTransaction,
  input: Omit<PfExecutionContext, "tx" | "engine"> & { readonly engine?: PfExecutionContext["engine"] },
): PfExecutionContext {
  const ctx: PfExecutionContext = {
    tx,
    engine: input.engine ?? (tx.engineName as PfExecutionContext["engine"]),
    companyId: input.companyId,
    actorId: input.actorId,
    ...(input.actorRoles !== undefined ? { actorRoles: input.actorRoles } : {}),
    ...(input.agencyScopes !== undefined ? { agencyScopes: input.agencyScopes } : {}),
    ...(input.mfaVerifiedAt !== undefined ? { mfaVerifiedAt: input.mfaVerifiedAt } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    operationId: input.operationId,
    now: input.now,
    ...(input.vault !== undefined ? { vault: input.vault } : {}),
  };
  assertPfExecutionContext(ctx);
  return ctx;
}
