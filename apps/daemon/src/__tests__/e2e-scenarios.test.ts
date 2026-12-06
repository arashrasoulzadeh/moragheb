import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CircuitBreaker,
  CooldownGuard,
  InMemoryCoordinationStore,
  SecretVault,
  generateVaultKeyHex,
} from "@moragheb/db";
import {
  ConnectionManager,
  WatchdogOrchestrator,
  createCoreLogger,
  type Stage2LlmExecutor,
} from "@moragheb/core";
import { ChannelGateway } from "@moragheb/channels";
import { EventStreamHub } from "../event-stream.js";
import { createDefaultRegistry } from "../plugins.js";
import { InMemoryDaemonRepository } from "../repository.js";
import { createDaemonServer } from "../server.js";
import { DaemonService } from "../service.js";

describe("Phase 7 E2E Watchdog Scenarios", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("verifies healthy 0-token schedule, synthetic outage + Loki drill-down + Slack dedup, historical forensic fusion, and localOnlyLlm", async () => {
    let simulateOutage = false;
    const slackDeliveries: unknown[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.includes("slack.com/api/chat.postMessage")) {
        slackDeliveries.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true, ts: "1765049000.001" }), { status: 200 });
      }

      if (url.includes("shop.example/health")) {
        return simulateOutage
          ? new Response("Bad Gateway", { status: 502 })
          : new Response("OK", { status: 200 });
      }

      if (url.includes("/api/alertmanager/grafana/api/v2/alerts")) {
        return new Response(
          JSON.stringify(
            simulateOutage
              ? [
                  {
                    labels: { alertname: "Checkout502Burst", team: "payments", severity: "critical" },
                    annotations: { summary: "HTTP 502 burst detected" },
                    startsAt: new Date().toISOString(),
                    status: { state: "active" },
                  },
                ]
              : [],
          ),
          { status: 200 },
        );
      }

      if (url.includes("/api/annotations")) {
        return new Response(
          JSON.stringify([
            {
              id: 7,
              time: Date.now() - 60_000,
              text: "Deployed checkout-api v3.1.0",
              tags: ["deploy"],
            },
          ]),
          { status: 200 },
        );
      }

      if (url.includes("/loki/api/v1/query_range")) {
        const ns = `${Date.now()}000000`;
        return new Response(
          JSON.stringify({
            status: "success",
            data: {
              result: [
                {
                  stream: { app: "checkout-api" },
                  values: [[ns, "ERROR panic: OOMKilled token=glsa_super_secret_must_be_redacted"]],
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({}), { status: 200 });
    });

    const llmCalls: string[] = [];
    const llmExecutor = vi.fn<Stage2LlmExecutor>(async (input) => {
      llmCalls.push(input.userPrompt);

      // Invoke Grafana Loki Stage 2 drill-down tool if available
      const lokiTool = input.tools.find((t) => t.pluginTool.name === "grafana_query_loki");
      if (lokiTool) {
        const toolResult = (await input.invokeTool(lokiTool.id, {
          expr: '{app="checkout-api"} |= "ERROR"',
        })) as { data: { entries: Array<{ line: string }> }; deepLink?: string };
        expect(toolResult.deepLink).toContain("https://grafana.internal/explore");
        expect(toolResult.data.entries[0]?.line).not.toContain("glsa_super_secret");
      }

      return {
        report: {
          severity: "critical",
          title: "Checkout 502 outage after v3.1.0 deploy",
          summary: "HTTP 502s correlated with Grafana Checkout502Burst alert and Loki OOM errors.",
          rootCause: "checkout-api v3.1.0 OOMKilled under load",
          confidence: "high",
          affectedComponents: ["checkout-api"],
          timeline: [],
          evidence: [
            {
              source: "grafana-payments",
              summary: "Loki OOMKilled errors after deploy v3.1.0",
              deepLink: "https://grafana.internal/explore",
            },
          ],
          recommendations: ["Roll back checkout-api to v3.0.9"],
        },
        tokenUsage: { promptTokens: 300, completionTokens: 110, totalTokens: 410 },
      };
    });

    const vault = new SecretVault(generateVaultKeyHex());
    const coordStore = new InMemoryCoordinationStore();
    const registry = createDefaultRegistry();
    const repo = new InMemoryDaemonRepository(vault);
    const logger = createCoreLogger("silent");
    const connectionManager = new ConnectionManager({ vault, store: coordStore });
    const orchestrator = new WatchdogOrchestrator({
      registry,
      connectionManager,
      circuitBreaker: new CircuitBreaker(coordStore),
      cooldownGuard: new CooldownGuard(coordStore),
      logger,
      snapshotStore: repo,
      llmExecutor,
    });
    const service = new DaemonService({
      repo,
      registry,
      connectionManager,
      orchestrator,
      channelGateway: new ChannelGateway(coordStore, repo),
      eventHub: new EventStreamHub(),
      vault,
      logger,
      defaultLlm: { provider: "google", model: "gemini-2.5-flash" },
    });
    const app = await createDaemonServer({ service, logger: false });

    // Setup shared Connections & Activations
    const grafConn = (
      await app.inject({
        method: "POST",
        url: "/api/connections",
        payload: {
          pluginType: "grafana",
          category: "source",
          name: "prod-grafana",
          authType: "bearer",
          config: { baseUrl: "https://grafana.internal" },
          secret: { token: "glsa_live_token" },
        },
      })
    ).json() as { id: string };

    const slackConn = (
      await app.inject({
        method: "POST",
        url: "/api/connections",
        payload: {
          pluginType: "slack",
          category: "channel",
          name: "ops-slack",
          authType: "bearer",
          config: { apiBaseUrl: "https://slack.com/api" },
          secret: { botToken: "xoxb-ops" },
        },
      })
    ).json() as { id: string };

    const grafAct = (
      await app.inject({
        method: "POST",
        url: "/api/activations",
        payload: {
          pluginType: "grafana",
          category: "source",
          connectionId: grafConn.id,
          name: "grafana-payments",
          tags: ["payments"],
          scopeConfig: {
            alertLabels: { team: "payments" },
            lokiDatasourceUid: "loki-main",
          },
        },
      })
    ).json() as { id: string };

    const httpAct = (
      await app.inject({
        method: "POST",
        url: "/api/activations",
        payload: {
          pluginType: "http-monitor",
          category: "source",
          name: "http-shop",
          tags: ["payments"],
          scopeConfig: {
            targets: [{ id: "shop", name: "Shop", url: "https://shop.example/health" }],
          },
        },
      })
    ).json() as { id: string };

    const slackAct = (
      await app.inject({
        method: "POST",
        url: "/api/activations",
        payload: {
          pluginType: "slack",
          category: "channel",
          connectionId: slackConn.id,
          name: "slack-payments",
          scopeConfig: { channelId: "C_PAYMENTS" },
        },
      })
    ).json() as { id: string };

    const sched = (
      await app.inject({
        method: "POST",
        url: "/api/schedules",
        payload: {
          name: "payments-every-1m",
          cron: "* * * * *",
          targetActivationIds: [grafAct.id, httpAct.id],
          mode: "anomaly_only",
          channelActivationIds: [slackAct.id],
        },
      })
    ).json() as { id: string };

    // SCENARIO 1: Healthy scheduled sweep -> 0 LLM tokens, 0 Slack messages
    const healthyRes = (
      await app.inject({ method: "POST", url: `/api/schedules/${sched.id}/trigger` })
    ).json() as { stage2Executed: boolean; overallSeverity: string; durationMs: number };
    expect(healthyRes.stage2Executed).toBe(false);
    expect(healthyRes.overallSeverity).toBe("ok");
    expect(healthyRes.durationMs).toBeLessThan(2000);
    expect(llmExecutor).not.toHaveBeenCalled();
    expect(slackDeliveries).toHaveLength(0);

    // SCENARIO 2: Synthetic outage -> Stage 1 anomaly -> Stage 2 Loki tool -> Slack alert (deduplicated)
    const outageStart = new Date(Date.now() - 5000).toISOString();
    simulateOutage = true;

    const outageRes1 = (
      await app.inject({ method: "POST", url: `/api/schedules/${sched.id}/trigger` })
    ).json() as {
      stage2Executed: boolean;
      overallSeverity: string;
      notificationDecision: string;
      incident?: { id: string };
    };
    expect(outageRes1.stage2Executed).toBe(true);
    expect(outageRes1.overallSeverity).toBe("critical");
    expect(outageRes1.notificationDecision).toBe("new");
    expect(slackDeliveries).toHaveLength(1);

    // Verify notification delivery audit log was persisted
    const delivRes = await app.inject({
      method: "GET",
      url: `/api/incidents/${outageRes1.incident!.id}/deliveries`,
    });
    expect(delivRes.statusCode).toBe(200);
    const delivBody = delivRes.json() as {
      deliveries: Array<{ status: string; externalMessageId: string }>;
    };
    expect(delivBody.deliveries).toHaveLength(1);
    expect(delivBody.deliveries[0]?.status).toBe("sent");
    expect(delivBody.deliveries[0]?.externalMessageId).toBe("1765049000.001");

    // Repeating inside cooldown suppresses duplicate Slack spam
    const outageRes2 = (
      await app.inject({ method: "POST", url: `/api/schedules/${sched.id}/trigger` })
    ).json() as { notificationDecision: string };
    expect(outageRes2.notificationDecision).toBe("suppressed");
    expect(slackDeliveries).toHaveLength(1);

    const outageEnd = new Date(Date.now() + 5000).toISOString();

    // SCENARIO 3: Outage ends (HTTP is 200 OK now), run Specific-Time Forensics over the outage window
    simulateOutage = false;
    const forensicRes = (
      await app.inject({
        method: "POST",
        url: "/api/runs/analyze",
        payload: {
          from: outageStart,
          to: outageEnd,
          prompt: "Postmortem for checkout outage",
          tags: ["payments"],
        },
      })
    ).json() as {
      snapshots: Array<{ activationName: string; source: string; severity: string }>;
      stage2Executed: boolean;
    };

    const httpForensic = forensicRes.snapshots.find((s) => s.activationName === "http-shop");
    const grafForensic = forensicRes.snapshots.find((s) => s.activationName === "grafana-payments");
    expect(httpForensic?.source).toBe("archived_snapshot");
    expect(httpForensic?.severity).toBe("critical"); // Retrieved historical 502 even though live is now 200 OK!
    expect(grafForensic?.source).toBe("historical_query");

    // SCENARIO 4: localOnlyLlm blocks cloud LLM (403) and allows Ollama
    await app.inject({
      method: "POST",
      url: "/api/activations",
      payload: {
        pluginType: "http-monitor",
        category: "source",
        name: "pci-vault-probe",
        tags: ["pci"],
        localOnlyLlm: true,
        scopeConfig: {
          targets: [{ id: "pci", name: "PCI", url: "https://shop.example/health" }],
        },
      },
    });

    const blockedCloud = await app.inject({
      method: "POST",
      url: "/api/runs/ask",
      payload: { prompt: "check pci", tags: ["pci"] },
    });
    expect(blockedCloud.statusCode).toBe(403);

    const ollamaConn = (
      await app.inject({
        method: "POST",
        url: "/api/connections",
        payload: {
          pluginType: "ollama",
          category: "llm",
          name: "local-ollama",
          authType: "none",
          config: { model: "qwen2.5:14b", baseUrl: "http://localhost:11434/v1", isLocal: true },
        },
      })
    ).json() as { id: string };

    const allowedLocal = await app.inject({
      method: "POST",
      url: "/api/runs/ask",
      payload: { prompt: "check pci", tags: ["pci"], llmConnectionId: ollamaConn.id },
    });
    expect(allowedLocal.statusCode).toBe(200);

    await app.close();
  });
});
