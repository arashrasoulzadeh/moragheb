import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, lte } from "drizzle-orm";
import type {
  AuthType,
  ConnectionCategory,
  HealthStatus,
  IncidentReport,
  RunMode,
  Severity,
  TimeWindow,
} from "@moragheb/plugin-sdk";
import {
  activations,
  channelThreads,
  connections,
  incidents,
  notificationDeliveries,
  runs,
  schedules,
  snapshots,
  type MoraghebDb,
  type SecretVault,
  type TokenUsageRecord,
} from "@moragheb/db";
import type {
  ActivationSnapshot,
  ArchivedSnapshotRow,
  ScheduleExecutionMode,
  SnapshotStore,
  StoredActivation,
  StoredConnection,
} from "@moragheb/core";
import type { ChannelThreadStore, ThreadContextRecord } from "@moragheb/channels";

/** Safe public view of a Connection (NEVER exposes decrypted or encrypted secrets). */
export interface PublicConnection {
  id: string;
  pluginType: string;
  category: ConnectionCategory;
  name: string;
  authType: AuthType;
  config: Record<string, unknown>;
  hasSecret: boolean;
  healthStatus: HealthStatus;
  healthMessage: string | null;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateConnectionInput {
  pluginType: string;
  category: ConnectionCategory;
  name: string;
  authType: AuthType;
  config: Record<string, unknown>;
  secret?: Record<string, unknown>;
}

export interface UpdateConnectionInput {
  name?: string;
  authType?: AuthType;
  config?: Record<string, unknown>;
  secret?: Record<string, unknown> | null;
}

export interface CreateActivationInput {
  pluginType: string;
  category: "source" | "channel";
  connectionId?: string | null;
  name: string;
  enabled?: boolean;
  tags?: string[];
  localOnlyLlm?: boolean;
  scopeConfig: Record<string, unknown>;
  timeoutMs?: number;
}

export interface UpdateActivationInput {
  connectionId?: string | null;
  name?: string;
  enabled?: boolean;
  tags?: string[];
  localOnlyLlm?: boolean;
  scopeConfig?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface ScheduleRecord {
  id: string;
  name: string;
  cron: string;
  targetActivationIds: string[];
  targetTags: string[];
  lookbackSeconds: number;
  mode: ScheduleExecutionMode;
  channelActivationIds: string[];
  llmConnectionId: string | null;
  enabled: boolean;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateScheduleInput {
  name: string;
  cron: string;
  targetActivationIds?: string[];
  targetTags?: string[];
  lookbackSeconds?: number;
  mode?: ScheduleExecutionMode;
  channelActivationIds?: string[];
  llmConnectionId?: string | null;
  enabled?: boolean;
}

export interface RunRecord {
  id: string;
  mode: RunMode;
  triggerSource: string;
  scheduleId: string | null;
  prompt: string | null;
  windowFrom: string;
  windowTo: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  overallSeverity: Severity;
  durationMs: number | null;
  llmProvider: string | null;
  llmModel: string | null;
  tokenUsage: TokenUsageRecord | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface IncidentRecord {
  id: string;
  runId: string;
  fingerprint: string;
  severity: Severity;
  title: string;
  summary: string;
  rootCause: string;
  confidence: string;
  affectedComponents: string[];
  timeline: IncidentReport["timeline"];
  evidence: IncidentReport["evidence"];
  recommendations: string[];
  status: "open" | "acknowledged" | "resolved";
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryRecord {
  id: string;
  incidentId: string;
  channelActivationId: string;
  status: "pending" | "sent" | "failed" | "suppressed";
  attempts: number;
  externalMessageId: string | null;
  externalThreadId: string | null;
  error: string | null;
  sentAt: string | null;
  createdAt: string;
}

export interface DaemonRepository extends SnapshotStore, ChannelThreadStore {
  // Connections
  listConnections(): Promise<PublicConnection[]>;
  getConnectionPublic(id: string): Promise<PublicConnection | null>;
  getConnectionStored(id: string): Promise<StoredConnection | null>;
  listStoredConnections(): Promise<StoredConnection[]>;
  createConnection(input: CreateConnectionInput): Promise<PublicConnection>;
  updateConnection(id: string, input: UpdateConnectionInput): Promise<PublicConnection | null>;
  updateConnectionHealth(
    id: string,
    status: HealthStatus,
    message?: string,
  ): Promise<void>;
  deleteConnection(id: string): Promise<boolean>;

  // Activations
  listActivations(filter?: { category?: "source" | "channel"; tag?: string }): Promise<StoredActivation[]>;
  getActivation(id: string): Promise<StoredActivation | null>;
  createActivation(input: CreateActivationInput): Promise<StoredActivation>;
  updateActivation(id: string, input: UpdateActivationInput): Promise<StoredActivation | null>;
  deleteActivation(id: string): Promise<boolean>;

  // Schedules
  listSchedules(): Promise<ScheduleRecord[]>;
  getSchedule(id: string): Promise<ScheduleRecord | null>;
  createSchedule(input: CreateScheduleInput): Promise<ScheduleRecord>;
  updateSchedule(id: string, input: Partial<CreateScheduleInput>): Promise<ScheduleRecord | null>;
  markScheduleRun(id: string, runAt: Date): Promise<void>;
  deleteSchedule(id: string): Promise<boolean>;

  // Runs & Snapshots
  createRun(input: {
    id?: string;
    mode: RunMode;
    triggerSource: string;
    scheduleId?: string | null;
    prompt?: string | null;
    window: TimeWindow;
    llmProvider?: string | null;
    llmModel?: string | null;
  }): Promise<RunRecord>;
  updateRun(
    id: string,
    patch: {
      status?: RunRecord["status"];
      overallSeverity?: Severity;
      durationMs?: number;
      tokenUsage?: TokenUsageRecord;
      error?: string | null;
      completedAt?: Date;
    },
  ): Promise<RunRecord | null>;
  listRuns(limit?: number): Promise<RunRecord[]>;
  getRun(id: string): Promise<{ run: RunRecord; snapshots: ActivationSnapshot[]; incident: IncidentRecord | null } | null>;

  // Incidents
  createIncident(input: {
    runId: string;
    fingerprint: string;
    report: IncidentReport;
  }): Promise<IncidentRecord>;
  listIncidents(limit?: number): Promise<IncidentRecord[]>;
  getIncident(id: string): Promise<IncidentRecord | null>;
  updateIncidentStatus(
    id: string,
    status: "acknowledged" | "resolved",
    actor?: string,
  ): Promise<IncidentRecord | null>;

  // Notification Deliveries
  recordDelivery(input: {
    incidentId: string;
    channelActivationId: string;
    status: "pending" | "sent" | "failed" | "suppressed";
    externalMessageId?: string;
    externalThreadId?: string;
    error?: string;
    sentAt?: Date;
  }): Promise<DeliveryRecord>;
  listDeliveriesForIncident(incidentId: string): Promise<DeliveryRecord[]>;
}

/**
 * In-memory DaemonRepository for fast, deterministic tests and local dry runs.
 */
export class InMemoryDaemonRepository implements DaemonRepository {
  private readonly connectionsMap = new Map<
    string,
    StoredConnection & {
      healthStatus: HealthStatus;
      healthMessage: string | null;
      lastCheckedAt: string | null;
      createdAt: string;
      updatedAt: string;
    }
  >();
  private readonly activationsMap = new Map<string, StoredActivation>();
  private readonly schedulesMap = new Map<string, ScheduleRecord>();
  private readonly runsMap = new Map<string, RunRecord>();
  private readonly snapshotsByRun = new Map<string, ActivationSnapshot[]>();
  private readonly allSnapshots: Array<{ runId: string; snap: ActivationSnapshot }> = [];
  private readonly incidentsMap = new Map<string, IncidentRecord>();
  private readonly deliveriesByIncident = new Map<string, DeliveryRecord[]>();
  private readonly threadsMap = new Map<string, ThreadContextRecord>();

  constructor(private readonly vault: SecretVault) {}

  private toPublicConnection(
    row: StoredConnection & {
      healthStatus: HealthStatus;
      healthMessage: string | null;
      lastCheckedAt: string | null;
      createdAt: string;
      updatedAt: string;
    },
  ): PublicConnection {
    return {
      id: row.id,
      pluginType: row.pluginType,
      category: row.category,
      name: row.name,
      authType: row.authType,
      config: row.config,
      hasSecret: row.secret !== null,
      healthStatus: row.healthStatus,
      healthMessage: row.healthMessage,
      lastCheckedAt: row.lastCheckedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async listConnections(): Promise<PublicConnection[]> {
    return Array.from(this.connectionsMap.values()).map((r) => this.toPublicConnection(r));
  }

  async getConnectionPublic(id: string): Promise<PublicConnection | null> {
    const row = this.connectionsMap.get(id);
    return row ? this.toPublicConnection(row) : null;
  }

  async getConnectionStored(id: string): Promise<StoredConnection | null> {
    return this.connectionsMap.get(id) ?? null;
  }

  async listStoredConnections(): Promise<StoredConnection[]> {
    return Array.from(this.connectionsMap.values());
  }

  async createConnection(input: CreateConnectionInput): Promise<PublicConnection> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const secret = input.secret ? this.vault.encryptJson(input.secret, id) : null;
    const row = {
      id,
      pluginType: input.pluginType,
      category: input.category,
      name: input.name,
      authType: input.authType,
      config: input.config,
      secret,
      healthStatus: "unknown" as HealthStatus,
      healthMessage: null,
      lastCheckedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.connectionsMap.set(id, row);
    return this.toPublicConnection(row);
  }

  async updateConnection(id: string, input: UpdateConnectionInput): Promise<PublicConnection | null> {
    const row = this.connectionsMap.get(id);
    if (!row) return null;
    if (input.name !== undefined) row.name = input.name;
    if (input.authType !== undefined) row.authType = input.authType;
    if (input.config !== undefined) row.config = input.config;
    if (input.secret !== undefined) {
      row.secret = input.secret ? this.vault.encryptJson(input.secret, id) : null;
    }
    row.updatedAt = new Date().toISOString();
    return this.toPublicConnection(row);
  }

  async updateConnectionHealth(id: string, status: HealthStatus, message?: string): Promise<void> {
    const row = this.connectionsMap.get(id);
    if (!row) return;
    row.healthStatus = status;
    row.healthMessage = message ?? null;
    row.lastCheckedAt = new Date().toISOString();
    row.updatedAt = row.lastCheckedAt;
  }

  async deleteConnection(id: string): Promise<boolean> {
    return this.connectionsMap.delete(id);
  }

  async listActivations(filter?: {
    category?: "source" | "channel";
    tag?: string;
  }): Promise<StoredActivation[]> {
    return Array.from(this.activationsMap.values()).filter((a) => {
      if (filter?.category && a.category !== filter.category) return false;
      if (filter?.tag && !a.tags.includes(filter.tag)) return false;
      return true;
    });
  }

  async getActivation(id: string): Promise<StoredActivation | null> {
    return this.activationsMap.get(id) ?? null;
  }

  async createActivation(input: CreateActivationInput): Promise<StoredActivation> {
    const id = randomUUID();
    const record: StoredActivation = {
      id,
      pluginType: input.pluginType,
      category: input.category,
      connectionId: input.connectionId ?? null,
      name: input.name,
      enabled: input.enabled ?? true,
      tags: input.tags ?? [],
      localOnlyLlm: input.localOnlyLlm ?? false,
      scopeConfig: input.scopeConfig,
      timeoutMs: input.timeoutMs ?? 5000,
    };
    this.activationsMap.set(id, record);
    return record;
  }

  async updateActivation(id: string, input: UpdateActivationInput): Promise<StoredActivation | null> {
    const existing = this.activationsMap.get(id);
    if (!existing) return null;
    const updated: StoredActivation = {
      ...existing,
      ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      ...(input.localOnlyLlm !== undefined ? { localOnlyLlm: input.localOnlyLlm } : {}),
      ...(input.scopeConfig !== undefined ? { scopeConfig: input.scopeConfig } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    };
    this.activationsMap.set(id, updated);
    return updated;
  }

  async deleteActivation(id: string): Promise<boolean> {
    return this.activationsMap.delete(id);
  }

  async listSchedules(): Promise<ScheduleRecord[]> {
    return Array.from(this.schedulesMap.values());
  }

  async getSchedule(id: string): Promise<ScheduleRecord | null> {
    return this.schedulesMap.get(id) ?? null;
  }

  async createSchedule(input: CreateScheduleInput): Promise<ScheduleRecord> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const record: ScheduleRecord = {
      id,
      name: input.name,
      cron: input.cron,
      targetActivationIds: input.targetActivationIds ?? [],
      targetTags: input.targetTags ?? [],
      lookbackSeconds: input.lookbackSeconds ?? 300,
      mode: input.mode ?? "anomaly_only",
      channelActivationIds: input.channelActivationIds ?? [],
      llmConnectionId: input.llmConnectionId ?? null,
      enabled: input.enabled ?? true,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.schedulesMap.set(id, record);
    return record;
  }

  async updateSchedule(
    id: string,
    input: Partial<CreateScheduleInput>,
  ): Promise<ScheduleRecord | null> {
    const existing = this.schedulesMap.get(id);
    if (!existing) return null;
    const updated: ScheduleRecord = {
      ...existing,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.cron !== undefined ? { cron: input.cron } : {}),
      ...(input.targetActivationIds !== undefined ? { targetActivationIds: input.targetActivationIds } : {}),
      ...(input.targetTags !== undefined ? { targetTags: input.targetTags } : {}),
      ...(input.lookbackSeconds !== undefined ? { lookbackSeconds: input.lookbackSeconds } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.channelActivationIds !== undefined ? { channelActivationIds: input.channelActivationIds } : {}),
      ...(input.llmConnectionId !== undefined ? { llmConnectionId: input.llmConnectionId } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.schedulesMap.set(id, updated);
    return updated;
  }

  async markScheduleRun(id: string, runAt: Date): Promise<void> {
    const existing = this.schedulesMap.get(id);
    if (existing) {
      existing.lastRunAt = runAt.toISOString();
    }
  }

  async deleteSchedule(id: string): Promise<boolean> {
    return this.schedulesMap.delete(id);
  }

  async createRun(input: {
    id?: string;
    mode: RunMode;
    triggerSource: string;
    scheduleId?: string | null;
    prompt?: string | null;
    window: TimeWindow;
    llmProvider?: string | null;
    llmModel?: string | null;
  }): Promise<RunRecord> {
    const id = input.id ?? randomUUID();
    const record: RunRecord = {
      id,
      mode: input.mode,
      triggerSource: input.triggerSource,
      scheduleId: input.scheduleId ?? null,
      prompt: input.prompt ?? null,
      windowFrom: input.window.from,
      windowTo: input.window.to,
      status: "running",
      overallSeverity: "ok",
      durationMs: null,
      llmProvider: input.llmProvider ?? null,
      llmModel: input.llmModel ?? null,
      tokenUsage: null,
      error: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    this.runsMap.set(id, record);
    return record;
  }

  async updateRun(
    id: string,
    patch: {
      status?: RunRecord["status"];
      overallSeverity?: Severity;
      durationMs?: number;
      tokenUsage?: TokenUsageRecord;
      error?: string | null;
      completedAt?: Date;
    },
  ): Promise<RunRecord | null> {
    const row = this.runsMap.get(id);
    if (!row) return null;
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.overallSeverity !== undefined) row.overallSeverity = patch.overallSeverity;
    if (patch.durationMs !== undefined) row.durationMs = patch.durationMs;
    if (patch.tokenUsage !== undefined) row.tokenUsage = patch.tokenUsage;
    if (patch.error !== undefined) row.error = patch.error;
    if (patch.completedAt !== undefined) row.completedAt = patch.completedAt.toISOString();
    return row;
  }

  async listRuns(limit = 50): Promise<RunRecord[]> {
    return Array.from(this.runsMap.values())
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit);
  }

  async getRun(
    id: string,
  ): Promise<{ run: RunRecord; snapshots: ActivationSnapshot[]; incident: IncidentRecord | null } | null> {
    const run = this.runsMap.get(id);
    if (!run) return null;
    const snaps = this.snapshotsByRun.get(id) ?? [];
    const incident =
      Array.from(this.incidentsMap.values()).find((inc) => inc.runId === id) ?? null;
    return { run, snapshots: snaps, incident };
  }

  async saveSnapshot(runId: string, snapshot: ActivationSnapshot): Promise<void> {
    const list = this.snapshotsByRun.get(runId) ?? [];
    list.push(snapshot);
    this.snapshotsByRun.set(runId, list);
    this.allSnapshots.push({ runId, snap: snapshot });
  }

  async findByActivationAndWindow(
    activationId: string,
    window: TimeWindow,
  ): Promise<ArchivedSnapshotRow[]> {
    const fromMs = Date.parse(window.from);
    const toMs = Date.parse(window.to);
    return this.allSnapshots
      .filter(({ snap }) => {
        if (snap.activationId !== activationId) return false;
        const snapToMs = Date.parse(snap.window.to);
        return snapToMs >= fromMs && snapToMs <= toMs;
      })
      .map(({ snap }) => ({
        activationId: snap.activationId,
        windowFrom: new Date(snap.window.from),
        windowTo: new Date(snap.window.to),
        severity: snap.severity,
        signals: snap.signals,
        findings: snap.findings,
        metadata: snap.metadata,
        latencyMs: snap.latencyMs,
        error: snap.error,
      }));
  }

  async createIncident(input: {
    runId: string;
    fingerprint: string;
    report: IncidentReport;
  }): Promise<IncidentRecord> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const record: IncidentRecord = {
      id,
      runId: input.runId,
      fingerprint: input.fingerprint,
      severity: input.report.severity,
      title: input.report.title,
      summary: input.report.summary,
      rootCause: input.report.rootCause,
      confidence: input.report.confidence,
      affectedComponents: input.report.affectedComponents,
      timeline: input.report.timeline,
      evidence: input.report.evidence,
      recommendations: input.report.recommendations,
      status: "open",
      acknowledgedBy: null,
      acknowledgedAt: null,
      resolvedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.incidentsMap.set(id, record);
    return record;
  }

  async listIncidents(limit = 50): Promise<IncidentRecord[]> {
    return Array.from(this.incidentsMap.values())
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit);
  }

  async getIncident(id: string): Promise<IncidentRecord | null> {
    return this.incidentsMap.get(id) ?? null;
  }

  async updateIncidentStatus(
    id: string,
    status: "acknowledged" | "resolved",
    actor?: string,
  ): Promise<IncidentRecord | null> {
    const row = this.incidentsMap.get(id);
    if (!row) return null;
    const now = new Date().toISOString();
    row.status = status;
    row.updatedAt = now;
    if (status === "acknowledged") {
      row.acknowledgedBy = actor ?? "operator";
      row.acknowledgedAt = now;
    } else {
      row.resolvedAt = now;
    }
    return row;
  }

  async findThread(
    channelActivationId: string,
    externalChatId: string,
    externalThreadId: string,
  ): Promise<ThreadContextRecord | null> {
    return (
      this.threadsMap.get(`${channelActivationId}:${externalChatId}:${externalThreadId}`) ?? null
    );
  }

  async upsertThread(
    channelActivationId: string,
    externalChatId: string,
    externalThreadId: string,
    context: ThreadContextRecord,
  ): Promise<void> {
    this.threadsMap.set(`${channelActivationId}:${externalChatId}:${externalThreadId}`, context);
  }

  async recordDelivery(input: {
    incidentId: string;
    channelActivationId: string;
    status: "pending" | "sent" | "failed" | "suppressed";
    externalMessageId?: string;
    externalThreadId?: string;
    error?: string;
    sentAt?: Date;
  }): Promise<DeliveryRecord> {
    const rec: DeliveryRecord = {
      id: randomUUID(),
      incidentId: input.incidentId,
      channelActivationId: input.channelActivationId,
      status: input.status,
      attempts: 1,
      externalMessageId: input.externalMessageId ?? null,
      externalThreadId: input.externalThreadId ?? null,
      error: input.error ?? null,
      sentAt: input.sentAt?.toISOString() ?? null,
      createdAt: new Date().toISOString(),
    };
    const list = this.deliveriesByIncident.get(input.incidentId) ?? [];
    list.push(rec);
    this.deliveriesByIncident.set(input.incidentId, list);
    return rec;
  }

  async listDeliveriesForIncident(incidentId: string): Promise<DeliveryRecord[]> {
    return [...(this.deliveriesByIncident.get(incidentId) ?? [])];
  }
}

/**
 * Production PostgreSQL + Drizzle ORM DaemonRepository.
 */
export class PostgresDaemonRepository implements DaemonRepository {
  constructor(
    private readonly db: MoraghebDb,
    private readonly vault: SecretVault,
  ) {}

  private mapPublicConnection(row: typeof connections.$inferSelect): PublicConnection {
    return {
      id: row.id,
      pluginType: row.pluginType,
      category: row.category,
      name: row.name,
      authType: row.authType,
      config: row.config,
      hasSecret: Boolean(row.secretCiphertext && row.secretIv && row.secretTag),
      healthStatus: row.healthStatus,
      healthMessage: row.healthMessage,
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private mapStoredConnection(row: typeof connections.$inferSelect): StoredConnection {
    return {
      id: row.id,
      pluginType: row.pluginType,
      category: row.category,
      name: row.name,
      authType: row.authType,
      config: row.config,
      secret:
        row.secretCiphertext && row.secretIv && row.secretTag
          ? {
              ciphertext: row.secretCiphertext,
              iv: row.secretIv,
              tag: row.secretTag,
            }
          : null,
    };
  }

  private mapActivation(row: typeof activations.$inferSelect): StoredActivation {
    return {
      id: row.id,
      pluginType: row.pluginType,
      category: row.category,
      connectionId: row.connectionId,
      name: row.name,
      enabled: row.enabled,
      tags: row.tags,
      localOnlyLlm: row.localOnlyLlm,
      scopeConfig: row.scopeConfig,
      timeoutMs: row.timeoutMs,
    };
  }

  private mapSchedule(row: typeof schedules.$inferSelect): ScheduleRecord {
    return {
      id: row.id,
      name: row.name,
      cron: row.cron,
      targetActivationIds: row.targetActivationIds,
      targetTags: row.targetTags,
      lookbackSeconds: row.lookbackSeconds,
      mode: row.mode,
      channelActivationIds: row.channelActivationIds,
      llmConnectionId: row.llmConnectionId,
      enabled: row.enabled,
      lastRunAt: row.lastRunAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private mapRun(row: typeof runs.$inferSelect): RunRecord {
    return {
      id: row.id,
      mode: row.mode,
      triggerSource: row.triggerSource,
      scheduleId: row.scheduleId,
      prompt: row.prompt,
      windowFrom: row.windowFrom.toISOString(),
      windowTo: row.windowTo.toISOString(),
      status: row.status,
      overallSeverity: row.overallSeverity,
      durationMs: row.durationMs,
      llmProvider: row.llmProvider,
      llmModel: row.llmModel,
      tokenUsage: row.tokenUsage,
      error: row.error,
      createdAt: row.createdAt.toISOString(),
      completedAt: row.completedAt?.toISOString() ?? null,
    };
  }

  private mapIncident(row: typeof incidents.$inferSelect): IncidentRecord {
    return {
      id: row.id,
      runId: row.runId,
      fingerprint: row.fingerprint,
      severity: row.severity,
      title: row.title,
      summary: row.summary,
      rootCause: row.rootCause,
      confidence: row.confidence,
      affectedComponents: row.affectedComponents,
      timeline: row.timeline,
      evidence: row.evidence,
      recommendations: row.recommendations,
      status: row.status,
      acknowledgedBy: row.acknowledgedBy,
      acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listConnections(): Promise<PublicConnection[]> {
    const rows = await this.db.select().from(connections).orderBy(desc(connections.createdAt));
    return rows.map((r) => this.mapPublicConnection(r));
  }

  async getConnectionPublic(id: string): Promise<PublicConnection | null> {
    const [row] = await this.db.select().from(connections).where(eq(connections.id, id));
    return row ? this.mapPublicConnection(row) : null;
  }

  async getConnectionStored(id: string): Promise<StoredConnection | null> {
    const [row] = await this.db.select().from(connections).where(eq(connections.id, id));
    return row ? this.mapStoredConnection(row) : null;
  }

  async listStoredConnections(): Promise<StoredConnection[]> {
    const rows = await this.db.select().from(connections);
    return rows.map((r) => this.mapStoredConnection(r));
  }

  async createConnection(input: CreateConnectionInput): Promise<PublicConnection> {
    const id = randomUUID();
    const enc = input.secret ? this.vault.encryptJson(input.secret, id) : null;
    const [row] = await this.db
      .insert(connections)
      .values({
        id,
        pluginType: input.pluginType,
        category: input.category,
        name: input.name,
        authType: input.authType,
        config: input.config,
        secretCiphertext: enc?.ciphertext ?? null,
        secretIv: enc?.iv ?? null,
        secretTag: enc?.tag ?? null,
      })
      .returning();
    return this.mapPublicConnection(row!);
  }

  async updateConnection(id: string, input: UpdateConnectionInput): Promise<PublicConnection | null> {
    const patch: Partial<typeof connections.$inferInsert> = { updatedAt: new Date() };
    if (input.name !== undefined) patch.name = input.name;
    if (input.authType !== undefined) patch.authType = input.authType;
    if (input.config !== undefined) patch.config = input.config;
    if (input.secret !== undefined) {
      const enc = input.secret ? this.vault.encryptJson(input.secret, id) : null;
      patch.secretCiphertext = enc?.ciphertext ?? null;
      patch.secretIv = enc?.iv ?? null;
      patch.secretTag = enc?.tag ?? null;
    }
    const [row] = await this.db
      .update(connections)
      .set(patch)
      .where(eq(connections.id, id))
      .returning();
    return row ? this.mapPublicConnection(row) : null;
  }

  async updateConnectionHealth(id: string, status: HealthStatus, message?: string): Promise<void> {
    await this.db
      .update(connections)
      .set({
        healthStatus: status,
        healthMessage: message ?? null,
        lastCheckedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(connections.id, id));
  }

  async deleteConnection(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(connections)
      .where(eq(connections.id, id))
      .returning({ id: connections.id });
    return deleted.length > 0;
  }

  async listActivations(filter?: {
    category?: "source" | "channel";
    tag?: string;
  }): Promise<StoredActivation[]> {
    const rows = filter?.category
      ? await this.db
          .select()
          .from(activations)
          .where(eq(activations.category, filter.category))
      : await this.db.select().from(activations);

    const mapped = rows.map((r) => this.mapActivation(r));
    return filter?.tag ? mapped.filter((a) => a.tags.includes(filter.tag!)) : mapped;
  }

  async getActivation(id: string): Promise<StoredActivation | null> {
    const [row] = await this.db.select().from(activations).where(eq(activations.id, id));
    return row ? this.mapActivation(row) : null;
  }

  async createActivation(input: CreateActivationInput): Promise<StoredActivation> {
    const [row] = await this.db
      .insert(activations)
      .values({
        pluginType: input.pluginType,
        category: input.category,
        connectionId: input.connectionId ?? null,
        name: input.name,
        enabled: input.enabled ?? true,
        tags: input.tags ?? [],
        localOnlyLlm: input.localOnlyLlm ?? false,
        scopeConfig: input.scopeConfig,
        timeoutMs: input.timeoutMs ?? 5000,
      })
      .returning();
    return this.mapActivation(row!);
  }

  async updateActivation(id: string, input: UpdateActivationInput): Promise<StoredActivation | null> {
    const [row] = await this.db
      .update(activations)
      .set({
        ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.localOnlyLlm !== undefined ? { localOnlyLlm: input.localOnlyLlm } : {}),
        ...(input.scopeConfig !== undefined ? { scopeConfig: input.scopeConfig } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        updatedAt: new Date(),
      })
      .where(eq(activations.id, id))
      .returning();
    return row ? this.mapActivation(row) : null;
  }

  async deleteActivation(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(activations)
      .where(eq(activations.id, id))
      .returning({ id: activations.id });
    return deleted.length > 0;
  }

  async listSchedules(): Promise<ScheduleRecord[]> {
    const rows = await this.db.select().from(schedules).orderBy(desc(schedules.createdAt));
    return rows.map((r) => this.mapSchedule(r));
  }

  async getSchedule(id: string): Promise<ScheduleRecord | null> {
    const [row] = await this.db.select().from(schedules).where(eq(schedules.id, id));
    return row ? this.mapSchedule(row) : null;
  }

  async createSchedule(input: CreateScheduleInput): Promise<ScheduleRecord> {
    const [row] = await this.db
      .insert(schedules)
      .values({
        name: input.name,
        cron: input.cron,
        targetActivationIds: input.targetActivationIds ?? [],
        targetTags: input.targetTags ?? [],
        lookbackSeconds: input.lookbackSeconds ?? 300,
        mode: input.mode ?? "anomaly_only",
        channelActivationIds: input.channelActivationIds ?? [],
        llmConnectionId: input.llmConnectionId ?? null,
        enabled: input.enabled ?? true,
      })
      .returning();
    return this.mapSchedule(row!);
  }

  async updateSchedule(
    id: string,
    input: Partial<CreateScheduleInput>,
  ): Promise<ScheduleRecord | null> {
    const [row] = await this.db
      .update(schedules)
      .set({ ...input, updatedAt: new Date() })
      .where(eq(schedules.id, id))
      .returning();
    return row ? this.mapSchedule(row) : null;
  }

  async markScheduleRun(id: string, runAt: Date): Promise<void> {
    await this.db
      .update(schedules)
      .set({ lastRunAt: runAt, updatedAt: new Date() })
      .where(eq(schedules.id, id));
  }

  async deleteSchedule(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(schedules)
      .where(eq(schedules.id, id))
      .returning({ id: schedules.id });
    return deleted.length > 0;
  }

  async createRun(input: {
    id?: string;
    mode: RunMode;
    triggerSource: string;
    scheduleId?: string | null;
    prompt?: string | null;
    window: TimeWindow;
    llmProvider?: string | null;
    llmModel?: string | null;
  }): Promise<RunRecord> {
    const [row] = await this.db
      .insert(runs)
      .values({
        ...(input.id ? { id: input.id } : {}),
        mode: input.mode,
        triggerSource: input.triggerSource,
        scheduleId: input.scheduleId ?? null,
        prompt: input.prompt ?? null,
        windowFrom: new Date(input.window.from),
        windowTo: new Date(input.window.to),
        status: "running",
        llmProvider: input.llmProvider ?? null,
        llmModel: input.llmModel ?? null,
      })
      .returning();
    return this.mapRun(row!);
  }

  async updateRun(
    id: string,
    patch: {
      status?: RunRecord["status"];
      overallSeverity?: Severity;
      durationMs?: number;
      tokenUsage?: TokenUsageRecord;
      error?: string | null;
      completedAt?: Date;
    },
  ): Promise<RunRecord | null> {
    const [row] = await this.db.update(runs).set(patch).where(eq(runs.id, id)).returning();
    return row ? this.mapRun(row) : null;
  }

  async listRuns(limit = 50): Promise<RunRecord[]> {
    const rows = await this.db.select().from(runs).orderBy(desc(runs.createdAt)).limit(limit);
    return rows.map((r) => this.mapRun(r));
  }

  async getRun(
    id: string,
  ): Promise<{ run: RunRecord; snapshots: ActivationSnapshot[]; incident: IncidentRecord | null } | null> {
    const [runRow] = await this.db.select().from(runs).where(eq(runs.id, id));
    if (!runRow) return null;

    const snapRows = await this.db.select().from(snapshots).where(eq(snapshots.runId, id));
    const actRows = await this.db.select().from(activations);
    const actById = new Map(actRows.map((a) => [a.id, a]));

    const mappedSnaps: ActivationSnapshot[] = snapRows.map((s) => {
      const act = actById.get(s.activationId);
      return {
        activationId: s.activationId,
        activationName: act?.name ?? s.activationId,
        pluginType: act?.pluginType ?? "unknown",
        tags: act?.tags ?? [],
        localOnlyLlm: act?.localOnlyLlm ?? false,
        source: s.error ? "error" : "live",
        window: {
          mode: runRow.mode,
          from: s.windowFrom.toISOString(),
          to: s.windowTo.toISOString(),
        },
        severity: s.severity,
        signals: s.signals,
        findings: s.findings,
        metadata: s.metadata ?? undefined,
        latencyMs: s.latencyMs,
        error: s.error ?? undefined,
      };
    });

    const [incRow] = await this.db.select().from(incidents).where(eq(incidents.runId, id));
    return {
      run: this.mapRun(runRow),
      snapshots: mappedSnaps,
      incident: incRow ? this.mapIncident(incRow) : null,
    };
  }

  async saveSnapshot(runId: string, snapshot: ActivationSnapshot): Promise<void> {
    await this.db.insert(snapshots).values({
      runId,
      activationId: snapshot.activationId,
      windowFrom: new Date(snapshot.window.from),
      windowTo: new Date(snapshot.window.to),
      severity: snapshot.severity,
      signals: snapshot.signals,
      findings: snapshot.findings,
      metadata: snapshot.metadata ?? null,
      latencyMs: snapshot.latencyMs,
      error: snapshot.error ?? null,
    });
  }

  async findByActivationAndWindow(
    activationId: string,
    window: TimeWindow,
  ): Promise<ArchivedSnapshotRow[]> {
    const rows = await this.db
      .select()
      .from(snapshots)
      .where(
        and(
          eq(snapshots.activationId, activationId),
          gte(snapshots.windowTo, new Date(window.from)),
          lte(snapshots.windowTo, new Date(window.to)),
        ),
      )
      .orderBy(snapshots.windowTo);

    return rows.map((r) => ({
      activationId: r.activationId,
      windowFrom: r.windowFrom,
      windowTo: r.windowTo,
      severity: r.severity,
      signals: r.signals,
      findings: r.findings,
      metadata: r.metadata,
      latencyMs: r.latencyMs,
      error: r.error,
    }));
  }

  async createIncident(input: {
    runId: string;
    fingerprint: string;
    report: IncidentReport;
  }): Promise<IncidentRecord> {
    const [row] = await this.db
      .insert(incidents)
      .values({
        runId: input.runId,
        fingerprint: input.fingerprint,
        severity: input.report.severity,
        title: input.report.title,
        summary: input.report.summary,
        rootCause: input.report.rootCause,
        confidence: input.report.confidence,
        affectedComponents: input.report.affectedComponents,
        timeline: input.report.timeline,
        evidence: input.report.evidence,
        recommendations: input.report.recommendations,
      })
      .returning();
    return this.mapIncident(row!);
  }

  async listIncidents(limit = 50): Promise<IncidentRecord[]> {
    const rows = await this.db
      .select()
      .from(incidents)
      .orderBy(desc(incidents.createdAt))
      .limit(limit);
    return rows.map((r) => this.mapIncident(r));
  }

  async getIncident(id: string): Promise<IncidentRecord | null> {
    const [row] = await this.db.select().from(incidents).where(eq(incidents.id, id));
    return row ? this.mapIncident(row) : null;
  }

  async updateIncidentStatus(
    id: string,
    status: "acknowledged" | "resolved",
    actor?: string,
  ): Promise<IncidentRecord | null> {
    const now = new Date();
    const [row] = await this.db
      .update(incidents)
      .set({
        status,
        updatedAt: now,
        ...(status === "acknowledged"
          ? { acknowledgedBy: actor ?? "operator", acknowledgedAt: now }
          : { resolvedAt: now }),
      })
      .where(eq(incidents.id, id))
      .returning();
    return row ? this.mapIncident(row) : null;
  }

  async findThread(
    channelActivationId: string,
    externalChatId: string,
    externalThreadId: string,
  ): Promise<ThreadContextRecord | null> {
    const [row] = await this.db
      .select()
      .from(channelThreads)
      .where(
        and(
          eq(channelThreads.channelActivationId, channelActivationId),
          eq(channelThreads.externalChatId, externalChatId),
          eq(channelThreads.externalThreadId, externalThreadId),
        ),
      );
    if (!row) return null;
    return { incidentId: row.incidentId, lastRunId: row.lastRunId };
  }

  async upsertThread(
    channelActivationId: string,
    externalChatId: string,
    externalThreadId: string,
    context: ThreadContextRecord,
  ): Promise<void> {
    await this.db
      .insert(channelThreads)
      .values({
        channelActivationId,
        externalChatId,
        externalThreadId,
        incidentId: context.incidentId,
        lastRunId: context.lastRunId,
      })
      .onConflictDoUpdate({
        target: [
          channelThreads.channelActivationId,
          channelThreads.externalChatId,
          channelThreads.externalThreadId,
        ],
        set: {
          incidentId: context.incidentId,
          lastRunId: context.lastRunId,
          updatedAt: new Date(),
        },
      });
  }

  async recordDelivery(input: {
    incidentId: string;
    channelActivationId: string;
    status: "pending" | "sent" | "failed" | "suppressed";
    externalMessageId?: string;
    externalThreadId?: string;
    error?: string;
    sentAt?: Date;
  }): Promise<DeliveryRecord> {
    const [row] = await this.db
      .insert(notificationDeliveries)
      .values({
        incidentId: input.incidentId,
        channelActivationId: input.channelActivationId,
        status: input.status,
        attempts: 1,
        externalMessageId: input.externalMessageId ?? null,
        externalThreadId: input.externalThreadId ?? null,
        error: input.error ?? null,
        sentAt: input.sentAt ?? null,
      })
      .returning();
    return {
      id: row!.id,
      incidentId: row!.incidentId,
      channelActivationId: row!.channelActivationId,
      status: row!.status,
      attempts: row!.attempts,
      externalMessageId: row!.externalMessageId,
      externalThreadId: row!.externalThreadId,
      error: row!.error,
      sentAt: row!.sentAt?.toISOString() ?? null,
      createdAt: row!.createdAt.toISOString(),
    };
  }

  async listDeliveriesForIncident(incidentId: string): Promise<DeliveryRecord[]> {
    const rows = await this.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.incidentId, incidentId))
      .orderBy(desc(notificationDeliveries.createdAt));
    return rows.map((row) => ({
      id: row.id,
      incidentId: row.incidentId,
      channelActivationId: row.channelActivationId,
      status: row.status,
      attempts: row.attempts,
      externalMessageId: row.externalMessageId,
      externalThreadId: row.externalThreadId,
      error: row.error,
      sentAt: row.sentAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    }));
  }
}
