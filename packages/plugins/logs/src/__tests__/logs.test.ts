import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeTimeWindow } from "@moragheb/plugin-sdk";
import { createNoopLogger, runSourcePluginContractTests } from "@moragheb/plugin-sdk/testing";
import { logsPlugin } from "../index.js";

describe("@moragheb/plugin-logs", () => {
  let tempDir: string | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("reads local log files, filters historical windows, passes contract tests, and scopes Stage 2 search", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "moragheb-logs-"));
    const logPath = join(tempDir, "checkout.log");

    await writeFile(
      logPath,
      [
        "2026-12-06T13:00:00.000Z ERROR old error outside historical window",
        "2026-12-06T14:16:00.000Z INFO request started",
        "2026-12-06T14:17:00.000Z ERROR payment gateway timeout orderId=991",
        "2026-12-06T14:18:00.000Z FATAL OOMKilled worker-3",
        "2026-12-06T15:30:00.000Z ERROR future error outside historical window",
      ].join("\n"),
      "utf8",
    );

    const window = normalizeTimeWindow({
      mode: "historical",
      from: "2026-12-06T14:15:00.000Z",
      to: "2026-12-06T14:30:00.000Z",
    });

    const scope = logsPlugin.activationSchema.parse({
      sources: [{ id: "checkout-log", name: "Checkout Log", kind: "file", path: logPath }],
      errorCountWarning: 1,
      errorCountCritical: 2,
    });

    const report = await runSourcePluginContractTests({
      plugin: logsPlugin,
      connectionConfig: {},
      secret: {},
      scope,
      window,
    });
    expect(report.passed).toBe(true);

    const ctx = {
      runId: "r-logs",
      activationId: "act-logs",
      activationName: "logs-checkout",
      pluginType: "logs",
      tags: ["payments"],
      localOnlyLlm: false,
      scope,
      connection: null,
      signal: new AbortController().signal,
      logger: createNoopLogger(),
    };

    const collected = await logsPlugin.collect(ctx, window);
    // Only the 2 errors inside 14:15..14:30 should match (not 13:00 or 15:30)
    expect(collected.signals[0]?.value).toBe(2);

    const findings = logsPlugin.evaluate(collected.signals, scope);
    expect(findings[0]?.severity).toBe("critical");

    // Stage 2 tool searches allowed sourceId and blocks unconfigured sourceId
    const searchTool = logsPlugin.getTools!(ctx, window)[0]!;
    const searchRes = await searchTool.execute(
      { sourceId: "checkout-log", pattern: "orderId=991" },
      new AbortController().signal,
    );
    expect((searchRes.data as { totalMatches: number }).totalMatches).toBe(1);

    await expect(
      searchTool.execute(
        { sourceId: "../../etc/passwd", pattern: "root" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("not configured");
  });

  it("queries Docker Engine HTTP logs API with since/until timestamps", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        [
          "2026-12-06T14:16:00.000Z INFO starting",
          "2026-12-06T14:17:00.000Z ERROR redis ECONNREFUSED",
        ].join("\n"),
        { status: 200 },
      ),
    );

    const window = normalizeTimeWindow({
      mode: "historical",
      from: "2026-12-06T14:15:00.000Z",
      to: "2026-12-06T14:20:00.000Z",
    });
    const scope = logsPlugin.activationSchema.parse({
      sources: [{ id: "api-ctr", name: "API Container", kind: "docker", container: "checkout-api" }],
    });

    const ctx = {
      runId: "r-doc",
      activationId: "act-doc",
      activationName: "docker-logs",
      pluginType: "logs",
      tags: ["infra"],
      localOnlyLlm: false,
      scope,
      connection: {
        connectionId: "conn-docker",
        connectionName: "local-docker",
        pluginType: "logs",
        authType: "none" as const,
        config: { dockerEndpoint: "http://docker-proxy:2375" },
        secret: {},
        authHeaders: {},
        signal: new AbortController().signal,
        logger: createNoopLogger(),
      },
      signal: new AbortController().signal,
      logger: createNoopLogger(),
    };

    const collected = await logsPlugin.collect(ctx, window);
    expect(collected.signals[0]?.value).toBe(1);
    const findings = logsPlugin.evaluate(collected.signals, scope);
    expect(findings[0]?.severity).toBe("warning");
  });
});
