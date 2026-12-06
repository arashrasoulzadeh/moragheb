import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import {
  ChannelUnauthorizedError,
  PluginConfigError,
  defineChannelPlugin,
  type InboundEvent,
  type OutboundProgress,
  type OutboundReport,
} from "@moragheb/plugin-sdk";
import {
  getHeaderIgnoreCase,
  severityColorHex,
  severityEmoji,
  truncateText,
} from "./format.js";
import { parseInboundCommand } from "./gateway.js";

// Standard ASN.1 SPKI prefix for a raw 32-byte Ed25519 public key
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export const DiscordConnectionSchema = z.object({
  apiBaseUrl: z.string().url().default("https://discord.com/api/v10"),
  publicKeyHex: z.string().optional(),
});

export const DiscordSecretSchema = z.object({
  botToken: z.string().optional(),
  webhookUrl: z.string().url().optional(),
});

export const DiscordActivationScopeSchema = z.object({
  channelId: z.string().min(1),
  allowedChatIds: z.array(z.string()).default([]),
  allowedUserIds: z.array(z.string()).default([]),
});

export function verifyDiscordSignature(
  publicKeyHex: string,
  timestamp: string | undefined,
  signatureHex: string | undefined,
  rawBody: string,
): void {
  if (!timestamp || !signatureHex) {
    throw new ChannelUnauthorizedError("Missing Discord Ed25519 signature headers");
  }
  try {
    const rawKey = Buffer.from(publicKeyHex, "hex");
    if (rawKey.length !== 32) {
      throw new ChannelUnauthorizedError("Invalid Discord Ed25519 publicKeyHex length");
    }
    const spkiKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
      format: "der",
      type: "spki",
    });
    const message = Buffer.from(`${timestamp}${rawBody}`, "utf8");
    const signature = Buffer.from(signatureHex, "hex");
    const valid = verify(null, message, spkiKey, signature);
    if (!valid) {
      throw new ChannelUnauthorizedError("Invalid Discord Ed25519 signature");
    }
  } catch (err) {
    if (err instanceof ChannelUnauthorizedError) throw err;
    throw new ChannelUnauthorizedError("Discord Ed25519 signature verification failed");
  }
}

function buildDiscordEmbed(payload: OutboundReport): Record<string, unknown> {
  const { report } = payload;
  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: "Severity", value: report.severity.toUpperCase(), inline: true },
    { name: "Mode", value: payload.mode, inline: true },
    { name: "Root Cause", value: truncateText(report.rootCause, 1000) },
  ];

  if (report.affectedComponents.length > 0) {
    fields.push({
      name: "Affected Components",
      value: truncateText(report.affectedComponents.join(", "), 1000),
    });
  }

  if (report.evidence.length > 0) {
    const evText = report.evidence
      .slice(0, 5)
      .map((e) => (e.deepLink ? `• **${e.source}**: [${e.summary}](${e.deepLink})` : `• **${e.source}**: ${e.summary}`))
      .join("\n");
    fields.push({ name: "Evidence", value: truncateText(evText, 1000) });
  }

  if (report.recommendations.length > 0) {
    fields.push({
      name: "Recommendations",
      value: truncateText(report.recommendations.slice(0, 4).map((r) => `• ${r}`).join("\n"), 1000),
    });
  }

  return {
    title: truncateText(`${severityEmoji(report.severity)} ${report.title}`, 256),
    description: truncateText(report.summary, 4000),
    color: severityColorHex(report.severity),
    url: payload.webUrl,
    fields,
    timestamp: payload.window.to,
  };
}

function formatDiscordProgress(payload: OutboundProgress): string {
  return `⏳ **Moragheb** — ${payload.message}`;
}

export const discordPlugin = defineChannelPlugin({
  manifest: {
    type: "discord",
    version: "0.1.0",
    category: "channel",
    displayName: "Discord",
    description:
      "Bidirectional Discord channel supporting color-coded Embeds, Bot/Webhook delivery, live edits, and Ed25519-verified Slash Commands.",
    supportedAuthTypes: ["bearer", "custom_headers"],
    capabilities: {
      supportsOutbound: true,
      supportsInboundWebhook: true,
      supportsInboundPolling: false,
      supportsMessageEdit: true,
      supportsThreads: true,
    },
  },

  connectionSchema: DiscordConnectionSchema,
  secretSchema: DiscordSecretSchema,
  activationSchema: DiscordActivationScopeSchema,

  async testConnection(ctx) {
    const startedAt = Date.now();
    if (ctx.secret.botToken) {
      const base = ctx.config.apiBaseUrl.replace(/\/$/, "");
      try {
        const res = await fetch(`${base}/users/@me`, {
          headers: { authorization: `Bot ${ctx.secret.botToken}` },
          signal: ctx.signal,
        });
        const json = (await res.json()) as { username?: string };
        return {
          ok: res.ok,
          status: res.ok ? "healthy" : "unhealthy",
          latencyMs: Date.now() - startedAt,
          message: json.username ? `Bot: ${json.username}` : `HTTP ${res.status}`,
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
      message: ctx.secret.webhookUrl ? "Webhook configured" : "Requires botToken or webhookUrl",
      checkedAt: new Date().toISOString(),
    };
  },

  async sendReport(ctx, payload) {
    if (!ctx.connection) {
      throw new PluginConfigError("Discord activation requires a Connection");
    }
    const embed = buildDiscordEmbed(payload);

    if (ctx.connection.secret.botToken) {
      const base = ctx.connection.config.apiBaseUrl.replace(/\/$/, "");
      const targetChannel = payload.externalThreadId ?? payload.externalChatId ?? ctx.scope.channelId;
      const res = await fetch(`${base}/channels/${encodeURIComponent(targetChannel)}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bot ${ctx.connection.secret.botToken}`,
        },
        body: JSON.stringify({ embeds: [embed] }),
        signal: ctx.signal,
      });
      if (!res.ok) {
        throw new Error(`Discord create message failed with HTTP ${res.status}`);
      }
      const json = (await res.json()) as { id?: string };
      const id = json.id ?? String(Date.now());
      return { externalMessageId: id, externalThreadId: targetChannel };
    }

    if (ctx.connection.secret.webhookUrl) {
      const url = new URL(ctx.connection.secret.webhookUrl);
      url.searchParams.set("wait", "true");
      if (payload.externalThreadId) {
        url.searchParams.set("thread_id", payload.externalThreadId);
      }
      const res = await fetch(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ embeds: [embed] }),
        signal: ctx.signal,
      });
      if (!res.ok) {
        throw new Error(`Discord webhook failed with HTTP ${res.status}`);
      }
      const json = (await res.json().catch(() => ({}))) as { id?: string };
      return { externalMessageId: json.id ?? `webhook-${Date.now()}` };
    }

    throw new PluginConfigError("Discord connection requires botToken or webhookUrl");
  },

  async updateMessage(ctx, externalMessageId, payload) {
    if (!ctx.connection?.secret.botToken) {
      throw new PluginConfigError("Discord updateMessage requires secret.botToken");
    }
    const base = ctx.connection.config.apiBaseUrl.replace(/\/$/, "");
    const body =
      "report" in payload
        ? { embeds: [buildDiscordEmbed(payload)] }
        : { content: formatDiscordProgress(payload) };

    const res = await fetch(
      `${base}/channels/${encodeURIComponent(ctx.scope.channelId)}/messages/${encodeURIComponent(externalMessageId)}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bot ${ctx.connection.secret.botToken}`,
        },
        body: JSON.stringify(body),
        signal: ctx.signal,
      },
    );
    if (!res.ok) {
      throw new Error(`Discord edit message failed with HTTP ${res.status}`);
    }
  },

  async handleWebhook(ctx, req) {
    const publicKeyHex = ctx.connection?.config.publicKeyHex;
    if (publicKeyHex) {
      verifyDiscordSignature(
        publicKeyHex,
        getHeaderIgnoreCase(req.headers, "x-signature-timestamp"),
        getHeaderIgnoreCase(req.headers, "x-signature-ed25519"),
        req.rawBody,
      );
    }

    const body = req.body as {
      id?: string;
      type?: number;
      channel_id?: string;
      member?: { user?: { id?: string; username?: string } };
      user?: { id?: string; username?: string };
      data?: {
        name?: string;
        options?: Array<{ name: string; value?: string | number | boolean }>;
      };
    };

    // Type 2 = APPLICATION_COMMAND
    if (body.type !== 2 || !body.data?.name || !body.channel_id) {
      return null;
    }

    const user = body.member?.user ?? body.user;
    if (!user?.id) return null;

    const optionsMap: Record<string, string> = {};
    for (const opt of body.data.options ?? []) {
      if (opt.value !== undefined) {
        optionsMap[opt.name] = String(opt.value);
      }
    }

    const promptText = optionsMap.prompt ?? optionsMap.query ?? "";
    const parsed = parseInboundCommand(`/${body.data.name} ${promptText}`);

    const inbound: InboundEvent = {
      channelType: "discord",
      externalChatId: body.channel_id,
      externalUserId: user.id,
      externalUserName: user.username,
      externalMessageId: body.id ?? String(Date.now()),
      command: parsed.command,
      text: parsed.text,
      args: { ...parsed.args, ...optionsMap },
      receivedAt: new Date().toISOString(),
    };
    return inbound;
  },
});
