import { describe, expect, it, vi } from "vitest";
import { createNoopLogger } from "@moragheb/plugin-sdk/testing";
import { PluginAuthError } from "@moragheb/plugin-sdk";
import { InMemoryCoordinationStore, SecretVault, generateVaultKeyHex } from "@moragheb/db";
import { ConnectionManager } from "../connection-manager.js";
import type { StoredConnection } from "../types.js";

describe("ConnectionManager", () => {
  it("decrypts shared bearer connection and builds Authorization header", async () => {
    const vault = new SecretVault(generateVaultKeyHex());
    const store = new InMemoryCoordinationStore();
    const manager = new ConnectionManager({ vault, store });

    const connId = "conn-grafana-prod";
    const conn: StoredConnection = {
      id: connId,
      pluginType: "grafana",
      category: "source",
      name: "prod-grafana-auth",
      authType: "bearer",
      config: { baseUrl: "https://grafana.internal" },
      secret: vault.encryptJson({ token: "glsa_shared_token_123" }, connId),
    };

    const resolved = await manager.resolve(conn, new AbortController().signal, createNoopLogger());
    expect(resolved.authHeaders.authorization).toBe("Bearer glsa_shared_token_123");
    expect(resolved.connectionName).toBe("prod-grafana-auth");
  });

  it("caches OAuth2 tokens centrally so multiple activations share one refresh", async () => {
    const vault = new SecretVault(generateVaultKeyHex());
    const store = new InMemoryCoordinationStore();
    const oauth2Fetcher = vi.fn(async () => ({
      accessToken: "oauth-token-xyz",
      expiresInSeconds: 600,
    }));

    const manager = new ConnectionManager({ vault, store, oauth2Fetcher });
    const connId = "conn-oauth-1";
    const conn: StoredConnection = {
      id: connId,
      pluginType: "grafana",
      category: "source",
      name: "oauth-grafana",
      authType: "oauth2",
      config: { tokenUrl: "https://auth.internal/token" },
      secret: vault.encryptJson({ clientId: "cid", clientSecret: "csec" }, connId),
    };

    const ctx1 = await manager.resolve(conn, new AbortController().signal, createNoopLogger());
    const ctx2 = await manager.resolve(conn, new AbortController().signal, createNoopLogger());

    expect(ctx1.authHeaders.authorization).toBe("Bearer oauth-token-xyz");
    expect(ctx2.authHeaders.authorization).toBe("Bearer oauth-token-xyz");
    expect(oauth2Fetcher).toHaveBeenCalledTimes(1);
  });

  it("enforces per-connection rate limit", async () => {
    const vault = new SecretVault(generateVaultKeyHex());
    const store = new InMemoryCoordinationStore();
    const manager = new ConnectionManager({
      vault,
      store,
      rateLimitMaxRequests: 2,
      rateLimitWindowMs: 60_000,
    });

    const conn: StoredConnection = {
      id: "conn-rl",
      pluginType: "grafana",
      category: "source",
      name: "rl-grafana",
      authType: "none",
      config: {},
      secret: null,
    };

    await manager.resolve(conn, new AbortController().signal, createNoopLogger());
    await manager.resolve(conn, new AbortController().signal, createNoopLogger());
    await expect(
      manager.resolve(conn, new AbortController().signal, createNoopLogger()),
    ).rejects.toThrow(PluginAuthError);
  });
});
