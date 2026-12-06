import {
  PluginAuthError,
  type ConnectionContext,
  type PluginLogger,
} from "@moragheb/plugin-sdk";
import {
  DistributedLock,
  type CoordinationStore,
  type SecretVault,
} from "@moragheb/db";
import type { StoredConnection } from "./types.js";

export interface OAuth2TokenResponse {
  accessToken: string;
  expiresInSeconds: number;
}

export type OAuth2TokenFetcher = (
  connection: StoredConnection,
  secret: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<OAuth2TokenResponse>;

export interface ConnectionManagerOptions {
  vault: SecretVault;
  store: CoordinationStore;
  oauth2Fetcher?: OAuth2TokenFetcher;
  /** Max concurrent requests per connection per window (default 60/min). */
  rateLimitMaxRequests?: number;
  rateLimitWindowMs?: number;
}

const DEFAULT_OAUTH2_FETCHER: OAuth2TokenFetcher = async (connection, secret, signal) => {
  const tokenUrl = connection.config.tokenUrl;
  const clientId = secret.clientId ?? connection.config.clientId;
  const clientSecret = secret.clientSecret;
  const scope = connection.config.scope;

  if (typeof tokenUrl !== "string" || typeof clientId !== "string" || typeof clientSecret !== "string") {
    throw new PluginAuthError(
      `OAuth2 connection '${connection.name}' requires config.tokenUrl, clientId, and secret.clientSecret`,
    );
  }

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
  });
  if (typeof scope === "string" && scope.length > 0) {
    body.set("scope", scope);
  }

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal,
  });

  if (!response.ok) {
    throw new PluginAuthError(
      `OAuth2 token request failed for connection '${connection.name}' with HTTP ${response.status}`,
    );
  }

  const json = (await response.json()) as Record<string, unknown>;
  const accessToken = json.access_token;
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : 300;
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new PluginAuthError(`OAuth2 response for '${connection.name}' missing access_token`);
  }

  return { accessToken, expiresInSeconds: expiresIn };
};

/**
 * Layer 2 Connection / Auth Manager:
 * - Decrypts AES-256-GCM connection secrets using connectionId as AAD.
 * - Coordinates centralized OAuth2 token caching & Redis-locked refresh so multiple
 *   activations sharing one Connection never stampede token endpoints.
 * - Enforces per-connection rate limiting so parallel sweeps don't overload upstreams.
 */
export class ConnectionManager {
  private readonly vault: SecretVault;
  private readonly store: CoordinationStore;
  private readonly lock: DistributedLock;
  private readonly oauth2Fetcher: OAuth2TokenFetcher;
  private readonly rateLimitMax: number;
  private readonly rateLimitWindowMs: number;

  constructor(options: ConnectionManagerOptions) {
    this.vault = options.vault;
    this.store = options.store;
    this.lock = new DistributedLock(options.store);
    this.oauth2Fetcher = options.oauth2Fetcher ?? DEFAULT_OAUTH2_FETCHER;
    this.rateLimitMax = options.rateLimitMaxRequests ?? 120;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? 60_000;
  }

  async resolve(
    connection: StoredConnection,
    signal: AbortSignal,
    logger: PluginLogger,
  ): Promise<ConnectionContext<Record<string, unknown>, Record<string, unknown>>> {
    await this.checkRateLimit(connection.id, connection.name);

    const secret = connection.secret
      ? this.vault.decryptJson(connection.secret, connection.id)
      : {};

    const authHeaders = await this.buildAuthHeaders(connection, secret, signal);

    return {
      connectionId: connection.id,
      connectionName: connection.name,
      pluginType: connection.pluginType,
      authType: connection.authType,
      config: connection.config,
      secret,
      authHeaders,
      signal,
      logger,
    };
  }

  private async checkRateLimit(connectionId: string, connectionName: string): Promise<void> {
    const bucketKey = `moragheb:rl:conn:${connectionId}`;
    const raw = await this.store.get(bucketKey);
    const count = raw ? Number.parseInt(raw, 10) : 0;

    if (Number.isFinite(count) && count >= this.rateLimitMax) {
      throw new PluginAuthError(
        `Connection '${connectionName}' exceeded rate limit (${this.rateLimitMax} req/${this.rateLimitWindowMs}ms)`,
      );
    }

    const ttl = raw ? await this.store.pttl(bucketKey) : this.rateLimitWindowMs;
    await this.store.set(
      bucketKey,
      String((Number.isFinite(count) ? count : 0) + 1),
      ttl > 0 ? ttl : this.rateLimitWindowMs,
    );
  }

  private async buildAuthHeaders(
    connection: StoredConnection,
    secret: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {};

    switch (connection.authType) {
      case "none":
      case "mtls":
        break;

      case "bearer": {
        const token = secret.token ?? secret.botToken;
        if (typeof token !== "string" || token.length === 0) {
          throw new PluginAuthError(
            `Bearer connection '${connection.name}' is missing secret.token (or secret.botToken)`,
          );
        }
        headers.authorization = `Bearer ${token}`;
        break;
      }

      case "api_key": {
        const apiKey = secret.apiKey ?? secret.token;
        const headerName =
          typeof connection.config.headerName === "string" && connection.config.headerName.length > 0
            ? connection.config.headerName.toLowerCase()
            : "x-api-key";
        if (typeof apiKey !== "string" || apiKey.length === 0) {
          throw new PluginAuthError(`API key connection '${connection.name}' is missing secret.apiKey`);
        }
        headers[headerName] = apiKey;
        break;
      }

      case "basic": {
        const username = secret.username ?? connection.config.username;
        const password = secret.password;
        if (typeof username !== "string" || typeof password !== "string") {
          throw new PluginAuthError(
            `Basic auth connection '${connection.name}' requires username and password`,
          );
        }
        const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
        headers.authorization = `Basic ${encoded}`;
        break;
      }

      case "custom_headers": {
        const custom = secret.headers;
        if (custom && typeof custom === "object" && !Array.isArray(custom)) {
          for (const [k, v] of Object.entries(custom as Record<string, unknown>)) {
            if (typeof v === "string") {
              headers[k.toLowerCase()] = v;
            }
          }
        }
        break;
      }

      case "oauth2": {
        const accessToken = await this.getOrRefreshOAuth2Token(connection, secret, signal);
        headers.authorization = `Bearer ${accessToken}`;
        break;
      }
    }

    return headers;
  }

  private async getOrRefreshOAuth2Token(
    connection: StoredConnection,
    secret: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<string> {
    const cacheKey = `moragheb:oauth2:token:${connection.id}`;
    const cached = await this.store.get(cacheKey);
    if (cached) {
      return cached;
    }

    const lockHandle = await this.lock.acquire(`oauth2:${connection.id}`, 10_000);
    if (!lockHandle) {
      // Another worker is refreshing right now; wait briefly and re-check cache.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const retryCached = await this.store.get(cacheKey);
      if (retryCached) {
        return retryCached;
      }
      // Fall back to direct fetch if lock holder failed silently.
      const fallback = await this.oauth2Fetcher(connection, secret, signal);
      return fallback.accessToken;
    }

    try {
      const doubleChecked = await this.store.get(cacheKey);
      if (doubleChecked) {
        return doubleChecked;
      }

      const fetched = await this.oauth2Fetcher(connection, secret, signal);
      const ttlMs = Math.max(5_000, (fetched.expiresInSeconds - 30) * 1000);
      await this.store.set(cacheKey, fetched.accessToken, ttlMs);
      return fetched.accessToken;
    } finally {
      await lockHandle.release();
    }
  }
}
