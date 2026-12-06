import { z } from "zod";
import {
  PluginConfigError,
  definePluginTool,
  defineSourcePlugin,
  type Finding,
  type Severity,
  type Signal,
} from "@moragheb/plugin-sdk";
import { GrafanaHttpClient, buildGrafanaExploreLink } from "./client.js";
import {
  GrafanaActivationScopeSchema,
  GrafanaConnectionSchema,
  GrafanaSecretSchema,
  type GrafanaActivationScope,
} from "./schemas.js";

function matchesAlertLabels(
  alertLabels: Record<string, string>,
  requiredLabels: Record<string, string>,
): boolean {
  for (const [key, value] of Object.entries(requiredLabels)) {
    if (alertLabels[key] !== value) {
      return false;
    }
  }
  return true;
}

function mapAlertSeverity(labels: Record<string, string>, state?: string): Severity {
  if (state === "pending") return "warning";
  const raw = (labels.severity ?? "").toLowerCase();
  if (raw === "critical" || raw === "page" || raw === "p1" || raw === "error") {
    return "critical";
  }
  if (raw === "warning" || raw === "warn" || raw === "p2") {
    return "warning";
  }
  if (raw === "info") {
    return "info";
  }
  return "critical";
}

export const grafanaPlugin = defineSourcePlugin({
  manifest: {
    type: "grafana",
    version: "0.1.0",
    category: "source",
    displayName: "Grafana",
    description:
      "Monitors Grafana Unified Alerts, annotations, Prometheus metrics, and Loki logs across live and historical windows.",
    requiresConnection: true,
    supportedAuthTypes: ["bearer", "api_key", "basic", "oauth2", "custom_headers", "mtls"],
    capabilities: {
      supportsLive: true,
      supportsHistorical: true,
      supportsDrillDownTools: true,
    },
  },

  connectionSchema: GrafanaConnectionSchema,
  secretSchema: GrafanaSecretSchema,
  activationSchema: GrafanaActivationScopeSchema,

  async testConnection(ctx) {
    const startedAt = Date.now();
    const client = new GrafanaHttpClient(ctx);
    try {
      const health = await client.checkHealth(ctx.signal);
      return {
        ok: true,
        status: health.database === "ok" ? "healthy" : "degraded",
        latencyMs: Date.now() - startedAt,
        message: health.version ? `Grafana ${health.version}` : "Connected",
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
      throw new PluginConfigError("Grafana activation requires a configured Connection");
    }

    const client = new GrafanaHttpClient(ctx.connection);
    const baseUrl = ctx.connection.config.baseUrl.replace(/\/$/, "");
    const scope = ctx.scope;
    const signals: Signal[] = [];
    const errors: string[] = [];

    const tasks: Array<Promise<void>> = [];

    // 1. Unified Alerting active alerts
    if (scope.includeAlerts) {
      tasks.push(
        client
          .listAlerts(ctx.signal)
          .then((alerts) => {
            const filtered = alerts.filter((a) =>
              matchesAlertLabels(a.labels ?? {}, scope.alertLabels),
            );
            for (let i = 0; i < filtered.length; i++) {
              const alert = filtered[i]!;
              const alertName = alert.labels.alertname ?? `grafana-alert-${i + 1}`;
              signals.push({
                id: `alert:${alertName}:${i}`,
                kind: "alert",
                name: alertName,
                timestamp: alert.startsAt ?? window.to,
                value: alert.status?.state ?? "active",
                labels: alert.labels ?? {},
                summary: alert.annotations?.summary ?? alert.annotations?.description,
                deepLink:
                  alert.generatorURL && alert.generatorURL.startsWith("http")
                    ? alert.generatorURL
                    : `${baseUrl}/alerting/list`,
                metadata: {
                  state: alert.status?.state ?? "active",
                  annotations: alert.annotations ?? {},
                },
              });
            }
          })
          .catch((err) => {
            errors.push(`alerts: ${err instanceof Error ? err.message : String(err)}`);
          }),
      );
    }

    // 2. Deploy / incident annotations within [from, to]
    if (scope.includeAnnotations) {
      tasks.push(
        client
          .listAnnotations(window, scope.annotationTags, ctx.signal)
          .then((annotations) => {
            for (const ann of annotations) {
              signals.push({
                id: `annotation:${ann.id}`,
                kind: "annotation",
                name: ann.tags?.[0] ?? "annotation",
                timestamp: new Date(ann.time).toISOString(),
                value: ann.text,
                labels: {
                  tags: (ann.tags ?? []).join(","),
                  ...(ann.dashboardUID ? { dashboardUid: ann.dashboardUID } : {}),
                },
                summary: ann.text,
                deepLink: ann.dashboardUID ? `${baseUrl}/d/${ann.dashboardUID}` : undefined,
              });
            }
          })
          .catch((err) => {
            errors.push(`annotations: ${err instanceof Error ? err.message : String(err)}`);
          }),
      );
    }

    // 3. Configured PromQL health checks
    for (const check of scope.metricChecks) {
      const dsUid = check.datasourceUid ?? scope.prometheusDatasourceUid;
      if (!dsUid) {
        errors.push(`metricCheck '${check.id}': missing datasourceUid`);
        continue;
      }
      tasks.push(
        client
          .queryPrometheusRange(dsUid, check.expr, window, scope.maxMetricPoints, ctx.signal)
          .then((series) => {
            const deepLink = buildGrafanaExploreLink(baseUrl, dsUid, check.expr, window);
            const primary = series[0];
            const value = primary?.latestValue ?? null;
            signals.push({
              id: `metric:${check.id}`,
              kind: "metric",
              name: check.name,
              timestamp: window.to,
              value,
              unit: check.unit,
              labels: {
                checkId: check.id,
                datasourceUid: dsUid,
                ...(primary?.metric ?? {}),
              },
              summary:
                primary !== undefined
                  ? `latest=${primary.latestValue}, max=${primary.maxValue}, min=${primary.minValue} (${series.length} series)`
                  : "No metric data returned in window",
              deepLink,
              metadata: {
                checkId: check.id,
                expr: check.expr,
                seriesCount: series.length,
                maxValue: primary?.maxValue ?? null,
                minValue: primary?.minValue ?? null,
              },
            });
          })
          .catch((err) => {
            errors.push(`metricCheck '${check.id}': ${err instanceof Error ? err.message : String(err)}`);
          }),
      );
    }

    // 4. Configured Loki log error checks
    for (const check of scope.logChecks) {
      const dsUid = check.datasourceUid ?? scope.lokiDatasourceUid;
      if (!dsUid) {
        errors.push(`logCheck '${check.id}': missing datasourceUid`);
        continue;
      }
      tasks.push(
        client
          .queryLokiRange(dsUid, check.expr, window, scope.maxLogLines, ctx.signal)
          .then((entries) => {
            const deepLink = buildGrafanaExploreLink(baseUrl, dsUid, check.expr, window);
            signals.push({
              id: `log:${check.id}`,
              kind: "log_summary",
              name: check.name,
              timestamp: entries[0]?.timestamp ?? window.to,
              value: entries.length,
              unit: "lines",
              labels: { checkId: check.id, datasourceUid: dsUid },
              summary:
                entries.length > 0
                  ? `${entries.length} matching log lines (latest: ${entries[0]!.line.slice(0, 160)})`
                  : "0 matching log lines",
              deepLink,
              metadata: {
                checkId: check.id,
                expr: check.expr,
                sampleLines: entries.slice(0, 5).map((e) => ({
                  timestamp: e.timestamp,
                  line: e.line.slice(0, 300),
                })),
              },
            });
          })
          .catch((err) => {
            errors.push(`logCheck '${check.id}': ${err instanceof Error ? err.message : String(err)}`);
          }),
      );
    }

    await Promise.allSettled(tasks);

    return {
      signals,
      metadata: errors.length > 0 ? { partialErrors: errors } : undefined,
    };
  },

  evaluate(signals, scope: GrafanaActivationScope) {
    const findings: Finding[] = [];
    const metricCheckById = new Map(scope.metricChecks.map((c) => [c.id, c]));
    const logCheckById = new Map(scope.logChecks.map((c) => [c.id, c]));

    for (const signal of signals) {
      if (signal.kind === "alert") {
        const state = typeof signal.value === "string" ? signal.value : "active";
        const severity = mapAlertSeverity(signal.labels, state);
        findings.push({
          ruleId: "grafana_alert_firing",
          entity: signal.name,
          severity,
          title: `Grafana alert '${signal.name}' (${state})`,
          message: signal.summary ?? `Alert ${signal.name} is ${state}`,
          timestamp: signal.timestamp,
          signalIds: [signal.id],
          deepLink: signal.deepLink,
          metadata: signal.metadata,
        });
        continue;
      }

      if (signal.kind === "metric") {
        const checkId = signal.labels.checkId;
        const check = checkId ? metricCheckById.get(checkId) : undefined;
        if (!check || typeof signal.value !== "number") continue;

        const breached = (threshold: number | undefined): boolean => {
          if (threshold === undefined) return false;
          return check.comparator === "gt"
            ? (signal.value as number) > threshold
            : (signal.value as number) < threshold;
        };

        if (breached(check.thresholdCritical)) {
          findings.push({
            ruleId: `grafana_metric_${check.id}`,
            entity: check.name,
            severity: "critical",
            title: `${check.name} breached critical threshold`,
            message: `Value ${signal.value}${check.unit ? ` ${check.unit}` : ""} ${check.comparator === "gt" ? ">" : "<"} ${check.thresholdCritical}`,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
            deepLink: signal.deepLink,
          });
        } else if (breached(check.thresholdWarning)) {
          findings.push({
            ruleId: `grafana_metric_${check.id}`,
            entity: check.name,
            severity: "warning",
            title: `${check.name} breached warning threshold`,
            message: `Value ${signal.value}${check.unit ? ` ${check.unit}` : ""} ${check.comparator === "gt" ? ">" : "<"} ${check.thresholdWarning}`,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
            deepLink: signal.deepLink,
          });
        }
        continue;
      }

      if (signal.kind === "log_summary") {
        const checkId = signal.labels.checkId;
        const check = checkId ? logCheckById.get(checkId) : undefined;
        if (!check || typeof signal.value !== "number") continue;

        if (check.errorCountCritical !== undefined && signal.value >= check.errorCountCritical) {
          findings.push({
            ruleId: `grafana_log_${check.id}`,
            entity: check.name,
            severity: "critical",
            title: `${check.name}: ${signal.value} matching log lines`,
            message: signal.summary ?? `Matched ${signal.value} log lines (>= ${check.errorCountCritical})`,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
            deepLink: signal.deepLink,
          });
        } else if (check.errorCountWarning !== undefined && signal.value >= check.errorCountWarning) {
          findings.push({
            ruleId: `grafana_log_${check.id}`,
            entity: check.name,
            severity: "warning",
            title: `${check.name}: ${signal.value} matching log lines`,
            message: signal.summary ?? `Matched ${signal.value} log lines (>= ${check.errorCountWarning})`,
            timestamp: signal.timestamp,
            signalIds: [signal.id],
            deepLink: signal.deepLink,
          });
        }
      }
    }

    return findings;
  },

  getTools(ctx, window) {
    if (!ctx.connection) {
      return [];
    }

    const client = new GrafanaHttpClient(ctx.connection);
    const baseUrl = ctx.connection.config.baseUrl.replace(/\/$/, "");
    const scope = ctx.scope;

    return [
      definePluginTool({
        name: "grafana_list_dashboards",
        description: "List Grafana dashboards within this activation's configured folders/scope.",
        readOnly: true,
        inputSchema: z.object({
          query: z.string().optional().describe("Optional dashboard title search string"),
          limit: z.number().int().positive().max(50).optional(),
        }),
        async execute(input, signal) {
          const hits = await client.searchDashboards(
            {
              query: input.query,
              folderUids: scope.folderUids,
              limit: input.limit ?? 20,
            },
            signal,
          );
          const filtered =
            scope.dashboardUids.length > 0
              ? hits.filter((h) => scope.dashboardUids.includes(h.uid))
              : hits;
          return {
            data: filtered.map((d) => ({
              uid: d.uid,
              title: d.title,
              folderTitle: d.folderTitle,
              tags: d.tags ?? [],
              url: `${baseUrl}/d/${d.uid}`,
            })),
          };
        },
      }),

      definePluginTool({
        name: "grafana_query_prometheus",
        description: `Run a read-only PromQL range query scoped strictly to [${window.from} .. ${window.to}].`,
        readOnly: true,
        inputSchema: z.object({
          expr: z.string().min(1).describe("PromQL expression"),
          datasourceUid: z.string().min(1).optional(),
          maxPoints: z.number().int().positive().max(120).optional(),
        }),
        async execute(input, signal) {
          const dsUid = input.datasourceUid ?? scope.prometheusDatasourceUid;
          if (!dsUid) {
            throw new PluginConfigError(
              "No Prometheus datasourceUid provided or configured on activation",
            );
          }
          const series = await client.queryPrometheusRange(
            dsUid,
            input.expr,
            window,
            input.maxPoints ?? scope.maxMetricPoints,
            signal,
          );
          return {
            data: { window, series },
            deepLink: buildGrafanaExploreLink(baseUrl, dsUid, input.expr, window),
          };
        },
      }),

      definePluginTool({
        name: "grafana_query_loki",
        description: `Run a read-only LogQL log query scoped strictly to [${window.from} .. ${window.to}].`,
        readOnly: true,
        inputSchema: z.object({
          expr: z.string().min(1).describe("LogQL stream selector and filter"),
          datasourceUid: z.string().min(1).optional(),
          limit: z.number().int().positive().max(200).optional(),
        }),
        async execute(input, signal) {
          const dsUid = input.datasourceUid ?? scope.lokiDatasourceUid;
          if (!dsUid) {
            throw new PluginConfigError(
              "No Loki datasourceUid provided or configured on activation",
            );
          }
          const boundedLimit = Math.min(input.limit ?? 50, scope.maxLogLines);
          const entries = await client.queryLokiRange(
            dsUid,
            input.expr,
            window,
            boundedLimit,
            signal,
          );
          return {
            data: { window, count: entries.length, entries },
            deepLink: buildGrafanaExploreLink(baseUrl, dsUid, input.expr, window),
            truncated: entries.length >= boundedLimit,
          };
        },
      }),

      definePluginTool({
        name: "grafana_get_annotations",
        description: `Fetch Grafana deployment/incident annotations within [${window.from} .. ${window.to}].`,
        readOnly: true,
        inputSchema: z.object({
          tags: z.array(z.string()).optional(),
        }),
        async execute(input, signal) {
          const annotations = await client.listAnnotations(
            window,
            input.tags ?? scope.annotationTags,
            signal,
          );
          return {
            data: annotations.map((a) => ({
              id: a.id,
              timestamp: new Date(a.time).toISOString(),
              text: a.text,
              tags: a.tags ?? [],
              dashboardUid: a.dashboardUID,
            })),
          };
        },
      }),
    ];
  },
});
