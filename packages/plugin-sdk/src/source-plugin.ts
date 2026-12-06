import { z } from "zod";
import type { ActivationContext, ConnectionContext, HealthCheckResult } from "./auth.js";
import type { CollectResult, Finding, Signal } from "./telemetry.js";
import type { TimeWindow } from "./time-window.js";

export interface PluginToolResult {
  /** Compact JSON-serializable data returned to the LLM (bounded in size). */
  data: unknown;
  /** Optional deep link back to upstream observability UI. */
  deepLink?: string;
  /** True when results were truncated/downsampled to stay within token budgets. */
  truncated?: boolean;
}

export interface PluginTool<TInput = unknown> {
  name: string;
  description: string;
  /** Enforced read-only invariant for all Stage 2 LLM drill-down tools. */
  readonly readOnly: true;
  inputSchema: z.ZodType<TInput, z.ZodTypeDef, unknown>;
  execute(input: TInput, signal: AbortSignal): Promise<PluginToolResult>;
}

export function definePluginTool<TInput>(tool: PluginTool<TInput>): PluginTool<unknown> {
  return {
    name: tool.name,
    description: tool.description,
    readOnly: true,
    inputSchema: tool.inputSchema as z.ZodType<unknown, z.ZodTypeDef, unknown>,
    async execute(rawInput: unknown, signal: AbortSignal): Promise<PluginToolResult> {
      const parsed = tool.inputSchema.parse(rawInput);
      return tool.execute(parsed, signal);
    },
  };
}

export const SourcePluginManifestSchema = z.object({
  type: z.string().min(1).regex(/^[a-z0-9-]+$/),
  version: z.string().min(1),
  category: z.literal("source"),
  displayName: z.string().min(1),
  description: z.string().min(1),
  requiresConnection: z.boolean(),
  supportedAuthTypes: z.array(z.string()).min(1),
  capabilities: z.object({
    supportsLive: z.boolean(),
    supportsHistorical: z.boolean(),
    supportsDrillDownTools: z.boolean(),
  }),
});
export type SourcePluginManifest = z.infer<typeof SourcePluginManifestSchema>;

export interface SourcePlugin<
  TConn = Record<string, unknown>,
  TSecret = Record<string, unknown>,
  TScope = Record<string, unknown>,
> {
  readonly manifest: SourcePluginManifest;
  readonly connectionSchema: z.ZodType<TConn, z.ZodTypeDef, unknown>;
  readonly secretSchema: z.ZodType<TSecret, z.ZodTypeDef, unknown>;
  readonly activationSchema: z.ZodType<TScope, z.ZodTypeDef, unknown>;

  testConnection(ctx: ConnectionContext<TConn, TSecret>): Promise<HealthCheckResult>;

  /** Stage 1: Fast telemetry collection bounded by ctx.signal. */
  collect(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    window: TimeWindow,
  ): Promise<CollectResult>;

  /** Stage 1: Deterministic rule checks returning Findings. */
  evaluate(signals: readonly Signal[], scope: TScope): Finding[];

  /** Stage 2: Read-only drill-down tools scoped to the run's TimeWindow. */
  getTools?(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    window: TimeWindow,
  ): readonly PluginTool<unknown>[];
}

export function defineSourcePlugin<TConn, TSecret, TScope>(
  plugin: SourcePlugin<TConn, TSecret, TScope>,
): SourcePlugin<TConn, TSecret, TScope> {
  SourcePluginManifestSchema.parse(plugin.manifest);
  return plugin;
}
