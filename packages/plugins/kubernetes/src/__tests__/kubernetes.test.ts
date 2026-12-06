import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeTimeWindow } from "@moragheb/plugin-sdk";
import { createNoopLogger, runSourcePluginContractTests } from "@moragheb/plugin-sdk/testing";
import { kubernetesPlugin } from "../index.js";

function mockK8sFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input.toString();

    if (url.endsWith("/version")) {
      return new Response(JSON.stringify({ gitVersion: "v1.31.2" }), { status: 200 });
    }
    if (url.includes("/pods/checkout-api-7f8d/log")) {
      return new Response(
        "2026-12-06T14:17:00Z FATAL heap limit reached\n2026-12-06T14:17:01Z exiting",
        { status: 200 },
      );
    }
    if (url.includes("/pods")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              metadata: { name: "checkout-api-7f8d", namespace: "payments" },
              status: {
                phase: "Running",
                containerStatuses: [
                  {
                    name: "api",
                    ready: false,
                    restartCount: 6,
                    state: { waiting: { reason: "CrashLoopBackOff" } },
                    lastState: { terminated: { reason: "OOMKilled", exitCode: 137 } },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/events")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              metadata: { name: "ev-1" },
              type: "Warning",
              reason: "BackOff",
              message: "Back-off restarting failed container api in pod checkout-api-7f8d",
              count: 4,
              lastTimestamp: new Date().toISOString(),
              involvedObject: { kind: "Pod", name: "checkout-api-7f8d" },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  });
}

describe("@moragheb/plugin-kubernetes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes SourcePlugin contract tests, detects CrashLoopBackOff/OOMKilled, and reads namespace-locked pod logs", async () => {
    mockK8sFetch();
    const scope = kubernetesPlugin.activationSchema.parse({
      namespace: "payments",
      labelSelector: "app=checkout-api",
    });

    const report = await runSourcePluginContractTests({
      plugin: kubernetesPlugin,
      connectionConfig: { apiServerUrl: "https://k8s.internal:6443", clusterName: "prod-eu" },
      secret: { token: "k8s-sa-jwt" },
      authHeaders: { authorization: "Bearer k8s-sa-jwt" },
      scope,
    });
    expect(report.passed).toBe(true);

    const window = normalizeTimeWindow({
      mode: "live",
      from: new Date(Date.now() - 5 * 60_000),
      to: new Date(),
    });

    const ctx = {
      runId: "r-k8s",
      activationId: "act-k8s",
      activationName: "k8s-payments",
      pluginType: "kubernetes",
      tags: ["payments"],
      localOnlyLlm: false,
      scope,
      connection: {
        connectionId: "conn-k8s",
        connectionName: "prod-k8s",
        pluginType: "kubernetes",
        authType: "bearer" as const,
        config: { apiServerUrl: "https://k8s.internal:6443", clusterName: "prod-eu" },
        secret: { token: "k8s-sa-jwt" },
        authHeaders: { authorization: "Bearer k8s-sa-jwt" },
        signal: new AbortController().signal,
        logger: createNoopLogger(),
      },
      signal: new AbortController().signal,
      logger: createNoopLogger(),
    };

    const collected = await kubernetesPlugin.collect(ctx, window);
    const findings = kubernetesPlugin.evaluate(collected.signals, scope);
    expect(findings.some((f) => f.ruleId === "k8s_pod_crash" && f.severity === "critical")).toBe(true);
    expect(findings.some((f) => f.ruleId === "k8s_event_backoff" && f.severity === "critical")).toBe(true);

    const logsTool = kubernetesPlugin.getTools!(ctx, window).find(
      (t) => t.name === "k8s_get_pod_logs",
    )!;
    const logsRes = await logsTool.execute(
      { podName: "checkout-api-7f8d", previous: true },
      new AbortController().signal,
    );
    expect((logsRes.data as { logs: string }).logs).toContain("heap limit reached");
  });
});
