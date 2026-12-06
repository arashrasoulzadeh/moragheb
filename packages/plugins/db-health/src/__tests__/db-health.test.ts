import { describe, expect, it } from "vitest";
import { normalizeTimeWindow } from "@moragheb/plugin-sdk";
import { createNoopLogger, runSourcePluginContractTests } from "@moragheb/plugin-sdk/testing";
import { createDbHealthPlugin, type DbHealthProbeAdapter } from "../index.js";

const MOCK_ADAPTER: DbHealthProbeAdapter = {
  async probePostgres() {
    return {
      latencyMs: 42,
      activeConnections: 82,
      totalConnections: 94,
      maxConnections: 100,
      longRunningQueries: 3,
      blockedQueries: 2,
    };
  },
  async listPgSlowQueries() {
    return [
      {
        pid: 4122,
        durationSec: 64.5,
        state: "active",
        waitEvent: "Lock",
        queryPreview: "SELECT * FROM orders WHERE status = 'pending' FOR UPDATE",
      },
    ];
  },
  async probeRedis() {
    return {
      latencyMs: 12,
      usedMemoryBytes: 950_000_000,
      maxMemoryBytes: 1_000_000_000,
      connectedClients: 120,
      blockedClients: 8,
      evictedKeys: 45,
    };
  },
  async getRedisInfoSummary() {
    return {
      redis_version: "7.4.0",
      used_memory_human: "906M",
      evicted_keys: "45",
    };
  },
};

describe("@moragheb/plugin-db-health", () => {
  it("passes SourcePlugin contract tests and detects PostgreSQL saturation + slow queries", async () => {
    const plugin = createDbHealthPlugin(MOCK_ADAPTER);
    const scope = plugin.activationSchema.parse({});

    const report = await runSourcePluginContractTests({
      plugin,
      connectionConfig: { engine: "postgres" },
      secret: { connectionUrl: "postgresql://user:pass@localhost:5432/app" },
      scope,
    });
    expect(report.passed).toBe(true);

    const window = normalizeTimeWindow({
      mode: "live",
      from: new Date(Date.now() - 60_000),
      to: new Date(),
    });
    const ctx = {
      runId: "r1",
      activationId: "act-pg",
      activationName: "pg-prod",
      pluginType: "db-health",
      tags: ["db"],
      localOnlyLlm: false,
      scope,
      connection: {
        connectionId: "c-pg",
        connectionName: "pg-prod-conn",
        pluginType: "db-health",
        authType: "none" as const,
        config: { engine: "postgres" as const },
        secret: { connectionUrl: "postgresql://user:pass@localhost:5432/app" },
        authHeaders: {},
        signal: new AbortController().signal,
        logger: createNoopLogger(),
      },
      signal: new AbortController().signal,
      logger: createNoopLogger(),
    };

    const collected = await plugin.collect(ctx, window);
    const findings = plugin.evaluate(collected.signals, scope);
    expect(findings.some((f) => f.ruleId === "pg_connection_saturation" && f.severity === "critical")).toBe(true);
    expect(findings.some((f) => f.ruleId === "pg_slow_or_blocked_queries")).toBe(true);

    const tool = plugin.getTools!(ctx, window)[0]!;
    expect(tool.name).toBe("db_pg_slow_queries");
    const toolRes = await tool.execute({ minSeconds: 10 }, new AbortController().signal);
    expect((toolRes.data as { count: number }).count).toBe(1);
  });

  it("detects Redis memory saturation, blocked clients, and exposes read-only db_redis_info tool", async () => {
    const plugin = createDbHealthPlugin(MOCK_ADAPTER);
    const scope = plugin.activationSchema.parse({});
    const window = normalizeTimeWindow({
      mode: "live",
      from: new Date(Date.now() - 60_000),
      to: new Date(),
    });
    const ctx = {
      runId: "r2",
      activationId: "act-redis",
      activationName: "redis-cache",
      pluginType: "db-health",
      tags: ["cache"],
      localOnlyLlm: false,
      scope,
      connection: {
        connectionId: "c-redis",
        connectionName: "redis-conn",
        pluginType: "db-health",
        authType: "none" as const,
        config: { engine: "redis" as const },
        secret: { connectionUrl: "redis://localhost:6379" },
        authHeaders: {},
        signal: new AbortController().signal,
        logger: createNoopLogger(),
      },
      signal: new AbortController().signal,
      logger: createNoopLogger(),
    };

    const collected = await plugin.collect(ctx, window);
    const findings = plugin.evaluate(collected.signals, scope);
    expect(findings.some((f) => f.ruleId === "redis_high_memory" && f.severity === "critical")).toBe(true);
    expect(findings.some((f) => f.ruleId === "redis_blocked_clients" && f.severity === "warning")).toBe(true);

    const tool = plugin.getTools!(ctx, window)[0]!;
    expect(tool.name).toBe("db_redis_info");
    const info = await tool.execute({}, new AbortController().signal);
    expect((info.data as Record<string, string>).redis_version).toBe("7.4.0");
  });
});
