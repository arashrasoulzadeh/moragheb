import { z } from "zod";
import {
  CollectResultSchema,
  MoraghebError,
  PluginConfigError,
  definePluginTool,
  defineSourcePlugin,
  type ConnectionContext,
  type Finding,
  type Signal,
} from "@moragheb/plugin-sdk";
import {
  McpBridgeActivationScopeSchema,
  McpBridgeConnectionSchema,
  McpBridgeSecretSchema,
  type McpBridgeConnectionConfig,
  type McpBridgeSecret,
} from "./schemas.js";
import { callMcpHttpJsonRpc, callStdioJsonRpc } from "./transport.js";

function requireCommand(conn: ConnectionContext<McpBridgeConnectionConfig, McpBridgeSecret>): string {
  if (!conn.config.command) {
    throw new PluginConfigError(
      `Transport '${conn.config.transport}' requires connection.config.command`,
    );
  }
  return conn.config.command;
}

function requireEndpoint(conn: ConnectionContext<McpBridgeConnectionConfig, McpBridgeSecret>): string {
  if (!conn.config.endpointUrl) {
    throw new PluginConfigError("Transport 'mcp_http' requires connection.config.endpointUrl");
  }
  return conn.config.endpointUrl;
}

export const mcpBridgePlugin = defineSourcePlugin({
  manifest: {
    type: "mcp-bridge",
    version: "0.1.0",
    category: "source",
    displayName: "External MCP / Subprocess Plugin Bridge",
    description:
      "Connects external MCP servers (Streamable HTTP or stdio) and polyglot subprocess JSON-RPC plugins (Python, Go, Rust, Bash).",
    requiresConnection: true,
    supportedAuthTypes: ["none", "bearer", "api_key", "custom_headers"],
    capabilities: {
      supportsLive: true,
      supportsHistorical: true,
      supportsDrillDownTools: true,
    },
  },

  connectionSchema: McpBridgeConnectionSchema,
  secretSchema: McpBridgeSecretSchema,
  activationSchema: McpBridgeActivationScopeSchema,

  async testConnection(ctx) {
    const startedAt = Date.now();
    try {
      if (ctx.config.transport === "subprocess_jsonrpc") {
        const command = requireCommand(ctx);
        const res = await callStdioJsonRpc(
          {
            command,
            args: ctx.config.args,
            cwd: ctx.config.cwd,
            env: ctx.secret.env,
            maxStdoutBytes: ctx.config.maxStdoutBytes,
            signal: ctx.signal,
          },
          [{ id: 1, method: "moragheb.healthCheck", params: {} }],
        );
        const payload = res.get(1) as { ok?: boolean; message?: string } | undefined;
        return {
          ok: payload?.ok !== false,
          status: payload?.ok !== false ? "healthy" : "unhealthy",
          latencyMs: Date.now() - startedAt,
          message: payload?.message ?? "Subprocess plugin healthy",
          checkedAt: new Date().toISOString(),
        };
      }

      if (ctx.config.transport === "mcp_http") {
        const url = requireEndpoint(ctx);
        await callMcpHttpJsonRpc(url, ctx.authHeaders, "tools/list", {}, ctx.signal);
        return {
          ok: true,
          status: "healthy",
          latencyMs: Date.now() - startedAt,
          message: "MCP HTTP server reachable",
          checkedAt: new Date().toISOString(),
        };
      }

      // mcp_stdio
      const command = requireCommand(ctx);
      await callStdioJsonRpc(
        {
          command,
          args: ctx.config.args,
          cwd: ctx.config.cwd,
          env: ctx.secret.env,
          maxStdoutBytes: ctx.config.maxStdoutBytes,
          signal: ctx.signal,
        },
        [
          {
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "moragheb", version: "0.1.0" },
            },
          },
          { id: 2, method: "tools/list", params: {} },
        ],
      );
      return {
        ok: true,
        status: "healthy",
        latencyMs: Date.now() - startedAt,
        message: "MCP stdio server reachable",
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

  async collect(ctx, window) {
    if (!ctx.connection) {
      throw new PluginConfigError("mcp-bridge activation requires a Connection");
    }

    const conn = ctx.connection;

    if (conn.config.transport === "subprocess_jsonrpc") {
      const command = requireCommand(conn);
      const res = await callStdioJsonRpc(
        {
          command,
          args: conn.config.args,
          cwd: conn.config.cwd,
          env: conn.secret.env,
          maxStdoutBytes: conn.config.maxStdoutBytes,
          signal: ctx.signal,
        },
        [
          {
            id: 1,
            method: "moragheb.collect",
            params: {
              window,
              scope: ctx.scope.pluginScope,
              authHeaders: conn.authHeaders,
            },
          },
        ],
      );
      return CollectResultSchema.parse(res.get(1));
    }

    // MCP mode (mcp_http or mcp_stdio): execute configured Stage 1 tool calls
    const signals: Signal[] = [];
    for (const call of ctx.scope.stage1ToolCalls) {
      let result: unknown;
      if (conn.config.transport === "mcp_http") {
        result = await callMcpHttpJsonRpc(
          requireEndpoint(conn),
          conn.authHeaders,
          "tools/call",
          {
            name: call.toolName,
            arguments: { ...call.arguments, from: window.from, to: window.to },
          },
          ctx.signal,
        );
      } else {
        const responses = await callStdioJsonRpc(
          {
            command: requireCommand(conn),
            args: conn.config.args,
            cwd: conn.config.cwd,
            env: conn.secret.env,
            maxStdoutBytes: conn.config.maxStdoutBytes,
            signal: ctx.signal,
          },
          [
            {
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: { name: "moragheb", version: "0.1.0" },
              },
            },
            {
              id: 2,
              method: "tools/call",
              params: {
                name: call.toolName,
                arguments: { ...call.arguments, from: window.from, to: window.to },
              },
            },
          ],
        );
        result = responses.get(2);
      }

      const serialized =
        typeof result === "string" ? result : JSON.stringify(result ?? {});
      signals.push({
        id: `mcp:${call.id}`,
        kind: "custom",
        name: call.name,
        timestamp: window.to,
        value: serialized.slice(0, 500),
        labels: { callId: call.id, toolName: call.toolName },
        summary: serialized.slice(0, 300),
        metadata: { callId: call.id, toolName: call.toolName, raw: result },
      });
    }

    return { signals };
  },

  evaluate(signals, scope) {
    const findings: Finding[] = [];
    const callById = new Map(scope.stage1ToolCalls.map((c) => [c.id, c]));

    for (const signal of signals) {
      // Subprocess plugins can attach explicit severity in metadata
      const explicitSeverity = signal.metadata?.severity;
      if (explicitSeverity === "warning" || explicitSeverity === "critical") {
        findings.push({
          ruleId: `external_${signal.id}`,
          entity: signal.name,
          severity: explicitSeverity,
          title: `${signal.name}: ${explicitSeverity}`,
          message: signal.summary ?? String(signal.value ?? ""),
          timestamp: signal.timestamp,
          signalIds: [signal.id],
          deepLink: signal.deepLink,
        });
        continue;
      }

      const callId = signal.labels.callId;
      const call = callId ? callById.get(callId) : undefined;
      if (call?.alertOnContains) {
        const text = `${signal.summary ?? ""} ${String(signal.value ?? "")}`;
        if (text.includes(call.alertOnContains)) {
          findings.push({
            ruleId: `mcp_${call.id}`,
            entity: call.name,
            severity: call.alertSeverity,
            title: `${call.name} matched alert pattern '${call.alertOnContains}'`,
            message: signal.summary ?? text.slice(0, 240),
            timestamp: signal.timestamp,
            signalIds: [signal.id],
          });
        }
      }
    }

    return findings;
  },

  getTools(ctx, window) {
    if (!ctx.connection || ctx.scope.allowedReadOnlyTools.length === 0) {
      return [];
    }

    const conn = ctx.connection;
    const allowlist = new Set(ctx.scope.allowedReadOnlyTools);

    return ctx.scope.allowedReadOnlyTools.map((toolName) =>
      definePluginTool({
        name: `external_${toolName}`,
        description: `Invoke allowlisted read-only external tool '${toolName}' scoped to [${window.from} .. ${window.to}].`,
        readOnly: true,
        inputSchema: z.object({
          arguments: z.record(z.string(), z.unknown()).default({}),
        }),
        async execute(input, signal) {
          if (!allowlist.has(toolName)) {
            throw new MoraghebError(
              "TOOL_NOT_ALLOWLISTED",
              `External tool '${toolName}' is not in allowedReadOnlyTools`,
            );
          }

          if (conn.config.transport === "subprocess_jsonrpc") {
            const res = await callStdioJsonRpc(
              {
                command: requireCommand(conn),
                args: conn.config.args,
                cwd: conn.config.cwd,
                env: conn.secret.env,
                maxStdoutBytes: conn.config.maxStdoutBytes,
                signal,
              },
              [
                {
                  id: 1,
                  method: "moragheb.invokeTool",
                  params: {
                    toolName,
                    args: input.arguments,
                    window,
                  },
                },
              ],
            );
            return { data: res.get(1) };
          }

          if (conn.config.transport === "mcp_http") {
            const data = await callMcpHttpJsonRpc(
              requireEndpoint(conn),
              conn.authHeaders,
              "tools/call",
              {
                name: toolName,
                arguments: { ...input.arguments, from: window.from, to: window.to },
              },
              signal,
            );
            return { data };
          }

          const res = await callStdioJsonRpc(
            {
              command: requireCommand(conn),
              args: conn.config.args,
              cwd: conn.config.cwd,
              env: conn.secret.env,
              maxStdoutBytes: conn.config.maxStdoutBytes,
              signal,
            },
            [
              {
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2024-11-05",
                  capabilities: {},
                  clientInfo: { name: "moragheb", version: "0.1.0" },
                },
              },
              {
                id: 2,
                method: "tools/call",
                params: {
                  name: toolName,
                  arguments: { ...input.arguments, from: window.from, to: window.to },
                },
              },
            ],
          );
          return { data: res.get(2) };
        },
      }),
    );
  },
});
