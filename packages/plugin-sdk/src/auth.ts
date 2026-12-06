import { z } from "zod";

export const ConnectionCategorySchema = z.enum(["source", "channel", "llm"]);
export type ConnectionCategory = z.infer<typeof ConnectionCategorySchema>;

export const AuthTypeSchema = z.enum([
  "none",
  "bearer",
  "api_key",
  "basic",
  "oauth2",
  "custom_headers",
  "mtls",
]);
export type AuthType = z.infer<typeof AuthTypeSchema>;

export const HealthStatusSchema = z.enum(["unknown", "healthy", "degraded", "unhealthy"]);
export type HealthStatus = z.infer<typeof HealthStatusSchema>;

export const HealthCheckResultSchema = z.object({
  ok: z.boolean(),
  status: HealthStatusSchema,
  latencyMs: z.number().nonnegative(),
  message: z.string().optional(),
  checkedAt: z.string().datetime({ offset: true }),
});
export type HealthCheckResult = z.infer<typeof HealthCheckResultSchema>;

export interface PluginLogger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export interface ConnectionContext<TConn = Record<string, unknown>, TSecret = Record<string, unknown>> {
  connectionId: string;
  connectionName: string;
  pluginType: string;
  authType: AuthType;
  config: TConn;
  secret: TSecret;
  /** Resolved ready-to-send HTTP auth headers (e.g. Authorization, X-API-Key). */
  authHeaders: Record<string, string>;
  signal: AbortSignal;
  logger: PluginLogger;
}

export interface ActivationContext<
  TConn = Record<string, unknown>,
  TSecret = Record<string, unknown>,
  TScope = Record<string, unknown>,
> {
  runId: string;
  activationId: string;
  activationName: string;
  pluginType: string;
  tags: readonly string[];
  localOnlyLlm: boolean;
  scope: TScope;
  connection: ConnectionContext<TConn, TSecret> | null;
  signal: AbortSignal;
  logger: PluginLogger;
}
