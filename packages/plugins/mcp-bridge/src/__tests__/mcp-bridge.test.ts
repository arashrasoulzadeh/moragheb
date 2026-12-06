import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeTimeWindow } from "@moragheb/plugin-sdk";
import { createNoopLogger, runSourcePluginContractTests } from "@moragheb/plugin-sdk/testing";
import { mcpBridgePlugin } from "../plugin.js";

const SAMPLE_SUBPROCESS_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "moragheb.healthCheck") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true, message: "custom script ready" } }));
  } else if (req.method === "moragheb.collect") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        signals: [{
          id: "disk-1",
          kind: "metric",
          name: "disk_usage",
          timestamp: req.params.window.to,
          value: 94,
          unit: "percent",
          labels: { host: "worker-1" },
          summary: "Disk usage 94%",
          metadata: { severity: "warning" }
        }]
      }
    }));
  } else if (req.method === "moragheb.invokeTool") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { tool: req.params.toolName, topDirs: ["/var/log: 42GB"] }
    }));
  }
});
`;

describe("@moragheb/plugin-mcp-bridge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs a real subprocess JSON-RPC plugin and passes contract tests", async () => {
    const report = await runSourcePluginContractTests({
      plugin: mcpBridgePlugin,
      connectionConfig: {
        transport: "subprocess_jsonrpc",
        command: process.execPath,
        args: ["-e", SAMPLE_SUBPROCESS_SCRIPT],
        maxStdoutBytes: 1024 * 1024,
      },
      secret: {},
      scope: {
        pluginScope: { host: "worker-1" },
        stage1ToolCalls: [],
        allowedReadOnlyTools: ["inspect_disk"],
      },
    });

    expect(report.passed).toBe(true);
  });

  it("invokes MCP HTTP tools for Stage 1 and only exposes allowlisted read-only Stage 2 tools", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "pod/checkout-api CrashLoopBackOff" }] },
        }),
        { status: 200 },
      ),
    );

    const window = normalizeTimeWindow({
      mode: "live",
      from: new Date(Date.now() - 60_000),
      to: new Date(),
    });

    const scope = mcpBridgePlugin.activationSchema.parse({
      stage1ToolCalls: [
        {
          id: "k8s_pods",
          name: "K8s Pod Status",
          toolName: "list_pods",
          arguments: { namespace: "prod" },
          alertOnContains: "CrashLoopBackOff",
          alertSeverity: "critical",
        },
      ],
      allowedReadOnlyTools: ["get_pod_logs"],
    });

    const ctx = {
      runId: "r-mcp",
      activationId: "act-k8s",
      activationName: "k8s-prod",
      pluginType: "mcp-bridge",
      tags: ["infra"],
      localOnlyLlm: false,
      scope,
      connection: {
        connectionId: "conn-k8s-mcp",
        connectionName: "k8s-mcp",
        pluginType: "mcp-bridge",
        authType: "bearer" as const,
        config: {
          transport: "mcp_http" as const,
          endpointUrl: "https://mcp.internal/k8s",
          args: [],
          maxStdoutBytes: 1024 * 1024,
        },
        secret: { token: "mcp-secret" },
        authHeaders: { authorization: "Bearer mcp-secret" },
        signal: new AbortController().signal,
        logger: createNoopLogger(),
      },
      signal: new AbortController().signal,
      logger: createNoopLogger(),
    };

    const collected = await mcpBridgePlugin.collect(ctx, window);
    const findings = mcpBridgePlugin.evaluate(collected.signals, scope);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("critical");

    const tools = mcpBridgePlugin.getTools!(ctx, window);
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("external_get_pod_logs");
    expect(tools[0]?.readOnly).toBe(true);
  });
});
