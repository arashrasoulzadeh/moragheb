import { createHmac } from "node:crypto";
import { z } from "zod";
import {
  ChannelUnauthorizedError,
  PluginConfigError,
  defineChannelPlugin,
  type InboundEvent,
  type OutboundProgress,
  type OutboundReport,
} from "@moragheb/plugin-sdk";
import { getHeaderIgnoreCase, severityEmoji, truncateText } from "./format.js";
import { parseInboundCommand, safeCompareStrings } from "./gateway.js";

export const SlackConnectionSchema = z.object({
  apiBaseUrl: z.string().url().default("https://slack.com/api"),
});

export const SlackSecretSchema = z.object({
  botToken: z.string().optional(),
  signingSecret: z.string().optional(),
  webhookUrl: z.string().url().optional(),
});

export const SlackActivationScopeSchema = z.object({
  channelId: z.string().min(1),
  allowedChatIds: z.array(z.string()).default([]),
  allowedUserIds: z.array(z.string()).default([]),
});

function buildSlackBlocks(payload: OutboundReport): unknown[] {
  const { report } = payload;
  const blocks: unknown[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: truncateText(`${severityEmoji(report.severity)} ${report.title}`, 150),
      },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Severity:*\n${report.severity.toUpperCase()}` },
        { type: "mrkdwn", text: `*Mode:*\n${payload.mode}` },
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Summary:*\n${truncateText(report.summary, 1500)}\n\n*Root Cause:*\n${truncateText(report.rootCause, 1500)}`,
      },
    },
  ];

  if (report.evidence.length > 0) {
    const lines = report.evidence.slice(0, 5).map((ev) => {
      const link = ev.deepLink ? ` (<${ev.deepLink}|open>)` : "";
      return `• *${ev.source}*: ${ev.summary}${link}`;
    });
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `*Evidence:*\n${truncateText(lines.join("\n"), 2500)}` },
    });
  }

  if (report.recommendations.length > 0) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Recommendations:*\n${report.recommendations
          .slice(0, 4)
          .map((r) => `• ${r}`)
          .join("\n")}`,
      },
    });
  }

  return blocks;
}

function buildSlackProgressText(payload: OutboundProgress): string {
  const lines = [`⏳ *Moragheb* — ${payload.message}`];
  for (const st of payload.activationStatuses ?? []) {
    lines.push(`• ${st.activationName}: ${st.status}`);
  }
  return lines.join("\n");
}

export function verifySlackSignature(
  signingSecret: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  rawBody: string,
  nowSec = Math.floor(Date.now() / 1000),
): void {
  if (!timestampHeader || !signatureHeader) {
    throw new ChannelUnauthorizedError("Missing Slack signature headers");
  }
  const ts = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) {
    throw new ChannelUnauthorizedError("Slack request timestamp is outside 5-minute replay window");
  }

  const expected = `v0=${createHmac("sha256", signingSecret)
    .update(`v0:${timestampHeader}:${rawBody}`)
    .digest("hex")}`;

  if (!safeCompareStrings(expected, signatureHeader)) {
    throw new ChannelUnauthorizedError("Invalid Slack request signature");
  }
}

export const slackPlugin = defineChannelPlugin({
  manifest: {
    type: "slack",
    version: "0.1.0",
    category: "channel",
    displayName: "Slack",
    description:
      "Bidirectional Slack channel with Block Kit incident cards, live updates, Events API signature verification, and thread follow-ups.",
    supportedAuthTypes: ["bearer", "custom_headers"],
    capabilities: {
      supportsOutbound: true,
      supportsInboundWebhook: true,
      supportsInboundPolling: false,
      supportsMessageEdit: true,
      supportsThreads: true,
    },
  },

  connectionSchema: SlackConnectionSchema,
  secretSchema: SlackSecretSchema,
  activationSchema: SlackActivationScopeSchema,

  async testConnection(ctx) {
    const startedAt = Date.now();
    if (ctx.secret.botToken) {
      const base = ctx.config.apiBaseUrl.replace(/\/$/, "");
      try {
        const res = await fetch(`${base}/auth.test`, {
          method: "POST",
          headers: { authorization: `Bearer ${ctx.secret.botToken}` },
          signal: ctx.signal,
        });
        const json = (await res.json()) as { ok?: boolean; team?: string; error?: string };
        return {
          ok: res.ok && json.ok === true,
          status: res.ok && json.ok ? "healthy" : "unhealthy",
          latencyMs: Date.now() - startedAt,
          message: json.team ? `Workspace: ${json.team}` : (json.error ?? `HTTP ${res.status}`),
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
    }

    return {
      ok: Boolean(ctx.secret.webhookUrl),
      status: ctx.secret.webhookUrl ? "healthy" : "unhealthy",
      latencyMs: Date.now() - startedAt,
      message: ctx.secret.webhookUrl
        ? "Webhook URL configured"
        : "Requires botToken or webhookUrl",
      checkedAt: new Date().toISOString(),
    };
  },

  async sendReport(ctx, payload) {
    if (!ctx.connection) {
      throw new PluginConfigError("Slack activation requires a Connection");
    }
    const blocks = buildSlackBlocks(payload);
    const fallbackText = `${severityEmoji(payload.report.severity)} ${payload.report.title}: ${payload.report.summary}`;

    if (ctx.connection.secret.botToken) {
      const base = ctx.connection.config.apiBaseUrl.replace(/\/$/, "");
      const res = await fetch(`${base}/chat.postMessage`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ctx.connection.secret.botToken}`,
        },
        body: JSON.stringify({
          channel: payload.externalChatId ?? ctx.scope.channelId,
          thread_ts: payload.externalThreadId,
          text: fallbackText,
          blocks,
        }),
        signal: ctx.signal,
      });
      const json = (await res.json()) as { ok?: boolean; ts?: string; error?: string };
      if (!res.ok || !json.ok) {
        throw new Error(`Slack chat.postMessage failed: ${json.error ?? res.status}`);
      }
      const ts = json.ts ?? String(Date.now());
      return { externalMessageId: ts, externalThreadId: payload.externalThreadId ?? ts };
    }

    if (ctx.connection.secret.webhookUrl) {
      const res = await fetch(ctx.connection.secret.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: fallbackText, blocks }),
        signal: ctx.signal,
      });
      if (!res.ok) {
        throw new Error(`Slack webhook failed with HTTP ${res.status}`);
      }
      return { externalMessageId: `webhook-${Date.now()}` };
    }

    throw new PluginConfigError("Slack connection requires secret.botToken or secret.webhookUrl");
  },

  async updateMessage(ctx, externalMessageId, payload) {
    if (!ctx.connection?.secret.botToken) {
      throw new PluginConfigError("Slack updateMessage requires secret.botToken");
    }
    const base = ctx.connection.config.apiBaseUrl.replace(/\/$/, "");
    const body =
      "report" in payload
        ? {
            channel: ctx.scope.channelId,
            ts: externalMessageId,
            text: payload.report.title,
            blocks: buildSlackBlocks(payload),
          }
        : {
            channel: ctx.scope.channelId,
            ts: externalMessageId,
            text: buildSlackProgressText(payload),
          };

    const res = await fetch(`${base}/chat.update`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctx.connection.secret.botToken}`,
      },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
    const json = (await res.json()) as { ok?: boolean; error?: string };
    if (!res.ok || !json.ok) {
      throw new Error(`Slack chat.update failed: ${json.error ?? res.status}`);
    }
  },

  async handleWebhook(ctx, req) {
    const signingSecret = ctx.connection?.secret.signingSecret;
    if (signingSecret) {
      verifySlackSignature(
        signingSecret,
        getHeaderIgnoreCase(req.headers, "x-slack-request-timestamp"),
        getHeaderIgnoreCase(req.headers, "x-slack-signature"),
        req.rawBody,
      );
    }

    const body = req.body as {
      type?: string;
      event?: {
        type?: string;
        bot_id?: string;
        channel?: string;
        user?: string;
        text?: string;
        ts?: string;
        thread_ts?: string;
      };
    };

    if (body.type !== "event_callback" || !body.event || body.event.bot_id) {
      return null;
    }

    const ev = body.event;
    if (!ev.channel || !ev.user || !ev.text || !ev.ts) {
      return null;
    }

    const isThreadReply = Boolean(ev.thread_ts && ev.thread_ts !== ev.ts);
    const parsed = parseInboundCommand(ev.text, { isThreadReply });

    const inbound: InboundEvent = {
      channelType: "slack",
      externalChatId: ev.channel,
      externalUserId: ev.user,
      externalMessageId: ev.ts,
      externalThreadId: ev.thread_ts ?? ev.ts,
      command: parsed.command,
      text: parsed.text,
      args: parsed.args,
      receivedAt: new Date().toISOString(),
    };
    return inbound;
  },
});
