import { z } from "zod";
import type { ActivationContext, ConnectionContext, HealthCheckResult } from "./auth.js";
import { IncidentReportSchema, type IncidentReport } from "./telemetry.js";
import { RunModeSchema, SeveritySchema, TimeWindowSchema } from "./time-window.js";

export const ChannelPluginManifestSchema = z.object({
  type: z.string().min(1).regex(/^[a-z0-9-]+$/),
  version: z.string().min(1),
  category: z.literal("channel"),
  displayName: z.string().min(1),
  description: z.string().min(1),
  supportedAuthTypes: z.array(z.string()).min(1),
  capabilities: z.object({
    supportsOutbound: z.boolean(),
    supportsInboundWebhook: z.boolean(),
    supportsInboundPolling: z.boolean(),
    supportsMessageEdit: z.boolean(),
    supportsThreads: z.boolean(),
  }),
});
export type ChannelPluginManifest = z.infer<typeof ChannelPluginManifestSchema>;

export const OutboundReportSchema = z.object({
  runId: z.string().min(1),
  incidentId: z.string().optional(),
  mode: RunModeSchema,
  window: TimeWindowSchema,
  report: IncidentReportSchema,
  webUrl: z.string().url().optional(),
  externalChatId: z.string().optional(),
  externalThreadId: z.string().optional(),
});
export type OutboundReport = z.infer<typeof OutboundReportSchema>;

export const OutboundProgressSchema = z.object({
  runId: z.string().min(1),
  phase: z.enum(["stage1_collecting", "stage1_complete", "stage2_investigating", "complete", "failed"]),
  message: z.string().min(1),
  severity: SeveritySchema.optional(),
  activationStatuses: z
    .array(
      z.object({
        activationName: z.string().min(1),
        status: z.enum(["pending", "ok", "warning", "critical", "error"]),
        latencyMs: z.number().nonnegative().optional(),
      }),
    )
    .optional(),
});
export type OutboundProgress = z.infer<typeof OutboundProgressSchema>;

export const InboundCommandTypeSchema = z.enum(["check", "ask", "analyze", "reply", "action"]);
export type InboundCommandType = z.infer<typeof InboundCommandTypeSchema>;

export const InboundEventSchema = z.object({
  channelType: z.string().min(1),
  externalChatId: z.string().min(1),
  externalUserId: z.string().min(1),
  externalUserName: z.string().optional(),
  externalMessageId: z.string().min(1),
  externalThreadId: z.string().optional(),
  command: InboundCommandTypeSchema,
  text: z.string(),
  args: z.record(z.string(), z.string()).default({}),
  actionId: z.string().optional(),
  receivedAt: z.string().datetime({ offset: true }),
});
export type InboundEvent = z.infer<typeof InboundEventSchema>;

export interface RawWebhookRequest {
  headers: Record<string, string | undefined>;
  rawBody: string;
  body: unknown;
  query: Record<string, string | undefined>;
}

export interface SendMessageResult {
  externalMessageId: string;
  externalThreadId?: string;
}

export interface ChannelPlugin<
  TConn = Record<string, unknown>,
  TSecret = Record<string, unknown>,
  TScope = Record<string, unknown>,
> {
  readonly manifest: ChannelPluginManifest;
  readonly connectionSchema: z.ZodType<TConn, z.ZodTypeDef, unknown>;
  readonly secretSchema: z.ZodType<TSecret, z.ZodTypeDef, unknown>;
  readonly activationSchema: z.ZodType<TScope, z.ZodTypeDef, unknown>;

  testConnection(ctx: ConnectionContext<TConn, TSecret>): Promise<HealthCheckResult>;

  sendReport(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    payload: OutboundReport,
  ): Promise<SendMessageResult>;

  updateMessage?(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    externalMessageId: string,
    payload: OutboundProgress | OutboundReport,
  ): Promise<void>;

  handleWebhook?(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    req: RawWebhookRequest,
  ): Promise<InboundEvent | null>;

  startListener?(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    onEvent: (event: InboundEvent) => Promise<void>,
  ): Promise<{ stop: () => Promise<void> }>;
}

export function defineChannelPlugin<TConn, TSecret, TScope>(
  plugin: ChannelPlugin<TConn, TSecret, TScope>,
): ChannelPlugin<TConn, TSecret, TScope> {
  ChannelPluginManifestSchema.parse(plugin.manifest);
  return plugin;
}

export type { IncidentReport };
