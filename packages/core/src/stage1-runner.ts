import type { Logger } from "pino";
import {
  CollectResultSchema,
  FindingSchema,
  PluginConfigError,
  PluginTimeoutError,
  maxSeverity,
  type ActivationContext,
  type Finding,
  type Signal,
  type TimeWindow,
} from "@moragheb/plugin-sdk";
import type { CircuitBreaker, RunStreamEvent } from "@moragheb/db";
import type { ConnectionManager } from "./connection-manager.js";
import { createPluginLogger } from "./logger.js";
import type { PluginRegistry } from "./registry.js";
import type {
  ActivationSnapshot,
  SnapshotStore,
  StoredActivation,
  StoredConnection,
} from "./types.js";

export interface Stage1RunOptions {
  runId: string;
  window: TimeWindow;
  activations: readonly StoredActivation[];
  connectionsById: ReadonlyMap<string, StoredConnection>;
  parentSignal?: AbortSignal;
  onEvent?: (event: RunStreamEvent) => Promise<void> | void;
}

export interface Stage1RunResult {
  snapshots: ActivationSnapshot[];
  resolvedContexts: Map<
    string,
    ActivationContext<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>
  >;
}

async function runWithTimeout<T>(
  activationId: string,
  timeoutMs: number,
  parentSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new PluginTimeoutError(activationId, timeoutMs);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });

  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

export class Stage1Runner {
  constructor(
    private readonly registry: PluginRegistry,
    private readonly connectionManager: ConnectionManager,
    private readonly circuitBreaker: CircuitBreaker,
    private readonly logger: Logger,
    private readonly snapshotStore?: SnapshotStore,
  ) {}

  async run(options: Stage1RunOptions): Promise<Stage1RunResult> {
    const enabledSources = options.activations.filter(
      (a) => a.enabled && a.category === "source",
    );

    const resolvedContexts = new Map<
      string,
      ActivationContext<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>
    >();

    const settled = await Promise.allSettled(
      enabledSources.map((activation) =>
        this.runSingleActivation(activation, options, resolvedContexts),
      ),
    );

    const snapshots: ActivationSnapshot[] = settled.map((result, idx) => {
      const activation = enabledSources[idx]!;
      if (result.status === "fulfilled") {
        return result.value;
      }

      const errorMessage =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      return this.buildUnhealthySnapshot(
        activation,
        options.window,
        "error",
        errorMessage,
        0,
      );
    });

    // Sort chronologically/deterministically by activation name for stable downstream prompts.
    snapshots.sort((a, b) => a.activationName.localeCompare(b.activationName));

    await options.onEvent?.({
      runId: options.runId,
      type: "stage1.complete",
      timestamp: new Date().toISOString(),
      payload: {
        activationCount: snapshots.length,
        overallSeverity: maxSeverity(snapshots.map((s) => s.severity)),
      },
    });

    return { snapshots, resolvedContexts };
  }

  private async runSingleActivation(
    activation: StoredActivation,
    options: Stage1RunOptions,
    resolvedContexts: Map<
      string,
      ActivationContext<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>
    >,
  ): Promise<ActivationSnapshot> {
    const startedAt = Date.now();
    const plugin = this.registry.getSource(activation.pluginType);

    if (!plugin) {
      const snapshot = this.buildUnhealthySnapshot(
        activation,
        options.window,
        "error",
        `Unknown source plugin type '${activation.pluginType}'`,
        Date.now() - startedAt,
      );
      await this.emitActivationComplete(options, snapshot);
      return snapshot;
    }

    // Historical Forensic Fusion: live-only plugins read archived PostgreSQL snapshots.
    if (
      options.window.mode === "historical" &&
      !plugin.manifest.capabilities.supportsHistorical
    ) {
      const snapshot = await this.hydrateArchivedSnapshots(activation, options.window, startedAt);
      await this.emitActivationComplete(options, snapshot);
      return snapshot;
    }

    // Circuit Breaker check
    const cbState = await this.circuitBreaker.check(activation.id);
    if (!cbState.allowed) {
      const snapshot = this.buildUnhealthySnapshot(
        activation,
        options.window,
        "circuit_open",
        `Circuit breaker open for '${activation.name}' (retry in ${Math.ceil(cbState.retryAfterMs / 1000)}s)`,
        Date.now() - startedAt,
      );
      await this.emitActivationComplete(options, snapshot);
      return snapshot;
    }

    const pluginLogger = createPluginLogger(this.logger, {
      runId: options.runId,
      activationId: activation.id,
      connectionId: activation.connectionId ?? undefined,
      pluginType: activation.pluginType,
    });

    try {
      const parsedScope = plugin.activationSchema.parse(activation.scopeConfig);

      const snapshot = await runWithTimeout(
        activation.id,
        activation.timeoutMs,
        options.parentSignal,
        async (signal) => {
          let resolvedConn = null;
          if (plugin.manifest.requiresConnection) {
            if (!activation.connectionId) {
              throw new PluginConfigError(
                `Activation '${activation.name}' requires a Connection of type '${activation.pluginType}'`,
              );
            }
            const storedConn = options.connectionsById.get(activation.connectionId);
            if (!storedConn) {
              throw new PluginConfigError(
                `Connection '${activation.connectionId}' referenced by '${activation.name}' was not found`,
              );
            }
            resolvedConn = await this.connectionManager.resolve(storedConn, signal, pluginLogger);
          } else if (activation.connectionId) {
            const storedConn = options.connectionsById.get(activation.connectionId);
            if (storedConn) {
              resolvedConn = await this.connectionManager.resolve(storedConn, signal, pluginLogger);
            }
          }

          const actCtx: ActivationContext<
            Record<string, unknown>,
            Record<string, unknown>,
            Record<string, unknown>
          > = {
            runId: options.runId,
            activationId: activation.id,
            activationName: activation.name,
            pluginType: activation.pluginType,
            tags: activation.tags,
            localOnlyLlm: activation.localOnlyLlm,
            scope: parsedScope,
            connection: resolvedConn,
            signal,
            logger: pluginLogger,
          };

          const rawCollect = await plugin.collect(actCtx, options.window);
          const collectResult = CollectResultSchema.parse(rawCollect);
          const findings = plugin
            .evaluate(collectResult.signals, parsedScope)
            .map((f) => FindingSchema.parse(f));

          resolvedContexts.set(activation.id, actCtx);

          const latencyMs = Date.now() - startedAt;
          return {
            activationId: activation.id,
            activationName: activation.name,
            pluginType: activation.pluginType,
            tags: activation.tags,
            localOnlyLlm: activation.localOnlyLlm,
            source: options.window.mode === "historical" ? "historical_query" : "live",
            window: options.window,
            severity: maxSeverity(findings.map((f) => f.severity)),
            signals: collectResult.signals,
            findings,
            metadata: collectResult.metadata,
            latencyMs,
          } satisfies ActivationSnapshot;
        },
      );

      await this.circuitBreaker.recordSuccess(activation.id);

      if (this.snapshotStore && options.window.mode !== "historical") {
        await this.snapshotStore.saveSnapshot(options.runId, snapshot);
      }

      await this.emitActivationComplete(options, snapshot);
      return snapshot;
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      await this.circuitBreaker.recordFailure(activation.id);

      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        {
          runId: options.runId,
          activationId: activation.id,
          connectionId: activation.connectionId,
          pluginType: activation.pluginType,
          latencyMs,
          error: errorMessage,
        },
        "Stage 1 activation execution failed",
      );

      const snapshot = this.buildUnhealthySnapshot(
        activation,
        options.window,
        "error",
        errorMessage,
        latencyMs,
      );

      if (this.snapshotStore && options.window.mode !== "historical") {
        await this.snapshotStore.saveSnapshot(options.runId, snapshot);
      }

      await this.emitActivationComplete(options, snapshot);
      return snapshot;
    }
  }

  private async hydrateArchivedSnapshots(
    activation: StoredActivation,
    window: TimeWindow,
    startedAt: number,
  ): Promise<ActivationSnapshot> {
    if (!this.snapshotStore) {
      return {
        activationId: activation.id,
        activationName: activation.name,
        pluginType: activation.pluginType,
        tags: activation.tags,
        localOnlyLlm: activation.localOnlyLlm,
        source: "archived_snapshot",
        window,
        severity: "info",
        signals: [],
        findings: [
          {
            ruleId: "historical_archive_unavailable",
            entity: activation.name,
            severity: "info",
            title: "No snapshot store configured",
            message: `Activation '${activation.name}' does not support direct historical queries and no archive store was provided.`,
            timestamp: window.to,
            signalIds: [],
          },
        ],
        latencyMs: Date.now() - startedAt,
      };
    }

    const rows = await this.snapshotStore.findByActivationAndWindow(activation.id, window);
    const mergedSignals: Signal[] = [];
    const mergedFindings: Finding[] = [];

    for (const row of rows) {
      mergedSignals.push(...row.signals);
      mergedFindings.push(...row.findings);
    }

    mergedSignals.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    mergedFindings.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    if (rows.length === 0) {
      mergedFindings.push({
        ruleId: "historical_archive_empty",
        entity: activation.name,
        severity: "info",
        title: "No archived snapshots in window",
        message: `No stored snapshots found for live-only activation '${activation.name}' between ${window.from} and ${window.to}.`,
        timestamp: window.to,
        signalIds: [],
      });
    }

    return {
      activationId: activation.id,
      activationName: activation.name,
      pluginType: activation.pluginType,
      tags: activation.tags,
      localOnlyLlm: activation.localOnlyLlm,
      source: "archived_snapshot",
      window,
      severity: maxSeverity(mergedFindings.map((f) => f.severity)),
      signals: mergedSignals,
      findings: mergedFindings,
      metadata: { archivedSnapshotCount: rows.length },
      latencyMs: Date.now() - startedAt,
    };
  }

  private buildUnhealthySnapshot(
    activation: StoredActivation,
    window: TimeWindow,
    source: "circuit_open" | "error",
    errorMessage: string,
    latencyMs: number,
  ): ActivationSnapshot {
    const finding: Finding = {
      ruleId: "plugin_unhealthy",
      entity: activation.name,
      severity: "warning",
      title: `Plugin '${activation.name}' unhealthy`,
      message: errorMessage,
      timestamp: new Date().toISOString(),
      signalIds: [],
      metadata: { pluginType: activation.pluginType, source },
    };

    return {
      activationId: activation.id,
      activationName: activation.name,
      pluginType: activation.pluginType,
      tags: activation.tags,
      localOnlyLlm: activation.localOnlyLlm,
      source,
      window,
      severity: "warning",
      signals: [],
      findings: [finding],
      latencyMs,
      error: errorMessage,
    };
  }

  private async emitActivationComplete(
    options: Stage1RunOptions,
    snapshot: ActivationSnapshot,
  ): Promise<void> {
    await options.onEvent?.({
      runId: options.runId,
      type: "stage1.activation_complete",
      timestamp: new Date().toISOString(),
      payload: {
        activationId: snapshot.activationId,
        activationName: snapshot.activationName,
        pluginType: snapshot.pluginType,
        source: snapshot.source,
        severity: snapshot.severity,
        findingCount: snapshot.findings.length,
        signalCount: snapshot.signals.length,
        latencyMs: snapshot.latencyMs,
        error: snapshot.error,
      },
    });
  }
}
