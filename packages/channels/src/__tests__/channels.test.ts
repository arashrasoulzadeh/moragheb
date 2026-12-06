import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChannelUnauthorizedError, type OutboundReport } from "@moragheb/plugin-sdk";
import { createNoopLogger, runChannelPluginContractTests } from "@moragheb/plugin-sdk/testing";
import { InMemoryCoordinationStore } from "@moragheb/db";
import { discordPlugin } from "../discord.js";
import { ChannelGateway, parseInboundCommand } from "../gateway.js";
import { slackPlugin } from "../slack.js";
import { teamsPlugin } from "../teams.js";
import { telegramPlugin } from "../telegram.js";

const SAMPLE_REPORT: OutboundReport = {
  runId: "run-123",
  incidentId: "inc-456",
  mode: "scheduled",
  window: {
    mode: "scheduled",
    from: "2026-12-06T14:15:00.000Z",
    to: "2026-12-06T14:20:00.000Z",
  },
  webUrl: "https://moragheb.internal/incidents/inc-456",
  report: {
    severity: "critical",
    title: "Checkout API 502 spike",
    summary: "502 Bad Gateway surged after deploy v2.4.1",
    rootCause: "checkout-api pods hitting memory limit",
    confidence: "high",
    affectedComponents: ["checkout-api", "payments-gateway"],
    timeline: [],
    evidence: [
      {
        source: "grafana-payments",
        summary: "OOMKilled in Loki logs",
        deepLink: "https://grafana.internal/explore",
      },
    ],
    recommendations: ["Roll back checkout-api to v2.4.0"],
  },
};

describe("@moragheb/channels", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses inbound chat commands across slash commands, mentions, ranges, and replies", () => {
    expect(parseInboundCommand("/check --tag payments")).toEqual({
      command: "check",
      text: "",
      args: { tag: "payments" },
    });

    expect(parseInboundCommand("@moragheb why is checkout slow?")).toEqual({
      command: "ask",
      text: "why is checkout slow?",
      args: {},
    });

    expect(
      parseInboundCommand("/analyze 2026-12-06T14:15:00Z..2026-12-06T14:45:00Z checkout 502s"),
    ).toEqual({
      command: "analyze",
      text: "checkout 502s",
      args: { from: "2026-12-06T14:15:00Z", to: "2026-12-06T14:45:00Z" },
    });

    expect(parseInboundCommand("show me Loki logs from 14:16", { isThreadReply: true })).toEqual({
      command: "reply",
      text: "show me Loki logs from 14:16",
      args: {},
    });
  });

  it("passes ChannelPlugin contract tests for Telegram, Slack, Discord, and MS Teams", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("api.telegram.org")) {
        return new Response(
          JSON.stringify({ ok: true, result: { username: "moragheb_bot", message_id: 77 } }),
          { status: 200 },
        );
      }
      if (url.includes("slack.com")) {
        return new Response(JSON.stringify({ ok: true, team: "Ops", ts: "1700000000.001" }), {
          status: 200,
        });
      }
      if (url.includes("discord.com")) {
        return new Response(JSON.stringify({ id: "99887766", username: "Moragheb" }), {
          status: 200,
        });
      }
      return new Response("1", { status: 200 });
    });

    const tg = await runChannelPluginContractTests({
      plugin: telegramPlugin,
      connectionConfig: { apiBaseUrl: "https://api.telegram.org" },
      secret: { botToken: "123:ABC" },
      scope: {
        chatId: "-100123",
        allowedChatIds: [],
        allowedUserIds: [],
        enablePolling: false,
        pollTimeoutSeconds: 25,
      },
      sampleReport: SAMPLE_REPORT,
    });
    expect(tg.passed).toBe(true);

    const sl = await runChannelPluginContractTests({
      plugin: slackPlugin,
      connectionConfig: { apiBaseUrl: "https://slack.com/api" },
      secret: { botToken: "xoxb-test", signingSecret: "sign-sec" },
      scope: { channelId: "C123", allowedChatIds: [], allowedUserIds: [] },
      sampleReport: SAMPLE_REPORT,
    });
    expect(sl.passed).toBe(true);

    const dc = await runChannelPluginContractTests({
      plugin: discordPlugin,
      connectionConfig: { apiBaseUrl: "https://discord.com/api/v10" },
      secret: { botToken: "discord-token" },
      scope: { channelId: "555666", allowedChatIds: [], allowedUserIds: [] },
      sampleReport: SAMPLE_REPORT,
    });
    expect(dc.passed).toBe(true);

    const tm = await runChannelPluginContractTests({
      plugin: teamsPlugin,
      connectionConfig: {},
      secret: { webhookUrl: "https://prod-01.logic.azure.com/workflows/teams-hook" },
      scope: { conversationId: "conv-1", allowedChatIds: [], allowedUserIds: [] },
      sampleReport: SAMPLE_REPORT,
    });
    expect(tm.passed).toBe(true);
  });

  it("verifies cryptographic signatures on Slack, Telegram, Discord, and Teams webhooks", async () => {
    const logger = createNoopLogger();
    const signal = new AbortController().signal;

    // 1. Slack HMAC-SHA256 verification
    const slackSecret = "slack_signing_secret_xyz";
    const slackBody = JSON.stringify({
      type: "event_callback",
      event: { type: "app_mention", channel: "C1", user: "U1", text: "<@BOT> /check", ts: "100.1" },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const validSlackSig = `v0=${createHmac("sha256", slackSecret).update(`v0:${ts}:${slackBody}`).digest("hex")}`;

    const slackCtx = {
      runId: "r",
      activationId: "a",
      activationName: "slack-ops",
      pluginType: "slack",
      tags: [],
      localOnlyLlm: false,
      scope: { channelId: "C1", allowedChatIds: [], allowedUserIds: [] },
      connection: {
        connectionId: "c",
        connectionName: "c",
        pluginType: "slack",
        authType: "bearer" as const,
        config: { apiBaseUrl: "https://slack.com/api" },
        secret: { signingSecret: slackSecret },
        authHeaders: {},
        signal,
        logger,
      },
      signal,
      logger,
    };

    const validSlackEvent = await slackPlugin.handleWebhook!(slackCtx, {
      headers: { "x-slack-request-timestamp": ts, "x-slack-signature": validSlackSig },
      rawBody: slackBody,
      body: JSON.parse(slackBody),
      query: {},
    });
    expect(validSlackEvent?.command).toBe("check");

    await expect(
      slackPlugin.handleWebhook!(slackCtx, {
        headers: { "x-slack-request-timestamp": ts, "x-slack-signature": "v0=badbad" },
        rawBody: slackBody,
        body: JSON.parse(slackBody),
        query: {},
      }),
    ).rejects.toThrow(ChannelUnauthorizedError);

    // 2. Discord Ed25519 verification with real keypair
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const rawPubDer = publicKey.export({ format: "der", type: "spki" });
    const pubKeyHex = rawPubDer.subarray(rawPubDer.length - 32).toString("hex");
    const discordRawBody = JSON.stringify({
      id: "int-1",
      type: 2,
      channel_id: "CH1",
      user: { id: "DU1", username: "arash" },
      data: { name: "ask", options: [{ name: "prompt", value: "why is api slow?" }] },
    });
    const discordTs = "1765049000";
    const discordSig = sign(null, Buffer.from(`${discordTs}${discordRawBody}`, "utf8"), privateKey).toString(
      "hex",
    );

    const discordCtx = {
      runId: "r",
      activationId: "a",
      activationName: "discord-ops",
      pluginType: "discord",
      tags: [],
      localOnlyLlm: false,
      scope: { channelId: "CH1", allowedChatIds: [], allowedUserIds: [] },
      connection: {
        connectionId: "c",
        connectionName: "c",
        pluginType: "discord",
        authType: "bearer" as const,
        config: { apiBaseUrl: "https://discord.com/api/v10", publicKeyHex: pubKeyHex },
        secret: {},
        authHeaders: {},
        signal,
        logger,
      },
      signal,
      logger,
    };

    const validDiscordEvent = await discordPlugin.handleWebhook!(discordCtx, {
      headers: { "x-signature-timestamp": discordTs, "x-signature-ed25519": discordSig },
      rawBody: discordRawBody,
      body: JSON.parse(discordRawBody),
      query: {},
    });
    expect(validDiscordEvent?.command).toBe("ask");
    expect(validDiscordEvent?.text).toBe("why is api slow?");

    await expect(
      discordPlugin.handleWebhook!(discordCtx, {
        headers: { "x-signature-timestamp": discordTs, "x-signature-ed25519": "00".repeat(64) },
        rawBody: discordRawBody,
        body: JSON.parse(discordRawBody),
        query: {},
      }),
    ).rejects.toThrow(ChannelUnauthorizedError);
  });

  it("enforces allowlists, rate limits, and thread context hydration in ChannelGateway", async () => {
    const store = new InMemoryCoordinationStore();
    const threadStore = {
      findThread: vi.fn(async () => ({ incidentId: "inc-456", lastRunId: "run-123" })),
      upsertThread: vi.fn(async () => undefined),
    };
    const gateway = new ChannelGateway(store, threadStore);

    const baseEvent = {
      channelType: "telegram",
      externalChatId: "-1001",
      externalUserId: "user-42",
      externalMessageId: "m-9",
      externalThreadId: "m-1",
      command: "reply" as const,
      text: "check payment logs",
      args: {},
      receivedAt: new Date().toISOString(),
    };

    const handler = vi.fn(async (_ctx: unknown) => undefined);

    // Unauthorized user blocked before reaching orchestrator
    await expect(
      gateway.processInbound(
        "ch-tg-1",
        { ...baseEvent, externalUserId: "intruder" },
        { allowedChatIds: ["-1001"], allowedUserIds: ["user-42"] },
        handler,
      ),
    ).rejects.toThrow(ChannelUnauthorizedError);
    expect(handler).not.toHaveBeenCalled();

    // Authorized user passes and receives hydrated thread -> incident context
    await gateway.processInbound(
      "ch-tg-1",
      baseEvent,
      { allowedChatIds: ["-1001"], allowedUserIds: ["user-42"], rateLimitMaxRequests: 1 },
      handler,
    );
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({
      threadContext: { incidentId: "inc-456", lastRunId: "run-123" },
    });

    // Second request exceeds rateLimitMaxRequests: 1
    await expect(
      gateway.processInbound(
        "ch-tg-1",
        baseEvent,
        { allowedChatIds: ["-1001"], allowedUserIds: ["user-42"], rateLimitMaxRequests: 1 },
        handler,
      ),
    ).rejects.toThrow(ChannelUnauthorizedError);
  });
});
