// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — mandatory transaction-bound execution context for servicing.

import { PfError } from "@shing.wong/sure-premium-finance-model";
import type { PfStoreTransaction } from "./driver.js";
import { requireTransactionScoped, wrapHostTransaction } from "./driver.js";
import type { PfPiiVault } from "./pii-vault.js";

export interface PfAccountingPorts {
  readonly ledgerPost?: {
    postJournalInTransaction(ctx: any, input: Record<string, unknown>): Promise<any>;
  };
  readonly enqueueOutboxJournal?:
    | ((ctx: any, input: Record<string, unknown>) => Promise<any>)
    | {
        enqueue(ctx: any, input: Record<string, unknown>): Promise<any>;
        (ctx: any, input: Record<string, unknown>): Promise<any>;
      };
  readonly auditAppend?: any;
  readonly vaultSeal?: any;
}

export interface PfExecutionContext {
  readonly tx: PfStoreTransaction;
  readonly engine: "sqlite" | "turso" | "postgres";
  readonly companyId: string;
  readonly bookId: string;
  readonly actorId: string | null;
  readonly actorRoles?: readonly string[];
  readonly agencyScopes?: readonly string[];
  readonly mfaVerifiedAt?: string | null;
  readonly idempotencyKey?: string;
  readonly operationId: string;
  readonly now: Date;
  readonly vault?: PfPiiVault;
  readonly accountingPorts?: PfAccountingPorts;
  readonly auditAppend?: any;
  readonly vaultSeal?: any;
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
  if (typeof ctx.bookId !== "string" || ctx.bookId.length === 0) {
    throw new PfError("E_PF_CLI_ARGS", "Execution context requires bookId", {
      field: "ctx.bookId",
      reason: "missing_book_id",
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
  tx: PfStoreTransaction | Record<string, unknown>,
  input: Omit<PfExecutionContext, "tx" | "engine" | "bookId"> & {
    readonly engine?: PfExecutionContext["engine"];
    readonly bookId?: string;
  },
): PfExecutionContext {
  const storeTx =
    tx && typeof tx === "object" && "engineName" in tx && typeof (tx as any).query === "function"
      ? (() => {
          const candidate = tx as PfStoreTransaction;
          // PF-native transactions are already transaction-scoped; host
          // transactions are wrapped without copying the underlying handle.
          return isNativePfTx(candidate) ? candidate : wrapHostTransaction(tx as Record<string, unknown>);
        })()
      : wrapHostTransaction(tx as Record<string, unknown>);
  const effectiveBookId =
    typeof input.bookId === "string" && input.bookId.trim().length > 0 ? input.bookId : "default";
  const ctx: PfExecutionContext = {
    tx: storeTx,
    engine: input.engine ?? (storeTx.engineName as PfExecutionContext["engine"]),
    companyId: input.companyId,
    bookId: effectiveBookId,
    actorId: input.actorId,
    ...(input.actorRoles !== undefined ? { actorRoles: input.actorRoles } : {}),
    ...(input.agencyScopes !== undefined ? { agencyScopes: input.agencyScopes } : {}),
    ...(input.mfaVerifiedAt !== undefined ? { mfaVerifiedAt: input.mfaVerifiedAt } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    operationId: input.operationId,
    now: input.now,
    ...(input.vault !== undefined ? { vault: input.vault } : {}),
    ...(input.accountingPorts !== undefined ? { accountingPorts: input.accountingPorts } : {}),
    ...(input.auditAppend !== undefined ? { auditAppend: input.auditAppend } : {}),
    ...(input.vaultSeal !== undefined ? { vaultSeal: input.vaultSeal } : {}),
  };
  assertPfExecutionContext(ctx);
  return ctx;
}

function isNativePfTx(tx: PfStoreTransaction): boolean {
  // PF-native transactions are marked with our transaction-scope WeakSet and
  // expose no sure-store bindingName.
  return (
    typeof (tx as any).bindingName !== "string" &&
    typeof (tx as any).query === "function" &&
    typeof (tx as any).execute === "function" &&
    tx.engineName !== undefined &&
    // requireTransactionScoped is the canonical test
    (() => {
      try {
        requireTransactionScoped(tx);
        return true;
      } catch {
        return false;
      }
    })()
  );
}
