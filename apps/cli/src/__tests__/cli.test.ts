import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCliProgram } from "../index.js";

describe("@moragheb/cli", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("executes `ask` command in human and --json modes", async () => {
    const payload = JSON.stringify({
      runId: "run-cli-1",
      mode: "live",
      overallSeverity: "warning",
      stage2Executed: true,
      durationMs: 320,
      snapshots: [
        {
          activationId: "a1",
          activationName: "grafana-payments",
          pluginType: "grafana",
          source: "live",
          severity: "warning",
          latencyMs: 95,
          signals: [],
          findings: [
            {
              ruleId: "high_latency",
              entity: "checkout-api",
              severity: "warning",
              title: "p95 latency elevated",
              message: "p95 is 820ms",
              timestamp: "2026-12-06T14:20:00.000Z",
              signalIds: [],
            },
          ],
        },
      ],
      incidentReport: {
        severity: "warning",
        title: "Checkout latency elevated",
        summary: "p95 crossed 800ms",
        rootCause: "DB connection pool queuing",
        confidence: "high",
        affectedComponents: ["checkout-api"],
        timeline: [],
        evidence: [],
        recommendations: ["Scale pgBouncer pool"],
      },
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(payload, { status: 200 }),
    );

    const lines: string[] = [];
    const program = buildCliProgram({
      write: (t) => lines.push(t),
      writeError: (t) => lines.push(t),
    });

    await program.parseAsync([
      "node",
      "moragheb",
      "--api",
      "http://localhost:4000",
      "ask",
      "why",
      "is",
      "checkout",
      "slow?",
    ]);

    const output = lines.join("\n");
    expect(output).toContain("grafana-payments");
    expect(output).toContain("DB connection pool queuing");
    expect(output).toContain("Scale pgBouncer pool");

    // --json mode
    const jsonLines: string[] = [];
    const jsonProgram = buildCliProgram({
      write: (t) => jsonLines.push(t),
      writeError: (t) => jsonLines.push(t),
    });
    await jsonProgram.parseAsync([
      "node",
      "moragheb",
      "--json",
      "analyze",
      "--from",
      "2026-12-06T14:15:00Z",
      "--to",
      "2026-12-06T14:45:00Z",
    ]);

    const parsed = JSON.parse(jsonLines.join("\n")) as { runId: string };
    expect(parsed.runId).toBe("run-cli-1");
  });

  it("streams live SSE events in `ask --stream` mode", async () => {
    const sseBody = [
      `event: run.started\ndata: ${JSON.stringify({ runId: "run-sse-1", type: "run.started", timestamp: "2026-12-06T14:20:00.000Z", payload: { mode: "live" } })}\n\n`,
      `event: stage1.activation_complete\ndata: ${JSON.stringify({ runId: "run-sse-1", type: "stage1.activation_complete", timestamp: "2026-12-06T14:20:01.000Z", payload: { activationName: "grafana-payments", pluginType: "grafana", severity: "warning", latencyMs: 65 } })}\n\n`,
      `event: stage2.tool_call\ndata: ${JSON.stringify({ runId: "run-sse-1", type: "stage2.tool_call", timestamp: "2026-12-06T14:20:02.000Z", payload: { activationName: "grafana-payments", toolName: "grafana_query_loki" } })}\n\n`,
      `event: run.completed\ndata: ${JSON.stringify({
        runId: "run-sse-1",
        type: "run.completed",
        timestamp: "2026-12-06T14:20:03.000Z",
        payload: {
          overallSeverity: "warning",
          durationMs: 250,
          result: {
            runId: "run-sse-1",
            mode: "live",
            overallSeverity: "warning",
            stage2Executed: true,
            durationMs: 250,
            snapshots: [],
            incidentReport: {
              severity: "warning",
              title: "Streamed report title",
              summary: "Streamed summary",
              rootCause: "Streamed root cause",
              confidence: "high",
              affectedComponents: [],
              timeline: [],
              evidence: [],
              recommendations: [],
            },
          },
        },
      })}\n\n`,
    ].join("");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/runs/ask")) {
        return new Response(
          JSON.stringify({ runId: "run-sse-1", streamUrl: "/api/runs/run-sse-1/stream" }),
          { status: 202 },
        );
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sseBody));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const lines: string[] = [];
    const program = buildCliProgram({
      write: (t) => lines.push(t),
      writeError: (t) => lines.push(t),
    });

    await program.parseAsync(["node", "moragheb", "ask", "check", "latency", "--stream"]);
    const out = lines.join("\n");
    expect(out).toContain("grafana-payments");
    expect(out).toContain("grafana_query_loki");
    expect(out).toContain("Streamed root cause");
  });
});
