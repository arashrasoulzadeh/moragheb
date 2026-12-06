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
});
