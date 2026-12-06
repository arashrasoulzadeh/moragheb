import type { ConnectionContext, TimeWindow } from "@moragheb/plugin-sdk";
import type { GrafanaConnectionConfig, GrafanaSecret } from "./schemas.js";

export interface GrafanaAlertInstance {
  labels: Record<string, string>;
  annotations?: Record<string, string>;
  startsAt?: string;
  endsAt?: string;
  status?: { state?: string };
  generatorURL?: string;
}

export interface GrafanaAnnotation {
  id: number;
  time: number;
  timeEnd?: number;
  text: string;
  tags?: string[];
  dashboardUID?: string;
}

export interface GrafanaDashboardHit {
  uid: string;
  title: string;
  url?: string;
  folderUid?: string;
  folderTitle?: string;
  tags?: string[];
}

export interface PrometheusSeriesSummary {
  metric: Record<string, string>;
  latestValue: number | null;
  minValue: number | null;
  maxValue: number | null;
  pointCount: number;
  samples: Array<{ timestamp: string; value: number }>;
}

export interface LokiLogEntry {
  timestamp: string;
  line: string;
  labels: Record<string, string>;
}

export function buildGrafanaExploreLink(
  baseUrl: string,
  datasourceUid: string,
  expr: string,
  window: Pick<TimeWindow, "from" | "to">,
): string {
  const cleanBase = baseUrl.replace(/\/$/, "");
  const left = JSON.stringify({
    datasource: datasourceUid,
    queries: [{ refId: "A", expr }],
    range: {
      from: String(Date.parse(window.from)),
      to: String(Date.parse(window.to)),
    },
  });
  return `${cleanBase}/explore?schemaVersion=1&panes=${encodeURIComponent(
    JSON.stringify({
      a: {
        datasource: datasourceUid,
        queries: [{ refId: "A", expr }],
        range: { from: window.from, to: window.to },
      },
    }),
  )}&left=${encodeURIComponent(left)}`;
}

export class GrafanaHttpClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;

  constructor(
    private readonly conn: ConnectionContext<GrafanaConnectionConfig, GrafanaSecret>,
  ) {
    this.baseUrl = conn.config.baseUrl.replace(/\/$/, "");
    this.headers = {
      accept: "application/json",
      ...conn.authHeaders,
    };
    if (conn.config.orgId !== undefined) {
      this.headers["x-grafana-org-id"] = String(conn.config.orgId);
    }
  }

  private async requestJson<T>(path: string, signal: AbortSignal): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const response = await fetch(url, {
      method: "GET",
      headers: this.headers,
      signal,
    });

    if (!response.ok) {
      const bodyPreview = (await response.text().catch(() => "")).slice(0, 200);
      throw new Error(`Grafana API GET ${path} failed (${response.status}): ${bodyPreview}`);
    }

    return (await response.json()) as T;
  }

  async checkHealth(signal: AbortSignal): Promise<{ database?: string; version?: string }> {
    return this.requestJson("/api/health", signal);
  }

  async listAlerts(signal: AbortSignal): Promise<GrafanaAlertInstance[]> {
    const data = await this.requestJson<unknown>(
      "/api/alertmanager/grafana/api/v2/alerts?active=true&silenced=false&inhibited=false",
      signal,
    );
    return Array.isArray(data) ? (data as GrafanaAlertInstance[]) : [];
  }

  async listAnnotations(
    window: Pick<TimeWindow, "from" | "to">,
    tags: readonly string[],
    signal: AbortSignal,
  ): Promise<GrafanaAnnotation[]> {
    const params = new URLSearchParams({
      from: String(Date.parse(window.from)),
      to: String(Date.parse(window.to)),
      limit: "50",
    });
    for (const tag of tags) {
      params.append("tags", tag);
    }
    const data = await this.requestJson<unknown>(`/api/annotations?${params.toString()}`, signal);
    return Array.isArray(data) ? (data as GrafanaAnnotation[]) : [];
  }

  async searchDashboards(
    options: { query?: string; folderUids?: readonly string[]; limit?: number },
    signal: AbortSignal,
  ): Promise<GrafanaDashboardHit[]> {
    const params = new URLSearchParams({
      type: "dash-db",
      limit: String(Math.min(options.limit ?? 25, 100)),
    });
    if (options.query) {
      params.set("query", options.query);
    }
    for (const uid of options.folderUids ?? []) {
      params.append("folderUIDs", uid);
    }
    const data = await this.requestJson<unknown>(`/api/search?${params.toString()}`, signal);
    return Array.isArray(data) ? (data as GrafanaDashboardHit[]) : [];
  }

  async queryPrometheusRange(
    datasourceUid: string,
    expr: string,
    window: Pick<TimeWindow, "from" | "to">,
    maxPoints: number,
    signal: AbortSignal,
  ): Promise<PrometheusSeriesSummary[]> {
    const startSec = Math.floor(Date.parse(window.from) / 1000);
    const endSec = Math.max(startSec + 1, Math.ceil(Date.parse(window.to) / 1000));
    const stepSec = Math.max(15, Math.ceil((endSec - startSec) / Math.max(1, maxPoints)));

    const params = new URLSearchParams({
      query: expr,
      start: String(startSec),
      end: String(endSec),
      step: String(stepSec),
    });

    const raw = await this.requestJson<{
      status?: string;
      data?: {
        result?: Array<{
          metric?: Record<string, string>;
          values?: Array<[number, string]>;
        }>;
      };
    }>(
      `/api/datasources/proxy/uid/${encodeURIComponent(datasourceUid)}/api/v1/query_range?${params.toString()}`,
      signal,
    );

    const seriesList = raw.data?.result ?? [];
    return seriesList.slice(0, 20).map((series) => {
      const samples: Array<{ timestamp: string; value: number }> = [];
      for (const [tsSec, valStr] of series.values ?? []) {
        const num = Number(valStr);
        if (Number.isFinite(num)) {
          samples.push({
            timestamp: new Date(tsSec * 1000).toISOString(),
            value: num,
          });
        }
      }

      const values = samples.map((s) => s.value);
      return {
        metric: series.metric ?? {},
        latestValue: values.length > 0 ? values[values.length - 1]! : null,
        minValue: values.length > 0 ? Math.min(...values) : null,
        maxValue: values.length > 0 ? Math.max(...values) : null,
        pointCount: samples.length,
        samples: samples.slice(-maxPoints),
      };
    });
  }

  async queryLokiRange(
    datasourceUid: string,
    expr: string,
    window: Pick<TimeWindow, "from" | "to">,
    limit: number,
    signal: AbortSignal,
  ): Promise<LokiLogEntry[]> {
    const startNs = `${Date.parse(window.from)}000000`;
    const endNs = `${Date.parse(window.to)}000000`;
    const boundedLimit = Math.max(1, Math.min(limit, 200));

    const params = new URLSearchParams({
      query: expr,
      start: startNs,
      end: endNs,
      limit: String(boundedLimit),
      direction: "backward",
    });

    const raw = await this.requestJson<{
      status?: string;
      data?: {
        result?: Array<{
          stream?: Record<string, string>;
          values?: Array<[string, string]>;
        }>;
      };
    }>(
      `/api/datasources/proxy/uid/${encodeURIComponent(datasourceUid)}/loki/api/v1/query_range?${params.toString()}`,
      signal,
    );

    const entries: LokiLogEntry[] = [];
    for (const stream of raw.data?.result ?? []) {
      const labels = stream.stream ?? {};
      for (const [tsNs, line] of stream.values ?? []) {
        const tsMs = Number(BigInt(tsNs) / 1_000_000n);
        entries.push({
          timestamp: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : window.to,
          line: line.slice(0, 1000),
          labels,
        });
        if (entries.length >= boundedLimit) {
          return entries;
        }
      }
    }
    return entries;
  }
}
