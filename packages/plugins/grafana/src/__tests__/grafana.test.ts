import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeTimeWindow } from "@moragheb/plugin-sdk";
import { createNoopLogger, runSourcePluginContractTests } from "@moragheb/plugin-sdk/testing";
import { grafanaPlugin } from "../plugin.js";

function mockGrafanaFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input.toString();

    if (url.includes("/api/health")) {
      return new Response(JSON.stringify({ database: "ok", version: "11.3.0" }), { status: 200 });
    }
    if (url.includes("/api/alertmanager/grafana/api/v2/alerts")) {
      return new Response(
        JSON.stringify([
          {
            labels: { alertname: "PaymentsHigh5xx", team: "payments", severity: "critical" },
            annotations: { summary: "5xx rate > 5% on checkout" },
            startsAt: "2026-12-06T14:16:00.000Z",
            status: { state: "active" },
          },
          {
            labels: { alertname: "InfraDiskWarn", team: "infra", severity: "warning" },
            annotations: { summary: "Disk 85%" },
            startsAt: "2026-12-06T14:17:00.000Z",
            status: { state: "active" },
          },
        ]),
        { status: 200 },
      );
    }
    if (url.includes("/api/annotations")) {
      return new Response(
        JSON.stringify([
          {
            id: 99,
            time: Date.parse("2026-12-06T14:15:00.000Z"),
            text: "Deployed checkout-api v2.4.1",
            tags: ["deploy", "payments"],
            dashboardUID: "pay-overview",
          },
        ]),
        { status: 200 },
      );
    }
    if (url.includes("/api/v1/query_range")) {
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            result: [
              {
                metric: { service: "checkout-api" },
                values: [
                  [1796566500, "0.02"],
                  [1796566560, "0.14"],
                ],
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/loki/api/v1/query_range")) {
      const ns = `${Date.parse("2026-12-06T14:16:30.000Z")}000000`;
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            result: [
              {
                stream: { app: "checkout-api" },
                values: [
                  [ns, "ERROR OutOfMemoryError while processing payment"],
                  [ns, "ERROR upstream connection reset"],
                ],
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/api/search")) {
      return new Response(
        JSON.stringify([{ uid: "pay-overview", title: "Payments Overview", folderTitle: "Payments" }]),
        { status: 200 },
      );
    }

    return new Response("Not Found", { status: 404 });
  });
}

describe("@moragheb/plugin-grafana", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes @moragheb/plugin-sdk SourcePlugin contract tests", async () => {
    mockGrafanaFetch();

    const report = await runSourcePluginContractTests({
      plugin: grafanaPlugin,
      connectionConfig: { baseUrl: "https://grafana.internal", orgId: 1 },
      secret: { token: "glsa_test_token" },
      authHeaders: { authorization: "Bearer glsa_test_token" },
      scope: {
        folderUids: [],
        dashboardUids: [],
        alertLabels: { team: "payments" },
        annotationTags: ["deploy"],
        prometheusDatasourceUid: "prom-main",
        lokiDatasourceUid: "loki-main",
        metricChecks: [
          {
            id: "err_rate",
            name: "Checkout Error Rate",
            expr: "sum(rate(http_5xx[5m]))",
            comparator: "gt",
            thresholdWarning: 0.05,
            thresholdCritical: 0.1,
            unit: "ratio",
          },
        ],
        logChecks: [
          {
            id: "checkout_errors",
            name: "Checkout Error Logs",
            expr: '{app="checkout-api"} |= "ERROR"',
            errorCountWarning: 1,
            errorCountCritical: 10,
          },
        ],
        includeAlerts: true,
        includeAnnotations: true,
        maxLogLines: 50,
        maxMetricPoints: 60,
      },
    });

    expect(report.passed).toBe(true);
  });

  it("scopes alerts & Stage 2 tools cleanly per activation sharing one Grafana Connection", async () => {
    mockGrafanaFetch();

    const window = normalizeTimeWindow({
      mode: "historical",
      from: "2026-12-06T14:15:00.000Z",
      to: "2026-12-06T14:30:00.000Z",
    });

    const actCtx = {
      runId: "run-1",
      activationId: "act-payments",
      activationName: "grafana-payments",
      pluginType: "grafana",
      tags: ["payments"],
      localOnlyLlm: false,
      scope: grafanaPlugin.activationSchema.parse({
        alertLabels: { team: "payments" },
        prometheusDatasourceUid: "prom-main",
        lokiDatasourceUid: "loki-main",
        metricChecks: [
          {
            id: "err_rate",
            name: "Checkout Error Rate",
            expr: "sum(rate(http_5xx[5m]))",
            thresholdCritical: 0.1,
          },
        ],
      }),
      connection: {
        connectionId: "conn-prod-grafana",
        connectionName: "prod-grafana-auth",
        pluginType: "grafana",
        authType: "bearer" as const,
        config: { baseUrl: "https://grafana.internal" },
        secret: { token: "glsa_token" },
        authHeaders: { authorization: "Bearer glsa_token" },
        signal: new AbortController().signal,
        logger: createNoopLogger(),
      },
      signal: new AbortController().signal,
      logger: createNoopLogger(),
    };

    const collected = await grafanaPlugin.collect(actCtx, window);
    // Only payments alert included; infra alert filtered out by alertLabels
    const alertSignals = collected.signals.filter((s) => s.kind === "alert");
    expect(alertSignals).toHaveLength(1);
    expect(alertSignals[0]?.name).toBe("PaymentsHigh5xx");

    const findings = grafanaPlugin.evaluate(collected.signals, actCtx.scope);
    expect(findings.some((f) => f.ruleId === "grafana_alert_firing" && f.severity === "critical")).toBe(true);
    expect(findings.some((f) => f.ruleId === "grafana_metric_err_rate" && f.severity === "critical")).toBe(true);

    // Verify Stage 2 read-only Loki tool returns entries and Grafana Explore deepLink
    const tools = grafanaPlugin.getTools!(actCtx, window);
    const lokiTool = tools.find((t) => t.name === "grafana_query_loki");
    expect(lokiTool).toBeDefined();
    const lokiRes = await lokiTool!.execute(
      { expr: '{app="checkout-api"} |= "ERROR"' },
      new AbortController().signal,
    );
    expect(lokiRes.deepLink).toContain("https://grafana.internal/explore");
    expect((lokiRes.data as { count: number }).count).toBe(2);
  });
});
