// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — v2:<keyId> AES-256-GCM PII sealing vault with rotation support.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { PfError } from "@shing.wong/sure-premium-finance-model";
import { readPfSecretEnv } from "./secret-env.js";

export type PfPiiKeyMaterial = string | Uint8Array;

export interface PfPiiVaultKeyInput {
  readonly keyId: string;
  readonly key: PfPiiKeyMaterial;
}

export interface PfPiiVaultOptions {
  readonly keys?: Record<string, PfPiiKeyMaterial> | readonly PfPiiVaultKeyInput[];
  readonly primaryKeyId?: string;
}

function normalizeKey(material: PfPiiKeyMaterial): Buffer {
  if (typeof material === "string") {
    if (/^[0-9a-fA-F]{64}$/.test(material)) return Buffer.from(material, "hex");
    if (/^[A-Za-z0-9+/=_-]{43,44}$/.test(material)) {
      try {
        const decoded = Buffer.from(material.replaceAll("-", "+").replaceAll("_", "/"), "base64");
        if (decoded.length === 32) return decoded;
      } catch {
        // fall through to hash derivation
      }
    }
    return createHash("sha256").update(material, "utf8").digest();
  }
  const bytes = Buffer.from(material);
  return bytes.length === 32 ? bytes : createHash("sha256").update(bytes).digest();
}

function aadFor(companyId: string, table: string, column: string): Buffer {
  return Buffer.from(`${companyId}:${table}:${column}`, "utf8");
}

const ENVELOPE_RE = /^v2:([A-Za-z0-9_.-]+):([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

export class PfPiiVault {
  private readonly keys = new Map<string, Buffer>();
  private primaryKeyId: string;

  constructor(options: PfPiiVaultOptions = {}) {
    if (options.keys) {
      if (Array.isArray(options.keys)) {
        for (const entry of options.keys) {
          this.keys.set(entry.keyId, normalizeKey(entry.key));
        }
      } else {
        for (const [keyId, key] of Object.entries(options.keys as Record<string, PfPiiKeyMaterial>)) {
          this.keys.set(keyId, normalizeKey(key));
        }
      }
    } else {
      const env = readPfSecretEnv("SURE_PF_PII_KEYS_JSON");
      if (env) {
        const parsed = JSON.parse(env) as Record<string, string>;
        for (const [keyId, key] of Object.entries(parsed)) {
          this.keys.set(keyId, normalizeKey(key));
        }
      } else {
        this.keys.set(
          "k1",
          createHash("sha256").update("sure-premium-finance-pii-dev-key-k1", "utf8").digest(),
        );
        this.keys.set(
          "k2",
          createHash("sha256").update("sure-premium-finance-pii-dev-key-k2", "utf8").digest(),
        );
      }
    }
    if (this.keys.size === 0) {
      throw new PfError("E_PF_CLI_ARGS", "PII vault requires at least one key", {
        reason: "empty_pii_keyring",
      });
    }
    const requested = options.primaryKeyId ?? (this.keys.has("k1") ? "k1" : [...this.keys.keys()][0]);
    if (!requested || !this.keys.has(requested)) {
      throw new PfError("E_PF_CLI_ARGS", "PII primary key id is not in the keyring", {
        reason: "unknown_primary_pii_key",
      });
    }
    this.primaryKeyId = requested;
  }

  getPrimaryKeyId(): string {
    return this.primaryKeyId;
  }

  hasKey(keyId: string): boolean {
    return this.keys.has(keyId);
  }

  keyIds(): readonly string[] {
    return [...this.keys.keys()];
  }

  setPrimaryKey(keyId: string): void {
    if (!this.keys.has(keyId)) {
      throw new PfError("E_PF_CLI_ARGS", "PII key id is not in the keyring", {
        field: "targetKeyId",
        reason: "unknown_pii_key",
      });
    }
    this.primaryKeyId = keyId;
  }

  removeKey(keyId: string): void {
    if (keyId === this.primaryKeyId) {
      throw new PfError("E_PF_CONFLICT", "Cannot retire the active primary PII key", {
        reason: "primary_pii_key_in_use",
      });
    }
    this.keys.delete(keyId);
  }

  seal(companyId: string, table: string, column: string, plaintext: string): string {
    return this.sealWithKey(this.primaryKeyId, companyId, table, column, plaintext);
  }

  sealWithKey(
    keyId: string,
    companyId: string,
    table: string,
    column: string,
    plaintext: string,
  ): string {
    const key = this.keys.get(keyId);
    if (!key) {
      throw new PfError("E_PF_CLI_ARGS", "PII key unavailable", { reason: "unknown_pii_key" });
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aadFor(companyId, table, column));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v2:${keyId}:${iv.toString("base64url")}.${ciphertext.toString("base64url")}.${tag.toString("base64url")}`;
  }

  unseal(companyId: string, table: string, column: string, envelope: string): string {
    const match = ENVELOPE_RE.exec(envelope);
    if (!match) {
      throw new PfError("E_PF_CLI_ARGS", "Malformed PII envelope", {
        reason: "invalid_pii_envelope",
      });
    }
    const keyId = match[1] ?? "";
    const ivText = match[2] ?? "";
    const ciphertextText = match[3] ?? "";
    const tagText = match[4] ?? "";
    const key = this.keys.get(keyId);
    if (!key) {
      throw new PfError("E_PF_CLI_ARGS", "PII key is not available", {
        reason: "unknown_pii_key",
      });
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivText, "base64url"));
      decipher.setAAD(aadFor(companyId, table, column));
      decipher.setAuthTag(Buffer.from(tagText, "base64url"));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(ciphertextText, "base64url")),
        decipher.final(),
      ]);
      return plaintext.toString("utf8");
    } catch {
      throw new PfError("E_PF_CLI_ARGS", "PII envelope authentication failed", {
        reason: "pii_decrypt_failed",
      });
    }
  }
}

let defaultVault: PfPiiVault | undefined;

export function getDefaultPfPiiVault(): PfPiiVault {
  if (!defaultVault) defaultVault = new PfPiiVault();
  return defaultVault;
}

export function setDefaultPfPiiVault(vault: PfPiiVault): void {
  defaultVault = vault;
}

export function resetDefaultPfPiiVault(): void {
  defaultVault = undefined;
}
