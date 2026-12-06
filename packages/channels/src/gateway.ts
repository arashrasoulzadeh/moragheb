import { timingSafeEqual } from "node:crypto";
import {
  ChannelUnauthorizedError,
  type InboundCommandType,
  type InboundEvent,
} from "@moragheb/plugin-sdk";
import type { CoordinationStore } from "@moragheb/db";

export interface ParsedInboundCommand {
  command: InboundCommandType;
  text: string;
  args: Record<string, string>;
}

/**
 * Normalizes chat messages into Moragheb commands:
 * - `/check` or `/check --tag payments`
 * - `/ask why is checkout slow?`
 * - `/analyze 2026-12-06T14:15:00Z..2026-12-06T14:45:00Z optional prompt`
 * - `@moragheb status` -> `check`
 * - Thread reply without explicit slash command -> `reply`
 * - Free-form question -> `ask`
 */
export function parseInboundCommand(
  rawText: string,
  options?: { isThreadReply?: boolean },
): ParsedInboundCommand {
  // Strip leading bot mentions like `<@U12345>` (Slack/Discord) or `@moragheb`
  const cleaned = rawText
    .replace(/^(?:<@!?\w+>|@[a-zA-Z0-9_.-]+)[:,]?\s*/i, "")
    .trim();

  const args: Record<string, string> = {};

  // Extract simple `--key value` flags
  const withoutFlags = cleaned
    .replace(/--([a-zA-Z0-9_-]+)(?:=|\s+)([^\s]+)/g, (_m, k: string, v: string) => {
      args[k] = v;
      return "";
    })
    .replace(/\s+/g, " ")
    .trim();

  const lower = withoutFlags.toLowerCase();

  if (lower === "/check" || lower.startsWith("/check ") || lower === "check" || lower === "status") {
    const rest = withoutFlags.replace(/^\/?(check|status)\b\s*/i, "").trim();
    return { command: "check", text: rest, args };
  }

  if (lower === "/ask" || lower.startsWith("/ask ")) {
    const rest = withoutFlags.replace(/^\/ask\b\s*/i, "").trim();
    return { command: "ask", text: rest, args };
  }

  if (lower === "/analyze" || lower.startsWith("/analyze ")) {
    let rest = withoutFlags.replace(/^\/analyze\b\s*/i, "").trim();
    // Support shorthand `from..to` range token
    const rangeMatch = rest.match(/^(\S+)\.\.(\S+)(?:\s+(.*))?$/);
    if (rangeMatch) {
      args.from = rangeMatch[1]!;
      args.to = rangeMatch[2]!;
      rest = (rangeMatch[3] ?? "").trim();
    }
    return { command: "analyze", text: rest, args };
  }

  if (options?.isThreadReply) {
    return { command: "reply", text: withoutFlags, args };
  }

  return { command: "ask", text: withoutFlags, args };
}

export function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export interface ChannelAccessPolicy {
  allowedChatIds?: readonly string[];
  allowedUserIds?: readonly string[];
  rateLimitMaxRequests?: number;
  rateLimitWindowMs?: number;
}

export interface ThreadContextRecord {
  incidentId: string | null;
  lastRunId: string | null;
}

export interface ChannelThreadStore {
  findThread(
    channelActivationId: string,
    externalChatId: string,
    externalThreadId: string,
  ): Promise<ThreadContextRecord | null>;
  upsertThread(
    channelActivationId: string,
    externalChatId: string,
    externalThreadId: string,
    context: ThreadContextRecord,
  ): Promise<void>;
}

export interface AuthorizedInboundContext {
  channelActivationId: string;
  event: InboundEvent;
  threadContext: ThreadContextRecord | null;
}

/**
 * Central inbound security & routing gateway for all Channel Plugins:
 * 1. Enforces allowedChatIds & allowedUserIds allowlists.
 * 2. Enforces per-user sliding rate limit via Redis / CoordinationStore.
 * 3. Hydrates thread -> incident_id context for conversational follow-ups.
 */
export class ChannelGateway {
  constructor(
    private readonly store: CoordinationStore,
    private readonly threadStore?: ChannelThreadStore,
  ) {}

  async processInbound(
    channelActivationId: string,
    event: InboundEvent,
    policy: ChannelAccessPolicy,
    onAuthorized: (ctx: AuthorizedInboundContext) => Promise<void>,
  ): Promise<void> {
    if (
      policy.allowedChatIds &&
      policy.allowedChatIds.length > 0 &&
      !policy.allowedChatIds.includes(event.externalChatId)
    ) {
      throw new ChannelUnauthorizedError(
        `Chat '${event.externalChatId}' is not in allowedChatIds for channel activation '${channelActivationId}'`,
      );
    }

    if (
      policy.allowedUserIds &&
      policy.allowedUserIds.length > 0 &&
      !policy.allowedUserIds.includes(event.externalUserId)
    ) {
      throw new ChannelUnauthorizedError(
        `User '${event.externalUserId}' is not in allowedUserIds for channel activation '${channelActivationId}'`,
      );
    }

    await this.enforceRateLimit(channelActivationId, event.externalUserId, policy);

    let threadContext: ThreadContextRecord | null = null;
    if (this.threadStore && event.externalThreadId) {
      threadContext = await this.threadStore.findThread(
        channelActivationId,
        event.externalChatId,
        event.externalThreadId,
      );
    }

    await onAuthorized({
      channelActivationId,
      event,
      threadContext,
    });
  }

  private async enforceRateLimit(
    channelActivationId: string,
    externalUserId: string,
    policy: ChannelAccessPolicy,
  ): Promise<void> {
    const maxReq = policy.rateLimitMaxRequests ?? 20;
    const windowMs = policy.rateLimitWindowMs ?? 60_000;
    const key = `moragheb:rl:ch:${channelActivationId}:${externalUserId}`;

    const raw = await this.store.get(key);
    const count = raw ? Number.parseInt(raw, 10) : 0;
    if (Number.isFinite(count) && count >= maxReq) {
      throw new ChannelUnauthorizedError(
        `Rate limit exceeded for user '${externalUserId}' (${maxReq} req/${windowMs}ms)`,
      );
    }

    const ttl = raw ? await this.store.pttl(key) : windowMs;
    await this.store.set(
      key,
      String((Number.isFinite(count) ? count : 0) + 1),
      ttl > 0 ? ttl : windowMs,
    );
  }
}
