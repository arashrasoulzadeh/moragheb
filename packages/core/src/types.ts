import type {
  AuthType,
  ConnectionCategory,
  Finding,
  IncidentReport,
  RunMode,
  Severity,
  Signal,
  TimeWindow,
} from "@moragheb/plugin-sdk";
import type { EncryptedPayload, RunStreamEvent, TokenUsageRecord } from "@moragheb/db";

export interface StoredConnection {
  id: string;
  pluginType: string;
  category: ConnectionCategory;
  name: string;
  authType: AuthType;
  config: Record<string, unknown>;
  secret: EncryptedPayload | null;
}

export interface StoredActivation {
  id: string;
  pluginType: string;
  category: "source" | "channel";
  connectionId: string | null;
  name: string;
  enabled: boolean;
  tags: string[];
  localOnlyLlm: boolean;
  scopeConfig: Record<string, unknown>;
  timeoutMs: number;
}

export interface ActivationSnapshot {
  activationId: string;
  activationName: string;
  pluginType: string;
  tags: string[];
  localOnlyLlm: boolean;
  source: "live" | "historical_query" | "archived_snapshot" | "circuit_open" | "error";
  window: TimeWindow;
  severity: Severity;
  signals: Signal[];
  findings: Finding[];
  metadata?: Record<string, unknown>;
  latencyMs: number;
  error?: string;
}

export interface ArchivedSnapshotRow {
  activationId: string;
  windowFrom: Date;
  windowTo: Date;
  severity: Severity;
  signals: Signal[];
  findings: Finding[];
  metadata?: Record<string, unknown> | null;
  latencyMs: number;
  error?: string | null;
}

export interface SnapshotStore {
  saveSnapshot(runId: string, snapshot: ActivationSnapshot): Promise<void>;
  findByActivationAndWindow(
    activationId: string,
    window: TimeWindow,
  ): Promise<ArchivedSnapshotRow[]>;
}

export type ScheduleExecutionMode = "anomaly_only" | "always_llm" | "digest";

export type LlmProviderName = "google" | "openai" | "anthropic" | "ollama" | "openai-compatible";

export interface LlmConfig {
  provider: LlmProviderName;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  /** Marks a custom openai-compatible endpoint (e.g. local vLLM) as private/local. */
  isLocal?: boolean;
  maxSteps?: number;
  maxToolOutputChars?: number;
  maxTokens?: number;
}

export interface RunRequest {
  runId: string;
  mode: RunMode;
  scheduleMode?: ScheduleExecutionMode;
  triggerSource: string;
  window: TimeWindow;
  prompt?: string;
  activations: StoredActivation[];
  connectionsById: ReadonlyMap<string, StoredConnection>;
  llmConfig?: LlmConfig;
  channelActivations?: StoredActivation[];
  cooldownMs?: number;
  preWindowMarginMs?: number;
  onEvent?: (event: RunStreamEvent) => Promise<void> | void;
}

export interface NotificationDeliveryOutcome {
  channelActivationId: string;
  channelActivationName: string;
  pluginType: string;
  status: "sent" | "failed";
  externalMessageId?: string;
  externalThreadId?: string;
  error?: string;
  sentAt: string;
}

export interface RunResult {
  runId: string;
  mode: RunMode;
  window: TimeWindow;
  overallSeverity: Severity;
  snapshots: ActivationSnapshot[];
  stage2Executed: boolean;
  incidentReport?: IncidentReport;
  fingerprint?: string;
  notificationDecision?: "new" | "escalated" | "suppressed" | "none";
  deliveries?: NotificationDeliveryOutcome[];
  tokenUsage?: TokenUsageRecord;
  durationMs: number;
}
