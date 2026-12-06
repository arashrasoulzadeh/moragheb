import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { MoraghebError } from "@moragheb/plugin-sdk";

const ALGORITHM = "aes-256-gcm";
const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12;

export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  tag: string;
}

export class VaultError extends MoraghebError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("VAULT_ERROR", message, options);
  }
}

function parseMasterKey(rawKey: string): Buffer {
  const trimmed = rawKey.trim();
  let keyBuffer: Buffer;

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBuffer = Buffer.from(trimmed, "hex");
  } else {
    keyBuffer = Buffer.from(trimmed, "base64");
  }

  if (keyBuffer.length !== KEY_LENGTH_BYTES) {
    throw new VaultError(
      `MORAGHEB_VAULT_KEY must decode to exactly ${KEY_LENGTH_BYTES} bytes (64 hex chars or 44 base64 chars)`,
    );
  }

  return keyBuffer;
}

/**
 * AES-256-GCM secret vault for Connection auth payloads.
 * Supports optional Additional Authenticated Data (AAD), e.g. connectionId,
 * to prevent ciphertext substitution across database rows.
 */
export class SecretVault {
  private readonly key: Buffer;

  constructor(masterKey: string) {
    this.key = parseMasterKey(masterKey);
  }

  encryptJson(payload: Record<string, unknown>, aad?: string): EncryptedPayload {
    const iv = randomBytes(IV_LENGTH_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);

    if (aad) {
      cipher.setAAD(Buffer.from(aad, "utf8"));
    }

    const plaintext = JSON.stringify(payload);
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      ciphertext: encrypted.toString("base64"),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
    };
  }

  decryptJson(encrypted: EncryptedPayload, aad?: string): Record<string, unknown> {
    try {
      const iv = Buffer.from(encrypted.iv, "base64");
      const tag = Buffer.from(encrypted.tag, "base64");
      const ciphertext = Buffer.from(encrypted.ciphertext, "base64");

      const decipher = createDecipheriv(ALGORITHM, this.key, iv);
      if (aad) {
        decipher.setAAD(Buffer.from(aad, "utf8"));
      }
      decipher.setAuthTag(tag);

      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
        "utf8",
      );
      const parsed: unknown = JSON.parse(decrypted);

      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new VaultError("Decrypted secret payload is not a JSON object");
      }

      return parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof VaultError) {
        throw error;
      }
      throw new VaultError("Failed to decrypt secret payload (invalid key, AAD, or tampered data)", {
        cause: error,
      });
    }
  }
}

export function generateVaultKeyHex(): string {
  return randomBytes(KEY_LENGTH_BYTES).toString("hex");
}
