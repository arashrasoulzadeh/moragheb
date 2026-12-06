import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeTimeWindow } from "@moragheb/plugin-sdk";
import { createNoopLogger, runSourcePluginContractTests } from "@moragheb/plugin-sdk/testing";
import { sentryPlugin } from "../index.js";

function mockSentryFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/api/0/organizations/acme/")) {
      return new Response(JSON.stringify({ slug: "acme", name: "Acme Corp" }), { status: 200 });
    }
    if (url.includes("/issues/999/events/latest/")) {
      return new Response(
        JSON.stringify({
          eventID: "evt-1",
          dateCreated: "2026-12-06T14:17:00.000Z",
          release: { version: "checkout@2.4.1" },
          tags: [{ key: "environment", value: "production" }],
          entries: [
            {
              type: "exception",
              data: {
                values: [
                  {
                    type: "TypeError",
                    value: "Cannot read properties of undefined (reading 'amount')",
                    stacktrace: {
                      frames: [
                        { filename: "src/charge.ts", function: "chargeCard", lineNo: 88, inApp: true },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/issues/")) {
      return new Response(
        JSON.stringify([
          {
            id: "999",
            shortId: "CHECKOUT-42",
            title: "TypeError: Cannot read properties of undefined",
            culprit: "src/charge.ts in chargeCard",
            level: "error",
            count: "145",
            userCount: 38,
            lastSeen: "2026-12-06T14:18:00.000Z",
            permalink: "https://sentry.io/organizations/acme/issues/999/",
          },
        ]),
        { status: 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  });
}

describe("@moragheb/plugin-sentry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes SourcePlugin contract tests, flags spikes, and extracts compact stacktrace in Stage 2", async () => {
    mockSentryFetch();
    const scope = sentryPlugin.activationSchema.parse({
      projectSlug: "checkout-api",
      environment: "production",
    });

    const report = await runSourcePluginContractTests({
      plugin: sentryPlugin,
      connectionConfig: { baseUrl: "https://sentry.io", organizationSlug: "acme" },
      secret: { token: "sntrys_test_token" },
      authHeaders: { authorization: "Bearer sntrys_test_token" },
      scope,
    });
    expect(report.passed).toBe(true);

    const window = normalizeTimeWindow({
      mode: "historical",
      from: "2026-12-06T14:15:00.000Z",
      to: "2026-12-06T14:30:00.000Z",
    });

    const ctx = {
      runId: "r-sentry",
      activationId: "act-sentry",
      activationName: "sentry-checkout",
      pluginType: "sentry",
      tags: ["payments"],
      localOnlyLlm: false,
      scope,
      connection: {
        connectionId: "conn-sentry",
        connectionName: "acme-sentry",
        pluginType: "sentry",
        authType: "bearer" as const,
        config: { baseUrl: "https://sentry.io", organizationSlug: "acme" },
        secret: { token: "sntrys_test_token" },
        authHeaders: { authorization: "Bearer sntrys_test_token" },
        signal: new AbortController().signal,
        logger: createNoopLogger(),
      },
      signal: new AbortController().signal,
      logger: createNoopLogger(),
    };

    const collected = await sentryPlugin.collect(ctx, window);
    expect(collected.signals).toHaveLength(1);
    expect(collected.signals[0]?.deepLink).toBe("https://sentry.io/organizations/acme/issues/999/");

    const findings = sentryPlugin.evaluate(collected.signals, scope);
    expect(findings[0]?.severity).toBe("critical");

    const latestTool = sentryPlugin.getTools!(ctx, window).find(
      (t) => t.name === "sentry_get_issue_latest_event",
    )!;
    const eventRes = await latestTool.execute({ issueId: "999" }, new AbortController().signal);
    const data = eventRes.data as { release: string; exceptions: Array<{ frames: unknown[] }> };
    expect(data.release).toBe("checkout@2.4.1");
    expect(data.exceptions[0]?.frames).toHaveLength(1);
  });
});
