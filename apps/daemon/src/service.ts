import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import {
  MoraghebError,
  PluginConfigError,
  normalizeTimeWindow,
  type HealthCheckResult,
  type RawWebhookRequest,
  type RunMode,
} from "@moragheb/plugin-sdk";
import type { SecretVault } from "@moragheb/db";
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

  async executeRun(params: TriggerRunParams): Promise<{
    result: RunResult;
    incident: IncidentRecord | null;
  } extends infer T ? RunResult & { incident?: IncidentRecord | null } : never> {
    const now = new Date();
    const lookbackMs = (params.lookbackSeconds ?? 300) * 1000;
    const window = normalizeTimeWindow({
      mode: params.mode,
      from: params.from ?? new Date(now.getTime() - lookbackMs),
      to: params.to ?? now,
    });

    const allConnections = await this.opts.repo.listStoredConnections();
    const connectionsById = new Map<string, StoredConnection>(
      allConnections.map((c) => [c.id, c]),
    );

    const sourceActivations = await this.resolveTargetSources(params);
    const channelActivations = await this.resolveTargetChannels(params);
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
        onEvent: (event) => this.opts.eventHub.publish(event),
      });

      let incident: IncidentRecord | null = null;
      if (result.incidentReport && result.fingerprint) {
        incident = await this.opts.repo.createIncident({
          runId,
          fingerprint: result.fingerprint,
          report: result.incidentReport,
        });
      }

      await this.opts.repo.updateRun(runId, {
        status: "completed",
        overallSeverity: result.overallSeverity,
        durationMs: result.durationMs,
        tokenUsage: result.tokenUsage,
        completedAt: new Date(),
      });

      return { ...result, incident };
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
  ): Promise<RunResult & { incident?: IncidentRecord | null }> {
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

    const actCtx = {
      runId: "webhook-ingress",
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

    const event = await plugin.handleWebhook(actCtx, req);
    if (!event) {
      return { handled: false };
    }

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

        let runResult: RunResult & { incident?: IncidentRecord | null };

        if (authorized.event.command === "reply" && authorized.threadContext?.incidentId) {
          runResult = await this.followUpIncident(
            authorized.threadContext.incidentId,
            authorized.event.text,
            `channel:${activation.pluginType}:${authorized.event.externalUserId}`,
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
            triggerSource: `channel:${activation.pluginType}:${authorized.event.externalUserId}`,
          });
        } else {
          runResult = await this.executeRun({
            mode: "live",
            prompt: authorized.event.text || undefined,
            tags: tagFilter,
            skipLlm: authorized.event.command === "check" && !authorized.event.text,
            triggerSource: `channel:${activation.pluginType}:${authorized.event.externalUserId}`,
          });
        }

        createdRunId = runResult.runId;

        if (runResult.incidentReport) {
          const sent = await plugin.sendReport(actCtx, {
            runId: runResult.runId,
            incidentId: runResult.incident?.id,
            mode: runResult.mode,
            window: runResult.window,
            report: runResult.incidentReport,
            externalChatId: authorized.event.externalChatId,
            externalThreadId: authorized.event.externalThreadId,
            webUrl: this.opts.webBaseUrl
              ? `${this.opts.webBaseUrl.replace(/\/$/, "")}/runs/${runResult.runId}`
              : undefined,
          });

          if (sent.externalThreadId && runResult.incident) {
            await this.opts.repo.upsertThread(
              activation.id,
              authorized.event.externalChatId,
              sent.externalThreadId,
              { incidentId: runResult.incident.id, lastRunId: runResult.runId },
            );
          }
        }
      },
    );

    return { handled: true, runId: createdRunId };
  }

  async notifyScheduleChanged(schedule: ScheduleRecord): Promise<void> {
    await this.opts.onScheduleChanged?.(schedule);
  }

  async notifyScheduleDeleted(scheduleId: string): Promise<void> {
    await this.opts.onScheduleDeleted?.(scheduleId);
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
