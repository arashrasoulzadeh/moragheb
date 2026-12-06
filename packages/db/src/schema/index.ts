import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  EvidenceItem,
  Finding,
  Signal,
  TimelineEntry,
} from "@moragheb/plugin-sdk";

export const connectionCategoryEnum = pgEnum("connection_category", ["source", "channel", "llm"]);
export const activationCategoryEnum = pgEnum("activation_category", ["source", "channel"]);
export const authTypeEnum = pgEnum("auth_type", [
  "none",
  "bearer",
  "api_key",
  "basic",
  "oauth2",
  "custom_headers",
  "mtls",
]);
export const healthStatusEnum = pgEnum("health_status", [
  "unknown",
  "healthy",
  "degraded",
  "unhealthy",
]);
export const scheduleModeEnum = pgEnum("schedule_mode", [
  "anomaly_only",
  "always_llm",
  "digest",
]);
export const runModeEnum = pgEnum("run_mode", ["live", "scheduled", "historical"]);
export const runStatusEnum = pgEnum("run_status", [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export const severityEnum = pgEnum("severity", ["ok", "info", "warning", "critical"]);
export const incidentStatusEnum = pgEnum("incident_status", [
  "open",
  "acknowledged",
  "resolved",
]);
export const deliveryStatusEnum = pgEnum("delivery_status", [
  "pending",
  "sent",
  "failed",
  "suppressed",
]);

export interface TokenUsageRecord {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/**
 * Layer 2: Reusable encrypted Auth Profiles / Connections shared across Activations.
 */
export const connections = pgTable(
  "connections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pluginType: text("plugin_type").notNull(),
    category: connectionCategoryEnum("category").notNull(),
    name: text("name").notNull(),
    authType: authTypeEnum("auth_type").notNull().default("none"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    secretCiphertext: text("secret_ciphertext"),
    secretIv: text("secret_iv"),
    secretTag: text("secret_tag"),
    healthStatus: healthStatusEnum("health_status").notNull().default("unknown"),
    healthMessage: text("health_message"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("connections_name_idx").on(table.name),
    index("connections_category_type_idx").on(table.category, table.pluginType),
  ],
);

/**
 * Layer 3: Scoped Plugin Activations referencing an optional shared Connection.
 */
export const activations = pgTable(
  "activations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pluginType: text("plugin_type").notNull(),
    category: activationCategoryEnum("category").notNull(),
    connectionId: uuid("connection_id").references(() => connections.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    tags: text("tags").array().notNull().default([]),
    localOnlyLlm: boolean("local_only_llm").notNull().default(false),
    scopeConfig: jsonb("scope_config").$type<Record<string, unknown>>().notNull().default({}),
    timeoutMs: integer("timeout_ms").notNull().default(5000),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("activations_name_idx").on(table.name),
    index("activations_category_enabled_idx").on(table.category, table.enabled),
    index("activations_connection_idx").on(table.connectionId),
  ],
);

/**
 * Recurring watch schedules executed via BullMQ.
 */
export const schedules = pgTable(
  "schedules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    cron: text("cron").notNull(),
    targetActivationIds: text("target_activation_ids").array().notNull().default([]),
    targetTags: text("target_tags").array().notNull().default([]),
    lookbackSeconds: integer("lookback_seconds").notNull().default(300),
    mode: scheduleModeEnum("mode").notNull().default("anomaly_only"),
    channelActivationIds: text("channel_activation_ids").array().notNull().default([]),
    llmConnectionId: uuid("llm_connection_id").references(() => connections.id, {
      onDelete: "set null",
    }),
    enabled: boolean("enabled").notNull().default(true),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("schedules_name_idx").on(table.name)],
);

/**
 * Execution runs across live, scheduled, and historical forensic modes.
 */
export const runs = pgTable(
  "runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    mode: runModeEnum("mode").notNull(),
    triggerSource: text("trigger_source").notNull(),
    scheduleId: uuid("schedule_id").references(() => schedules.id, {
      onDelete: "set null",
    }),
    prompt: text("prompt"),
    windowFrom: timestamp("window_from", { withTimezone: true }).notNull(),
    windowTo: timestamp("window_to", { withTimezone: true }).notNull(),
    status: runStatusEnum("status").notNull().default("queued"),
    overallSeverity: severityEnum("overall_severity").notNull().default("ok"),
    durationMs: integer("duration_ms"),
    llmProvider: text("llm_provider"),
    llmModel: text("llm_model"),
    tokenUsage: jsonb("token_usage").$type<TokenUsageRecord>(),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("runs_created_at_idx").on(table.createdAt),
    index("runs_mode_created_at_idx").on(table.mode, table.createdAt),
  ],
);

/**
 * Stage 1 per-activation snapshots. Indexed on (activation_id, window_to) for fast
 * historical fusion of live-only plugins (e.g., HTTP monitors).
 */
export const snapshots = pgTable(
  "snapshots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    activationId: uuid("activation_id")
      .notNull()
      .references(() => activations.id, { onDelete: "cascade" }),
    windowFrom: timestamp("window_from", { withTimezone: true }).notNull(),
    windowTo: timestamp("window_to", { withTimezone: true }).notNull(),
    severity: severityEnum("severity").notNull().default("ok"),
    signals: jsonb("signals").$type<Signal[]>().notNull().default([]),
    findings: jsonb("findings").$type<Finding[]>().notNull().default([]),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    latencyMs: integer("latency_ms").notNull().default(0),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("snapshots_activation_window_idx").on(table.activationId, table.windowTo),
    index("snapshots_run_idx").on(table.runId),
  ],
);

/**
 * Stage 2 correlated root-cause incident reports.
 */
export const incidents = pgTable(
  "incidents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    severity: severityEnum("severity").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    rootCause: text("root_cause").notNull(),
    confidence: text("confidence").notNull().default("medium"),
    affectedComponents: text("affected_components").array().notNull().default([]),
    timeline: jsonb("timeline").$type<TimelineEntry[]>().notNull().default([]),
    evidence: jsonb("evidence").$type<EvidenceItem[]>().notNull().default([]),
    recommendations: text("recommendations").array().notNull().default([]),
    status: incidentStatusEnum("status").notNull().default("open"),
    acknowledgedBy: text("acknowledged_by"),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("incidents_fingerprint_status_idx").on(table.fingerprint, table.status),
    index("incidents_created_at_idx").on(table.createdAt),
  ],
);

/**
 * Bidirectional chat thread mapping to resume incident investigations in chat.
 */
export const channelThreads = pgTable(
  "channel_threads",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    channelActivationId: uuid("channel_activation_id")
      .notNull()
      .references(() => activations.id, { onDelete: "cascade" }),
    externalChatId: text("external_chat_id").notNull(),
    externalThreadId: text("external_thread_id").notNull(),
    incidentId: uuid("incident_id").references(() => incidents.id, {
      onDelete: "set null",
    }),
    lastRunId: uuid("last_run_id").references(() => runs.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("channel_threads_lookup_idx").on(
      table.channelActivationId,
      table.externalChatId,
      table.externalThreadId,
    ),
  ],
);

/**
 * Audit & retry log for outbound notifications across Channel Plugins.
 */
export const notificationDeliveries = pgTable(
  "notification_deliveries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    incidentId: uuid("incident_id")
      .notNull()
      .references(() => incidents.id, { onDelete: "cascade" }),
    channelActivationId: uuid("channel_activation_id")
      .notNull()
      .references(() => activations.id, { onDelete: "cascade" }),
    status: deliveryStatusEnum("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    externalMessageId: text("external_message_id"),
    externalThreadId: text("external_thread_id"),
    error: text("error"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("notification_deliveries_incident_idx").on(table.incidentId)],
);
