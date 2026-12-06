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

export interface CliStreamEvent {
  runId: string;
  type: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

export class MoraghebApiClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;

  constructor(options: CliClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
  }

  async streamRun(
    path: string,
    body: Record<string, unknown>,
    onEvent: (event: CliStreamEvent) => void,
  ): Promise<RunResponse> {
    const started = await this.request<{ runId: string; streamUrl: string }>("POST", path, {
      ...body,
      async: true,
    });

    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
    }

    const res = await fetch(`${this.baseUrl}${started.streamUrl}`, {
      method: "GET",
      headers,
    });

    if (!res.ok || !res.body) {
      throw new Error(`SSE stream ${started.streamUrl} failed with HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalResult: RunResponse | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";

      for (const frame of frames) {
        const dataLines = frame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim());
        if (dataLines.length === 0) continue;

        const event = JSON.parse(dataLines.join("\n")) as CliStreamEvent;
        onEvent(event);

        if (event.type === "run.failed") {
          throw new Error(String(event.payload.error ?? "Watchdog run failed"));
        }
        if (event.type === "run.completed" && event.payload.result) {
          finalResult = event.payload.result as RunResponse;
        }
      }
    }

    if (finalResult) {
      return finalResult;
    }

    // Fallback to fetching completed run record if result wasn't embedded
    const detail = await this.request<{
      run: { id: string; mode: string; overallSeverity: Severity; durationMs: number | null };
      snapshots: RunResponse["snapshots"];
      incident: RunResponse["incident"];
    }>("GET", `/api/runs/${encodeURIComponent(started.runId)}`);
    return {
      runId: detail.run.id,
      mode: detail.run.mode,
      overallSeverity: detail.run.overallSeverity,
      stage2Executed: Boolean(detail.incident),
      durationMs: detail.run.durationMs ?? 0,
      snapshots: detail.snapshots,
      incident: detail.incident,
    };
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
