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
import { ChannelPollingManager } from "../channel-poller.js";
import { EventStreamHub } from "../event-stream.js";
import { createDefaultRegistry } from "../plugins.js";
import { InMemoryDaemonRepository } from "../repository.js";
import { createDaemonServer } from "../server.js";
import { DaemonService } from "../service.js";

describe("Async SSE streaming & ChannelPollingManager", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("supports async: true on /api/runs/ask (202) and streams full result over SSE", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("OK", { status: 200 }));

    const llmExecutor = vi.fn<Stage2LlmExecutor>(async () => ({
      report: {
        severity: "ok",
        title: "All systems nominal",
        summary: "Shop endpoint returned 200 OK",
        rootCause: "No issues detected",
        confidence: "high",
        affectedComponents: [],
        timeline: [],
        evidence: [],
        recommendations: [],
      },
    }));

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

    await app.inject({
      method: "POST",
      url: "/api/activations",
      payload: {
        pluginType: "http-monitor",
        category: "source",
        name: "http-home",
        scopeConfig: {
          targets: [{ id: "home", name: "Home", url: "https://home.example/health" }],
        },
      },
    });

    const startRes = await app.inject({
      method: "POST",
      url: "/api/runs/ask",
      payload: { prompt: "check home", async: true },
    });
    expect(startRes.statusCode).toBe(202);
    const { runId, streamUrl } = startRes.json() as { runId: string; streamUrl: string };
    expect(streamUrl).toBe(`/api/runs/${runId}/stream`);

    const sseRes = await app.inject({ method: "GET", url: streamUrl });
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.body).toContain("event: run.started");
    expect(sseRes.body).toContain("event: stage1.activation_complete");
    expect(sseRes.body).toContain("event: run.completed");
    expect(sseRes.body).toContain("All systems nominal");

    await app.close();
  });

  it("starts Telegram long-polling via ChannelPollingManager and edits progress live on /check", async () => {
    let pollCalls = 0;
    const editedPayloads: unknown[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/getUpdates")) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [
                {
                  update_id: 1001,
                  message: {
                    message_id: 55,
                    text: "/check",
                    chat: { id: -100777 },
                    from: { id: 88, username: "arash" },
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        // Hold subsequent polls until aborted
        await new Promise((resolve) => setTimeout(resolve, 200));
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
      }
      if (url.includes("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }), {
          status: 200,
        });
      }
      if (url.includes("/editMessageText")) {
        editedPayloads.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }), {
          status: 200,
        });
      }
      return new Response("OK", { status: 200 });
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
    });

    const tgConn = await repo.createConnection({
      pluginType: "telegram",
      category: "channel",
      name: "tg-poll-bot",
      authType: "bearer",
      config: { apiBaseUrl: "https://api.telegram.org" },
      secret: { botToken: "123:POLL" },
    });

    await repo.createActivation({
      pluginType: "http-monitor",
      category: "source",
      name: "http-site",
      scopeConfig: { targets: [{ id: "site", name: "Site", url: "https://site.example" }] },
    });

    await repo.createActivation({
      pluginType: "telegram",
      category: "channel",
      connectionId: tgConn.id,
      name: "tg-polled-chat",
      scopeConfig: {
        chatId: "-100777",
        allowedChatIds: ["-100777"],
        allowedUserIds: ["88"],
        enablePolling: true,
        pollTimeoutSeconds: 1,
      },
    });

    const poller = new ChannelPollingManager(service, logger);
    await poller.syncAll();
    expect(poller.activeCount()).toBe(1);

    // Wait briefly for first getUpdates cycle to process /check and edit progress
    await new Promise((resolve) => setTimeout(resolve, 150));
    await poller.stopAll();
    expect(poller.activeCount()).toBe(0);

    expect(editedPayloads.length).toBeGreaterThanOrEqual(1);
    const lastEdit = editedPayloads[editedPayloads.length - 1] as { text?: string };
    expect(lastEdit.text).toContain("Stage 1 Check");
  });
});
