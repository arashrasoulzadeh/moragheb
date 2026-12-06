import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import {
  MoraghebError,
  PluginConfigError,
  normalizeTimeWindow,
  type HealthCheckResult,
  type InboundEvent,
  type IncidentReport,
  type RawWebhookRequest,
  type RunMode,
} from "@moragheb/plugin-sdk";
import type { RunStreamEvent, SecretVault } from "@moragheb/db";
import {
  ConnectionManager,
  PluginRegistry,
  WatchdogOrchestrator,
  createPluginLogger,
  type LlmConfig,
  type LlmProviderName,
  type RunResult,
  type ScheduleExecutionMode,
  type StoredActivation,
  type StoredConnection,
} from "@moragheb/core";
import { ChannelGateway } from "@moragheb/channels";
import type { EventStreamHub } from "./event-stream.js";
import type {
  DaemonRepository,
  IncidentRecord,
  ScheduleRecord,
} from "./repository.js";

export interface DaemonServiceOptions {
  repo: DaemonRepository;
  registry: PluginRegistry;
  connectionManager: ConnectionManager;
  orchestrator: WatchdogOrchestrator;
  channelGateway: ChannelGateway;
  eventHub: EventStreamHub;
  vault: SecretVault;
  logger: Logger;
  defaultLlm?: LlmConfig;
  webBaseUrl?: string;
  onScheduleChanged?: (schedule: ScheduleRecord) => Promise<void>;
  onScheduleDeleted?: (scheduleId: string) => Promise<void>;
  onActivationChanged?: (activation: StoredActivation) => Promise<void>;
  onActivationDeleted?: (activationId: string) => Promise<void>;
}

export interface TriggerRunParams {
  mode: RunMode;
  scheduleMode?: ScheduleExecutionMode;
  scheduleId?: string;
  triggerSource: string;
  prompt?: string;
  from?: string;
  to?: string;
  lookbackSeconds?: number;
  activationIds?: string[];
  tags?: string[];
  channelActivationIds?: string[];
  llmConnectionId?: string;
  skipLlm?: boolean;
  onEvent?: (event: RunStreamEvent) => Promise<void> | void;
}

export type RunExecutionResponse = RunResult & { incident?: IncidentRecord | null };

function buildStage1SummaryReport(result: RunResult): IncidentReport {
  const findings = result.snapshots.flatMap((s) =>
    s.findings.map((f) => ({ source: s.activationName, finding: f })),
  );
  const healthyCount = result.snapshots.filter((s) => s.severity === "ok").length;
  const unhealthyNames = result.snapshots
    .filter((s) => s.severity !== "ok")
    .map((s) => s.activationName);

  return {
    severity: result.overallSeverity,
    title:
      findings.length > 0
        ? `Stage 1 Check: ${findings.length} finding(s) across ${result.snapshots.length} activation(s)`
        : `Stage 1 Check: All ${healthyCount} activation(s) healthy`,
    summary:
      findings.length > 0
        ? `Detected issues in ${unhealthyNames.join(", ")} (${result.durationMs}ms).`
        : `All ${healthyCount} monitored activation(s) passed deterministic Stage 1 checks in ${result.durationMs}ms.`,
    rootCause:
      findings.length > 0
        ? findings
            .slice(0, 3)
            .map((item) => `[${item.source}] ${item.finding.title}: ${item.finding.message}`)
            .join("; ")
        : "No anomalies detected (0 LLM tokens used).",
    confidence: "high",
    affectedComponents: unhealthyNames,
    timeline: [],
    evidence: findings.slice(0, 5).map((item) => ({
      source: item.source,
      timestamp: item.finding.timestamp,
      summary: `${item.finding.title} — ${item.finding.message}`,
      deepLink: item.finding.deepLink,
    })),
    recommendations:
      findings.length > 0
        ? ["Reply in thread or run /ask for Stage 2 LLM root-cause investigation."]
        : [],
  };
}

export class DaemonService {
  constructor(private readonly opts: DaemonServiceOptions) {}

  get repo(): DaemonRepository {
    return this.opts.repo;
  }

  get registry(): PluginRegistry {
    return this.opts.registry;
  }

  get eventHub(): EventStreamHub {
    return this.opts.eventHub;
  }

  get connectionManager(): ConnectionManager {
    return this.opts.connectionManager;
  }

  listPluginManifests() {
    return {
      sources: this.opts.registry.listSources().map((p) => p.manifest),
      channels: this.opts.registry.listChannels().map((p) => p.manifest),
    };
  }

  async testConnection(connectionId: string): Promise<HealthCheckResult> {
    const conn = await this.opts.repo.getConnectionStored(connectionId);
    if (!conn) {
      throw new MoraghebError("NOT_FOUND", `Connection '${connectionId}' not found`);
    }

    if (conn.category === "llm") {
      const result: HealthCheckResult = {
        ok: true,
        status: "healthy",
        latencyMs: 0,
        message: `LLM profile '${conn.name}' (${conn.pluginType}) configured`,
        checkedAt: new Date().toISOString(),
      };
      await this.opts.repo.updateConnectionHealth(connectionId, result.status, result.message);
      return result;
    }

    const plugin =
      conn.category === "source"
        ? this.opts.registry.getSource(conn.pluginType)
        : this.opts.registry.getChannel(conn.pluginType);

    if (!plugin) {
      throw new PluginConfigError(`No plugin installed for type '${conn.pluginType}'`);
    }

    const pluginLogger = createPluginLogger(this.opts.logger, {
      connectionId: conn.id,
      pluginType: conn.pluginType,
    });
    const signal = AbortSignal.timeout(10_000);
    const connCtx = await this.opts.connectionManager.resolve(conn, signal, pluginLogger);
    const result = await plugin.testConnection(connCtx);
    await this.opts.repo.updateConnectionHealth(connectionId, result.status, result.message);
    return result;
  }

  async testActivation(activationId: string): Promise<RunResult> {
    const activation = await this.opts.repo.getActivation(activationId);
    if (!activation) {
      throw new MoraghebError("NOT_FOUND", `Activation '${activationId}' not found`);
    }
    return this.executeRun({
      mode: "live",
      triggerSource: "api:activation_test",
      activationIds: [activation.id],
      lookbackSeconds: 300,
      skipLlm: true,
    });
  }

  async triggerSchedule(scheduleId: string): Promise<RunResult> {
    const schedule = await this.opts.repo.getSchedule(scheduleId);
    if (!schedule) {
      throw new MoraghebError("NOT_FOUND", `Schedule '${scheduleId}' not found`);
    }
    await this.opts.repo.markScheduleRun(schedule.id, new Date());

    return this.executeRun({
      mode: "scheduled",
      scheduleMode: schedule.mode,
      scheduleId: schedule.id,
      triggerSource: `schedule:${schedule.name}`,
      lookbackSeconds: schedule.lookbackSeconds,
      activationIds:
        schedule.targetActivationIds.length > 0 ? schedule.targetActivationIds : undefined,
      tags: schedule.targetTags.length > 0 ? schedule.targetTags : undefined,
      channelActivationIds:
        schedule.channelActivationIds.length > 0 ? schedule.channelActivationIds : undefined,
      llmConnectionId: schedule.llmConnectionId ?? undefined,
    });
  }

  /**
   * Starts a run asynchronously and returns immediately with `{ runId, streamUrl }`
   * so Web UI and CLI clients can consume live SSE events while Stage 1 & Stage 2 execute.
   */
  async startRunAsync(params: TriggerRunParams): Promise<{ runId: string; streamUrl: string }> {
    const now = new Date();
    const lookbackMs = (params.lookbackSeconds ?? 300) * 1000;
    const window = normalizeTimeWindow({
      mode: params.mode,
      from: params.from ?? new Date(now.getTime() - lookbackMs),
      to: params.to ?? now,
    });

    const allConnections = await this.opts.repo.listStoredConnections();
    const llmConfig = params.skipLlm
      ? undefined
      : this.resolveLlmConfig(params.llmConnectionId, allConnections);

    const runId = randomUUID();
    await this.opts.repo.createRun({
      id: runId,
      mode: params.mode,
      triggerSource: params.triggerSource,
      scheduleId: params.scheduleId ?? null,
      prompt: params.prompt ?? null,
      window,
      llmProvider: llmConfig?.provider ?? null,
      llmModel: llmConfig?.model ?? null,
    });

    // Kick off execution on next tick so callers can immediately attach to /api/runs/:id/stream
    queueMicrotask(() => {
      void this.runPrepared(runId, params, window, allConnections, llmConfig).catch((err) => {
        this.opts.logger.warn(
          { runId, error: err instanceof Error ? err.message : String(err) },
          "Async run ended with error",
        );
      });
    });

    return {
      runId,
      streamUrl: `/api/runs/${runId}/stream`,
    };
  }

  async executeRun(params: TriggerRunParams): Promise<RunExecutionResponse> {
    const now = new Date();
    const lookbackMs = (params.lookbackSeconds ?? 300) * 1000;
    const window = normalizeTimeWindow({
      mode: params.mode,
      from: params.from ?? new Date(now.getTime() - lookbackMs),
      to: params.to ?? now,
    });

    const allConnections = await this.opts.repo.listStoredConnections();
    const llmConfig = params.skipLlm
      ? undefined
      : this.resolveLlmConfig(params.llmConnectionId, allConnections);

    const runId = randomUUID();
    await this.opts.repo.createRun({
      id: runId,
      mode: params.mode,
      triggerSource: params.triggerSource,
      scheduleId: params.scheduleId ?? null,
      prompt: params.prompt ?? null,
      window,
      llmProvider: llmConfig?.provider ?? null,
      llmModel: llmConfig?.model ?? null,
    });

    return this.runPrepared(runId, params, window, allConnections, llmConfig);
  }

  private async runPrepared(
    runId: string,
    params: TriggerRunParams,
    window: ReturnType<typeof normalizeTimeWindow>,
    allConnections: readonly StoredConnection[],
    llmConfig: LlmConfig | undefined,
  ): Promise<RunExecutionResponse> {
    const connectionsById = new Map<string, StoredConnection>(
      allConnections.map((c) => [c.id, c]),
    );
    const sourceActivations = await this.resolveTargetSources(params);
    const channelActivations = await this.resolveTargetChannels(params);

    try {
      const result = await this.opts.orchestrator.executeRun({
        runId,
        mode: params.mode,
        scheduleMode: params.scheduleMode,
        triggerSource: params.triggerSource,
        window,
        prompt: params.prompt,
        activations: sourceActivations,
        connectionsById,
        llmConfig,
        channelActivations,
        onEvent: async (event) => {
          // Defer run.completed until after incident & DB updates so SSE includes full report
          if (event.type === "run.completed") {
            return;
          }
          await this.opts.eventHub.publish(event);
          await params.onEvent?.(event);
        },
      });

      let incident: IncidentRecord | null = null;
      if (result.incidentReport && result.fingerprint) {
        incident = await this.opts.repo.createIncident({
          runId,
          fingerprint: result.fingerprint,
          report: result.incidentReport,
        });

        for (const delivery of result.deliveries ?? []) {
          await this.opts.repo.recordDelivery({
            incidentId: incident.id,
            channelActivationId: delivery.channelActivationId,
            status: delivery.status,
            externalMessageId: delivery.externalMessageId,
            externalThreadId: delivery.externalThreadId,
            error: delivery.error,
            sentAt: new Date(delivery.sentAt),
          });
        }
      }

      await this.opts.repo.updateRun(runId, {
        status: "completed",
        overallSeverity: result.overallSeverity,
        durationMs: result.durationMs,
        tokenUsage: result.tokenUsage,
        completedAt: new Date(),
      });

      const enriched: RunExecutionResponse = { ...result, incident };
      const completedEvent: RunStreamEvent = {
        runId,
        type: "run.completed",
        timestamp: new Date().toISOString(),
        payload: {
          overallSeverity: result.overallSeverity,
          stage2Executed: result.stage2Executed,
          fingerprint: result.fingerprint,
          notificationDecision: result.notificationDecision,
          durationMs: result.durationMs,
          result: enriched,
        },
      };
      await this.opts.eventHub.publish(completedEvent);
      await params.onEvent?.(completedEvent);

      return enriched;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      await this.opts.repo.updateRun(runId, {
        status: "failed",
        error: errorMessage,
        completedAt: new Date(),
      });
      throw error;
    }
  }

  async followUpIncident(
    incidentId: string,
    question: string,
    triggerSource = "api:follow_up",
    onEvent?: (event: RunStreamEvent) => Promise<void> | void,
  ): Promise<RunExecutionResponse> {
    const existing = await this.opts.repo.getIncident(incidentId);
    if (!existing) {
      throw new MoraghebError("NOT_FOUND", `Incident '${incidentId}' not found`);
    }
    const prevRun = await this.opts.repo.getRun(existing.runId);
    const prompt = `Follow-up on incident "${existing.title}" (root cause hypothesis: ${existing.rootCause}).\nOperator question: ${question}`;

    return this.executeRun({
      mode: prevRun?.run.mode === "historical" ? "historical" : "live",
      from: prevRun?.run.windowFrom,
      to: prevRun?.run.windowTo,
      triggerSource,
      prompt,
      onEvent,
    });
  }

  async handleChannelWebhook(
    channelActivationId: string,
    req: RawWebhookRequest,
  ): Promise<{ handled: boolean; challenge?: unknown; runId?: string }> {
    const activation = await this.opts.repo.getActivation(channelActivationId);
    if (!activation || activation.category !== "channel" || !activation.enabled) {
      throw new MoraghebError("NOT_FOUND", `Channel activation '${channelActivationId}' not found`);
    }

    const plugin = this.opts.registry.getChannel(activation.pluginType);
    if (!plugin?.handleWebhook) {
      throw new PluginConfigError(
        `Channel plugin '${activation.pluginType}' does not support inbound webhooks`,
      );
    }

    // Platform handshake shortcuts (Slack url_verification / Discord PING)
    const rawBodyObj = req.body as Record<string, unknown> | null;
    if (activation.pluginType === "slack" && rawBodyObj?.type === "url_verification") {
      return { handled: true, challenge: { challenge: rawBodyObj.challenge } };
    }
    if (activation.pluginType === "discord" && rawBodyObj?.type === 1) {
      return { handled: true, challenge: { type: 1 } };
    }

    const actCtx = await this.buildChannelActivationContext(activation, "webhook-ingress");
    const event = await plugin.handleWebhook(actCtx, req);
    if (!event) {
      return { handled: false };
    }

    const runId = await this.handleInboundEvent(activation, event);
    return { handled: true, runId };
  }

  /**
   * Shared inbound event handler used by BOTH webhooks and NAT-friendly polling listeners
   * (e.g., Telegram long-polling). Supports live message progress edits where available.
   */
  async handleInboundEvent(
    activation: StoredActivation,
    event: InboundEvent,
  ): Promise<string | undefined> {
    const plugin = this.opts.registry.getChannel(activation.pluginType);
    if (!plugin) {
      throw new PluginConfigError(`Unknown channel plugin '${activation.pluginType}'`);
    }

    const actCtx = await this.buildChannelActivationContext(activation, "channel-inbound");
    const parsedScope = actCtx.scope;

    const allowedChatIds = Array.isArray(parsedScope.allowedChatIds)
      ? (parsedScope.allowedChatIds as string[])
      : [];
    const allowedUserIds = Array.isArray(parsedScope.allowedUserIds)
      ? (parsedScope.allowedUserIds as string[])
      : [];

    let createdRunId: string | undefined;

    await this.opts.channelGateway.processInbound(
      activation.id,
      event,
      { allowedChatIds, allowedUserIds },
      async (authorized) => {
        const tagFilter = authorized.event.args.tag
          ? [authorized.event.args.tag]
          : activation.tags.length > 0
            ? activation.tags
            : undefined;

        const activationStatuses: Array<{
          activationName: string;
          status: "pending" | "ok" | "warning" | "critical" | "error";
          latencyMs?: number;
        }> = [];
        let progressMessageId: string | undefined;

        // Post initial progress placeholder & edit live if channel supports message edits
        if (plugin.manifest.capabilities.supportsMessageEdit && plugin.updateMessage) {
          try {
            const initial = await plugin.sendReport(actCtx, {
              runId: "pending",
              mode: authorized.event.command === "analyze" ? "historical" : "live",
              window: normalizeTimeWindow({
                mode: "live",
                from: new Date(),
                to: new Date(),
              }),
              externalChatId: authorized.event.externalChatId,
              externalThreadId: authorized.event.externalThreadId,
              report: {
                severity: "info",
                title: "Moragheb investigating...",
                summary: "Running Stage 1 parallel sweep across configured plugins.",
                rootCause: "In progress",
                confidence: "low",
                affectedComponents: [],
                timeline: [],
                evidence: [],
                recommendations: [],
              },
            });
            progressMessageId = initial.externalMessageId;
          } catch {
            // Non-fatal: continue and send final message normally
          }
        }

        const onProgressEvent = async (ev: RunStreamEvent): Promise<void> => {
          if (!progressMessageId || !plugin.updateMessage) return;
          if (ev.type === "stage1.activation_complete") {
            const name = String(ev.payload.activationName ?? "plugin");
            const sev = String(ev.payload.severity ?? "ok");
            const status =
              sev === "critical"
                ? "critical"
                : sev === "warning"
                  ? "warning"
                  : ev.payload.error
                    ? "error"
                    : "ok";
            activationStatuses.push({
              activationName: name,
              status,
              latencyMs: typeof ev.payload.latencyMs === "number" ? ev.payload.latencyMs : undefined,
            });
            await plugin
              .updateMessage(actCtx, progressMessageId, {
                runId: ev.runId,
                phase: "stage1_collecting",
                message: `Stage 1 completed ${activationStatuses.length} activation(s)...`,
                activationStatuses,
              })
              .catch(() => undefined);
          } else if (ev.type === "stage2.tool_call") {
            const toolName = String(ev.payload.toolName ?? "tool");
            await plugin
              .updateMessage(actCtx, progressMessageId, {
                runId: ev.runId,
                phase: "stage2_investigating",
                message: `Stage 2 LLM drilling down with ${toolName}...`,
                activationStatuses,
              })
              .catch(() => undefined);
          }
        };

        let runResult: RunExecutionResponse;
        const triggerSource = `channel:${activation.pluginType}:${authorized.event.externalUserId}`;

        if (authorized.event.command === "reply" && authorized.threadContext?.incidentId) {
          runResult = await this.followUpIncident(
            authorized.threadContext.incidentId,
            authorized.event.text,
            triggerSource,
            onProgressEvent,
          );
        } else if (
          authorized.event.command === "analyze" &&
          authorized.event.args.from &&
          authorized.event.args.to
        ) {
          runResult = await this.executeRun({
            mode: "historical",
            from: authorized.event.args.from,
            to: authorized.event.args.to,
            prompt: authorized.event.text || undefined,
            tags: tagFilter,
            triggerSource,
            onEvent: onProgressEvent,
          });
        } else {
          runResult = await this.executeRun({
            mode: "live",
            prompt: authorized.event.text || undefined,
            tags: tagFilter,
            skipLlm: authorized.event.command === "check" && !authorized.event.text,
            triggerSource,
            onEvent: onProgressEvent,
          });
        }

        createdRunId = runResult.runId;

        const finalReport = runResult.incidentReport ?? buildStage1SummaryReport(runResult);
        const outboundPayload = {
          runId: runResult.runId,
          incidentId: runResult.incident?.id,
          mode: runResult.mode,
          window: runResult.window,
          report: finalReport,
          externalChatId: authorized.event.externalChatId,
          externalThreadId: authorized.event.externalThreadId,
          webUrl: this.opts.webBaseUrl
            ? `${this.opts.webBaseUrl.replace(/\/$/, "")}/runs/${runResult.runId}`
            : undefined,
        };

        let threadIdToStore = progressMessageId ?? authorized.event.externalThreadId;
        if (progressMessageId && plugin.updateMessage) {
          await plugin.updateMessage(actCtx, progressMessageId, outboundPayload);
        } else {
          const sent = await plugin.sendReport(actCtx, outboundPayload);
          threadIdToStore = sent.externalThreadId ?? sent.externalMessageId;
        }

        if (threadIdToStore && runResult.incident) {
          await this.opts.repo.upsertThread(
            activation.id,
            authorized.event.externalChatId,
            threadIdToStore,
            { incidentId: runResult.incident.id, lastRunId: runResult.runId },
          );
        }
      },
    );

    return createdRunId;
  }

  async buildChannelActivationContext(activation: StoredActivation, runId: string) {
    const plugin = this.opts.registry.getChannel(activation.pluginType);
    if (!plugin) {
      throw new PluginConfigError(`Unknown channel plugin '${activation.pluginType}'`);
    }
    const pluginLogger = createPluginLogger(this.opts.logger, {
      activationId: activation.id,
      connectionId: activation.connectionId ?? undefined,
      pluginType: activation.pluginType,
    });
    const signal = AbortSignal.timeout(activation.timeoutMs);
    const storedConn = activation.connectionId
      ? await this.opts.repo.getConnectionStored(activation.connectionId)
      : null;
    const connCtx = storedConn
      ? await this.opts.connectionManager.resolve(storedConn, signal, pluginLogger)
      : null;
    const parsedScope = plugin.activationSchema.parse(activation.scopeConfig) as Record<
      string,
      unknown
    >;

    return {
      runId,
      activationId: activation.id,
      activationName: activation.name,
      pluginType: activation.pluginType,
      tags: activation.tags,
      localOnlyLlm: activation.localOnlyLlm,
      scope: parsedScope,
      connection: connCtx,
      signal,
      logger: pluginLogger,
    };
  }

  async notifyScheduleChanged(schedule: ScheduleRecord): Promise<void> {
    await this.opts.onScheduleChanged?.(schedule);
  }

  async notifyScheduleDeleted(scheduleId: string): Promise<void> {
    await this.opts.onScheduleDeleted?.(scheduleId);
  }

  async notifyActivationChanged(activation: StoredActivation): Promise<void> {
    await this.opts.onActivationChanged?.(activation);
  }

  async notifyActivationDeleted(activationId: string): Promise<void> {
    await this.opts.onActivationDeleted?.(activationId);
  }

  private async resolveTargetSources(params: TriggerRunParams): Promise<StoredActivation[]> {
    const allSources = await this.opts.repo.listActivations({ category: "source" });
    return allSources.filter((a) => {
      if (!a.enabled) return false;
      if (params.activationIds && params.activationIds.length > 0) {
        return params.activationIds.includes(a.id) || params.activationIds.includes(a.name);
      }
      if (params.tags && params.tags.length > 0) {
        return params.tags.some((t) => a.tags.includes(t));
      }
      return true;
    });
  }

  private async resolveTargetChannels(params: TriggerRunParams): Promise<StoredActivation[]> {
    if (!params.channelActivationIds || params.channelActivationIds.length === 0) {
      return [];
    }
    const allChannels = await this.opts.repo.listActivations({ category: "channel" });
    return allChannels.filter(
      (c) => c.enabled && params.channelActivationIds!.includes(c.id),
    );
  }

  private resolveLlmConfig(
    llmConnectionId: string | undefined,
    connections: readonly StoredConnection[],
  ): LlmConfig | undefined {
    const llmConn = llmConnectionId
      ? connections.find((c) => c.id === llmConnectionId && c.category === "llm")
      : connections.find((c) => c.category === "llm");

    if (llmConn) {
      const secret = llmConn.secret
        ? this.opts.vault.decryptJson(llmConn.secret, llmConn.id)
        : {};
      return {
        provider: llmConn.pluginType as LlmProviderName,
        model: String(llmConn.config.model ?? "gemini-2.5-flash"),
        apiKey: typeof secret.apiKey === "string" ? secret.apiKey : undefined,
        baseUrl: typeof llmConn.config.baseUrl === "string" ? llmConn.config.baseUrl : undefined,
        isLocal: llmConn.config.isLocal === true,
        maxSteps: typeof llmConn.config.maxSteps === "number" ? llmConn.config.maxSteps : 6,
      };
    }

    return this.opts.defaultLlm;
  }
}
