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

async function createTestApp(llmExecutor?: Stage2LlmExecutor) {
  const vault = new SecretVault(generateVaultKeyHex());
  const coordStore = new InMemoryCoordinationStore();
  const registry = createDefaultRegistry();
  const repo = new InMemoryDaemonRepository(vault);
  const logger = createCoreLogger("silent");
  const connectionManager = new ConnectionManager({ vault, store: coordStore });
  const circuitBreaker = new CircuitBreaker(coordStore);
  const cooldownGuard = new CooldownGuard(coordStore);
  const channelGateway = new ChannelGateway(coordStore, repo);
  const eventHub = new EventStreamHub();

  const orchestrator = new WatchdogOrchestrator({
    registry,
    connectionManager,
    circuitBreaker,
    cooldownGuard,
    logger,
    snapshotStore: repo,
    llmExecutor,
  });

  const service = new DaemonService({
    repo,
    registry,
    connectionManager,
    orchestrator,
    channelGateway,
    eventHub,
    vault,
    logger,
    defaultLlm: { provider: "google", model: "gemini-2.5-flash" },
  });

  const app = await createDaemonServer({
    service,
    apiKey: "test-api-key",
    logger: false,
  });

  return { app, service, repo };
}

describe("@moragheb/daemon API & webhooks", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces API key auth on /api/* while keeping /health public", async () => {
    const { app } = await createTestApp();

    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);

    const unauth = await app.inject({ method: "GET", url: "/api/plugins" });
    expect(unauth.statusCode).toBe(401);

    const auth = await app.inject({
      method: "GET",
      url: "/api/plugins",
      headers: { "x-api-key": "test-api-key" },
    });
    expect(auth.statusCode).toBe(200);
    const body = auth.json() as { sources: Array<{ type: string }>; channels: Array<{ type: string }> };
    expect(body.sources.map((s) => s.type)).toEqual(
      expect.arrayContaining(["grafana", "http-monitor", "mcp-bridge"]),
    );
    expect(body.channels.map((c) => c.type)).toEqual(
      expect.arrayContaining(["telegram", "slack", "discord", "teams"]),
    );

    await app.close();
  });

  it("supports shared Connection -> multiple Activations -> live ask -> SSE stream -> incident ack/resolve", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/health")) {
        return new Response(JSON.stringify({ database: "ok", version: "11.3.0" }), { status: 200 });
      }
      if (url.includes("/api/alertmanager")) {
        return new Response(
          JSON.stringify([
            {
              labels: { alertname: "Checkout5xx", team: "payments", severity: "critical" },
              annotations: { summary: "5xx spike" },
              startsAt: "2026-12-06T14:16:00.000Z",
              status: { state: "active" },
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes("/api/annotations")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes("shop.example")) {
        return new Response("OK", { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 901 } }), { status: 200 });
    });

    const llmExecutor = vi.fn<Stage2LlmExecutor>(async () => ({
      report: {
        severity: "critical",
        title: "Checkout 5xx alert firing",
        summary: "Payments Grafana alert Checkout5xx is active",
        rootCause: "Upstream payment gateway timeouts",
        confidence: "high",
        affectedComponents: ["checkout-api"],
        timeline: [],
        evidence: [
          {
            source: "grafana-payments",
            summary: "Checkout5xx firing",
            deepLink: "https://grafana.internal/alerting/list",
          },
        ],
        recommendations: ["Inspect payment gateway circuit breaker"],
      },
      tokenUsage: { promptTokens: 200, completionTokens: 80, totalTokens: 280 },
    }));

    const { app } = await createTestApp(llmExecutor);
    const headers = { "x-api-key": "test-api-key" };

    // 1. Create one shared Grafana Connection
    const connRes = await app.inject({
      method: "POST",
      url: "/api/connections",
      headers,
      payload: {
        pluginType: "grafana",
        category: "source",
        name: "prod-grafana-auth",
        authType: "bearer",
        config: { baseUrl: "https://grafana.internal" },
        secret: { token: "glsa_never_returned_in_api" },
      },
    });
    expect(connRes.statusCode).toBe(201);
    const conn = connRes.json() as { id: string; hasSecret: boolean };
    expect(conn.hasSecret).toBe(true);
    expect(connRes.body).not.toContain("glsa_never_returned_in_api");

    // Test connection endpoint
    const testRes = await app.inject({
      method: "POST",
      url: `/api/connections/${conn.id}/test`,
      headers,
    });
    expect(testRes.statusCode).toBe(200);
    expect((testRes.json() as { ok: boolean }).ok).toBe(true);

    // 2. Create two Grafana Activations sharing the same Connection + one HTTP Monitor
    const actPay = await app.inject({
      method: "POST",
      url: "/api/activations",
      headers,
      payload: {
        pluginType: "grafana",
        category: "source",
        connectionId: conn.id,
        name: "grafana-payments",
        tags: ["payments"],
        scopeConfig: { alertLabels: { team: "payments" } },
      },
    });
    expect(actPay.statusCode).toBe(201);

    const actInfra = await app.inject({
      method: "POST",
      url: "/api/activations",
      headers,
      payload: {
        pluginType: "grafana",
        category: "source",
        connectionId: conn.id,
        name: "grafana-infra",
        tags: ["infra"],
        scopeConfig: { alertLabels: { team: "infra" } },
      },
    });
    expect(actInfra.statusCode).toBe(201);

    const actHttp = await app.inject({
      method: "POST",
      url: "/api/activations",
      headers,
      payload: {
        pluginType: "http-monitor",
        category: "source",
        name: "http-shop",
        tags: ["payments"],
        scopeConfig: {
          targets: [{ id: "shop", name: "Shop", url: "https://shop.example/health" }],
        },
      },
    });
    expect(actHttp.statusCode).toBe(201);

    // 3. Run live ask scoped to tag "payments"
    const askRes = await app.inject({
      method: "POST",
      url: "/api/runs/ask",
      headers,
      payload: { prompt: "Why are payments failing?", tags: ["payments"] },
    });
    expect(askRes.statusCode).toBe(200);
    const runData = askRes.json() as {
      runId: string;
      overallSeverity: string;
      snapshots: Array<{ activationName: string }>;
      incident: { id: string; status: string };
    };
    expect(runData.overallSeverity).toBe("critical");
    expect(runData.snapshots.map((s) => s.activationName).sort()).toEqual([
      "grafana-payments",
      "http-shop",
    ]);
    expect(runData.incident.status).toBe("open");

    // 4. Verify SSE stream replays recorded run lifecycle events
    const sseRes = await app.inject({
      method: "GET",
      url: `/api/runs/${runData.runId}/stream`,
      headers,
    });
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.body).toContain("event: run.started");
    expect(sseRes.body).toContain("event: stage1.complete");
    expect(sseRes.body).toContain("event: run.completed");

    // 5. Acknowledge & Resolve incident
    const ackRes = await app.inject({
      method: "POST",
      url: `/api/incidents/${runData.incident.id}/ack`,
      headers,
      payload: { actor: "arash" },
    });
    expect(ackRes.statusCode).toBe(200);
    expect((ackRes.json() as { status: string }).status).toBe("acknowledged");

    const resRes = await app.inject({
      method: "POST",
      url: `/api/incidents/${runData.incident.id}/resolve`,
      headers,
    });
    expect(resRes.statusCode).toBe(200);
    expect((resRes.json() as { status: string }).status).toBe("resolved");

    // 6. Test inbound Telegram channel webhook security & execution
    const tgConnRes = await app.inject({
      method: "POST",
      url: "/api/connections",
      headers,
      payload: {
        pluginType: "telegram",
        category: "channel",
        name: "ops-tg-bot",
        authType: "bearer",
        config: { apiBaseUrl: "https://api.telegram.org" },
        secret: { botToken: "123:XYZ", webhookSecretToken: "tg-hook-secret" },
      },
    });
    const tgConnId = (tgConnRes.json() as { id: string }).id;

    const tgActRes = await app.inject({
      method: "POST",
      url: "/api/activations",
      headers,
      payload: {
        pluginType: "telegram",
        category: "channel",
        connectionId: tgConnId,
        name: "tg-payments",
        tags: ["payments"],
        scopeConfig: {
          chatId: "-100999",
          allowedChatIds: ["-100999"],
          allowedUserIds: ["42"],
        },
      },
    });
    const tgActId = (tgActRes.json() as { id: string }).id;

    // Invalid webhook secret rejected with 401
    const badHook = await app.inject({
      method: "POST",
      url: `/webhooks/channels/${tgActId}`,
      headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
      payload: {
        update_id: 1,
        message: { message_id: 10, text: "/ask status?", chat: { id: -100999 }, from: { id: 42 } },
      },
    });
    expect(badHook.statusCode).toBe(401);

    // Valid webhook secret + authorized user executes run
    const okHook = await app.inject({
      method: "POST",
      url: `/webhooks/channels/${tgActId}`,
      headers: { "x-telegram-bot-api-secret-token": "tg-hook-secret" },
      payload: {
        update_id: 2,
        message: { message_id: 11, text: "/ask why errors?", chat: { id: -100999 }, from: { id: 42 } },
      },
    });
    expect(okHook.statusCode).toBe(200);
    expect((okHook.json() as { handled: boolean; runId?: string }).handled).toBe(true);
    expect((okHook.json() as { runId?: string }).runId).toBeDefined();

    await app.close();
  });
});
