import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  defineChannelPlugin,
  definePluginTool,
  defineSourcePlugin,
  normalizeTimeWindow,
} from "@moragheb/plugin-sdk";
import {
  CircuitBreaker,
  CooldownGuard,
  InMemoryCoordinationStore,
  SecretVault,
  generateVaultKeyHex,
} from "@moragheb/db";
import { ConnectionManager } from "../connection-manager.js";
import { createCoreLogger } from "../logger.js";
import { WatchdogOrchestrator } from "../orchestrator.js";
import { PluginRegistry } from "../registry.js";
import type { Stage2LlmExecutor } from "../stage2-investigator.js";
import type {
  ActivationSnapshot,
  ArchivedSnapshotRow,
  SnapshotStore,
  StoredActivation,
  StoredConnection,
} from "../types.js";

function createTestHarness(options?: {
  llmExecutor?: Stage2LlmExecutor;
  snapshotStore?: SnapshotStore;
}) {
  const vault = new SecretVault(generateVaultKeyHex());
  const store = new InMemoryCoordinationStore();
  const registry = new PluginRegistry();
  const connectionManager = new ConnectionManager({ vault, store });
  const circuitBreaker = new CircuitBreaker(store, { failureThreshold: 2, cooldownMs: 60_000 });
  const cooldownGuard = new CooldownGuard(store);
  const logger = createCoreLogger("silent");

  const orchestrator = new WatchdogOrchestrator({
    registry,
    connectionManager,
    circuitBreaker,
    cooldownGuard,
    logger,
    snapshotStore: options?.snapshotStore,
    llmExecutor: options?.llmExecutor,
  });

  return { vault, store, registry, orchestrator, circuitBreaker };
}

describe("WatchdogOrchestrator", () => {
  it("exits scheduled healthy runs after Stage 1 with 0 LLM tokens", async () => {
    const llmExecutor = vi.fn<Stage2LlmExecutor>();
    const { registry, orchestrator } = createTestHarness({ llmExecutor });

    registry.registerSource(
      defineSourcePlugin({
        manifest: {
          type: "healthy-src",
          version: "0.1.0",
          category: "source",
          displayName: "Healthy Source",
          description: "Always healthy",
          requiresConnection: false,
          supportedAuthTypes: ["none"],
          capabilities: {
            supportsLive: true,
            supportsHistorical: true,
            supportsDrillDownTools: false,
          },
        },
        connectionSchema: z.object({}),
        secretSchema: z.object({}),
        activationSchema: z.object({}),
        async testConnection() {
          return { ok: true, status: "healthy", latencyMs: 1, checkedAt: new Date().toISOString() };
        },
        async collect(_ctx, window) {
          return {
            signals: [
              {
                id: "s1",
                kind: "metric",
                name: "up",
                timestamp: window.to,
                value: 1,
                labels: {},
              },
            ],
          };
        },
        evaluate() {
          return [];
        },
      }),
    );

    const now = new Date();
    const result = await orchestrator.executeRun({
      runId: "run-sched-ok",
      mode: "scheduled",
      scheduleMode: "anomaly_only",
      triggerSource: "cron",
      window: normalizeTimeWindow({
        mode: "scheduled",
        from: new Date(now.getTime() - 60_000),
        to: now,
      }),
      activations: [
        {
          id: "act-1",
          pluginType: "healthy-src",
          category: "source",
          connectionId: null,
          name: "healthy-check",
          enabled: true,
          tags: ["prod"],
          localOnlyLlm: false,
          scopeConfig: {},
          timeoutMs: 2000,
        },
      ],
      connectionsById: new Map(),
      llmConfig: { provider: "google", model: "gemini-2.5-flash" },
    });

    expect(result.stage2Executed).toBe(false);
    expect(result.overallSeverity).toBe("ok");
    expect(llmExecutor).not.toHaveBeenCalled();
  });

  it("isolates hung plugins via timeout and opens Redis circuit breaker", async () => {
    const { registry, orchestrator } = createTestHarness();

    registry.registerSource(
      defineSourcePlugin({
        manifest: {
          type: "hung-src",
          version: "0.1.0",
          category: "source",
          displayName: "Hung Source",
          description: "Hangs past timeout",
          requiresConnection: false,
          supportedAuthTypes: ["none"],
          capabilities: {
            supportsLive: true,
            supportsHistorical: false,
            supportsDrillDownTools: false,
          },
        },
        connectionSchema: z.object({}),
        secretSchema: z.object({}),
        activationSchema: z.object({}),
        async testConnection() {
          return { ok: false, status: "unhealthy", latencyMs: 50, checkedAt: new Date().toISOString() };
        },
        async collect() {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return { signals: [] };
        },
        evaluate() {
          return [];
        },
      }),
    );

    const activation: StoredActivation = {
      id: "act-hung",
      pluginType: "hung-src",
      category: "source",
      connectionId: null,
      name: "hung-monitor",
      enabled: true,
      tags: [],
      localOnlyLlm: false,
      scopeConfig: {},
      timeoutMs: 40,
    };

    const window = normalizeTimeWindow({
      mode: "scheduled",
      from: new Date(Date.now() - 60_000),
      to: new Date(),
    });

    const r1 = await orchestrator.executeRun({
      runId: "run-1",
      mode: "scheduled",
      triggerSource: "cron",
      window,
      activations: [activation],
      connectionsById: new Map(),
    });
    expect(r1.snapshots[0]?.source).toBe("error");
    expect(r1.snapshots[0]?.findings[0]?.ruleId).toBe("plugin_unhealthy");

    // Second failure hits failureThreshold: 2 and opens circuit breaker
    await orchestrator.executeRun({
      runId: "run-2",
      mode: "scheduled",
      triggerSource: "cron",
      window,
      activations: [activation],
      connectionsById: new Map(),
    });

    // Third run must short-circuit immediately via circuit breaker
    const r3 = await orchestrator.executeRun({
      runId: "run-3",
      mode: "scheduled",
      triggerSource: "cron",
      window,
      activations: [activation],
      connectionsById: new Map(),
    });
    expect(r3.snapshots[0]?.source).toBe("circuit_open");
  });

  it("fuses native historical queries with archived snapshots for live-only plugins", async () => {
    const archivedRows: ArchivedSnapshotRow[] = [
      {
        activationId: "act-http",
        windowFrom: new Date("2026-12-06T14:15:00.000Z"),
        windowTo: new Date("2026-12-06T14:20:00.000Z"),
        severity: "critical",
        signals: [
          {
            id: "http-502",
            kind: "http_probe",
            name: "checkout_status",
            timestamp: "2026-12-06T14:18:00.000Z",
            value: 502,
            labels: { url: "https://shop.example/checkout" },
          },
        ],
        findings: [
          {
            ruleId: "http_5xx",
            entity: "https://shop.example/checkout",
            severity: "critical",
            title: "HTTP 502 Bad Gateway",
            message: "Checkout returned 502",
            timestamp: "2026-12-06T14:18:00.000Z",
            signalIds: ["http-502"],
          },
        ],
        latencyMs: 32,
      },
    ];

    const snapshotStore: SnapshotStore = {
      saveSnapshot: vi.fn(async (_runId: string, _snap: ActivationSnapshot) => undefined),
      findByActivationAndWindow: vi.fn(async () => archivedRows),
    };

    const liveProbeCollect = vi.fn(async () => ({ signals: [] }));

    const llmExecutor = vi.fn<Stage2LlmExecutor>(async (input) => {
      // Verify tool call works & secret in tool output is redacted
      expect(input.tools.length).toBe(1);
      const toolOut = (await input.invokeTool(input.tools[0]!.id, { query: "{app='checkout'}" })) as {
        data: { line: string };
      };
      expect(toolOut.data.line).not.toContain("glsa_secret_leak_123456789");

      // Verify prompt contains both historical Grafana signal and archived HTTP snapshot
      expect(input.userPrompt).toContain("http_5xx");
      expect(input.userPrompt).toContain("deploy_v2_4_1");

      return {
        report: {
          severity: "critical",
          title: "Checkout 502 outage after deploy v2.4.1",
          summary: "HTTP 502s started 2m after deploy v2.4.1",
          rootCause: "OOM in checkout-api pods",
          confidence: "high",
          affectedComponents: ["checkout-api"],
          timeline: [],
          evidence: [],
          recommendations: ["Roll back v2.4.1"],
        },
        tokenUsage: { promptTokens: 400, completionTokens: 120, totalTokens: 520 },
      };
    });

    const { registry, orchestrator } = createTestHarness({ llmExecutor, snapshotStore });

    registry.registerSource(
      defineSourcePlugin({
        manifest: {
          type: "hist-grafana",
          version: "0.1.0",
          category: "source",
          displayName: "Historical Grafana",
          description: "Supports historical range queries",
          requiresConnection: false,
          supportedAuthTypes: ["none"],
          capabilities: {
            supportsLive: true,
            supportsHistorical: true,
            supportsDrillDownTools: true,
          },
        },
        connectionSchema: z.object({}),
        secretSchema: z.object({}),
        activationSchema: z.object({}),
        async testConnection() {
          return { ok: true, status: "healthy", latencyMs: 5, checkedAt: new Date().toISOString() };
        },
        async collect(_ctx, window) {
          return {
            signals: [
              {
                id: "ann-1",
                kind: "annotation",
                name: "deploy_v2_4_1",
                timestamp: window.from,
                value: "v2.4.1",
                labels: { service: "checkout-api" },
              },
            ],
          };
        },
        evaluate() {
          return [];
        },
        getTools() {
          return [
            definePluginTool({
              name: "query_loki",
              description: "Query Loki logs",
              readOnly: true,
              inputSchema: z.object({ query: z.string() }),
              async execute() {
                return {
                  data: { line: "OOMKilled token=glsa_secret_leak_123456789" },
                };
              },
            }),
          ];
        },
      }),
    );

    registry.registerSource(
      defineSourcePlugin({
        manifest: {
          type: "live-http",
          version: "0.1.0",
          category: "source",
          displayName: "Live HTTP Monitor",
          description: "Live-only probe",
          requiresConnection: false,
          supportedAuthTypes: ["none"],
          capabilities: {
            supportsLive: true,
            supportsHistorical: false,
            supportsDrillDownTools: false,
          },
        },
        connectionSchema: z.object({}),
        secretSchema: z.object({}),
        activationSchema: z.object({}),
        async testConnection() {
          return { ok: true, status: "healthy", latencyMs: 5, checkedAt: new Date().toISOString() };
        },
        collect: liveProbeCollect,
        evaluate() {
          return [];
        },
      }),
    );

    const sentReports: unknown[] = [];
    registry.registerChannel(
      defineChannelPlugin({
        manifest: {
          type: "mock-slack",
          version: "0.1.0",
          category: "channel",
          displayName: "Mock Slack",
          description: "Test channel",
          supportedAuthTypes: ["none"],
          capabilities: {
            supportsOutbound: true,
            supportsInboundWebhook: false,
            supportsInboundPolling: false,
            supportsMessageEdit: false,
            supportsThreads: true,
          },
        },
        connectionSchema: z.object({}),
        secretSchema: z.object({}),
        activationSchema: z.object({ channel: z.string() }),
        async testConnection() {
          return { ok: true, status: "healthy", latencyMs: 1, checkedAt: new Date().toISOString() };
        },
        async sendReport(_ctx, payload) {
          sentReports.push(payload);
          return { externalMessageId: "slack-ts-1" };
        },
      }),
    );

    const window = normalizeTimeWindow({
      mode: "historical",
      from: "2026-12-06T14:15:00.000Z",
      to: "2026-12-06T14:45:00.000Z",
    });

    const runReq = {
      runId: "run-forensic-1",
      mode: "historical" as const,
      triggerSource: "cli",
      prompt: "What happened during checkout outage?",
      window,
      activations: [
        {
          id: "act-graf",
          pluginType: "hist-grafana",
          category: "source" as const,
          connectionId: null,
          name: "grafana-checkout",
          enabled: true,
          tags: ["checkout"],
          localOnlyLlm: false,
          scopeConfig: {},
          timeoutMs: 2000,
        },
        {
          id: "act-http",
          pluginType: "live-http",
          category: "source" as const,
          connectionId: null,
          name: "http-checkout",
          enabled: true,
          tags: ["checkout"],
          localOnlyLlm: false,
          scopeConfig: {},
          timeoutMs: 2000,
        },
      ],
      channelActivations: [
        {
          id: "ch-slack",
          pluginType: "mock-slack",
          category: "channel" as const,
          connectionId: null,
          name: "slack-ops",
          enabled: true,
          tags: [],
          localOnlyLlm: false,
          scopeConfig: { channel: "#ops" },
          timeoutMs: 2000,
        },
      ],
      connectionsById: new Map<string, StoredConnection>(),
      llmConfig: { provider: "google" as const, model: "gemini-2.5-flash" },
    };

    const res1 = await orchestrator.executeRun(runReq);
    expect(liveProbeCollect).not.toHaveBeenCalled();
    expect(res1.stage2Executed).toBe(true);
    expect(res1.overallSeverity).toBe("critical");
    expect(res1.notificationDecision).toBe("new");
    expect(sentReports).toHaveLength(1);

    // Repeating same incident inside cooldown suppresses duplicate chat alert
    const res2 = await orchestrator.executeRun({ ...runReq, runId: "run-forensic-2" });
    expect(res2.notificationDecision).toBe("suppressed");
    expect(sentReports).toHaveLength(1);
  });
});
