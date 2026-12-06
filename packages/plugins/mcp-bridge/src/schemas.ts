import { z } from "zod";

export const McpBridgeConnectionSchema = z.object({
  transport: z.enum(["subprocess_jsonrpc", "mcp_http", "mcp_stdio"]),
  /** Required for mcp_http */
  endpointUrl: z.string().url().optional(),
  /** Required for subprocess_jsonrpc or mcp_stdio */
  command: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  maxStdoutBytes: z.number().int().positive().max(5 * 1024 * 1024).default(1024 * 1024),
  headerName: z.string().optional(),
});
export type McpBridgeConnectionConfig = z.infer<typeof McpBridgeConnectionSchema>;

export const McpBridgeSecretSchema = z.object({
  token: z.string().optional(),
  apiKey: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type McpBridgeSecret = z.infer<typeof McpBridgeSecretSchema>;

export const Stage1ToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  toolName: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
  /** Optional substring that, if present in the result, raises a warning/critical finding. */
  alertOnContains: z.string().optional(),
  alertSeverity: z.enum(["warning", "critical"]).default("warning"),
});

export const McpBridgeActivationScopeSchema = z.object({
  /** Passed to subprocess plugins in moragheb.collect params.scope */
  pluginScope: z.record(z.string(), z.unknown()).default({}),
  /** MCP tools invoked during Stage 1 collect() */
  stage1ToolCalls: z.array(Stage1ToolCallSchema).default([]),
  /** Explicit allowlist of strictly read-only external tool names exposed to Stage 2 LLM. */
  allowedReadOnlyTools: z.array(z.string().min(1)).default([]),
});
export type McpBridgeActivationScope = z.infer<typeof McpBridgeActivationScopeSchema>;
