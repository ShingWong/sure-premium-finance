// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — stable premium finance error catalog.

export type PfErrorCode =
  | "E_PF_CLI_ARGS"
  | "E_PF_AUTH_UNAUTHENTICATED"
  | "E_PF_MFA_REQUIRED"
  | "E_PF_AUTH_DENIED"
  | "E_PF_SCOPE_DENIED"
  | "E_PF_NOT_FOUND"
  | "E_PF_CONFLICT"
  | "E_PF_INVALID_STATE"
  | "E_PF_UNSUPPORTED_JURISDICTION"
  | "E_PF_STATUTORY_CAP_EXCEEDED"
  | "E_PF_UNAPPROVED_GENERIC_CONFIG"
  | "E_PF_PAN_DETECTED"
  | "E_PF_ACH_AUTH_REQUIRED"
  | "E_PF_RATE_LIMITED"
  | "E_PF_INTERNAL";

export interface PfErrorMeta {
  readonly httpStatus: number;
  readonly exitCode: number;
  readonly description: string;
}

export const PF_ERROR_CATALOG: Readonly<Record<PfErrorCode, PfErrorMeta>> = Object.freeze({
  E_PF_CLI_ARGS: {
    httpStatus: 400,
    exitCode: 2,
    description: "Invalid premium-finance arguments, request fields or malformed payload.",
  },
  E_PF_AUTH_UNAUTHENTICATED: {
    httpStatus: 401,
    exitCode: 3,
    description: "Missing, invalid or expired authentication credential.",
  },
  E_PF_MFA_REQUIRED: {
    httpStatus: 401,
    exitCode: 3,
    description: "Fresh multi-factor authentication is required for the premium-finance action.",
  },
  E_PF_AUTH_DENIED: {
    httpStatus: 403,
    exitCode: 3,
    description: "Authenticated identity lacks the required premium-finance role or permission.",
  },
  E_PF_SCOPE_DENIED: {
    httpStatus: 403,
    exitCode: 3,
    description: "Assignment-level agency scope does not authorize the requested resource.",
  },
  E_PF_NOT_FOUND: {
    httpStatus: 404,
    exitCode: 1,
    description: "Requested premium-finance resource does not exist in the active company scope.",
  },
  E_PF_CONFLICT: {
    httpStatus: 409,
    exitCode: 4,
    description: "Optimistic version, idempotency-key or uniqueness conflict.",
  },
  E_PF_INVALID_STATE: {
    httpStatus: 409,
    exitCode: 4,
    description: "Requested transition is invalid for the current premium-finance lifecycle state.",
  },
  E_PF_UNSUPPORTED_JURISDICTION: {
    httpStatus: 422,
    exitCode: 1,
    description: "Jurisdiction code is not one of the supported premium-finance jurisdictions.",
  },
  E_PF_STATUTORY_CAP_EXCEEDED: {
    httpStatus: 422,
    exitCode: 1,
    description: "Calculated premium-finance charge exceeds an approved statutory or configuration cap.",
  },
  E_PF_UNAPPROVED_GENERIC_CONFIG: {
    httpStatus: 422,
    exitCode: 1,
    description: "US-GENERIC jurisdiction config requires explicit approved_config_acknowledged acknowledgement.",
  },
  E_PF_PAN_DETECTED: {
    httpStatus: 422,
    exitCode: 1,
    description: "Payment-card PAN-like data was detected in a field that must not contain card numbers.",
  },
  E_PF_ACH_AUTH_REQUIRED: {
    httpStatus: 422,
    exitCode: 1,
    description: "A valid unrevoked ACH authorization is required for the requested payment operation.",
  },
  E_PF_RATE_LIMITED: {
    httpStatus: 429,
    exitCode: 1,
    description: "Premium-finance public or login rate limit exceeded; retry after the window.",
  },
  E_PF_INTERNAL: {
    httpStatus: 500,
    exitCode: 1,
    description: "Unexpected internal premium-finance failure; details are withheld.",
  },
});

export const PF_ERROR_CODES: readonly PfErrorCode[] = Object.freeze(
  Object.keys(PF_ERROR_CATALOG) as PfErrorCode[],
);

export interface PfErrorOptions {
  readonly cause?: unknown;
}

export class PfError extends Error {
  readonly code: PfErrorCode;
  readonly httpStatus: number;
  readonly status: number;
  readonly exitCode: number;
  readonly details?: unknown;

  constructor(code: PfErrorCode, message: string, details?: unknown, options?: PfErrorOptions) {
    super(message, options as ErrorOptions | undefined);
    this.name = "PfError";
    this.code = code;
    const meta = PF_ERROR_CATALOG[code] ?? PF_ERROR_CATALOG.E_PF_INTERNAL;
    this.httpStatus = meta.httpStatus;
    this.status = meta.httpStatus;
    this.exitCode = meta.exitCode;
    if (details !== undefined) this.details = details;
  }
}

export function isPfError(value: unknown): value is PfError {
  if (!value || typeof value !== "object") return false;
  const record = value as { name?: unknown; code?: unknown; httpStatus?: unknown; exitCode?: unknown };
  return (
    record.name === "PfError" &&
    typeof record.code === "string" &&
    record.code in PF_ERROR_CATALOG &&
    typeof record.httpStatus === "number" &&
    typeof record.exitCode === "number"
  );
}

export function asPfError(error: unknown, fallbackCode: PfErrorCode = "E_PF_INTERNAL"): PfError {
  if (error instanceof PfError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    if (code in PF_ERROR_CATALOG) {
      return new PfError(code as PfErrorCode, message, undefined, { cause: error });
    }
    if (code === "CONFLICT") {
      return new PfError("E_PF_CONFLICT", message, undefined, { cause: error });
    }
  }
  return new PfError(fallbackCode, message, undefined, { cause: error });
}
