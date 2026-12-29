// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — resolve secrets from *_FILE or systemd CREDENTIALS_DIRECTORY
// before falling back to raw environment variables.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { PfError } from "@shing.wong/sure-premium-finance-model";

function readRestrictedSecretFile(
  filePath: string,
  label: string,
  allowGroupRead: boolean,
): string {
  const resolved = resolve(filePath);
  let stats;
  try {
    stats = statSync(resolved);
  } catch (error) {
    throw new PfError(
      "E_PF_CLI_ARGS",
      `${label} secret file could not be read`,
      { field: label, reason: "secret_file_unreadable" },
      { cause: error },
    );
  }
  if (!stats.isFile()) {
    throw new PfError("E_PF_CLI_ARGS", `${label} secret path must be a regular file`, {
      field: label,
      reason: "secret_path_not_file",
    });
  }
  if (process.platform !== "win32") {
    const mask = allowGroupRead ? 0o007 : 0o077;
    if ((stats.mode & mask) !== 0) {
      throw new PfError(
        "E_PF_CLI_ARGS",
        `${label} secret file permissions are too open (require ${allowGroupRead ? "no world access" : "0600 or 0400"})`,
        { field: label, reason: "secret_file_permissions_too_open" },
      );
    }
  }
  return readFileSync(resolved, "utf8").trim();
}

export function readPfSecretEnv(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const fileVar = `${name}_FILE`;
  const explicit = env[fileVar];
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return readRestrictedSecretFile(explicit.trim(), fileVar, false);
  }
  const credDir = env.CREDENTIALS_DIRECTORY;
  if (
    typeof credDir === "string" &&
    credDir.trim().length > 0 &&
    /^[A-Za-z0-9_.-]+$/.test(name)
  ) {
    const candidate = join(credDir.trim(), name);
    if (existsSync(candidate)) {
      return readRestrictedSecretFile(candidate, `CREDENTIALS_DIRECTORY/${name}`, true);
    }
  }
  const raw = env[name];
  return typeof raw === "string" ? raw : undefined;
}
