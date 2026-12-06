import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeTimeWindow } from "@moragheb/plugin-sdk";
import { createNoopLogger, runSourcePluginContractTests } from "@moragheb/plugin-sdk/testing";
import { httpMonitorPlugin } from "../index.js";

describe("@moragheb/plugin-http-monitor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes @moragheb/plugin-sdk SourcePlugin contract tests", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response('{"status":"ok"}', { status: 200 }),
    );

    const report = await runSourcePluginContractTests({
      plugin: httpMonitorPlugin,
      connectionConfig: {},
      secret: {},
      scope: {
        followRedirects: true,
        targets: [
          {
            id: "home",
            name: "Homepage",
            url: "https://example.com/health",
            method: "GET",
            expectedStatusMin: 200,
            expectedStatusMax: 299,
            bodyContains: "ok",
            checkTls: false,
            tlsWarnDays: 14,
            tlsCriticalDays: 3,
          },
        ],
      },
    });

    expect(report.passed).toBe(true);
    expect(httpMonitorPlugin.manifest.capabilities.supportsHistorical).toBe(false);
  });

  it("flags 5xx, body mismatch, and prevents inspecting unconfigured URLs", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Service Unavailable", { status: 503 }),
    );

    const scope = httpMonitorPlugin.activationSchema.parse({
      targets: [
        {
          id: "checkout",
          name: "Checkout API",
          url: "https://shop.example/api/checkout",
          bodyContains: "ready",
        },
      ],
    });

    const ctx = {
      runId: "r1",
      activationId: "a1",
      activationName: "http-shop",
      pluginType: "http-monitor",
      tags: ["payments"],
      localOnlyLlm: false,
      scope,
      connection: null,
      signal: new AbortController().signal,
      logger: createNoopLogger(),
    };

    const window = normalizeTimeWindow({
      mode: "live",
      from: new Date(Date.now() - 60_000),
      to: new Date(),
    });

    const res = await httpMonitorPlugin.collect(ctx, window);
    const findings = httpMonitorPlugin.evaluate(res.signals, scope);

    expect(findings.some((f) => f.ruleId === "http_unexpected_status" && f.severity === "critical")).toBe(true);
    expect(findings.some((f) => f.ruleId === "http_body_mismatch" && f.severity === "critical")).toBe(true);

    const tool = httpMonitorPlugin.getTools!(ctx, window)[0]!;
    await expect(
      tool.execute({ targetId: "unconfigured-ssrf" }, new AbortController().signal),
    ).rejects.toThrow("not configured");
  });
});
