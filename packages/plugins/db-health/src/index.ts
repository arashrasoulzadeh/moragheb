import { Redis } from "ioredis";
import postgres from "postgres";
import { z } from "zod";
import {
  PluginConfigError,
  definePluginTool,
  defineSourcePlugin,
  type Finding,
  type Signal,
} from "@moragheb/plugin-sdk";

export const DbHealthConnectionSchema = z.object({
  engine: z.enum(["postgres", "redis"]),
  host: z.string().optional(),
  port: z.number().int().positive().optional(),
  database: z.string().optional(),
});
export type DbHealthConnectionConfig = z.infer<typeof DbHealthConnectionSchema>;

export const DbHealthSecretSchema = z.object({
  connectionUrl: z.string().min(1),
});
export type DbHealthSecret = z.infer<typeof DbHealthSecretSchema>;

export const DbHealthActivationScopeSchema = z.object({
  maxLatencyWarningMs: z.number().positive().default(250),
  maxLatencyCriticalMs: z.number().positive().default(1000),
  /** Postgres active/max connection saturation ratio (0..1) */
  pgConnRatioWarning: z.number().min(0).max(1).default(0.75),
  pgConnRatioCritical: z.number().min(0).max(1).default(0.9),
  pgLongQuerySeconds: z.number().positive().default(30),
  pgLongQueryWarningCount: z.number().int().positive().default(1),
  pgLongQueryCriticalCount: z.number().int().positive().default(5),
  /** Redis memory ratio (used_memory / maxmemory) when maxmemory > 0 */
  redisMemoryRatioWarning: z.number().min(0).max(1).default(0.8),
  redisMemoryRatioCritical: z.number().min(0).max(1).default(0.92),
  redisBlockedClientsWarning: z.number().int().positive().default(5),
});
export type DbHealthActivationScope = z.infer<typeof DbHealthActivationScopeSchema>;

export interface PgHealthMetrics {
  latencyMs: number;
  activeConnections: number;
  totalConnections: number;
  maxConnections: number;
  longRunningQueries: number;
  blockedQueries: number;
}

export interface RedisHealthMetrics {
  latencyMs: number;
  usedMemoryBytes: number;
  maxMemoryBytes: number;
  connectedClients: number;
  blockedClients: number;
  evictedKeys: number;
}

export interface DbHealthProbeAdapter {
  probePostgres(connectionUrl: string, longQuerySec: number): Promise<PgHealthMetrics>;
  listPgSlowQueries(
    connectionUrl: string,
    minSeconds: number,
    limit: number,
  ): Promise<Array<{ pid: number; durationSec: number; state: string; waitEvent: string | null; queryPreview: string }>>;
  probeRedis(connectionUrl: string): Promise<RedisHealthMetrics>;
  getRedisInfoSummary(connectionUrl: string): Promise<Record<string, string>>;
}

function parseRedisInfo(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx > 0) {
      map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return map;
}

const DEFAULT_ADAPTER: DbHealthProbeAdapter = {
  async probePostgres(connectionUrl, longQuerySec) {
    const startedAt = Date.now();
    const sql = postgres(connectionUrl, { max: 1, connect_timeout: 5, idle_timeout: 2 });
    try {
      const [stats] = await sql<
        Array<{
          active_connections: string;
          total_connections: string;
          max_connections: string;
          long_running: string;
          blocked_queries: string;
        }>
      >`
        SELECT
          (SELECT count(*) FROM pg_stat_activity WHERE state = 'active')::text AS active_connections,
          (SELECT count(*) FROM pg_stat_activity)::text AS total_connections,
          current_setting('max_connections')::text AS max_connections,
          (SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND now() - query_start > (${longQuerySec} || ' seconds')::interval)::text AS long_running,
          (SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock')::text AS blocked_queries
      `;
      return {
        latencyMs: Date.now() - startedAt,
        activeConnections: Number(stats?.active_connections ?? 0),
        totalConnections: Number(stats?.total_connections ?? 0),
        maxConnections: Math.max(1, Number(stats?.max_connections ?? 100)),
        longRunningQueries: Number(stats?.long_running ?? 0),
        blockedQueries: Number(stats?.blocked_queries ?? 0),
      };
    } finally {
      await sql.end({ timeout: 2 });
    }
  },

  async listPgSlowQueries(connectionUrl, minSeconds, limit) {
    const sql = postgres(connectionUrl, { max: 1, connect_timeout: 5, idle_timeout: 2 });
    try {
      const rows = await sql<
        Array<{
          pid: number;
          duration_sec: string;
          state: string;
          wait_event: string | null;
          query: string;
        }>
      >`
        SELECT
          pid,
          EXTRACT(EPOCH FROM (now() - query_start))::text AS duration_sec,
          coalesce(state, 'unknown') AS state,
          wait_event,
          left(query, 240) AS query
        FROM pg_stat_activity
        WHERE state = 'active'
          AND pid <> pg_backend_pid()
          AND now() - query_start >= (${minSeconds} || ' seconds')::interval
        ORDER BY duration_sec DESC
        LIMIT ${Math.min(limit, 25)}
      `;
      return rows.map((r) => ({
        pid: r.pid,
        durationSec: Math.round(Number(r.duration_sec) * 100) / 100,
        state: r.state,
        waitEvent: r.wait_event,
        queryPreview: r.query,
      }));
    } finally {
      await sql.end({ timeout: 2 });
    }
  },

  async probeRedis(connectionUrl) {
    const startedAt = Date.now();
    const redis = new Redis(connectionUrl, {
      maxRetriesPerRequest: 1,
      connectTimeout: 5000,
      lazyConnect: true,
    });
    try {
      await redis.connect();
      await redis.ping();
      const latencyMs = Date.now() - startedAt;
      const rawInfo = await redis.info();
      const info = parseRedisInfo(rawInfo);
      return {
        latencyMs,
        usedMemoryBytes: Number(info.used_memory ?? 0),
        maxMemoryBytes: Number(info.maxmemory ?? 0),
        connectedClients: Number(info.connected_clients ?? 0),
        blockedClients: Number(info.blocked_clients ?? 0),
        evictedKeys: Number(info.evicted_keys ?? 0),
      };
    } finally {
      redis.disconnect();
    }
  },

  async getRedisInfoSummary(connectionUrl) {
    const redis = new Redis(connectionUrl, {
      maxRetriesPerRequest: 1,
      connectTimeout: 5000,
      lazyConnect: true,
    });
    try {
      await redis.connect();
      const info = parseRedisInfo(await redis.info());
      const keys = [
        "redis_version",
        "uptime_in_seconds",
        "connected_clients",
        "blocked_clients",
        "used_memory_human",
        "maxmemory_human",
        "mem_fragmentation_ratio",
        "evicted_keys",
        "keyspace_hits",
        "keyspace_misses",
        "instantaneous_ops_per_sec",
      ];
      const summary: Record<string, string> = {};
      for (const k of keys) {
        if (info[k] !== undefined) summary[k] = info[k]!;
      }
      return summary;
    } finally {
      redis.disconnect();
    }
  },
};

export function createDbHealthPlugin(adapter: DbHealthProbeAdapter = DEFAULT_ADAPTER) {
  return defineSourcePlugin({
    manifest: {
      type: "db-health",
      version: "0.1.0",
      category: "source",
      displayName: "PostgreSQL & Redis Health",
      description:
        "Monitors PostgreSQL connection saturation, slow/blocked queries, and Redis latency, memory usage, and evictions.",
      requiresConnection: true,
      supportedAuthTypes: ["none", "basic", "custom_headers"],
      capabilities: {
        supportsLive: true,
        supportsHistorical: false,
        supportsDrillDownTools: true,
      },
    },

    connectionSchema: DbHealthConnectionSchema,
    secretSchema: DbHealthSecretSchema,
    activationSchema: DbHealthActivationScopeSchema,

    async testConnection(ctx) {
      const startedAt = Date.now();
      try {
        if (ctx.config.engine === "postgres") {
          const metrics = await adapter.probePostgres(ctx.secret.connectionUrl, 30);
          return {
            ok: true,
            status: "healthy",
            latencyMs: metrics.latencyMs,
            message: `PostgreSQL reachable (${metrics.totalConnections}/${metrics.maxConnections} conns)`,
            checkedAt: new Date().toISOString(),
          };
        }
        const metrics = await adapter.probeRedis(ctx.secret.connectionUrl);
        return {
          ok: true,
          status: "healthy",
          latencyMs: metrics.latencyMs,
          message: `Redis reachable (${metrics.connectedClients} clients)`,
          checkedAt: new Date().toISOString(),
        };
      } catch (error) {
        return {
          ok: false,
          status: "unhealthy",
          latencyMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : String(error),
          checkedAt: new Date().toISOString(),
        };
      }
    },

    async collect(ctx, window) {
      if (!ctx.connection) {
        throw new PluginConfigError("db-health activation requires a Connection");
      }

      const engine = ctx.connection.config.engine;
      const url = ctx.connection.secret.connectionUrl;
      const signals: Signal[] = [];

      if (engine === "postgres") {
        const m = await adapter.probePostgres(url, ctx.scope.pgLongQuerySeconds);
        const connRatio = Number((m.totalConnections / Math.max(1, m.maxConnections)).toFixed(4));

        signals.push(
          {
            id: "pg:latency",
            kind: "metric",
            name: "PostgreSQL Query Latency",
            timestamp: window.to,
            value: m.latencyMs,
            unit: "ms",
            labels: { engine: "postgres", metric: "latency" },
            summary: `Health query responded in ${m.latencyMs}ms`,
          },
          {
            id: "pg:conn_ratio",
            kind: "metric",
            name: "PostgreSQL Connection Saturation",
            timestamp: window.to,
            value: connRatio,
            unit: "ratio",
            labels: { engine: "postgres", metric: "conn_ratio" },
            summary: `${m.totalConnections}/${m.maxConnections} total (${m.activeConnections} active)`,
            metadata: {
              activeConnections: m.activeConnections,
              totalConnections: m.totalConnections,
              maxConnections: m.maxConnections,
            },
          },
          {
            id: "pg:long_queries",
            kind: "metric",
            name: "PostgreSQL Long-Running Queries",
            timestamp: window.to,
            value: m.longRunningQueries,
            unit: "queries",
            labels: { engine: "postgres", metric: "long_queries" },
            summary: `${m.longRunningQueries} queries > ${ctx.scope.pgLongQuerySeconds}s, ${m.blockedQueries} lock-blocked`,
            metadata: { blockedQueries: m.blockedQueries },
          },
        );
      } else {
        const m = await adapter.probeRedis(url);
        const memRatio =
          m.maxMemoryBytes > 0
            ? Number((m.usedMemoryBytes / m.maxMemoryBytes).toFixed(4))
            : 0;

        signals.push(
          {
            id: "redis:latency",
            kind: "metric",
            name: "Redis PING Latency",
            timestamp: window.to,
            value: m.latencyMs,
            unit: "ms",
            labels: { engine: "redis", metric: "latency" },
            summary: `PING responded in ${m.latencyMs}ms`,
          },
          {
            id: "redis:memory_ratio",
            kind: "metric",
            name: "Redis Memory Utilization",
            timestamp: window.to,
            value: memRatio,
            unit: "ratio",
            labels: { engine: "redis", metric: "memory_ratio" },
            summary:
              m.maxMemoryBytes > 0
                ? `${Math.round(memRatio * 100)}% of maxmemory (${m.evictedKeys} evicted keys)`
                : `Used ${Math.round(m.usedMemoryBytes / (1024 * 1024))} MB (maxmemory unlimited)`,
            metadata: {
              usedMemoryBytes: m.usedMemoryBytes,
              maxMemoryBytes: m.maxMemoryBytes,
              evictedKeys: m.evictedKeys,
            },
          },
          {
            id: "redis:blocked_clients",
            kind: "metric",
            name: "Redis Blocked Clients",
            timestamp: window.to,
            value: m.blockedClients,
            unit: "clients",
            labels: { engine: "redis", metric: "blocked_clients" },
            summary: `${m.blockedClients} blocked out of ${m.connectedClients} connected clients`,
          },
        );
      }

      return { signals };
    },

    evaluate(signals, scope) {
      const findings: Finding[] = [];

      for (const signal of signals) {
        if (typeof signal.value !== "number") continue;
        const metric = signal.labels.metric;

        if (metric === "latency") {
          if (signal.value > scope.maxLatencyCriticalMs) {
            findings.push({
              ruleId: "db_high_latency",
              entity: signal.name,
              severity: "critical",
              title: `${signal.name} critical (${signal.value}ms)`,
              message: `Latency ${signal.value}ms exceeded ${scope.maxLatencyCriticalMs}ms`,
              timestamp: signal.timestamp,
              signalIds: [signal.id],
            });
          } else if (signal.value > scope.maxLatencyWarningMs) {
            findings.push({
              ruleId: "db_high_latency",
              entity: signal.name,
              severity: "warning",
              title: `${signal.name} elevated (${signal.value}ms)`,
              message: `Latency ${signal.value}ms exceeded ${scope.maxLatencyWarningMs}ms`,
              timestamp: signal.timestamp,
              signalIds: [signal.id],
            });
          }
        }

        if (metric === "conn_ratio") {
          if (signal.value >= scope.pgConnRatioCritical) {
            findings.push({
              ruleId: "pg_connection_saturation",
              entity: "postgres",
              severity: "critical",
              title: `PostgreSQL connection pool at ${Math.round(signal.value * 100)}%`,
              message: signal.summary ?? "Connection saturation critical",
              timestamp: signal.timestamp,
              signalIds: [signal.id],
            });
          } else if (signal.value >= scope.pgConnRatioWarning) {
            findings.push({
              ruleId: "pg_connection_saturation",
              entity: "postgres",
              severity: "warning",
              title: `PostgreSQL connection pool at ${Math.round(signal.value * 100)}%`,
              message: signal.summary ?? "Connection saturation elevated",
              timestamp: signal.timestamp,
              signalIds: [signal.id],
            });
          }
        }

        if (metric === "long_queries") {
          const blocked = Number(signal.metadata?.blockedQueries ?? 0);
          if (signal.value >= scope.pgLongQueryCriticalCount || blocked >= scope.pgLongQueryCriticalCount) {
            findings.push({
              ruleId: "pg_slow_or_blocked_queries",
              entity: "postgres",
              severity: "critical",
              title: `PostgreSQL has ${signal.value} slow and ${blocked} blocked queries`,
              message: signal.summary ?? "Slow/blocked query spike",
              timestamp: signal.timestamp,
              signalIds: [signal.id],
            });
          } else if (signal.value >= scope.pgLongQueryWarningCount || blocked > 0) {
            findings.push({
              ruleId: "pg_slow_or_blocked_queries",
              entity: "postgres",
              severity: "warning",
              title: `PostgreSQL has ${signal.value} slow and ${blocked} blocked queries`,
              message: signal.summary ?? "Slow/blocked queries detected",
              timestamp: signal.timestamp,
              signalIds: [signal.id],
            });
          }
        }

        if (metric === "memory_ratio") {
          if (signal.value >= scope.redisMemoryRatioCritical) {
            findings.push({
              ruleId: "redis_high_memory",
              entity: "redis",
              severity: "critical",
              title: `Redis memory at ${Math.round(signal.value * 100)}%`,
              message: signal.summary ?? "Redis memory critical",
              timestamp: signal.timestamp,
              signalIds: [signal.id],
            });
          } else if (signal.value >= scope.redisMemoryRatioWarning) {
            findings.push({
              ruleId: "redis_high_memory",
              entity: "redis",
              severity: "warning",
              title: `Redis memory at ${Math.round(signal.value * 100)}%`,
              message: signal.summary ?? "Redis memory elevated",
              timestamp: signal.timestamp,
              signalIds: [signal.id],
            });
          }
        }

        if (metric === "blocked_clients" && signal.value >= scope.redisBlockedClientsWarning) {
          findings.push({
            ruleId: "redis_blocked_clients",
            entity: "redis",
            severity: "warning",
            title: `Redis has ${signal.value} blocked clients`,
            message: signal.summary ?? "Blocked clients threshold exceeded",
            timestamp: signal.timestamp,
            signalIds: [signal.id],
          });
        }
      }

      return findings;
    },

    getTools(ctx) {
      if (!ctx.connection) return [];
      const engine = ctx.connection.config.engine;
      const url = ctx.connection.secret.connectionUrl;

      if (engine === "postgres") {
        return [
          definePluginTool({
            name: "db_pg_slow_queries",
            description:
              "List currently active slow PostgreSQL queries from pg_stat_activity (strictly read-only).",
            readOnly: true,
            inputSchema: z.object({
              minSeconds: z.number().positive().default(5),
              limit: z.number().int().positive().max(25).default(10),
            }),
            async execute(input) {
              const rows = await adapter.listPgSlowQueries(url, input.minSeconds, input.limit);
              return { data: { count: rows.length, queries: rows } };
            },
          }),
        ];
      }

      return [
        definePluginTool({
          name: "db_redis_info",
          description: "Inspect sanitized Redis INFO memory, client, and hit-rate metrics (read-only).",
          readOnly: true,
          inputSchema: z.object({}),
          async execute() {
            const summary = await adapter.getRedisInfoSummary(url);
            return { data: summary };
          },
        }),
      ];
    },
  });
}

export const dbHealthPlugin = createDbHealthPlugin();
