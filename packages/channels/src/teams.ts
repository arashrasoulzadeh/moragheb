import { z } from "zod";
import {
  ChannelUnauthorizedError,
  PluginConfigError,
  defineChannelPlugin,
  type InboundEvent,
  type OutboundReport,
} from "@moragheb/plugin-sdk";
import { getHeaderIgnoreCase, severityEmoji, truncateText } from "./format.js";
import { parseInboundCommand, safeCompareStrings } from "./gateway.js";

export const TeamsConnectionSchema = z.object({
  webhookUrl: z.string().url().optional(),
});

export const TeamsSecretSchema = z.object({
  webhookUrl: z.string().url().optional(),
  inboundBearerSecret: z.string().optional(),
});

export const TeamsActivationScopeSchema = z.object({
  conversationId: z.string().default("default"),
  allowedChatIds: z.array(z.string()).default([]),
  allowedUserIds: z.array(z.string()).default([]),
});

function buildTeamsAdaptiveCardPayload(payload: OutboundReport): Record<string, unknown> {
  const { report } = payload;

  const cardBody: unknown[] = [
    {
      type: "TextBlock",
      size: "Large",
      weight: "Bolder",
      wrap: true,
      color: report.severity === "critical" ? "Attention" : report.severity === "warning" ? "Warning" : "Good",
      text: truncateText(`${severityEmoji(report.severity)} ${report.title}`, 200),
    },
    {
      type: "FactSet",
      facts: [
        { title: "Severity", value: report.severity.toUpperCase() },
        { title: "Mode", value: payload.mode },
        { title: "Window", value: `${payload.window.from} → ${payload.window.to}` },
        ...(report.affectedComponents.length > 0
          ? [{ title: "Affected", value: report.affectedComponents.join(", ") }]
          : []),
      ],
    },
    {
      type: "TextBlock",
      wrap: true,
      text: `**Summary:** ${truncateText(report.summary, 1500)}`,
    },
    {
      type: "TextBlock",
      wrap: true,
      text: `**Root Cause:** ${truncateText(report.rootCause, 1500)}`,
    },
  ];

  if (report.recommendations.length > 0) {
    cardBody.push({
      type: "TextBlock",
      wrap: true,
      text: `**Recommendations:**\n${report.recommendations
        .slice(0, 4)
        .map((r) => `- ${r}`)
        .join("\n")}`,
    });
  }

  const actions: unknown[] = [];
  if (payload.webUrl) {
    actions.push({
      type: "Action.OpenUrl",
      title: "View in Moragheb",
      url: payload.webUrl,
    });
  }
  for (const ev of report.evidence.slice(0, 3)) {
    if (ev.deepLink) {
      actions.push({
        type: "Action.OpenUrl",
        title: truncateText(`Evidence: ${ev.source}`, 40),
        url: ev.deepLink,
      });
    }
  }

  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          body: cardBody,
          ...(actions.length > 0 ? { actions } : {}),
        },
      },
    ],
  };
}

export const teamsPlugin = defineChannelPlugin({
  manifest: {
    type: "teams",
    version: "0.1.0",
    category: "channel",
    displayName: "Microsoft Teams",
    description:
      "Bidirectional Microsoft Teams channel supporting Adaptive Card v1.4 Workflows Webhooks and Bot Framework inbound commands.",
    supportedAuthTypes: ["bearer", "custom_headers", "none"],
    capabilities: {
      supportsOutbound: true,
      supportsInboundWebhook: true,
      supportsInboundPolling: false,
      supportsMessageEdit: false,
      supportsThreads: true,
    },
  },

  connectionSchema: TeamsConnectionSchema,
  secretSchema: TeamsSecretSchema,
  activationSchema: TeamsActivationScopeSchema,

  async testConnection(ctx) {
    const startedAt = Date.now();
    const webhookUrl = ctx.secret.webhookUrl ?? ctx.config.webhookUrl;
    return {
      ok: Boolean(webhookUrl),
      status: webhookUrl ? "healthy" : "unhealthy",
      latencyMs: Date.now() - startedAt,
      message: webhookUrl ? "Teams Workflows webhook URL configured" : "Missing webhookUrl",
      checkedAt: new Date().toISOString(),
    };
  },

  async sendReport(ctx, payload) {
    const webhookUrl = ctx.connection?.secret.webhookUrl ?? ctx.connection?.config.webhookUrl;
    if (!webhookUrl) {
      throw new PluginConfigError("Microsoft Teams connection requires webhookUrl");
    }

    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildTeamsAdaptiveCardPayload(payload)),
      signal: ctx.signal,
    });

    if (!res.ok) {
      throw new Error(`Microsoft Teams webhook failed with HTTP ${res.status}`);
    }

    return {
      externalMessageId: `teams-${Date.now()}`,
      externalThreadId: payload.externalThreadId ?? ctx.scope.conversationId,
    };
  },

  async handleWebhook(ctx, req) {
    const expectedSecret = ctx.connection?.secret.inboundBearerSecret;
    if (expectedSecret) {
      const auth = getHeaderIgnoreCase(req.headers, "authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!token || !safeCompareStrings(token, expectedSecret)) {
        throw new ChannelUnauthorizedError("Invalid Microsoft Teams inbound bearer token");
      }
    }

    const body = req.body as {
      type?: string;
      id?: string;
      text?: string;
      replyToId?: string;
      from?: { id?: string; name?: string };
      conversation?: { id?: string };
    };

    if (body.type !== "message" || !body.text || !body.from?.id || !body.conversation?.id) {
      return null;
    }

    // Strip Teams <at>Moragheb</at> XML mention tags before command parsing
    const cleanText = body.text.replace(/<at>[^<]*<\/at>/gi, "").trim();
    const parsed = parseInboundCommand(cleanText, { isThreadReply: Boolean(body.replyToId) });

    const inbound: InboundEvent = {
      channelType: "teams",
      externalChatId: body.conversation.id,
      externalUserId: body.from.id,
      externalUserName: body.from.name,
      externalMessageId: body.id ?? String(Date.now()),
      externalThreadId: body.replyToId ?? body.id,
      command: parsed.command,
      text: parsed.text,
      args: parsed.args,
      receivedAt: new Date().toISOString(),
    };
    return inbound;
  },
});
