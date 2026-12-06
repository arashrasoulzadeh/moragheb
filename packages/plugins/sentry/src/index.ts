import { z } from "zod";
import {
  PluginConfigError,
  definePluginTool,
  defineSourcePlugin,
  type ConnectionContext,
  type Finding,
  type Signal,
  type TimeWindow,
} from "@moragheb/plugin-sdk";

export const SentryConnectionSchema = z.object({
  baseUrl: z.string().url().default("https://sentry.io"),
  organizationSlug: z.string().min(1),
});
export type SentryConnectionConfig = z.infer<typeof SentryConnectionSchema>;

export const SentrySecretSchema = z.object({
  token: z.string().min(1),
});
export type SentrySecret = z.infer<typeof SentrySecretSchema>;

export const SentryActivationScopeSchema = z.object({
  projectSlug: z.string().min(1),
  environment: z.string().optional(),
  query: z.string().default("is:unresolved"),
  maxIssues: z.number().int().positive().max(50).default(15),
  eventsWarningThreshold: z.number().int().positive().default(10),
  eventsCriticalThreshold: z.number().int().positive().default(100),
  usersCriticalThreshold: z.number().int().positive().default(25),
});
export type SentryActivationScope = z.infer<typeof SentryActivationScopeSchema>;

interface SentryIssue {
  id: string;
  shortId?: string;
  title: string;
  culprit?: string;
  level?: string;
  count?: string | number;
  userCount?: number;
  lastSeen?: string;
  firstSeen?: string;
  permalink?: string;
  status?: string;
}

interface SentryLatestEvent {
  eventID?: string;
  dateCreated?: string;
  message?: string;
  release?: { version?: string } | string;
  tags?: Array<{ key: string; value: string }>;
  entries?: Array<{
    type?: string;
    data?: {
      values?: Array<{
        type?: string;
        value?: string;
        stacktrace?: {
          frames?: Array<{
            filename?: string;
            function?: string;
            lineNo?: number;
            inApp?: boolean;
          }>;
        };
      }>;
    };
  }>;
}

class SentryHttpClient {
  private readonly baseUrl: string;
  private readonly org: string;
  private readonly headers: Record<string, string>;

  constructor(conn: ConnectionContext<SentryConnectionConfig, SentrySecret>) {
    this.baseUrl = conn.config.baseUrl.replace(/\/$/, "");
    this.org = conn.config.organizationSlug;
    this.headers = {
      accept: "application/json",
      ...conn.authHeaders,
    };
  }

  private async getJson<T>(path: string, signal: AbortSignal): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "GET",
      headers: this.headers,
      signal,
    });
    if (!res.ok) {
      const preview = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`Sentry API GET ${path} failed (${res.status}): ${preview}`);
    }
    return (await res.json()) as T;
  }

  async checkOrg(signal: AbortSignal): Promise<{ slug?: string; name?: string }> {
    return this.getJson(`/api/0/organizations/${encodeURIComponent(this.org)}/`, signal);
  }

  async listProjectIssues(
    projectSlug: string,
    window: TimeWindow,
    options: { query: string; environment?: string; limit: number },
    signal: AbortSignal,
  ): Promise<SentryIssue[]> {
    const params = new URLSearchParams({
      query: options.query,
      start: window.from,
      end: window.to,
      sort: "freq",
      limit: String(options.limit),
    });
    if (options.environment) {
      params.set("environment", options.environment);
    }

    const data = await this.getJson<unknown>(
      `/api/0/projects/${encodeURIComponent(this.org)}/${encodeURIComponent(projectSlug)}/issues/?${params.toString()}`,
      signal,
    );
    return Array.isArray(data) ? (data as SentryIssue[]) : [];
  }

  async getIssueLatestEvent(issueId: string, signal: AbortSignal): Promise<SentryLatestEvent> {
    return this.getJson(
      `/api/0/organizations/${encodeURIComponent(this.org)}/issues/${encodeURIComponent(issueId)}/events/latest/`,
      signal,
    );
  }
}

export const sentryPlugin = defineSourcePlugin({
  manifest: {
    type: "sentry",
    version: "0.1.0",
    category: "source",
    displayName: "Sentry",
    description:
      "Monitors Sentry project error issues, event spikes, affected users, and stacktraces across live and historical windows.",
    requiresConnection: true,
    supportedAuthTypes: ["bearer"],
    capabilities: {
      supportsLive: true,
      supportsHistorical: true,
      supportsDrillDownTools: true,
    },
  },

  connectionSchema: SentryConnectionSchema,
  secretSchema: SentrySecretSchema,
  activationSchema: SentryActivationScopeSchema,

  async testConnection(ctx) {
    const startedAt = Date.now();
    const client = new SentryHttpClient(ctx);
    try {
      const org = await client.checkOrg(ctx.signal);
      return {
        ok: true,
        status: "healthy",
        latencyMs: Date.now() - startedAt,
        message: `Sentry org: ${org.name ?? org.slug ?? ctx.config.organizationSlug}`,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        ok: false,
        status: "unhealthy",
        latencyMs: Date.now() - startedAt,
        message: error instanceof Error ? error.message : String(error),
        checkedAt: new Date().toISOString(),
      };
    }
  },

  async collect(ctx, window) {
    if (!ctx.connection) {
      throw new PluginConfigError("Sentry activation requires a configured Connection");
    }

    const client = new SentryHttpClient(ctx.connection);
    const issues = await client.listProjectIssues(
      ctx.scope.projectSlug,
      window,
      {
        query: ctx.scope.query,
        environment: ctx.scope.environment,
        limit: ctx.scope.maxIssues,
      },
      ctx.signal,
    );

    const signals: Signal[] = issues.map((issue) => {
      const eventCount = Number(issue.count ?? 0);
      const userCount = issue.userCount ?? 0;
      return {
        id: `sentry:${issue.id}`,
        kind: "alert",
        name: issue.shortId ? `${issue.shortId}: ${issue.title}` : issue.title,
        timestamp: issue.lastSeen ?? window.to,
        value: Number.isFinite(eventCount) ? eventCount : 0,
        unit: "events",
        labels: {
          issueId: issue.id,
          project: ctx.scope.projectSlug,
          level: issue.level ?? "error",
          ...(ctx.scope.environment ? { environment: ctx.scope.environment } : {}),
        },
        summary: `${eventCount} events · ${userCount} users · ${issue.culprit ?? "unknown culprit"}`,
        deepLink: issue.permalink && issue.permalink.startsWith("http") ? issue.permalink : undefined,
        metadata: {
          issueId: issue.id,
          shortId: issue.shortId,
          level: issue.level ?? "error",
          culprit: issue.culprit,
          userCount,
          firstSeen: issue.firstSeen,
          lastSeen: issue.lastSeen,
        },
      };
    });

    return { signals };
  },

  evaluate(signals, scope) {
    const findings: Finding[] = [];

    for (const signal of signals) {
      const eventCount = typeof signal.value === "number" ? signal.value : 0;
      const userCount = Number(signal.metadata?.userCount ?? 0);
      const level = String(signal.labels.level ?? "error").toLowerCase();

      if (
        level === "fatal" ||
        eventCount >= scope.eventsCriticalThreshold ||
        userCount >= scope.usersCriticalThreshold
      ) {
        findings.push({
          ruleId: "sentry_issue_critical",
          entity: signal.name,
          severity: "critical",
          title: `Sentry critical issue: ${signal.name}`,
          message: signal.summary ?? `${eventCount} events affecting ${userCount} users`,
          timestamp: signal.timestamp,
          signalIds: [signal.id],
          deepLink: signal.deepLink,
        });
      } else if (eventCount >= scope.eventsWarningThreshold) {
        findings.push({
          ruleId: "sentry_issue_warning",
          entity: signal.name,
          severity: "warning",
          title: `Sentry issue spike: ${signal.name}`,
          message: signal.summary ?? `${eventCount} events affecting ${userCount} users`,
          timestamp: signal.timestamp,
          signalIds: [signal.id],
          deepLink: signal.deepLink,
        });
      }
    }

    return findings;
  },

  getTools(ctx, window) {
    if (!ctx.connection) return [];
    const client = new SentryHttpClient(ctx.connection);

    return [
      definePluginTool({
        name: "sentry_get_issue_latest_event",
        description:
          "Inspect the latest event, release version, tags, and compact in-app stacktrace frames for a Sentry issueId (read-only).",
        readOnly: true,
        inputSchema: z.object({
          issueId: z.string().min(1),
        }),
        async execute(input, signal) {
          const ev = await client.getIssueLatestEvent(input.issueId, signal);
          const excValues =
            ev.entries?.find((e) => e.type === "exception")?.data?.values ?? [];
          const exceptions = excValues.slice(0, 3).map((ex) => ({
            type: ex.type,
            value: ex.value?.slice(0, 300),
            frames: (ex.stacktrace?.frames ?? [])
              .filter((f) => f.inApp !== false)
              .slice(-8)
              .map((f) => ({
                file: f.filename,
                fn: f.function,
                line: f.lineNo,
              })),
          }));

          return {
            data: {
              eventID: ev.eventID,
              dateCreated: ev.dateCreated,
              release:
                typeof ev.release === "string" ? ev.release : ev.release?.version,
              message: ev.message?.slice(0, 300),
              tags: (ev.tags ?? []).slice(0, 15),
              exceptions,
            },
          };
        },
      }),

      definePluginTool({
        name: "sentry_search_issues",
        description: `Search Sentry issues in project '${ctx.scope.projectSlug}' strictly within [${window.from} .. ${window.to}].`,
        readOnly: true,
        inputSchema: z.object({
          query: z.string().min(1).default("is:unresolved"),
          limit: z.number().int().positive().max(25).default(10),
        }),
        async execute(input, signal) {
          const issues = await client.listProjectIssues(
            ctx.scope.projectSlug,
            window,
            {
              query: input.query,
              environment: ctx.scope.environment,
              limit: input.limit,
            },
            signal,
          );
          return {
            data: issues.map((i) => ({
              id: i.id,
              shortId: i.shortId,
              title: i.title,
              level: i.level,
              count: i.count,
              userCount: i.userCount,
              lastSeen: i.lastSeen,
              permalink: i.permalink,
            })),
          };
        },
      }),
    ];
  },
});
