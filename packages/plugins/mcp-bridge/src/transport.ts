import { spawn } from "node:child_process";
import {
  JsonRpcResponseSchema,
  MoraghebError,
  PluginConfigError,
} from "@moragheb/plugin-sdk";

export interface StdioJsonRpcOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  maxStdoutBytes: number;
  signal: AbortSignal;
}

/**
 * Invokes a local subprocess speaking line-delimited JSON-RPC 2.0 over stdin/stdout.
 * Enforces AbortSignal cancellation and a strict stdout byte cap.
 */
export async function callStdioJsonRpc(
  options: StdioJsonRpcOptions,
  requests: Array<{ id: number | string; method: string; params?: Record<string, unknown> }>,
): Promise<Map<number | string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBytes = 0;
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;
    const responses = new Map<number | string, unknown>();
    const expectedIds = new Set(requests.map((r) => r.id));

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener("abort", onAbort);
      if (!child.killed) {
        child.kill("SIGTERM");
      }
      if (err) {
        reject(err);
      } else {
        resolve(responses);
      }
    };

    const onAbort = (): void => {
      child.kill("SIGKILL");
      finish(new MoraghebError("SUBPROCESS_ABORTED", `External plugin '${options.command}' aborted`));
    };

    if (options.signal.aborted) {
      onAbort();
      return;
    }
    options.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > options.maxStdoutBytes) {
        child.kill("SIGKILL");
        finish(
          new MoraghebError(
            "SUBPROCESS_OUTPUT_LIMIT",
            `External plugin stdout exceeded ${options.maxStdoutBytes} bytes`,
          ),
        );
        return;
      }

      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(line);
        } catch {
          continue;
        }
        const validated = JsonRpcResponseSchema.safeParse(parsedJson);
        if (!validated.success) continue;

        const msg = validated.data;
        if (msg.id === null || !expectedIds.has(msg.id)) continue;

        if ("error" in msg) {
          finish(
            new MoraghebError(
              "EXTERNAL_RPC_ERROR",
              `External plugin RPC error (${msg.error.code}): ${msg.error.message}`,
            ),
          );
          return;
        }
        responses.set(msg.id, msg.result);
        if (responses.size === expectedIds.size) {
          finish();
          return;
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 4096) {
        stderrBuf += chunk.toString("utf8");
      }
    });

    child.once("error", (err) => {
      finish(new MoraghebError("SUBPROCESS_SPAWN_ERROR", err.message, { cause: err }));
    });

    child.once("close", (code) => {
      if (settled) return;
      if (responses.size === expectedIds.size) {
        finish();
      } else {
        finish(
          new MoraghebError(
            "SUBPROCESS_INCOMPLETE",
            `External plugin exited with code ${code ?? "null"} before returning all JSON-RPC responses${stderrBuf ? `: ${stderrBuf.trim().slice(0, 300)}` : ""}`,
          ),
        );
      }
    });

    for (const req of requests) {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: req.id, method: req.method, params: req.params ?? {} })}\n`,
      );
    }
    child.stdin.end();
  });
}

export async function callMcpHttpJsonRpc(
  endpointUrl: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  if (!endpointUrl) {
    throw new PluginConfigError("mcp_http transport requires connection.config.endpointUrl");
  }

  const response = await fetch(endpointUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
    signal,
  });

  if (!response.ok) {
    const preview = (await response.text().catch(() => "")).slice(0, 200);
    throw new MoraghebError(
      "MCP_HTTP_ERROR",
      `MCP HTTP endpoint returned ${response.status}: ${preview}`,
    );
  }

  const json: unknown = await response.json();
  const parsed = JsonRpcResponseSchema.parse(json);
  if ("error" in parsed) {
    throw new MoraghebError(
      "MCP_RPC_ERROR",
      `MCP RPC error (${parsed.error.code}): ${parsed.error.message}`,
    );
  }
  return parsed.result;
}
