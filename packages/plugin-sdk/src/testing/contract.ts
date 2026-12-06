import {
  ChannelPluginManifestSchema,
  type ChannelPlugin,
  type OutboundReport,
} from "../channel-plugin.js";
import {
  SourcePluginManifestSchema,
  type SourcePlugin,
} from "../source-plugin.js";
import type { ActivationContext, ConnectionContext, PluginLogger } from "../auth.js";
import {
  CollectResultSchema,
  FindingSchema,
} from "../telemetry.js";
import { HealthCheckResultSchema } from "../auth.js";
import { normalizeTimeWindow, type TimeWindow } from "../time-window.js";

export function createNoopLogger(): PluginLogger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

export interface SourcePluginContractOptions<TConn, TSecret, TScope> {
  plugin: SourcePlugin<TConn, TSecret, TScope>;
  connectionConfig: TConn;
  secret: TSecret;
  scope: TScope;
  authHeaders?: Record<string, string>;
  window?: TimeWindow;
}

export interface ContractReport {
  passed: boolean;
  checks: Array<{ name: string; ok: boolean; error?: string }>;
}

/**
 * Framework-agnostic contract verifier for Source Plugins.
 * Call inside a Vitest test and assert `report.passed === true`.
 */
export async function runSourcePluginContractTests<TConn, TSecret, TScope>(
  options: SourcePluginContractOptions<TConn, TSecret, TScope>,
): Promise<ContractReport> {
  const { plugin } = options;
  const checks: ContractReport["checks"] = [];

  const runCheck = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    try {
      await fn();
      checks.push({ name, ok: true });
    } catch (err) {
      checks.push({
        name,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const controller = new AbortController();
  const logger = createNoopLogger();
  const window =
    options.window ??
    normalizeTimeWindow({
      mode: "live",
      from: new Date(Date.now() - 5 * 60 * 1000),
      to: new Date(),
    });

  await runCheck("manifest matches SourcePluginManifestSchema", () => {
    SourcePluginManifestSchema.parse(plugin.manifest);
  });

  await runCheck("connection, secret, and activation schemas parse valid fixtures", () => {
    plugin.connectionSchema.parse(options.connectionConfig);
    plugin.secretSchema.parse(options.secret);
    plugin.activationSchema.parse(options.scope);
  });

  const connCtx: ConnectionContext<TConn, TSecret> = {
    connectionId: "conn-contract-test",
    connectionName: "contract-test-connection",
    pluginType: plugin.manifest.type,
    authType: "bearer",
    config: options.connectionConfig,
    secret: options.secret,
    authHeaders: options.authHeaders ?? {},
    signal: controller.signal,
    logger,
  };

  const actCtx: ActivationContext<TConn, TSecret, TScope> = {
    runId: "run-contract-test",
    activationId: "act-contract-test",
    activationName: "contract-test-activation",
    pluginType: plugin.manifest.type,
    tags: ["contract-test"],
    localOnlyLlm: false,
    scope: options.scope,
    connection: plugin.manifest.requiresConnection ? connCtx : null,
    signal: controller.signal,
    logger,
  };

  await runCheck("testConnection returns valid HealthCheckResult", async () => {
    const res = await plugin.testConnection(connCtx);
    HealthCheckResultSchema.parse(res);
  });

  let collectedSignals: ReturnType<typeof CollectResultSchema.parse>["signals"] = [];

  await runCheck("collect returns valid CollectResult", async () => {
    const res = await plugin.collect(actCtx, window);
    const parsed = CollectResultSchema.parse(res);
    collectedSignals = parsed.signals;
  });

  await runCheck("evaluate returns valid Finding[]", () => {
    const findings = plugin.evaluate(collectedSignals, options.scope);
    for (const finding of findings) {
      FindingSchema.parse(finding);
    }
  });

  await runCheck("all Stage 2 drill-down tools are strictly readOnly: true", () => {
    if (!plugin.getTools) {
      return;
    }
    const tools = plugin.getTools(actCtx, window);
    for (const tool of tools) {
      if (tool.readOnly !== true) {
        throw new Error(`Tool '${tool.name}' must declare readOnly: true`);
      }
      if (!tool.name || !tool.description) {
        throw new Error("Every tool must provide a non-empty name and description");
      }
    }
  });

  return {
    passed: checks.every((c) => c.ok),
    checks,
  };
}

export interface ChannelPluginContractOptions<TConn, TSecret, TScope> {
  plugin: ChannelPlugin<TConn, TSecret, TScope>;
  connectionConfig: TConn;
  secret: TSecret;
  scope: TScope;
  sampleReport?: OutboundReport;
}

/**
 * Framework-agnostic contract verifier for Channel Plugins.
 */
export async function runChannelPluginContractTests<TConn, TSecret, TScope>(
  options: ChannelPluginContractOptions<TConn, TSecret, TScope>,
): Promise<ContractReport> {
  const { plugin } = options;
  const checks: ContractReport["checks"] = [];

  const runCheck = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    try {
      await fn();
      checks.push({ name, ok: true });
    } catch (err) {
      checks.push({
        name,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const controller = new AbortController();
  const logger = createNoopLogger();

  await runCheck("manifest matches ChannelPluginManifestSchema", () => {
    ChannelPluginManifestSchema.parse(plugin.manifest);
  });

  await runCheck("connection, secret, and activation schemas parse valid fixtures", () => {
    plugin.connectionSchema.parse(options.connectionConfig);
    plugin.secretSchema.parse(options.secret);
    plugin.activationSchema.parse(options.scope);
  });

  const connCtx: ConnectionContext<TConn, TSecret> = {
    connectionId: "conn-channel-test",
    connectionName: "contract-test-channel",
    pluginType: plugin.manifest.type,
    authType: "bearer",
    config: options.connectionConfig,
    secret: options.secret,
    authHeaders: {},
    signal: controller.signal,
    logger,
  };

  const actCtx: ActivationContext<TConn, TSecret, TScope> = {
    runId: "run-channel-test",
    activationId: "act-channel-test",
    activationName: "contract-test-channel-activation",
    pluginType: plugin.manifest.type,
    tags: ["contract-test"],
    localOnlyLlm: false,
    scope: options.scope,
    connection: connCtx,
    signal: controller.signal,
    logger,
  };

  await runCheck("testConnection returns valid HealthCheckResult", async () => {
    const res = await plugin.testConnection(connCtx);
    HealthCheckResultSchema.parse(res);
  });

  if (options.sampleReport) {
    const reportPayload = options.sampleReport;
    await runCheck("sendReport returns externalMessageId", async () => {
      const res = await plugin.sendReport(actCtx, reportPayload);
      if (!res.externalMessageId) {
        throw new Error("sendReport must return a non-empty externalMessageId");
      }
    });
  }

  return {
    passed: checks.every((c) => c.ok),
    checks,
  };
}
