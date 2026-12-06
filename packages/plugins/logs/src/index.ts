import { open, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { z } from "zod";
import {
  MoraghebError,
  definePluginTool,
  defineSourcePlugin,
  type Finding,
  type Signal,
  type TimeWindow,
} from "@moragheb/plugin-sdk";

export const LogsConnectionSchema = z.object({
  /** Optional Docker Engine HTTP base URL or Unix socket path (e.g. /var/run/docker.sock) */
  dockerEndpoint: z.string().optional(),
});

export const LogsSecretSchema = z.object({
  token: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const LogSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    kind: z.literal("file"),
    path: z.string().min(1),
    maxTailBytes: z.number().int().positive().max(4 * 1024 * 1024).default(256 * 1024),
  }),
  z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    kind: z.literal("docker"),
    container: z.string().min(1),
    tailLines: z.number().int().positive().max(2000).default(300),
  }),
]);
export type LogSource = z.infer<typeof LogSourceSchema>;

export const LogsActivationScopeSchema = z.object({
  sources: z.array(LogSourceSchema).min(1),
  errorPatterns: z
    .array(z.string().min(1))
    .default(["\\bERROR\\b", "\\bFATAL\\b", "\\bPANIC\\b", "\\bOOMKilled\\b", "\\bException\\b"]),
  ignorePatterns: z.array(z.string().min(1)).default([]),
  errorCountWarning: z.number().int().positive().default(1),
  errorCountCritical: z.number().int().positive().default(10),
  maxSampleLines: z.number().int().positive().max(100).default(20),
});
export type LogsActivationScope = z.infer<typeof LogsActivationScopeSchema>;

interface ParsedLogLine {
  timestampMs: number | null;
  line: string;
}

const ISO_TIMESTAMP_PREFIX = /\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\b/;

function parseLogLines(rawText: string): ParsedLogLine[] {
  const lines = rawText.split(/\r?\n/);
  const result: ParsedLogLine[] = [];
  for (const raw of lines) {
    // Strip optional Docker multiplexed 8-byte binary header control bytes if present
    const cleaned = raw.replace(/^[\x00-\x02]\x00{3}.{4}/, "").trimEnd();
    if (!cleaned.trim()) continue;
    const match = cleaned.match(ISO_TIMESTAMP_PREFIX);
    const tsMs = match?.[1] ? Date.parse(match[1].replace(" ", "T")) : Number.NaN;
    result.push({
      timestampMs: Number.isFinite(tsMs) ? tsMs : null,
      line: cleaned.slice(0, 1000),
    });
  }
  return result;
}

function filterLinesByWindow(lines: ParsedLogLine[], window: TimeWindow): ParsedLogLine[] {
  const fromMs = Date.parse(window.from);
  const toMs = Date.parse(window.to);
  return lines.filter((entry) => {
    if (entry.timestampMs === null) {
      // Keep untimestamped lines in live/scheduled mode, exclude in strict historical mode
      return window.mode !== "historical";
    }
    return entry.timestampMs >= fromMs && entry.timestampMs <= toMs;
  });
}

async function readTailFile(filePath: string, maxTailBytes: number): Promise<string> {
  const info = await stat(filePath);
  const readSize = Math.min(info.size, maxTailBytes);
  if (readSize <= 0) return "";

  const startOffset = Math.max(0, info.size - readSize);
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(readSize);
    await handle.read(buffer, 0, readSize, startOffset);
    const text = buffer.toString("utf8");
    // Drop possibly truncated first line when reading mid-file
    if (startOffset > 0) {
      const firstNewline = text.indexOf("\n");
      return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
    }
    return text;
  } finally {
    await handle.close();
  }
}

async function fetchDockerLogs(
  dockerEndpoint: string,
  container: string,
  window: TimeWindow,
  tailLines: number,
  authHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  const sinceSec = Math.floor(Date.parse(window.from) / 1000);
  const untilSec = Math.ceil(Date.parse(window.to) / 1000);
  const query = new URLSearchParams({
    stdout: "1",
    stderr: "1",
    timestamps: "1",
    since: String(sinceSec),
    until: String(untilSec),
    tail: String(tailLines),
  });
  const path = `/containers/${encodeURIComponent(container)}/logs?${query.toString()}`;

  if (dockerEndpoint.startsWith("http://") || dockerEndpoint.startsWith("https://")) {
    const base = dockerEndpoint.replace(/\/$/, "");
    const res = await fetch(`${base}${path}`, { headers: authHeaders, signal });
    if (!res.ok) {
      throw new Error(`Docker API GET ${path} failed with HTTP ${res.status}`);
    }
    return res.text();
  }

  // Unix domain socket (e.g. /var/run/docker.sock)
  return new Promise<string>((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath: dockerEndpoint,
        path,
        method: "GET",
        headers: authHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const maxBytes = 2 * 1024 * 1024;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total <= maxBytes) {
            chunks.push(chunk);
          }
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`Docker socket GET ${path} failed (${res.statusCode})`));
            return;
          }
          resolve(text);
        });
      },
    );

    const onAbort = (): void => {
      req.destroy(new Error("Docker logs request aborted"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    req.once("error", reject);
    req.once("close", () => signal.removeEventListener("abort", onAbort));
    req.end();
  });
}

async function readSourceLines(
  source: LogSource,
  window: TimeWindow,
  dockerEndpoint: string,
  authHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<ParsedLogLine[]> {
  if (source.kind === "file") {
    const raw = await readTailFile(source.path, source.maxTailBytes);
    return filterLinesByWindow(parseLogLines(raw), window);
  }
  const raw = await fetchDockerLogs(
    dockerEndpoint,
    source.container,
    window,
    source.tailLines,
    authHeaders,
    signal,
  );
  return filterLinesByWindow(parseLogLines(raw), window);
}

export const logsPlugin = defineSourcePlugin({
  manifest: {
    type: "logs",
    version: "0.1.0",
    category: "source",
    displayName: "Log Files & Docker Logs",
    description:
      "Fast tail-bounded log analyzer for local server log files and Docker Engine containers with live and historical [from, to] filtering.",
    requiresConnection: false,
    supportedAuthTypes: ["none", "bearer", "custom_headers"],
    capabilities: {
      supportsLive: true,
      supportsHistorical: true,
      supportsDrillDownTools: true,
    },
  },

  connectionSchema: LogsConnectionSchema,
  secretSchema: LogsSecretSchema,
  activationSchema: LogsActivationScopeSchema,

  async testConnection() {
    return {
      ok: true,
      status: "healthy",
      latencyMs: 0,
      message: "Log collector ready",
      checkedAt: new Date().toISOString(),
    };
  },

  async collect(ctx, window) {
    const dockerEndpoint = ctx.connection?.config.dockerEndpoint ?? "/var/run/docker.sock";
    const authHeaders = ctx.connection?.authHeaders ?? {};
    const errorRegexes = ctx.scope.errorPatterns.map((p) => new RegExp(p, "i"));
    const ignoreRegexes = ctx.scope.ignorePatterns.map((p) => new RegExp(p, "i"));

    const signals: Signal[] = [];

    await Promise.allSettled(
      ctx.scope.sources.map(async (source) => {
        try {
          const lines = await readSourceLines(
            source,
            window,
            dockerEndpoint,
            authHeaders,
            ctx.signal,
          );

          const matched = lines.filter((entry) => {
            if (ignoreRegexes.some((re) => re.test(entry.line))) return false;
            return errorRegexes.some((re) => re.test(entry.line));
          });

          signals.push({
            id: `logs:${source.id}`,
            kind: "log_summary",
            name: source.name,
            timestamp:
              matched[matched.length - 1]?.timestampMs !== null &&
              matched[matched.length - 1]?.timestampMs !== undefined
                ? new Date(matched[matched.length - 1]!.timestampMs!).toISOString()
                : window.to,
            value: matched.length,
            unit: "errors",
            labels: {
              sourceId: source.id,
              sourceKind: source.kind,
              target: source.kind === "file" ? source.path : source.container,
            },
            summary:
              matched.length > 0
                ? `${matched.length} error lines in window (latest: ${matched[matched.length - 1]!.line.slice(0, 180)})`
                : `0 error lines out of ${lines.length} scanned lines`,
            metadata: {
              sourceId: source.id,
              scannedLines: lines.length,
              errorCount: matched.length,
              sampleLines: matched.slice(-ctx.scope.maxSampleLines).map((m) => m.line),
            },
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          signals.push({
            id: `logs:${source.id}`,
            kind: "log_summary",
            name: source.name,
            timestamp: window.to,
            value: null,
            labels: { sourceId: source.id, sourceKind: source.kind },
            summary: `Failed reading log source: ${message}`,
            metadata: { sourceId: source.id, error: message },
          });
        }
      }),
    );

    return { signals };
  },

  evaluate(signals, scope) {
    const findings: Finding[] = [];

    for (const signal of signals) {
      if (signal.kind !== "log_summary") continue;
      const meta = signal.metadata ?? {};

      if (typeof meta.error === "string") {
        findings.push({
          ruleId: "log_source_unreadable",
          entity: signal.name,
          severity: "warning",
          title: `Log source '${signal.name}' unreadable`,
          message: meta.error,
          timestamp: signal.timestamp,
          signalIds: [signal.id],
        });
        continue;
      }

      const errorCount = typeof signal.value === "number" ? signal.value : 0;
      if (errorCount >= scope.errorCountCritical) {
        findings.push({
          ruleId: "log_error_spike",
          entity: signal.name,
          severity: "critical",
          title: `${signal.name}: ${errorCount} error log lines`,
          message: signal.summary ?? `${errorCount} error lines (>= ${scope.errorCountCritical})`,
          timestamp: signal.timestamp,
          signalIds: [signal.id],
        });
      } else if (errorCount >= scope.errorCountWarning) {
        findings.push({
          ruleId: "log_error_spike",
          entity: signal.name,
          severity: "warning",
          title: `${signal.name}: ${errorCount} error log lines`,
          message: signal.summary ?? `${errorCount} error lines (>= ${scope.errorCountWarning})`,
          timestamp: signal.timestamp,
          signalIds: [signal.id],
        });
      }
    }

    return findings;
  },

  getTools(ctx, window) {
    const allowedSources = new Map(ctx.scope.sources.map((s) => [s.id, s]));
    const dockerEndpoint = ctx.connection?.config.dockerEndpoint ?? "/var/run/docker.sock";
    const authHeaders = ctx.connection?.authHeaders ?? {};

    return [
      definePluginTool({
        name: "logs_search_pattern",
        description: `Search a configured log sourceId for a substring or regex strictly within [${window.from} .. ${window.to}].`,
        readOnly: true,
        inputSchema: z.object({
          sourceId: z.string().min(1),
          pattern: z.string().min(1),
          limit: z.number().int().positive().max(100).default(30),
        }),
        async execute(input, signal) {
          const source = allowedSources.get(input.sourceId);
          if (!source) {
            throw new MoraghebError(
              "SOURCE_NOT_ALLOWED",
              `Log sourceId '${input.sourceId}' is not configured on activation '${ctx.activationName}'`,
            );
          }

          const lines = await readSourceLines(
            source,
            window,
            dockerEndpoint,
            authHeaders,
            signal,
          );
          const re = new RegExp(input.pattern, "i");
          const matches = lines.filter((l) => re.test(l.line));
          const sliced = matches.slice(-input.limit);

          return {
            data: {
              sourceId: source.id,
              window,
              totalMatches: matches.length,
              lines: sliced.map((m) => m.line),
            },
            truncated: matches.length > sliced.length,
          };
        },
      }),
    ];
  },
});
