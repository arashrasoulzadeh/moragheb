import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { z } from "zod";
import { AuthTypeSchema, ConnectionCategorySchema } from "@moragheb/plugin-sdk";
import type { DaemonRepository } from "./repository.js";

const YamlConnectionSchema = z.object({
  name: z.string().min(1),
  pluginType: z.string().min(1),
  category: ConnectionCategorySchema,
  authType: AuthTypeSchema.default("none"),
  config: z.record(z.string(), z.unknown()).default({}),
  secret: z.record(z.string(), z.unknown()).optional(),
});

const YamlActivationSchema = z.object({
  name: z.string().min(1),
  pluginType: z.string().min(1),
  category: z.enum(["source", "channel"]),
  connectionName: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  tags: z.array(z.string()).default([]),
  localOnlyLlm: z.boolean().default(false),
  timeoutMs: z.number().int().positive().max(60_000).default(5000),
  scope: z.record(z.string(), z.unknown()).default({}),
});

const YamlScheduleSchema = z.object({
  name: z.string().min(1),
  cron: z.string().min(1),
  targetActivations: z.array(z.string()).default([]),
  targetTags: z.array(z.string()).default([]),
  lookbackSeconds: z.number().int().positive().default(300),
  mode: z.enum(["anomaly_only", "always_llm", "digest"]).default("anomaly_only"),
  channels: z.array(z.string()).default([]),
  llmConnection: z.string().optional(),
  enabled: z.boolean().default(true),
});

export const MoraghebYamlConfigSchema = z.object({
  version: z.literal(1).default(1),
  connections: z.array(YamlConnectionSchema).default([]),
  activations: z.array(YamlActivationSchema).default([]),
  schedules: z.array(YamlScheduleSchema).default([]),
});
export type MoraghebYamlConfig = z.infer<typeof MoraghebYamlConfigSchema>;

export interface BootstrapSummary {
  connectionsCreated: number;
  connectionsUpdated: number;
  activationsCreated: number;
  activationsUpdated: number;
  schedulesCreated: number;
  schedulesUpdated: number;
}

const ENV_INTERPOLATION_RE = /\$\{([A-Z0-9_]+)(?::-(.*?))?\}/g;

export function interpolateEnvDeep<T>(
  value: T,
  env: Record<string, string | undefined>,
): T {
  if (typeof value === "string") {
    return value.replace(
      ENV_INTERPOLATION_RE,
      (_match, varName: string, fallback: string | undefined) => {
        const resolved = env[varName];
        if (resolved !== undefined && resolved.length > 0) return resolved;
        return fallback ?? "";
      },
    ) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateEnvDeep(item, env)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateEnvDeep(v, env);
    }
    return out as T;
  }
  return value;
}

export function parseMoraghebYaml(
  yamlText: string,
  env: Record<string, string | undefined> = process.env,
): MoraghebYamlConfig {
  const raw: unknown = YAML.parse(yamlText) ?? {};
  const interpolated = interpolateEnvDeep(raw, env);
  return MoraghebYamlConfigSchema.parse(interpolated);
}

/**
 * Idempotently syncs a parsed `moragheb.yaml` configuration into PostgreSQL / DaemonRepository.
 * Existing connections, activations, and schedules are matched by unique `name` and updated in place.
 */
export async function applyBootstrapConfig(
  repo: DaemonRepository,
  config: MoraghebYamlConfig,
): Promise<BootstrapSummary> {
  const summary: BootstrapSummary = {
    connectionsCreated: 0,
    connectionsUpdated: 0,
    activationsCreated: 0,
    activationsUpdated: 0,
    schedulesCreated: 0,
    schedulesUpdated: 0,
  };

  // 1. Sync Connections (Layer 2 Auth Vault)
  const existingConns = await repo.listConnections();
  const connIdByName = new Map(existingConns.map((c) => [c.name, c.id]));

  for (const conn of config.connections) {
    const existingId = connIdByName.get(conn.name);
    if (existingId) {
      await repo.updateConnection(existingId, {
        authType: conn.authType,
        config: conn.config,
        ...(conn.secret !== undefined ? { secret: conn.secret } : {}),
      });
      summary.connectionsUpdated += 1;
    } else {
      const created = await repo.createConnection({
        name: conn.name,
        pluginType: conn.pluginType,
        category: conn.category,
        authType: conn.authType,
        config: conn.config,
        secret: conn.secret,
      });
      connIdByName.set(created.name, created.id);
      summary.connectionsCreated += 1;
    }
  }

  // 2. Sync Activations (Layer 3 Scoped Instances)
  const existingActs = await repo.listActivations();
  const actIdByName = new Map(existingActs.map((a) => [a.name, a.id]));

  for (const act of config.activations) {
    const connectionId = act.connectionName
      ? (connIdByName.get(act.connectionName) ?? null)
      : null;

    if (act.connectionName && !connectionId) {
      throw new Error(
        `Activation '${act.name}' references unknown connectionName '${act.connectionName}'`,
      );
    }

    const existingId = actIdByName.get(act.name);
    if (existingId) {
      await repo.updateActivation(existingId, {
        connectionId,
        enabled: act.enabled,
        tags: act.tags,
        localOnlyLlm: act.localOnlyLlm,
        timeoutMs: act.timeoutMs,
        scopeConfig: act.scope,
      });
      summary.activationsUpdated += 1;
    } else {
      const created = await repo.createActivation({
        name: act.name,
        pluginType: act.pluginType,
        category: act.category,
        connectionId,
        enabled: act.enabled,
        tags: act.tags,
        localOnlyLlm: act.localOnlyLlm,
        timeoutMs: act.timeoutMs,
        scopeConfig: act.scope,
      });
      actIdByName.set(created.name, created.id);
      summary.activationsCreated += 1;
    }
  }

  // 3. Sync Schedules
  const existingScheds = await repo.listSchedules();
  const schedIdByName = new Map(existingScheds.map((s) => [s.name, s.id]));

  for (const sched of config.schedules) {
    const targetActivationIds = sched.targetActivations.map((nameOrId) => {
      return actIdByName.get(nameOrId) ?? nameOrId;
    });
    const channelActivationIds = sched.channels.map((nameOrId) => {
      return actIdByName.get(nameOrId) ?? nameOrId;
    });
    const llmConnectionId = sched.llmConnection
      ? (connIdByName.get(sched.llmConnection) ?? null)
      : null;

    const existingId = schedIdByName.get(sched.name);
    if (existingId) {
      await repo.updateSchedule(existingId, {
        cron: sched.cron,
        targetActivationIds,
        targetTags: sched.targetTags,
        lookbackSeconds: sched.lookbackSeconds,
        mode: sched.mode,
        channelActivationIds,
        llmConnectionId,
        enabled: sched.enabled,
      });
      summary.schedulesUpdated += 1;
    } else {
      const created = await repo.createSchedule({
        name: sched.name,
        cron: sched.cron,
        targetActivationIds,
        targetTags: sched.targetTags,
        lookbackSeconds: sched.lookbackSeconds,
        mode: sched.mode,
        channelActivationIds,
        llmConnectionId,
        enabled: sched.enabled,
      });
      schedIdByName.set(created.name, created.id);
      summary.schedulesCreated += 1;
    }
  }

  return summary;
}

export async function loadAndApplyBootstrapFile(
  filePath: string,
  repo: DaemonRepository,
  env: Record<string, string | undefined> = process.env,
): Promise<BootstrapSummary> {
  const yamlText = await readFile(filePath, "utf8");
  const parsed = parseMoraghebYaml(yamlText, env);
  return applyBootstrapConfig(repo, parsed);
}

function toEnvSlug(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
}

/**
 * Exports all Connections, Activations, and Schedules to clean GitOps YAML.
 * Secret payloads are NEVER exported; connections with stored secrets emit a safe
 * `${MORAGHEB_SECRET_<NAME>}` placeholder comment/field instead.
 */
export async function exportConfigToYaml(repo: DaemonRepository): Promise<string> {
  const [conns, acts, scheds] = await Promise.all([
    repo.listConnections(),
    repo.listActivations(),
    repo.listSchedules(),
  ]);

  const connNameById = new Map(conns.map((c) => [c.id, c.name]));
  const actNameById = new Map(acts.map((a) => [a.id, a.name]));

  const doc = {
    version: 1,
    connections: conns.map((c) => ({
      name: c.name,
      pluginType: c.pluginType,
      category: c.category,
      authType: c.authType,
      config: c.config,
      ...(c.hasSecret
        ? { secret: { token: `\${MORAGHEB_SECRET_${toEnvSlug(c.name)}}` } }
        : {}),
    })),
    activations: acts.map((a) => ({
      name: a.name,
      pluginType: a.pluginType,
      category: a.category,
      ...(a.connectionId && connNameById.has(a.connectionId)
        ? { connectionName: connNameById.get(a.connectionId) }
        : {}),
      enabled: a.enabled,
      tags: a.tags,
      localOnlyLlm: a.localOnlyLlm,
      timeoutMs: a.timeoutMs,
      scope: a.scopeConfig,
    })),
    schedules: scheds.map((s) => ({
      name: s.name,
      cron: s.cron,
      targetActivations: s.targetActivationIds.map((id) => actNameById.get(id) ?? id),
      targetTags: s.targetTags,
      lookbackSeconds: s.lookbackSeconds,
      mode: s.mode,
      channels: s.channelActivationIds.map((id) => actNameById.get(id) ?? id),
      ...(s.llmConnectionId && connNameById.has(s.llmConnectionId)
        ? { llmConnection: connNameById.get(s.llmConnectionId) }
        : {}),
      enabled: s.enabled,
    })),
  };

  return YAML.stringify(doc);
}
