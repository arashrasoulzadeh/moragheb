import { describe, expect, it } from "vitest";
import { SecretVault, VaultError, generateVaultKeyHex } from "../vault.js";

describe("SecretVault (AES-256-GCM)", () => {
  it("encrypts and decrypts JSON payloads with AAD binding", () => {
    const key = generateVaultKeyHex();
    const vault = new SecretVault(key);
    const secret = { token: "glsa_super_secret_token", orgId: 42 };

    const encrypted = vault.encryptJson(secret, "conn-123");
    expect(encrypted.ciphertext).not.toContain("glsa_super_secret_token");

    const decrypted = vault.decryptJson(encrypted, "conn-123");
    expect(decrypted).toEqual(secret);
  });

  it("rejects decryption with mismatched AAD (row swap protection)", () => {
    const vault = new SecretVault(generateVaultKeyHex());
    const encrypted = vault.encryptJson({ apiKey: "secret" }, "conn-A");

    expect(() => vault.decryptJson(encrypted, "conn-B")).toThrow(VaultError);
  });

  it("rejects tampered ciphertext or auth tag", () => {
    const vault = new SecretVault(generateVaultKeyHex());
    const encrypted = vault.encryptJson({ password: "top-secret" }, "conn-1");
    const tampered = {
      ...encrypted,
      ciphertext: Buffer.from("tampered-bytes").toString("base64"),
    };

    expect(() => vault.decryptJson(tampered, "conn-1")).toThrow(VaultError);
  });

  it("validates master key length", () => {
    expect(() => new SecretVault("too-short")).toThrow(VaultError);
  });
});
