import tls from "node:tls";
import { z } from "zod";
import {
  MoraghebError,
  definePluginTool,
  defineSourcePlugin,
  type Finding,
  type Signal,
} from "@moragheb/plugin-sdk";

export const HttpConnectionSchema = z.object({
  headerName: z.string().optional(),
  username: z.string().optional(),
});

export const HttpSecretSchema = z.object({
  token: z.string().optional(),
  apiKey: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const HttpTargetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z.string().url(),
  method: z.enum(["GET", "HEAD"]).default("GET"),
  expectedStatusMin: z.number().int().min(100).max(599).default(200),
  expectedStatusMax: z.number().int().min(100).max(599).default(299),
  maxLatencyWarningMs: z.number().positive().optional(),
  maxLatencyCriticalMs: z.number().positive().optional(),
  bodyContains: z.string().optional(),
  checkTls: z.boolean().default(false),
  tlsWarnDays: z.number().int().positive().default(14),
  tlsCriticalDays: z.number().int().positive().default(3),
});
export type HttpTarget = z.infer<typeof HttpTargetSchema>;

export const HttpActivationScopeSchema = z.object({
  targets: z.array(HttpTargetSchema).min(1),
  followRedirects: z.boolean().default(true),
});
export type HttpActivationScope = z.infer<typeof HttpActivationScopeSchema>;

async function inspectTlsCertDaysRemaining(
  urlStr: string,
  signal: AbortSignal,
): Promise<{ daysRemaining: number; validTo: string } | null> {
  const parsed = new URL(urlStr);
  if (parsed.protocol !== "https:") return null;
  const port = parsed.port ? Number(parsed.port) : 443;

  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host: parsed.hostname,
        port,
        servername: parsed.hostname,
        rejectUnauthorized: false,
      },
      () => {
        const cert = socket.getPeerCertificate();
        socket.end();
        if (!cert.valid_to) {
          resolve(null);
          return;
        }
        const validToMs = Date.parse(cert.valid_to);
        const daysRemaining = Math.floor((validToMs - Date.now()) / (1000 * 60 * 60 * 24));
        resolve({
          daysRemaining,
          validTo: new Date(validToMs).toISOString(),
        });
      },
    );

    const onAbort = (): void => {
      socket.destroy();
      reject(new Error("TLS check aborted"));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    socket.once("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    socket.once("close", () => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export const httpMonitorPlugin = defineSourcePlugin({
  manifest: {
    type: "http-monitor",
    version: "0.1.0",
    category: "source",
    displayName: "HTTP / Website Monitor",
    description:
      "Fast parallel website and API monitor checking status codes, latency, response assertions, and TLS certificate expiry.",
    requiresConnection: false,
    supportedAuthTypes: ["none", "bearer", "api_key", "basic", "custom_headers"],
    capabilities: {
      supportsLive: true,
      supportsHistorical: false,
      supportsDrillDownTools: true,
    },
  },

  connectionSchema: HttpConnectionSchema,
  secretSchema: HttpSecretSchema,
  activationSchema: HttpActivationScopeSchema,

  async testConnection() {
    return {
      ok: true,
      status: "healthy",
      latencyMs: 0,
      message: "HTTP monitor ready",
      checkedAt: new Date().toISOString(),
    };
  },

  async collect(ctx) {
    const signals: Signal[] = [];
    const authHeaders = ctx.connection?.authHeaders ?? {};

    await Promise.allSettled(
      ctx.scope.targets.map(async (target) => {
        const startedAt = Date.now();
        const checkedAt = new Date().toISOString();

        try {
          const response = await fetch(target.url, {
            method: target.method,
            headers: {
              "user-agent": "Moragheb-Watchdog/0.1",
              ...authHeaders,
            },
            redirect: ctx.scope.followRedirects ? "follow" : "manual",
            signal: ctx.signal,
          });

          const latencyMs = Date.now() - startedAt;
          let bodyMatched = true;
          let bodyPreview: string | undefined;

          if (target.method === "GET" && target.bodyContains !== undefined) {
            const text = await response.text();
            bodyMatched = text.includes(target.bodyContains);
            bodyPreview = text.slice(0, 240);
          }

          signals.push({
            id: `http:${target.id}`,
            kind: "http_probe",
            name: target.name,
            timestamp: checkedAt,
            value: response.status,
            unit: "status",
            labels: {
              targetId: target.id,
              url: target.url,
              method: target.method,
            },
            summary: `HTTP ${response.status} in ${latencyMs}ms${bodyMatched ? "" : " (body assertion failed)"}`,
            deepLink: target.url,
            metadata: {
              targetId: target.id,
              status: response.status,
              latencyMs,
              bodyMatched,
              bodyPreview,
            },
          });

          if (target.checkTls && target.url.startsWith("https://")) {
            try {
              const certInfo = await inspectTlsCertDaysRemaining(target.url, ctx.signal);
              if (certInfo) {
                signals.push({
                  id: `tls:${target.id}`,
                  kind: "tls_cert",
                  name: `${target.name} TLS Certificate`,
                  timestamp: checkedAt,
                  value: certInfo.daysRemaining,
                  unit: "days",
                  labels: { targetId: target.id, url: target.url },
                  summary: `TLS certificate expires in ${certInfo.daysRemaining} days (${certInfo.validTo})`,
                  deepLink: target.url,
                  metadata: {
                    targetId: target.id,
                    daysRemaining: certInfo.daysRemaining,
                    validTo: certInfo.validTo,
                  },
                });
              }
            } catch (tlsErr) {
              signals.push({
                id: `tls:${target.id}`,
                kind: "tls_cert",
                name: `${target.name} TLS Certificate`,
                timestamp: checkedAt,
                value: null,
                labels: { targetId: target.id, url: target.url },
                summary: `TLS check failed: ${tlsErr instanceof Error ? tlsErr.message : String(tlsErr)}`,
                deepLink: target.url,
                metadata: {
                  targetId: target.id,
                  error: tlsErr instanceof Error ? tlsErr.message : String(tlsErr),
                },
              });
            }
          }
        } catch (error) {
          const latencyMs = Date.now() - startedAt;
          const message = error instanceof Error ? error.message : String(error);
          signals.push({
            id: `http:${target.id}`,
            kind: "http_probe",
            name: target.name,
            timestamp: checkedAt,
            value: null,
            labels: {
              targetId: target.id,
              url: target.url,
              method: target.method,
            },
            summary: `Probe failed after ${latencyMs}ms: ${message}`,
            deepLink: target.url,
            metadata: {
              targetId: target.id,
              latencyMs,
              error: message,
            },
          });
        }
      }),
    );

    return { signals };
  },

  evaluate(signals, scope) {
    const findings: Finding[] = [];
    const targetById = new Map(scope.targets.map((t) => [t.id, t]));

    for (const signal of signals) {
      const targetId = signal.labels.targetId;
      const target = targetId ? targetById.get(targetId) : undefined;
      if (!target) continue;

      if (signal.kind === "http_probe") {
        const meta = signal.metadata ?? {};
        const errorMsg = typeof meta.error === "string" ? meta.error : undefined;
        const status = typeof meta.status === "number" ? meta.status : undefined;
        const latencyMs = typeof meta.latencyMs === "number" ? meta.latencyMs : undefined;
        const bodyMatched = meta.bodyMatched !== false;

        if (errorMsg) {
          findings.push({
            ruleId: "http_unreachable",
            entity: target.url,
            severity: "critical",
            title: `${target.name} unreachable`,
            message: errorMsg,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
            deepLink: target.url,
          });
          continue;
        }

        if (
          status === undefined ||
          status < target.expectedStatusMin ||
          status > target.expectedStatusMax
        ) {
          findings.push({
            ruleId: "http_unexpected_status",
            entity: target.url,
            severity: "critical",
            title: `${target.name} returned HTTP ${status ?? "unknown"}`,
            message: `Expected HTTP ${target.expectedStatusMin}-${target.expectedStatusMax}, got ${status ?? "none"}`,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
            deepLink: target.url,
          });
        }

        if (!bodyMatched) {
          findings.push({
            ruleId: "http_body_mismatch",
            entity: target.url,
            severity: "critical",
            title: `${target.name} response body mismatch`,
            message: `Expected response body to contain '${target.bodyContains}'`,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
            deepLink: target.url,
          });
        }

        if (latencyMs !== undefined) {
          if (
            target.maxLatencyCriticalMs !== undefined &&
            latencyMs > target.maxLatencyCriticalMs
          ) {
            findings.push({
              ruleId: "http_high_latency",
              entity: target.url,
              severity: "critical",
              title: `${target.name} critical latency (${latencyMs}ms)`,
              message: `Latency ${latencyMs}ms exceeded critical threshold ${target.maxLatencyCriticalMs}ms`,
              timestamp: signal.timestamp,
              signalIds: [signal.id],
              deepLink: target.url,
            });
          } else if (
            target.maxLatencyWarningMs !== undefined &&
            latencyMs > target.maxLatencyWarningMs
          ) {
            findings.push({
              ruleId: "http_high_latency",
              entity: target.url,
              severity: "warning",
              title: `${target.name} elevated latency (${latencyMs}ms)`,
              message: `Latency ${latencyMs}ms exceeded warning threshold ${target.maxLatencyWarningMs}ms`,
              timestamp: signal.timestamp,
              signalIds: [signal.id],
              deepLink: target.url,
            });
          }
        }
      }

      if (signal.kind === "tls_cert") {
        const meta = signal.metadata ?? {};
        if (typeof meta.error === "string") {
          findings.push({
            ruleId: "tls_check_error",
            entity: target.url,
            severity: "warning",
            title: `${target.name} TLS check failed`,
            message: meta.error,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
            deepLink: target.url,
          });
        } else if (typeof meta.daysRemaining === "number") {
          if (meta.daysRemaining <= target.tlsCriticalDays) {
            findings.push({
              ruleId: "tls_cert_expiring",
              entity: target.url,
              severity: "critical",
              title: `${target.name} TLS cert expires in ${meta.daysRemaining}d`,
              message: `TLS certificate expires on ${String(meta.validTo)}`,
              timestamp: signal.timestamp,
              signalIds: [signal.id],
              deepLink: target.url,
            });
          } else if (meta.daysRemaining <= target.tlsWarnDays) {
            findings.push({
              ruleId: "tls_cert_expiring",
              entity: target.url,
              severity: "warning",
              title: `${target.name} TLS cert expires in ${meta.daysRemaining}d`,
              message: `TLS certificate expires on ${String(meta.validTo)}`,
              timestamp: signal.timestamp,
              signalIds: [signal.id],
              deepLink: target.url,
            });
          }
        }
      }
    }

    return findings;
  },

  getTools(ctx) {
    const allowedTargets = new Map(ctx.scope.targets.map((t) => [t.id, t]));
    const authHeaders = ctx.connection?.authHeaders ?? {};

    return [
      definePluginTool({
        name: "http_inspect_target",
        description:
          "Perform a live read-only HTTP GET/HEAD check on a configured monitor targetId to inspect status, headers, and a compact response snippet.",
        readOnly: true,
        inputSchema: z.object({
          targetId: z.string().min(1).describe("Configured target ID on this activation"),
        }),
        async execute(input, signal) {
          const target = allowedTargets.get(input.targetId);
          if (!target) {
            throw new MoraghebError(
              "TARGET_NOT_ALLOWED",
              `Target '${input.targetId}' is not configured on activation '${ctx.activationName}'`,
            );
          }

          const startedAt = Date.now();
          const res = await fetch(target.url, {
            method: target.method,
            headers: { "user-agent": "Moragheb-Watchdog/0.1", ...authHeaders },
            signal,
          });
          const latencyMs = Date.now() - startedAt;
          const headers: Record<string, string> = {};
          res.headers.forEach((v, k) => {
            headers[k] = v;
          });
          const bodySnippet = target.method === "GET" ? (await res.text()).slice(0, 1000) : "";

          return {
            data: {
              targetId: target.id,
              url: target.url,
              status: res.status,
              latencyMs,
              headers,
              bodySnippet,
            },
            deepLink: target.url,
          };
        },
      }),
    ];
  },
});
