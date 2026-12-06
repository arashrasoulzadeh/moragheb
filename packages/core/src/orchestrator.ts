import type { Logger } from "pino";
import {
  isAnomalousSeverity,
  maxSeverity,
  type OutboundReport,
} from "@moragheb/plugin-sdk";
import type { CircuitBreaker, CooldownGuard } from "@moragheb/db";
import type { ConnectionManager } from "./connection-manager.js";
import { IncidentDeduplicator } from "./dedup.js";
import { createPluginLogger } from "./logger.js";
import type { PluginRegistry } from "./registry.js";
import { Stage1Runner } from "./stage1-runner.js";
import { Stage2Investigator, type Stage2LlmExecutor } from "./stage2-investigator.js";
import type { SecretRedactor } from "./redactor.js";
import type {
  NotificationDeliveryOutcome,
  RunRequest,
  RunResult,
  SnapshotStore,
  StoredActivation,
  StoredConnection,
} from "./types.js";

export interface WatchdogOrchestratorOptions {
  registry: PluginRegistry;
  connectionManager: ConnectionManager;
  circuitBreaker: CircuitBreaker;
  cooldownGuard: CooldownGuard;
  logger: Logger;
  snapshotStore?: SnapshotStore;
  redactor?: SecretRedactor;
  llmExecutor?: Stage2LlmExecutor;
  webBaseUrl?: string;
}

export class WatchdogOrchestrator {
  private readonly stage1: Stage1Runner;
  private readonly stage2: Stage2Investigator;
  private readonly dedup: IncidentDeduplicator;

  constructor(private readonly options: WatchdogOrchestratorOptions) {
    this.stage1 = new Stage1Runner(
      options.registry,
      options.connectionManager,
      options.circuitBreaker,
      options.logger,
      options.snapshotStore,
    );
    this.stage2 = new Stage2Investigator(options.registry, {
      redactor: options.redactor,
      llmExecutor: options.llmExecutor,
    });
    this.dedup = new IncidentDeduplicator(options.cooldownGuard);
  }

  async executeRun(request: RunRequest, signal?: AbortSignal): Promise<RunResult> {
    const startedAt = Date.now();

    await request.onEvent?.({
      runId: request.runId,
      type: "run.started",
      timestamp: new Date().toISOString(),
      payload: {
        mode: request.mode,
        triggerSource: request.triggerSource,
        window: request.window,
        activationCount: request.activations.filter((a) => a.enabled && a.category === "source")
          .length,
      },
    });

    try {
      const stage1Result = await this.stage1.run({
        runId: request.runId,
        window: request.window,
        activations: request.activations,
        connectionsById: request.connectionsById,
        parentSignal: signal,
        onEvent: request.onEvent,
      });

      const stage1Severity = maxSeverity(stage1Result.snapshots.map((s) => s.severity));
      const hasAnomalies = isAnomalousSeverity(stage1Severity);

      // Invariant: Scheduled healthy runs in anomaly_only mode exit after Stage 1 with 0 LLM tokens.
      const shouldRunStage2 =
        request.llmConfig !== undefined &&
        (request.mode === "live" ||
          request.mode === "historical" ||
          hasAnomalies ||
          request.scheduleMode === "always_llm" ||
          request.scheduleMode === "digest");

      if (!shouldRunStage2) {
        const result: RunResult = {
          runId: request.runId,
          mode: request.mode,
          window: request.window,
          overallSeverity: stage1Severity,
          snapshots: stage1Result.snapshots,
          stage2Executed: false,
          notificationDecision: "none",
          durationMs: Date.now() - startedAt,
        };

        await request.onEvent?.({
          runId: request.runId,
          type: "run.completed",
          timestamp: new Date().toISOString(),
          payload: {
            overallSeverity: result.overallSeverity,
            stage2Executed: false,
            durationMs: result.durationMs,
          },
        });
        return result;
      }

      const stage2Output = await this.stage2.investigate({
        runId: request.runId,
        window: request.window,
        prompt: request.prompt,
        snapshots: stage1Result.snapshots,
        resolvedContexts: stage1Result.resolvedContexts,
        llmConfig: request.llmConfig!,
        preWindowMarginMs: request.preWindowMarginMs,
        signal,
        onEvent: request.onEvent,
      });

      const overallSeverity = maxSeverity([stage1Severity, stage2Output.report.severity]);
      const { fingerprint, decision } = await this.dedup.evaluate(
        stage1Result.snapshots,
        stage2Output.report,
        request.cooldownMs,
      );

      let deliveries: NotificationDeliveryOutcome[] = [];
      if (
        decision.shouldNotify &&
        request.channelActivations &&
        request.channelActivations.length > 0
      ) {
        deliveries = await this.dispatchToChannels(
          request,
          {
            runId: request.runId,
            mode: request.mode,
            window: request.window,
            report: stage2Output.report,
            webUrl: this.options.webBaseUrl
              ? `${this.options.webBaseUrl.replace(/\/$/, "")}/runs/${request.runId}`
              : undefined,
          },
          request.channelActivations,
          request.connectionsById,
          signal,
        );
      }

      const result: RunResult = {
        runId: request.runId,
        mode: request.mode,
        window: request.window,
        overallSeverity,
        snapshots: stage1Result.snapshots,
        stage2Executed: true,
        incidentReport: stage2Output.report,
        fingerprint,
        notificationDecision: decision.reason,
        deliveries,
        tokenUsage: stage2Output.tokenUsage,
        durationMs: Date.now() - startedAt,
      };

      await request.onEvent?.({
        runId: request.runId,
        type: "run.completed",
        timestamp: new Date().toISOString(),
        payload: {
          overallSeverity: result.overallSeverity,
          stage2Executed: true,
          fingerprint,
          notificationDecision: decision.reason,
          durationMs: result.durationMs,
        },
      });

      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      await request.onEvent?.({
        runId: request.runId,
        type: "run.failed",
        timestamp: new Date().toISOString(),
        payload: { error: errorMessage },
      });
      throw error;
    }
  }

  private async dispatchToChannels(
    request: RunRequest,
    outbound: OutboundReport,
    channelActivations: readonly StoredActivation[],
    connectionsById: ReadonlyMap<string, StoredConnection>,
    parentSignal?: AbortSignal,
  ): Promise<NotificationDeliveryOutcome[]> {
    const enabledChannels = channelActivations.filter(
      (c) => c.enabled && c.category === "channel",
    );

    const settled = await Promise.allSettled(
      enabledChannels.map(async (channelActivation): Promise<NotificationDeliveryOutcome> => {
        const plugin = this.options.registry.getChannel(channelActivation.pluginType);
        if (!plugin) {
          this.options.logger.warn(
            {
              runId: request.runId,
              activationId: channelActivation.id,
              pluginType: channelActivation.pluginType,
            },
            "Skipping unknown channel plugin type",
          );
          return {
            channelActivationId: channelActivation.id,
            channelActivationName: channelActivation.name,
            pluginType: channelActivation.pluginType,
            status: "failed",
            error: `Unknown channel plugin type '${channelActivation.pluginType}'`,
            sentAt: new Date().toISOString(),
          };
        }

        const pluginLogger = createPluginLogger(this.options.logger, {
          runId: request.runId,
          activationId: channelActivation.id,
          connectionId: channelActivation.connectionId ?? undefined,
          pluginType: channelActivation.pluginType,
        });

        const channelSignal = parentSignal ?? AbortSignal.timeout(channelActivation.timeoutMs);
        const storedConn = channelActivation.connectionId
          ? connectionsById.get(channelActivation.connectionId)
          : undefined;

        const connCtx = storedConn
          ? await this.options.connectionManager.resolve(storedConn, channelSignal, pluginLogger)
          : null;

        const parsedScope = plugin.activationSchema.parse(channelActivation.scopeConfig);
        const sent = await plugin.sendReport(
          {
            runId: request.runId,
            activationId: channelActivation.id,
            activationName: channelActivation.name,
            pluginType: channelActivation.pluginType,
            tags: channelActivation.tags,
            localOnlyLlm: channelActivation.localOnlyLlm,
            scope: parsedScope,
            connection: connCtx,
            signal: channelSignal,
            logger: pluginLogger,
          },
          outbound,
        );

        return {
          channelActivationId: channelActivation.id,
          channelActivationName: channelActivation.name,
          pluginType: channelActivation.pluginType,
          status: "sent",
          externalMessageId: sent.externalMessageId,
          externalThreadId: sent.externalThreadId,
          sentAt: new Date().toISOString(),
        };
      }),
    );

    return settled.map((res, idx) => {
      const ch = enabledChannels[idx]!;
      if (res.status === "fulfilled") {
        return res.value;
      }
      return {
        channelActivationId: ch.id,
        channelActivationName: ch.name,
        pluginType: ch.pluginType,
        status: "failed",
        error: res.reason instanceof Error ? res.reason.message : String(res.reason),
        sentAt: new Date().toISOString(),
      };
    });
  }
}
