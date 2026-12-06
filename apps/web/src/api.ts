export type Severity = "ok" | "info" | "warning" | "critical";

export interface PublicConnection {
  id: string;
  pluginType: string;
  category: "source" | "channel" | "llm";
  name: string;
  authType: string;
  config: Record<string, unknown>;
  hasSecret: boolean;
  healthStatus: string;
  healthMessage: string | null;
  lastCheckedAt: string | null;
}

export interface Activation {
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

export interface Schedule {
  id: string;
  name: string;
  cron: string;
  targetActivationIds: string[];
  targetTags: string[];
  lookbackSeconds: number;
  mode: "anomaly_only" | "always_llm" | "digest";
  channelActivationIds: string[];
  enabled: boolean;
  lastRunAt: string | null;
}

export interface IncidentReport {
  severity: Severity;
  title: string;
  summary: string;
  rootCause: string;
  confidence: "low" | "medium" | "high";
  affectedComponents: string[];
  timeline: Array<{ timestamp: string; source: string; event: string; severity?: Severity }>;
  evidence: Array<{ source: string; timestamp?: string; summary: string; deepLink?: string }>;
  recommendations: string[];
}

export interface IncidentRecord {
  id: string;
  runId: string;
  severity: Severity;
  title: string;
  summary: string;
  rootCause: string;
  confidence: string;
  affectedComponents: string[];
  evidence: IncidentReport["evidence"];
  recommendations: string[];
  status: "open" | "acknowledged" | "resolved";
  createdAt: string;
}

export interface RunResult {
  runId: string;
  mode: string;
  overallSeverity: Severity;
  stage2Executed: boolean;
  durationMs: number;
  snapshots: Array<{
    activationId: string;
    activationName: string;
    pluginType: string;
    source: string;
    severity: Severity;
    latencyMs: number;
    signals: Array<{ id: string; name: string; value?: unknown; summary?: string }>;
    findings: Array<{
      ruleId: string;
      severity: Severity;
      title: string;
      message: string;
      deepLink?: string;
    }>;
    error?: string;
  }>;
  incidentReport?: IncidentReport;
  incident?: IncidentRecord | null;
}

const DEFAULT_BASE = import.meta.env.VITE_API_URL ?? "";

export function getStoredApiKey(): string {
  return localStorage.getItem("moragheb_api_key") ?? "";
}

export function setStoredApiKey(key: string): void {
  localStorage.setItem("moragheb_api_key", key);
}

export async function apiRequest<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  const apiKey = getStoredApiKey();
  if (apiKey) {
    headers["x-api-key"] = apiKey;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }

  const res = await fetch(`${DEFAULT_BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    throw new Error(String(data.message ?? `Request failed with HTTP ${res.status}`));
  }
  return data as T;
}
