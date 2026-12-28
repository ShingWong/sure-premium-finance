<!-- SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial -->
# Error Catalog — `sure-premium-finance`

All premium finance errors use `PfError` with a stable `E_PF_*` code, HTTP status and CLI exit code.

| Code | HTTP | CLI Exit | Meaning |
|---|---:|---:|---|
| `E_PF_CLI_ARGS` | 400 | 2 | Invalid arguments, request fields or malformed payload. |
| `E_PF_AUTH_UNAUTHENTICATED` | 401 | 3 | Missing, invalid or expired authentication credential. |
| `E_PF_MFA_REQUIRED` | 401 | 3 | Fresh multi-factor authentication is required. |
| `E_PF_AUTH_DENIED` | 403 | 3 | Authenticated identity lacks required role or permission. |
| `E_PF_SCOPE_DENIED` | 403 | 3 | Assignment-level agency scope does not authorize the resource. |
| `E_PF_NOT_FOUND` | 404 | 1 | Requested premium-finance resource does not exist in company scope. |
| `E_PF_CONFLICT` | 409 | 4 | Optimistic version, idempotency-key or uniqueness conflict. |
| `E_PF_INVALID_STATE` | 409 | 4 | Invalid lifecycle transition for the current record state. |
| `E_PF_UNSUPPORTED_JURISDICTION` | 422 | 1 | Jurisdiction is not one of the supported codes. |
| `E_PF_STATUTORY_CAP_EXCEEDED` | 422 | 1 | Charge exceeds an approved statutory or configuration cap. |
| `E_PF_UNAPPROVED_GENERIC_CONFIG` | 422 | 1 | `US-GENERIC` config was not explicitly acknowledged as approved. |
| `E_PF_PAN_DETECTED` | 422 | 1 | Payment-card PAN-like data was detected in a prohibited field. |
| `E_PF_ACH_AUTH_REQUIRED` | 422 | 1 | Valid unrevoked ACH authorization is required. |
| `E_PF_RATE_LIMITED` | 429 | 1 | Public or login rate limit exceeded; retry after the window. |
| `E_PF_INTERNAL` | 500 | 1 | Unexpected internal error; sensitive details are withheld. |
