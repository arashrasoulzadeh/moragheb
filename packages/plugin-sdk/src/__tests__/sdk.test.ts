import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  compareSeverity,
  defineChannelPlugin,
  definePluginTool,
  defineSourcePlugin,
  expandWindowWithPreMargin,
  isAnomalousSeverity,
  maxSeverity,
  normalizeTimeWindow,
} from "../index.js";
import {
  runChannelPluginContractTests,
  runSourcePluginContractTests,
} from "../testing/contract.js";

describe("@moragheb/plugin-sdk", () => {
  it("normalizes and validates TimeWindow ordering", () => {
    const win = normalizeTimeWindow({
      mode: "historical",
      from: "2026-12-06T14:00:00.000Z",
      to: "2026-12-06T14:30:00.000Z",
    });

    expect(win.mode).toBe("historical");
    const expanded = expandWindowWithPreMargin(win, 10 * 60 * 1000);
    expect(expanded.from).toBe("2026-12-06T13:50:00.000Z");
    expect(expanded.to).toBe("2026-12-06T14:30:00.000Z");

    expect(() =>
      normalizeTimeWindow({
        mode: "historical",
        from: "2026-12-06T15:00:00.000Z",
        to: "2026-12-06T14:00:00.000Z",
      }),
    ).toThrow();
  });

  it("ranks severities accurately", () => {
    expect(compareSeverity("critical", "warning")).toBeGreaterThan(0);
    expect(maxSeverity(["ok", "info", "warning", "ok"])).toBe("warning");
    expect(isAnomalousSeverity("ok")).toBe(false);
    expect(isAnomalousSeverity("info")).toBe(false);
    expect(isAnomalousSeverity("warning")).toBe(true);
    expect(isAnomalousSeverity("critical")).toBe(true);
  });

  it("validates a compliant SourcePlugin via contract harness", async () => {
    const sampleSource = defineSourcePlugin({
      manifest: {
        type: "sample-source",
        version: "0.1.0",
        category: "source",
        displayName: "Sample Source",
        description: "Test fixture source plugin",
        requiresConnection: true,
        supportedAuthTypes: ["bearer"],
        capabilities: {
          supportsLive: true,
          supportsHistorical: true,
          supportsDrillDownTools: true,
        },
      },
      connectionSchema: z.object({ baseUrl: z.string().url() }),
      secretSchema: z.object({ token: z.string().min(1) }),
      activationSchema: z.object({ service: z.string().min(1) }),
      async testConnection() {
        return {
          ok: true,
          status: "healthy",
          latencyMs: 12,
          checkedAt: new Date().toISOString(),
        };
      },
      async collect(ctx, window) {
        return {
          signals: [
            {
              id: "sig-1",
              kind: "metric",
              name: "error_rate",
              timestamp: window.to,
              value: 0.05,
              unit: "ratio",
              labels: { service: ctx.scope.service },
            },
          ],
        };
      },
      evaluate(signals) {
        return signals.map((s) => ({
          ruleId: "high_error_rate",
          entity: s.labels.service ?? "unknown",
          severity: "warning",
          title: "Elevated error rate",
          message: "Error rate exceeded 1%",
          timestamp: s.timestamp,
          signalIds: [s.id],
        }));
      },
      getTools() {
        return [
          definePluginTool({
            name: "sample_query_logs",
            description: "Query recent logs",
            readOnly: true,
            inputSchema: z.object({ limit: z.number().int().positive().max(100) }),
            async execute(input) {
              return { data: { lines: [], limit: input.limit } };
            },
          }),
        ];
      },
    });

    const report = await runSourcePluginContractTests({
      plugin: sampleSource,
      connectionConfig: { baseUrl: "https://example.internal" },
      secret: { token: "secret-token" },
      scope: { service: "payments" },
    });

    expect(report.passed).toBe(true);
    expect(report.checks.every((c) => c.ok)).toBe(true);
  });

  it("validates a compliant ChannelPlugin via contract harness", async () => {
    const sampleChannel = defineChannelPlugin({
      manifest: {
        type: "sample-chat",
        version: "0.1.0",
        category: "channel",
        displayName: "Sample Chat",
        description: "Test fixture channel plugin",
        supportedAuthTypes: ["bearer"],
        capabilities: {
          supportsOutbound: true,
          supportsInboundWebhook: true,
          supportsInboundPolling: false,
          supportsMessageEdit: true,
          supportsThreads: true,
        },
      },
      connectionSchema: z.object({ apiBaseUrl: z.string().url() }),
      secretSchema: z.object({ botToken: z.string().min(1) }),
      activationSchema: z.object({ chatId: z.string().min(1) }),
      async testConnection() {
        return {
          ok: true,
          status: "healthy",
          latencyMs: 8,
          checkedAt: new Date().toISOString(),
        };
      },
      async sendReport() {
        return { externalMessageId: "msg-123", externalThreadId: "thr-123" };
      },
    });

    const now = new Date().toISOString();
    const report = await runChannelPluginContractTests({
      plugin: sampleChannel,
      connectionConfig: { apiBaseUrl: "https://chat.internal" },
      secret: { botToken: "bot-secret" },
      scope: { chatId: "room-ops" },
      sampleReport: {
        runId: "run-1",
        mode: "live",
        window: { mode: "live", from: now, to: now },
        report: {
          severity: "warning",
          title: "Checkout latency spike",
          summary: "p95 latency rose above 800ms",
          rootCause: "DB connection pool saturation",
          confidence: "high",
          affectedComponents: ["checkout-api"],
          timeline: [],
          evidence: [],
          recommendations: ["Inspect pgBouncer saturation"],
        },
      },
    });

    expect(report.passed).toBe(true);
  });
});
