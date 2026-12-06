import { z } from "zod";
import {
  ChannelUnauthorizedError,
  PluginConfigError,
  defineChannelPlugin,
  type InboundEvent,
  type OutboundProgress,
  type OutboundReport,
} from "@moragheb/plugin-sdk";
import { escapeHtml, getHeaderIgnoreCase, severityEmoji, truncateText } from "./format.js";
import { parseInboundCommand, safeCompareStrings } from "./gateway.js";

export const TelegramConnectionSchema = z.object({
  apiBaseUrl: z.string().url().default("https://api.telegram.org"),
});

export const TelegramSecretSchema = z.object({
  botToken: z.string().min(1),
  webhookSecretToken: z.string().optional(),
});

export const TelegramActivationScopeSchema = z.object({
  chatId: z.string().min(1),
  allowedChatIds: z.array(z.string()).default([]),
  allowedUserIds: z.array(z.string()).default([]),
  enablePolling: z.boolean().default(false),
  pollTimeoutSeconds: z.number().int().positive().max(60).default(25),
});

function formatTelegramReportHtml(payload: OutboundReport): string {
  const { report } = payload;
  const lines: string[] = [
    `${severityEmoji(report.severity)} <b>${escapeHtml(report.title)}</b>`,
    `<i>Severity:</i> ${report.severity.toUpperCase()} · <i>Mode:</i> ${payload.mode}`,
    "",
    `<b>Summary:</b> ${escapeHtml(report.summary)}`,
    `<b>Root Cause:</b> ${escapeHtml(report.rootCause)}`,
  ];

  if (report.affectedComponents.length > 0) {
    lines.push(`<b>Affected:</b> ${escapeHtml(report.affectedComponents.join(", "))}`);
  }

  if (report.evidence.length > 0) {
    lines.push("", "<b>Evidence:</b>");
    for (const item of report.evidence.slice(0, 5)) {
      const link = item.deepLink
        ? ` (<a href="${escapeHtml(item.deepLink)}">open</a>)`
        : "";
      lines.push(`• <b>${escapeHtml(item.source)}</b>: ${escapeHtml(item.summary)}${link}`);
    }
  }

  if (report.recommendations.length > 0) {
    lines.push("", "<b>Next Steps:</b>");
    for (const rec of report.recommendations.slice(0, 4)) {
      lines.push(`• ${escapeHtml(rec)}`);
    }
  }

  if (payload.webUrl) {
    lines.push("", `<a href="${escapeHtml(payload.webUrl)}">View full incident in Moragheb</a>`);
  }

  return truncateText(lines.join("\n"), 4000);
}

function formatTelegramProgressHtml(payload: OutboundProgress): string {
  const lines: string[] = [`⏳ <b>Moragheb</b> — ${escapeHtml(payload.message)}`];
  if (payload.activationStatuses && payload.activationStatuses.length > 0) {
    lines.push("");
    for (const st of payload.activationStatuses) {
      const icon =
        st.status === "ok"
          ? "🟢"
          : st.status === "warning"
            ? "🟠"
            : st.status === "critical" || st.status === "error"
              ? "🔴"
              : "⏳";
      const lat = st.latencyMs !== undefined ? ` (${st.latencyMs}ms)` : "";
      lines.push(`${icon} ${escapeHtml(st.activationName)}${lat}`);
    }
  }
  return truncateText(lines.join("\n"), 4000);
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    chat: { id: number | string };
    from?: { id: number | string; username?: string };
    reply_to_message?: { message_id: number };
    message_thread_id?: number;
  };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number | string; username?: string };
    message?: { message_id: number; chat: { id: number | string } };
  };
}

function normalizeTelegramUpdate(update: TelegramUpdate): InboundEvent | null {
  const now = new Date().toISOString();

  if (update.callback_query && update.callback_query.message) {
    const cq = update.callback_query;
    return {
      channelType: "telegram",
      externalChatId: String(cq.message!.chat.id),
      externalUserId: String(cq.from.id),
      externalUserName: cq.from.username,
      externalMessageId: String(cq.message!.message_id),
      externalThreadId: String(cq.message!.message_id),
      command: "action",
      text: cq.data ?? "",
      args: {},
      actionId: cq.data,
      receivedAt: now,
    };
  }

  const msg = update.message;
  if (msg && msg.text && msg.from) {
    const text = msg.text;
    const from = msg.from;
    const threadId =
      msg.reply_to_message?.message_id !== undefined
        ? String(msg.reply_to_message.message_id)
        : msg.message_thread_id !== undefined
          ? String(msg.message_thread_id)
          : undefined;

    const parsed = parseInboundCommand(text, { isThreadReply: threadId !== undefined });

    return {
      channelType: "telegram",
      externalChatId: String(msg.chat.id),
      externalUserId: String(from.id),
      externalUserName: from.username,
      externalMessageId: String(msg.message_id),
      externalThreadId: threadId,
      command: parsed.command,
      text: parsed.text,
      args: parsed.args,
      receivedAt: now,
    };
  }

  return null;
}

export const telegramPlugin = defineChannelPlugin({
  manifest: {
    type: "telegram",
    version: "0.1.0",
    category: "channel",
    displayName: "Telegram",
    description:
      "Bidirectional Telegram channel supporting rich HTML reports, live message edits, inline actions, webhooks, and NAT-friendly long-polling.",
    supportedAuthTypes: ["bearer", "custom_headers"],
    capabilities: {
      supportsOutbound: true,
      supportsInboundWebhook: true,
      supportsInboundPolling: true,
      supportsMessageEdit: true,
      supportsThreads: true,
    },
  },

  connectionSchema: TelegramConnectionSchema,
  secretSchema: TelegramSecretSchema,
  activationSchema: TelegramActivationScopeSchema,

  async testConnection(ctx) {
    const startedAt = Date.now();
    const base = ctx.config.apiBaseUrl.replace(/\/$/, "");
    try {
      const res = await fetch(`${base}/bot${ctx.secret.botToken}/getMe`, {
        signal: ctx.signal,
      });
      const json = (await res.json()) as { ok?: boolean; result?: { username?: string } };
      return {
        ok: res.ok && json.ok === true,
        status: res.ok && json.ok ? "healthy" : "unhealthy",
        latencyMs: Date.now() - startedAt,
        message: json.result?.username ? `@${json.result.username}` : `HTTP ${res.status}`,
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

  async sendReport(ctx, payload) {
    if (!ctx.connection) {
      throw new PluginConfigError("Telegram activation requires a Connection");
    }
    const base = ctx.connection.config.apiBaseUrl.replace(/\/$/, "");
    const chatId = payload.externalChatId ?? ctx.scope.chatId;

    const body: Record<string, unknown> = {
      chat_id: chatId,
      text: formatTelegramReportHtml(payload),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Acknowledge", callback_data: `ack:${payload.incidentId ?? payload.runId}` },
            { text: "Re-check Now", callback_data: `recheck:${payload.runId}` },
          ],
        ],
      },
    };
    if (payload.externalThreadId) {
      const replyId = Number.parseInt(payload.externalThreadId, 10);
      if (Number.isFinite(replyId)) {
        body.reply_to_message_id = replyId;
      }
    }

    const res = await fetch(`${base}/bot${ctx.connection.secret.botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });

    if (!res.ok) {
      throw new Error(`Telegram sendMessage failed with HTTP ${res.status}`);
    }

    const json = (await res.json()) as { ok?: boolean; result?: { message_id?: number } };
    const messageId = String(json.result?.message_id ?? Date.now());
    return { externalMessageId: messageId, externalThreadId: messageId };
  },

  async updateMessage(ctx, externalMessageId, payload) {
    if (!ctx.connection) {
      throw new PluginConfigError("Telegram activation requires a Connection");
    }
    const base = ctx.connection.config.apiBaseUrl.replace(/\/$/, "");
    const text =
      "report" in payload
        ? formatTelegramReportHtml(payload)
        : formatTelegramProgressHtml(payload);

    const res = await fetch(`${base}/bot${ctx.connection.secret.botToken}/editMessageText`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: ctx.scope.chatId,
        message_id: Number.parseInt(externalMessageId, 10),
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: ctx.signal,
    });

    if (!res.ok) {
      throw new Error(`Telegram editMessageText failed with HTTP ${res.status}`);
    }
  },

  async handleWebhook(ctx, req) {
    const expectedSecret = ctx.connection?.secret.webhookSecretToken;
    if (expectedSecret) {
      const provided = getHeaderIgnoreCase(req.headers, "x-telegram-bot-api-secret-token");
      if (!provided || !safeCompareStrings(provided, expectedSecret)) {
        throw new ChannelUnauthorizedError("Invalid Telegram webhook secret token");
      }
    }

    return normalizeTelegramUpdate(req.body as TelegramUpdate);
  },

  async startListener(ctx, onEvent) {
    if (!ctx.connection) {
      throw new PluginConfigError("Telegram polling requires a Connection");
    }
    const base = ctx.connection.config.apiBaseUrl.replace(/\/$/, "");
    const token = ctx.connection.secret.botToken;
    const pollTimeout = ctx.scope.pollTimeoutSeconds;

    let running = true;
    let offset = 0;
    const controller = new AbortController();

    const loop = async (): Promise<void> => {
      while (running) {
        try {
          const res = await fetch(
            `${base}/bot${token}/getUpdates?timeout=${pollTimeout}&offset=${offset}`,
            { signal: controller.signal },
          );
          if (!res.ok) {
            await new Promise((r) => setTimeout(r, 2000));
            continue;
          }
          const json = (await res.json()) as { ok?: boolean; result?: TelegramUpdate[] };
          for (const update of json.result ?? []) {
            offset = Math.max(offset, update.update_id + 1);
            const event = normalizeTelegramUpdate(update);
            if (event) {
              await onEvent(event);
            }
          }
        } catch {
          if (!running) break;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    };

    void loop();

    return {
      stop: async () => {
        running = false;
        controller.abort();
      },
    };
  },
});
