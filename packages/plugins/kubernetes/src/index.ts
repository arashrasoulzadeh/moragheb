import { z } from "zod";
import {
  PluginConfigError,
  definePluginTool,
  defineSourcePlugin,
  type ConnectionContext,
  type Finding,
  type Signal,
  type TimeWindow,
} from "@moragheb/plugin-sdk";

export const K8sConnectionSchema = z.object({
  apiServerUrl: z.string().url(),
  clusterName: z.string().default("default"),
});
export type K8sConnectionConfig = z.infer<typeof K8sConnectionSchema>;

export const K8sSecretSchema = z.object({
  token: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});
export type K8sSecret = z.infer<typeof K8sSecretSchema>;

export const K8sActivationScopeSchema = z.object({
  namespace: z.string().min(1).default("default"),
  labelSelector: z.string().optional(),
  restartWarningThreshold: z.number().int().positive().default(3),
  restartCriticalThreshold: z.number().int().positive().default(10),
  includeWarningEvents: z.boolean().default(true),
  maxLogLines: z.number().int().positive().max(300).default(100),
});
export type K8sActivationScope = z.infer<typeof K8sActivationScopeSchema>;

interface K8sContainerStatus {
  name: string;
  ready?: boolean;
  restartCount?: number;
  state?: {
    waiting?: { reason?: string; message?: string };
    terminated?: { reason?: string; exitCode?: number; message?: string };
  };
  lastState?: {
    terminated?: { reason?: string; exitCode?: number; finishedAt?: string };
  };
}

interface K8sPod {
  metadata?: {
    name?: string;
    namespace?: string;
    labels?: Record<string, string>;
  };
  status?: {
    phase?: string;
    containerStatuses?: K8sContainerStatus[];
  };
}

interface K8sEvent {
  metadata?: { name?: string };
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  lastTimestamp?: string;
  eventTime?: string;
  involvedObject?: { kind?: string; name?: string };
}

const CRITICAL_CONTAINER_REASONS = new Set([
  "CrashLoopBackOff",
  "OOMKilled",
  "ImagePullBackOff",
  "ErrImagePull",
  "CreateContainerConfigError",
  "RunContainerError",
]);

class K8sHttpClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;

  constructor(conn: ConnectionContext<K8sConnectionConfig, K8sSecret>) {
    this.baseUrl = conn.config.apiServerUrl.replace(/\/$/, "");
    this.headers = {
      accept: "application/json",
      ...conn.authHeaders,
    };
  }

  private async getJson<T>(path: string, signal: AbortSignal): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "GET",
      headers: this.headers,
      signal,
    });
    if (!res.ok) {
      const preview = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`Kubernetes API GET ${path} failed (${res.status}): ${preview}`);
    }
    return (await res.json()) as T;
  }

  async checkVersion(signal: AbortSignal): Promise<{ gitVersion?: string }> {
    return this.getJson("/version", signal);
  }

  async listPods(
    namespace: string,
    labelSelector: string | undefined,
    signal: AbortSignal,
  ): Promise<K8sPod[]> {
    const params = new URLSearchParams();
    if (labelSelector) params.set("labelSelector", labelSelector);
    const qs = params.toString();
    const res = await this.getJson<{ items?: K8sPod[] }>(
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods${qs ? `?${qs}` : ""}`,
      signal,
    );
    return res.items ?? [];
  }

  async listEvents(
    namespace: string,
    fieldSelector: string | undefined,
    signal: AbortSignal,
  ): Promise<K8sEvent[]> {
    const params = new URLSearchParams();
    if (fieldSelector) params.set("fieldSelector", fieldSelector);
    const qs = params.toString();
    const res = await this.getJson<{ items?: K8sEvent[] }>(
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/events${qs ? `?${qs}` : ""}`,
      signal,
    );
    return res.items ?? [];
  }

  async getPodLogs(
    namespace: string,
    podName: string,
    options: { container?: string; tailLines: number; previous?: boolean },
    signal: AbortSignal,
  ): Promise<string> {
    const params = new URLSearchParams({
      tailLines: String(options.tailLines),
      timestamps: "true",
    });
    if (options.container) params.set("container", options.container);
    if (options.previous) params.set("previous", "true");

    const res = await fetch(
      `${this.baseUrl}/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(podName)}/log?${params.toString()}`,
      { method: "GET", headers: this.headers, signal },
    );
    if (!res.ok) {
      const preview = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`Kubernetes pod log failed (${res.status}): ${preview}`);
    }
    return (await res.text()).slice(0, 16_000);
  }
}

export const kubernetesPlugin = defineSourcePlugin({
  manifest: {
    type: "kubernetes",
    version: "0.1.0",
    category: "source",
    displayName: "Kubernetes",
    description:
      "Monitors Kubernetes pod health (CrashLoopBackOff, OOMKilled, restarts), Warning events, and namespace-scoped pod logs.",
    requiresConnection: true,
    supportedAuthTypes: ["bearer", "custom_headers", "mtls"],
    capabilities: {
      supportsLive: true,
      supportsHistorical: false,
      supportsDrillDownTools: true,
    },
  },

  connectionSchema: K8sConnectionSchema,
  secretSchema: K8sSecretSchema,
  activationSchema: K8sActivationScopeSchema,

  async testConnection(ctx) {
    const startedAt = Date.now();
    const client = new K8sHttpClient(ctx);
    try {
      const ver = await client.checkVersion(ctx.signal);
      return {
        ok: true,
        status: "healthy",
        latencyMs: Date.now() - startedAt,
        message: `Cluster ${ctx.config.clusterName} (${ver.gitVersion ?? "reachable"})`,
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
      throw new PluginConfigError("Kubernetes activation requires a Connection");
    }

    const client = new K8sHttpClient(ctx.connection);
    const ns = ctx.scope.namespace;
    const signals: Signal[] = [];

    const [podsRes, eventsRes] = await Promise.allSettled([
      client.listPods(ns, ctx.scope.labelSelector, ctx.signal),
      ctx.scope.includeWarningEvents
        ? client.listEvents(ns, "type=Warning", ctx.signal)
        : Promise.resolve([]),
    ]);

    if (podsRes.status === "fulfilled") {
      for (const pod of podsRes.value) {
        const podName = pod.metadata?.name ?? "unknown-pod";
        const phase = pod.status?.phase ?? "Unknown";
        const containers = pod.status?.containerStatuses ?? [];
        const totalRestarts = containers.reduce((sum, c) => sum + (c.restartCount ?? 0), 0);
        const reasons: string[] = [];

        for (const cs of containers) {
          if (cs.state?.waiting?.reason) reasons.push(cs.state.waiting.reason);
          if (cs.state?.terminated?.reason) reasons.push(cs.state.terminated.reason);
          if (cs.lastState?.terminated?.reason === "OOMKilled") reasons.push("OOMKilled");
        }

        const unreadyContainers = containers.filter((c) => c.ready === false).map((c) => c.name);
        signals.push({
          id: `pod:${ns}/${podName}`,
          kind: "custom",
          name: `pod/${podName}`,
          timestamp: window.to,
          value: totalRestarts,
          unit: "restarts",
          labels: {
            kind: "pod",
            namespace: ns,
            pod: podName,
            phase,
          },
          summary: `phase=${phase}, restarts=${totalRestarts}${reasons.length > 0 ? `, reasons=[${Array.from(new Set(reasons)).join(",")}]` : ""}${unreadyContainers.length > 0 ? `, unready=[${unreadyContainers.join(",")}]` : ""}`,
          metadata: {
            phase,
            totalRestarts,
            reasons: Array.from(new Set(reasons)),
            unreadyContainers,
          },
        });
      }
    }

    if (eventsRes.status === "fulfilled") {
      const fromMs = Date.parse(window.from);
      const toMs = Date.parse(window.to);
      for (const ev of eventsRes.value.slice(0, 30)) {
        const rawTs = ev.lastTimestamp ?? ev.eventTime;
        const tsMs = rawTs ? Date.parse(rawTs) : Date.now();
        if (Number.isFinite(tsMs) && (tsMs < fromMs || tsMs > toMs + 60_000)) {
          continue;
        }
        const objName = ev.involvedObject?.name ?? "unknown";
        signals.push({
          id: `event:${ev.metadata?.name ?? `${objName}-${ev.reason ?? "warn"}`}`,
          kind: "alert",
          name: `${ev.involvedObject?.kind ?? "Object"}/${objName}: ${ev.reason ?? "Warning"}`,
          timestamp: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : window.to,
          value: ev.count ?? 1,
          unit: "events",
          labels: {
            kind: "k8s_warning_event",
            namespace: ns,
            reason: ev.reason ?? "Warning",
            object: objName,
          },
          summary: ev.message?.slice(0, 300) ?? ev.reason ?? "Kubernetes Warning event",
        });
      }
    }

    return { signals };
  },

  evaluate(signals, scope) {
    const findings: Finding[] = [];

    for (const signal of signals) {
      if (signal.labels.kind === "pod") {
        const reasons = Array.isArray(signal.metadata?.reasons)
          ? (signal.metadata.reasons as string[])
          : [];
        const totalRestarts = Number(signal.metadata?.totalRestarts ?? 0);
        const phase = String(signal.metadata?.phase ?? "Unknown");
        const criticalReason = reasons.find((r) => CRITICAL_CONTAINER_REASONS.has(r));

        if (criticalReason || phase === "Failed") {
          findings.push({
            ruleId: "k8s_pod_crash",
            entity: signal.name,
            severity: "critical",
            title: `${signal.name} unhealthy (${criticalReason ?? phase})`,
            message: signal.summary ?? `Pod ${signal.name} reported ${criticalReason ?? phase}`,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
          });
        } else if (totalRestarts >= scope.restartCriticalThreshold) {
          findings.push({
            ruleId: "k8s_pod_restarts",
            entity: signal.name,
            severity: "critical",
            title: `${signal.name} restarted ${totalRestarts} times`,
            message: signal.summary ?? `Restarts >= ${scope.restartCriticalThreshold}`,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
          });
        } else if (totalRestarts >= scope.restartWarningThreshold) {
          findings.push({
            ruleId: "k8s_pod_restarts",
            entity: signal.name,
            severity: "warning",
            title: `${signal.name} restarted ${totalRestarts} times`,
            message: signal.summary ?? `Restarts >= ${scope.restartWarningThreshold}`,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
          });
        }
      }

      if (signal.labels.kind === "k8s_warning_event") {
        const reason = signal.labels.reason ?? "Warning";
        const isCritical = reason === "OOMKilling" || reason === "BackOff" || reason === "FailedScheduling";
        findings.push({
          ruleId: `k8s_event_${reason.toLowerCase()}`,
          entity: signal.labels.object ?? signal.name,
          severity: isCritical ? "critical" : "warning",
          title: `K8s Warning: ${signal.name}`,
          message: signal.summary ?? reason,
          timestamp: signal.timestamp,
          signalIds: [signal.id],
        });
      }
    }

    return findings;
  },

  getTools(ctx, _window: TimeWindow) {
    if (!ctx.connection) return [];
    const client = new K8sHttpClient(ctx.connection);
    const ns = ctx.scope.namespace;

    return [
      definePluginTool({
        name: "k8s_get_pod_logs",
        description: `Fetch bounded read-only container logs for a pod strictly inside namespace '${ns}'.`,
        readOnly: true,
        inputSchema: z.object({
          podName: z.string().min(1),
          container: z.string().optional(),
          tailLines: z.number().int().positive().max(300).optional(),
          previous: z.boolean().default(false),
        }),
        async execute(input, signal) {
          const tailLines = Math.min(input.tailLines ?? 80, ctx.scope.maxLogLines);
          const logs = await client.getPodLogs(
            ns,
            input.podName,
            { container: input.container, tailLines, previous: input.previous },
            signal,
          );
          return {
            data: { namespace: ns, podName: input.podName, tailLines, logs },
          };
        },
      }),

      definePluginTool({
        name: "k8s_list_events",
        description: `List recent Kubernetes events in namespace '${ns}' optionally filtered by involvedObject name (read-only).`,
        readOnly: true,
        inputSchema: z.object({
          objectName: z.string().optional(),
        }),
        async execute(input, signal) {
          const fieldSelector = input.objectName
            ? `involvedObject.name=${input.objectName}`
            : undefined;
          const events = await client.listEvents(ns, fieldSelector, signal);
          return {
            data: events.slice(0, 30).map((e) => ({
              type: e.type,
              reason: e.reason,
              object: `${e.involvedObject?.kind ?? ""}/${e.involvedObject?.name ?? ""}`,
              count: e.count,
              message: e.message?.slice(0, 300),
              lastTimestamp: e.lastTimestamp ?? e.eventTime,
            })),
          };
        },
      }),
    ];
  },
});
