import type { Finding, IncidentReport, Severity, Signal } from "@moragheb/plugin-sdk";

export interface CliClientOptions {
  baseUrl: string;
  apiKey?: string;
}

export interface RunResponse {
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
    signals: Signal[];
    findings: Finding[];
    error?: string;
  }>;
  incidentReport?: IncidentReport;
  incident?: { id: string; status: string } | null;
}

export class MoraghebApiClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;

  constructor(options: CliClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const text = await res.text();
    const json: unknown = text ? JSON.parse(text) : {};

    if (!res.ok) {
      const msg =
        typeof json === "object" && json !== null && "message" in json
          ? String((json as { message: unknown }).message)
          : `HTTP ${res.status}`;
      throw new Error(`Daemon API ${method} ${path} failed (${res.status}): ${msg}`);
    }

    return json as T;
  }

  check(params: {
    tags?: string[];
    activationIds?: string[];
    lookbackSeconds?: number;
  }): Promise<RunResponse> {
    return this.request<RunResponse>("POST", "/api/runs/check", params);
  }

  ask(params: {
    prompt: string;
    tags?: string[];
    activationIds?: string[];
    lookbackSeconds?: number;
    llmConnectionId?: string;
  }): Promise<RunResponse> {
    return this.request<RunResponse>("POST", "/api/runs/ask", params);
  }

  analyze(params: {
    from: string;
    to: string;
    prompt?: string;
    tags?: string[];
    activationIds?: string[];
    llmConnectionId?: string;
  }): Promise<RunResponse> {
    return this.request<RunResponse>("POST", "/api/runs/analyze", params);
  }
}
