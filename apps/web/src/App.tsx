import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileCode2,
  History,
  KeyRound,
  Layers,
  Play,
  Plug,
  Power,
  RefreshCw,
  Search,
  Shield,
  Terminal,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import {
  apiRequest,
  getStoredApiKey,
  setStoredApiKey,
  streamRunRequest,
  type Activation,
  type IncidentRecord,
  type PublicConnection,
  type RunResult,
  type Schedule,
  type Severity,
  type WebStreamEvent,
} from "./api";
import { ACTIVATION_PRESETS, CONNECTION_PRESETS } from "./presets";

type TabId =
  | "command"
  | "incidents"
  | "runs"
  | "plugins"
  | "connections"
  | "activations"
  | "schedules"
  | "gitops";

function severityClasses(severity: Severity): string {
  switch (severity) {
    case "critical":
      return "bg-red-500/15 text-red-300 border-red-500/40";
    case "warning":
      return "bg-amber-500/15 text-amber-300 border-amber-500/40";
    case "info":
      return "bg-sky-500/15 text-sky-300 border-sky-500/40";
    case "ok":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/40";
  }
}

export function App() {
  const [tab, setTab] = useState<TabId>("command");
  const [apiKeyInput, setApiKeyInput] = useState<string>(() => getStoredApiKey());

  const saveApiKey = () => {
    setStoredApiKey(apiKeyInput.trim());
    window.location.reload();
  };

  const navItems: Array<{ id: TabId; label: string; icon: typeof Terminal }> = [
    { id: "command", label: "Command Center", icon: Terminal },
    { id: "incidents", label: "Incidents", icon: AlertTriangle },
    { id: "runs", label: "Run History", icon: History },
    { id: "plugins", label: "Plugin Catalog", icon: Plug },
    { id: "connections", label: "Connections (Auth)", icon: KeyRound },
    { id: "activations", label: "Activations", icon: Layers },
    { id: "schedules", label: "Schedules", icon: Clock },
    { id: "gitops", label: "GitOps YAML", icon: FileCode2 },
  ];

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-slate-950 text-slate-100">
      <aside className="w-full md:w-64 border-b md:border-b-0 md:border-r border-slate-800 bg-slate-900/60 p-4 flex flex-col gap-6">
        <div className="flex items-center gap-2.5">
          <div className="h-9 w-9 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center">
            <Shield className="h-5 w-5 text-indigo-400" />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight">Moragheb</h1>
            <p className="text-xs text-slate-400">LLM Watchdog Platform</p>
          </div>
        </div>

        <nav className="flex md:flex-col gap-1 overflow-x-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm font-medium transition whitespace-nowrap ${
                  active
                    ? "bg-indigo-500/20 text-indigo-200 border border-indigo-500/30"
                    : "text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="mt-auto pt-4 border-t border-slate-800 space-y-2">
          <label className="block text-xs text-slate-400">Daemon API Key</label>
          <div className="flex gap-1.5">
            <input
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="Optional x-api-key"
              className="w-full rounded-md bg-slate-950 border border-slate-800 px-2.5 py-1.5 text-xs focus:outline-none focus:border-indigo-500"
            />
            <button
              onClick={saveApiKey}
              className="px-2.5 py-1.5 rounded-md bg-slate-800 hover:bg-slate-700 text-xs font-medium"
            >
              Set
            </button>
          </div>
        </div>
      </aside>

      <main className="flex-1 p-5 md:p-8 max-w-6xl w-full mx-auto">
        {tab === "command" && <CommandCenterView />}
        {tab === "incidents" && <IncidentsView />}
        {tab === "runs" && <RunHistoryView />}
        {tab === "plugins" && <PluginCatalogView />}
        {tab === "connections" && <ConnectionsView />}
        {tab === "activations" && <ActivationsView />}
        {tab === "schedules" && <SchedulesView />}
        {tab === "gitops" && <GitOpsView />}
      </main>
    </div>
  );
}

function CommandCenterView() {
  const [mode, setMode] = useState<"check" | "ask" | "analyze">("ask");
  const [prompt, setPrompt] = useState("");
  const [tag, setTag] = useState("");
  const [fromIso, setFromIso] = useState(() =>
    new Date(Date.now() - 30 * 60 * 1000).toISOString().slice(0, 16),
  );
  const [toIso, setToIso] = useState(() => new Date().toISOString().slice(0, 16));
  const [lastRun, setLastRun] = useState<RunResult | null>(null);
  const [liveEvents, setLiveEvents] = useState<WebStreamEvent[]>([]);

  const runMutation = useMutation({
    mutationFn: async () => {
      setLiveEvents([]);
      setLastRun(null);
      const tags = tag.trim() ? tag.split(",").map((t) => t.trim()).filter(Boolean) : undefined;
      const onEvent = (ev: WebStreamEvent) => {
        setLiveEvents((prev) => [...prev, ev]);
      };

      if (mode === "check") {
        return streamRunRequest("/api/runs/check", { tags }, onEvent);
      }
      if (mode === "analyze") {
        return streamRunRequest(
          "/api/runs/analyze",
          {
            from: new Date(fromIso).toISOString(),
            to: new Date(toIso).toISOString(),
            prompt: prompt.trim() || undefined,
            tags,
          },
          onEvent,
        );
      }
      return streamRunRequest(
        "/api/runs/ask",
        {
          prompt: prompt.trim() || "Analyze all enabled plugins and report any problems.",
          tags,
        },
        onEvent,
      );
    },
    onSuccess: (data) => setLastRun(data),
  });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">Live &amp; Forensic Command Center</h2>
        <p className="text-sm text-slate-400">
          Run instant Stage 1 sweeps, ask the LLM investigator live, or analyze a specific historical window.
        </p>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-5 space-y-4">
        <div className="flex flex-wrap gap-2">
          {(["check", "ask", "analyze"] as const).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium uppercase tracking-wider border ${
                mode === m
                  ? "bg-indigo-500/20 text-indigo-200 border-indigo-500/40"
                  : "bg-slate-950 text-slate-400 border-slate-800 hover:text-slate-200"
              }`}
            >
              {m === "check"
                ? "Live Check (0 LLM)"
                : m === "ask"
                  ? "Live Ask (LLM)"
                  : "Specific-Time Forensics"}
            </button>
          ))}
        </div>

        {mode === "analyze" && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">From (UTC / Local)</label>
              <input
                type="datetime-local"
                value={fromIso}
                onChange={(e) => setFromIso(e.target.value)}
                className="w-full rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">To (UTC / Local)</label>
              <input
                type="datetime-local"
                value={toIso}
                onChange={(e) => setToIso(e.target.value)}
                className="w-full rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-sm"
              />
            </div>
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-3">
          {mode !== "check" && (
            <input
              type="text"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={
                mode === "analyze"
                  ? "Optional focus question (e.g. why did checkout return 502s?)"
                  : "Ask Moragheb anything across all plugins..."
              }
              className="flex-1 rounded-lg bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm focus:outline-none focus:border-indigo-500"
            />
          )}
          <input
            type="text"
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            placeholder="Tags (e.g. payments,infra)"
            className="sm:w-52 rounded-lg bg-slate-950 border border-slate-800 px-3 py-2.5 text-sm focus:outline-none focus:border-indigo-500"
          />
          <button
            onClick={() => runMutation.mutate()}
            disabled={runMutation.isPending}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-medium"
          >
            {runMutation.isPending ? (
              <RefreshCw className="h-4 w-4 animate-spin" />
            ) : (
              <Search className="h-4 w-4" />
            )}
            Run
          </button>
        </div>

        {runMutation.error && (
          <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-300">
            {runMutation.error.message}
          </div>
        )}
      </div>

      {liveEvents.length > 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="font-semibold uppercase tracking-wider text-slate-300">
              Live SSE Investigation Stream
            </span>
            <span>{runMutation.isPending ? "Streaming..." : `${liveEvents.length} events`}</span>
          </div>
          <div className="space-y-1.5 font-mono text-xs">
            {liveEvents.map((ev, idx) => (
              <div
                key={`${ev.timestamp}-${idx}`}
                className="flex flex-wrap items-center gap-2 text-slate-300 bg-slate-950/70 rounded px-2.5 py-1.5"
              >
                <span className="text-slate-500">
                  {new Date(ev.timestamp).toLocaleTimeString()}
                </span>
                <span className="text-indigo-400">{ev.type}</span>
                {ev.type === "stage1.activation_complete" && (
                  <span>
                    {String(ev.payload.activationName)} ({String(ev.payload.severity)} ·{" "}
                    {String(ev.payload.latencyMs)}ms)
                  </span>
                )}
                {ev.type === "stage2.tool_call" && (
                  <span className="text-amber-300">
                    [{String(ev.payload.activationName)}] {String(ev.payload.toolName)}
                  </span>
                )}
                {ev.type === "run.completed" && (
                  <span className="text-emerald-300">
                    severity={String(ev.payload.overallSeverity)} ·{" "}
                    {String(ev.payload.durationMs)}ms
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {lastRun && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <span
                className={`px-2.5 py-1 rounded-md text-xs font-semibold uppercase border ${severityClasses(lastRun.overallSeverity)}`}
              >
                {lastRun.overallSeverity}
              </span>
              <span className="text-sm font-medium">
                Run {lastRun.runId.slice(0, 8)} · {lastRun.mode} · {lastRun.durationMs}ms
              </span>
            </div>
            <span className="text-xs text-slate-400">
              {lastRun.stage2Executed ? "Stage 1 + Stage 2 LLM" : "Stage 1 Only (0 LLM tokens)"}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {lastRun.snapshots.map((snap) => (
              <div
                key={snap.activationId}
                className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Activity className="h-4 w-4 text-slate-400" />
                    <span className="font-medium text-sm">{snap.activationName}</span>
                    <span className="text-xs text-slate-500">{snap.pluginType}</span>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded text-xs font-medium uppercase border ${severityClasses(snap.severity)}`}
                  >
                    {snap.severity}
                  </span>
                </div>
                <div className="text-xs text-slate-400">
                  Source: <code className="text-slate-300">{snap.source}</code> · {snap.latencyMs}ms ·{" "}
                  {snap.signals.length} signals
                </div>
                {snap.findings.length > 0 && (
                  <ul className="space-y-1.5 pt-1">
                    {snap.findings.map((f, idx) => (
                      <li key={idx} className="text-xs text-slate-200 bg-slate-950/70 rounded p-2">
                        <div className="font-medium">{f.title}</div>
                        <div className="text-slate-400">{f.message}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>

          {lastRun.incidentReport && (
            <div className="rounded-xl border border-indigo-500/30 bg-slate-900/60 p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold">{lastRun.incidentReport.title}</h3>
                <span className="text-xs text-slate-400">
                  Confidence: {lastRun.incidentReport.confidence}
                </span>
              </div>
              <p className="text-sm text-slate-300">{lastRun.incidentReport.summary}</p>
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-3.5">
                <div className="text-xs uppercase text-slate-400 font-semibold mb-1">
                  Probable Root Cause
                </div>
                <p className="text-sm text-slate-200">{lastRun.incidentReport.rootCause}</p>
              </div>
              {lastRun.incidentReport.evidence.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs uppercase text-slate-400 font-semibold">Evidence</div>
                  {lastRun.incidentReport.evidence.map((ev, i) => (
                    <div
                      key={i}
                      className="flex items-center justify-between text-xs bg-slate-950/70 border border-slate-800 rounded-lg px-3 py-2"
                    >
                      <span>
                        <strong className="text-slate-200">{ev.source}:</strong>{" "}
                        <span className="text-slate-400">{ev.summary}</span>
                      </span>
                      {ev.deepLink && (
                        <a
                          href={ev.deepLink}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-indigo-400 hover:underline shrink-0 ml-2"
                        >
                          Open <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {lastRun.incidentReport.recommendations.length > 0 && (
                <div>
                  <div className="text-xs uppercase text-slate-400 font-semibold mb-1">
                    Recommendations
                  </div>
                  <ul className="list-disc list-inside text-sm text-slate-300 space-y-1">
                    {lastRun.incidentReport.recommendations.map((rec, i) => (
                      <li key={i}>{rec}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function IncidentsView() {
  const qc = useQueryClient();
  const [followUpText, setFollowUpText] = useState<Record<string, string>>({});

  const incidentsQuery = useQuery({
    queryKey: ["incidents"],
    queryFn: () => apiRequest<{ incidents: IncidentRecord[] }>("GET", "/api/incidents"),
  });

  const actionMutation = useMutation({
    mutationFn: ({ id, action }: { id: string; action: "ack" | "resolve" }) =>
      apiRequest("POST", `/api/incidents/${id}/${action}`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["incidents"] }),
  });

  const followUpMutation = useMutation({
    mutationFn: ({ id, question }: { id: string; question: string }) =>
      apiRequest("POST", `/api/incidents/${id}/follow-up`, { question }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["incidents"] }),
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Incidents</h2>
          <p className="text-sm text-slate-400">Correlated Stage 2 reports with follow-up investigations.</p>
        </div>
        <button
          onClick={() => incidentsQuery.refetch()}
          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium"
        >
          Refresh
        </button>
      </div>

      {incidentsQuery.data?.incidents.length === 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-8 text-center text-sm text-slate-400">
          <CheckCircle2 className="h-8 w-8 text-emerald-400 mx-auto mb-2" />
          No incidents recorded yet.
        </div>
      )}

      <div className="space-y-3">
        {incidentsQuery.data?.incidents.map((inc) => (
          <div
            key={inc.id}
            className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className={`px-2 py-0.5 rounded text-xs font-semibold uppercase border ${severityClasses(inc.severity)}`}
                >
                  {inc.severity}
                </span>
                <h3 className="font-medium text-sm">{inc.title}</h3>
                <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                  {inc.status}
                </span>
              </div>
              <div className="flex gap-2">
                {inc.status === "open" && (
                  <button
                    onClick={() => actionMutation.mutate({ id: inc.id, action: "ack" })}
                    className="px-2.5 py-1 rounded bg-amber-500/20 text-amber-200 text-xs hover:bg-amber-500/30"
                  >
                    Acknowledge
                  </button>
                )}
                {inc.status !== "resolved" && (
                  <button
                    onClick={() => actionMutation.mutate({ id: inc.id, action: "resolve" })}
                    className="px-2.5 py-1 rounded bg-emerald-500/20 text-emerald-200 text-xs hover:bg-emerald-500/30"
                  >
                    Resolve
                  </button>
                )}
              </div>
            </div>
            <p className="text-xs text-slate-300">{inc.rootCause}</p>
            <div className="flex gap-2">
              <input
                type="text"
                value={followUpText[inc.id] ?? ""}
                onChange={(e) =>
                  setFollowUpText((prev) => ({ ...prev, [inc.id]: e.target.value }))
                }
                placeholder="Ask a follow-up question on this incident..."
                className="flex-1 rounded-lg bg-slate-950 border border-slate-800 px-3 py-1.5 text-xs"
              />
              <button
                onClick={() => {
                  const q = (followUpText[inc.id] ?? "").trim();
                  if (q) followUpMutation.mutate({ id: inc.id, question: q });
                }}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium"
              >
                Dig Deeper
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ConnectionsView() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [category, setCategory] = useState<"source" | "channel" | "llm">("source");
  const [pluginType, setPluginType] = useState("grafana");
  const [authType, setAuthType] = useState("bearer");
  const [configJson, setConfigJson] = useState('{"baseUrl": "https://grafana.internal"}');
  const [secretJson, setSecretJson] = useState('{"token": ""}');
  const [formErr, setFormErr] = useState("");

  const connsQuery = useQuery({
    queryKey: ["connections"],
    queryFn: () => apiRequest<{ connections: PublicConnection[] }>("GET", "/api/connections"),
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      setFormErr("");
      const config = JSON.parse(configJson) as Record<string, unknown>;
      const secret = secretJson.trim() ? (JSON.parse(secretJson) as Record<string, unknown>) : undefined;
      return apiRequest("POST", "/api/connections", {
        name,
        category,
        pluginType,
        authType,
        config,
        secret,
      });
    },
    onSuccess: () => {
      setName("");
      void qc.invalidateQueries({ queryKey: ["connections"] });
    },
    onError: (err: Error) => setFormErr(err.message),
  });

  const testMutation = useMutation({
    mutationFn: (id: string) => apiRequest("POST", `/api/connections/${id}/test`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["connections"] }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/connections/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["connections"] }),
  });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">Connections (Shared Auth Vault)</h2>
        <p className="text-sm text-slate-400">
          AES-256-GCM encrypted auth profiles shared across multiple Plugin Activations. Rotate once, update everywhere.
        </p>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-medium">Create Connection</div>
          <select
            defaultValue=""
            onChange={(e) => {
              const preset = CONNECTION_PRESETS.find((p) => p.label === e.target.value);
              if (!preset) return;
              setCategory(preset.category);
              setPluginType(preset.pluginType);
              setAuthType(preset.authType);
              setConfigJson(JSON.stringify(preset.config, null, 2));
              setSecretJson(
                Object.keys(preset.secret).length > 0 ? JSON.stringify(preset.secret, null, 2) : "",
              );
            }}
            className="rounded-lg bg-slate-950 border border-indigo-500/40 px-2.5 py-1 text-xs text-indigo-200"
          >
            <option value="">Load Preset Template...</option>
            {CONNECTION_PRESETS.map((p) => (
              <option key={p.label} value={p.label}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name (e.g. prod-grafana)"
            className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
          />
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value as "source" | "channel" | "llm")}
            className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
          >
            <option value="source">Source</option>
            <option value="channel">Channel</option>
            <option value="llm">LLM Provider</option>
          </select>
          <input
            value={pluginType}
            onChange={(e) => setPluginType(e.target.value)}
            placeholder="Plugin type (grafana, slack, google...)"
            className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
          />
          <select
            value={authType}
            onChange={(e) => setAuthType(e.target.value)}
            className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
          >
            <option value="bearer">Bearer / Service Account</option>
            <option value="api_key">API Key</option>
            <option value="basic">Basic Auth</option>
            <option value="oauth2">OAuth2 Client Credentials</option>
            <option value="custom_headers">Custom Headers</option>
            <option value="none">None</option>
          </select>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <textarea
            rows={2}
            value={configJson}
            onChange={(e) => setConfigJson(e.target.value)}
            placeholder="Public Config JSON"
            className="rounded-lg bg-slate-950 border border-slate-800 p-2.5 text-xs font-mono"
          />
          <textarea
            rows={2}
            value={secretJson}
            onChange={(e) => setSecretJson(e.target.value)}
            placeholder="Encrypted Secret JSON (never returned)"
            className="rounded-lg bg-slate-950 border border-slate-800 p-2.5 text-xs font-mono"
          />
        </div>
        {formErr && <p className="text-xs text-red-400">{formErr}</p>}
        <button
          onClick={() => createMutation.mutate()}
          disabled={!name.trim() || createMutation.isPending}
          className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium"
        >
          Save Encrypted Connection
        </button>
      </div>

      <div className="space-y-2.5">
        {connsQuery.data?.connections.map((c) => (
          <div
            key={c.id}
            className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 flex flex-wrap items-center justify-between gap-3"
          >
            <div>
              <div className="flex items-center gap-2">
                <span className="font-medium text-sm">{c.name}</span>
                <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                  {c.pluginType} · {c.category}
                </span>
                {c.hasSecret && (
                  <span className="text-xs px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300">
                    Encrypted
                  </span>
                )}
              </div>
              <div className="text-xs text-slate-400 mt-1">
                Health: <strong className="text-slate-200">{c.healthStatus}</strong>
                {c.healthMessage ? ` — ${c.healthMessage}` : ""}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => testMutation.mutate(c.id)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium"
              >
                Test Connection
              </button>
              <button
                onClick={() => deleteMutation.mutate(c.id)}
                title="Delete connection"
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-red-500/20 text-slate-400 hover:text-red-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ActivationsView() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [pluginType, setPluginType] = useState("grafana");
  const [category, setCategory] = useState<"source" | "channel">("source");
  const [connectionId, setConnectionId] = useState("");
  const [tagsText, setTagsText] = useState("payments");
  const [localOnlyLlm, setLocalOnlyLlm] = useState(false);
  const [scopeJson, setScopeJson] = useState('{"alertLabels": {"team": "payments"}}');

  const actsQuery = useQuery({
    queryKey: ["activations"],
    queryFn: () => apiRequest<{ activations: Activation[] }>("GET", "/api/activations"),
  });
  const connsQuery = useQuery({
    queryKey: ["connections"],
    queryFn: () => apiRequest<{ connections: PublicConnection[] }>("GET", "/api/connections"),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/activations", {
        name,
        pluginType,
        category,
        connectionId: connectionId || null,
        tags: tagsText.split(",").map((t) => t.trim()).filter(Boolean),
        localOnlyLlm,
        scopeConfig: JSON.parse(scopeJson) as Record<string, unknown>,
      }),
    onSuccess: () => {
      setName("");
      void qc.invalidateQueries({ queryKey: ["activations"] });
    },
  });

  const toggleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      apiRequest("PATCH", `/api/activations/${id}`, { enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["activations"] }),
  });

  const deleteActMutation = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/activations/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["activations"] }),
  });

  const [testOutput, setTestOutput] = useState<string>("");
  const testActMutation = useMutation({
    mutationFn: (id: string) => apiRequest<RunResult>("POST", `/api/activations/${id}/test`, {}),
    onSuccess: (res) =>
      setTestOutput(
        `Tested '${res.snapshots[0]?.activationName ?? res.runId}': severity=${res.overallSeverity}, latency=${res.durationMs}ms, signals=${res.snapshots[0]?.signals.length ?? 0}`,
      ),
    onError: (err: Error) => setTestOutput(`Test failed: ${err.message}`),
  });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">Plugin Activations</h2>
        <p className="text-sm text-slate-400">
          Multiple scoped monitors or channels referencing shared Connections (e.g., Grafana Payments + Grafana Infra).
        </p>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-medium">Create Activation</div>
          <select
            defaultValue=""
            onChange={(e) => {
              const preset = ACTIVATION_PRESETS.find((p) => p.label === e.target.value);
              if (!preset) return;
              setCategory(preset.category);
              setPluginType(preset.pluginType);
              setScopeJson(JSON.stringify(preset.scope, null, 2));
            }}
            className="rounded-lg bg-slate-950 border border-indigo-500/40 px-2.5 py-1 text-xs text-indigo-200"
          >
            <option value="">Load Preset Template...</option>
            {ACTIVATION_PRESETS.map((p) => (
              <option key={p.label} value={p.label}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Activation name"
            className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
          />
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value as "source" | "channel")}
            className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
          >
            <option value="source">Source</option>
            <option value="channel">Channel</option>
          </select>
          <input
            value={pluginType}
            onChange={(e) => setPluginType(e.target.value)}
            placeholder="grafana / http-monitor / telegram..."
            className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
          />
          <select
            value={connectionId}
            onChange={(e) => setConnectionId(e.target.value)}
            className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
          >
            <option value="">No shared connection</option>
            {connsQuery.data?.connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.pluginType})
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <input
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="Tags (comma separated)"
            className="flex-1 rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
          />
          <label className="flex items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={localOnlyLlm}
              onChange={(e) => setLocalOnlyLlm(e.target.checked)}
            />
            Local-Only LLM Privacy
          </label>
        </div>
        <textarea
          rows={2}
          value={scopeJson}
          onChange={(e) => setScopeJson(e.target.value)}
          className="w-full rounded-lg bg-slate-950 border border-slate-800 p-2.5 text-xs font-mono"
        />
        <button
          onClick={() => createMutation.mutate()}
          disabled={!name.trim() || createMutation.isPending}
          className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium"
        >
          Create Activation
        </button>
      </div>

      {testOutput && (
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 px-3.5 py-2 text-xs text-slate-200 font-mono">
          {testOutput}
        </div>
      )}

      <div className="space-y-2.5">
        {actsQuery.data?.activations.map((a) => (
          <div
            key={a.id}
            className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 flex flex-wrap items-center justify-between gap-3"
          >
            <div>
              <div className="flex items-center gap-2">
                <span className={`font-medium text-sm ${a.enabled ? "" : "text-slate-500 line-through"}`}>
                  {a.name}
                </span>
                <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                  {a.pluginType} · {a.category}
                </span>
                {a.localOnlyLlm && (
                  <span className="text-xs px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300">
                    Local-Only LLM
                  </span>
                )}
              </div>
              <div className="text-xs text-slate-400 mt-1">
                Tags: {a.tags.length > 0 ? a.tags.join(", ") : "none"} · Timeout: {a.timeoutMs}ms
              </div>
            </div>
            <div className="flex items-center gap-2">
              {a.category === "source" && (
                <button
                  onClick={() => testActMutation.mutate(a.id)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium"
                >
                  Test
                </button>
              )}
              <button
                onClick={() => toggleMutation.mutate({ id: a.id, enabled: !a.enabled })}
                title={a.enabled ? "Disable activation" : "Enable activation"}
                className={`p-1.5 rounded-lg text-xs ${
                  a.enabled
                    ? "bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                    : "bg-slate-800 text-slate-400 hover:text-slate-200"
                }`}
              >
                <Power className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => deleteActMutation.mutate(a.id)}
                title="Delete activation"
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-red-500/20 text-slate-400 hover:text-red-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function SchedulesView() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [cron, setCron] = useState("*/5 * * * *");
  const [mode, setMode] = useState<"anomaly_only" | "always_llm" | "digest">("anomaly_only");

  const schedQuery = useQuery({
    queryKey: ["schedules"],
    queryFn: () => apiRequest<{ schedules: Schedule[] }>("GET", "/api/schedules"),
  });

  const createMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/schedules", { name, cron, mode }),
    onSuccess: () => {
      setName("");
      void qc.invalidateQueries({ queryKey: ["schedules"] });
    },
  });

  const triggerMutation = useMutation({
    mutationFn: (id: string) => apiRequest("POST", `/api/schedules/${id}/trigger`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["schedules"] }),
  });

  const deleteSchedMutation = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `/api/schedules/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["schedules"] }),
  });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">Watch Schedules (BullMQ)</h2>
        <p className="text-sm text-slate-400">
          Automated sweeps. Healthy runs in <code>anomaly_only</code> mode finish in ~1–2s with 0 LLM tokens.
        </p>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 flex flex-wrap gap-2.5">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Schedule name (e.g. Prod 5m Sweep)"
          className="flex-1 min-w-44 rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
        />
        <input
          value={cron}
          onChange={(e) => setCron(e.target.value)}
          placeholder="*/5 * * * *"
          className="w-36 rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs font-mono"
        />
        <select
          value={mode}
          onChange={(e) => setMode(e.target.value as "anomaly_only" | "always_llm" | "digest")}
          className="rounded-lg bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
        >
          <option value="anomaly_only">Anomaly Only (0-token healthy)</option>
          <option value="digest">Scheduled Digest</option>
          <option value="always_llm">Always LLM</option>
        </select>
        <button
          onClick={() => createMutation.mutate()}
          disabled={!name.trim()}
          className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium"
        >
          Add Schedule
        </button>
      </div>

      <div className="space-y-2.5">
        {schedQuery.data?.schedules.map((s) => (
          <div
            key={s.id}
            className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 flex items-center justify-between gap-3"
          >
            <div>
              <div className="flex items-center gap-2">
                <span className="font-medium text-sm">{s.name}</span>
                <code className="text-xs px-2 py-0.5 rounded bg-slate-800 text-indigo-300">
                  {s.cron}
                </code>
                <span className="text-xs text-slate-400">{s.mode}</span>
              </div>
              <div className="text-xs text-slate-500 mt-1">
                Last run: {s.lastRunAt ? new Date(s.lastRunAt).toLocaleString() : "never"}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => triggerMutation.mutate(s.id)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium"
              >
                <Play className="h-3.5 w-3.5" /> Trigger Now
              </button>
              <button
                onClick={() => deleteSchedMutation.mutate(s.id)}
                title="Delete schedule"
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-red-500/20 text-slate-400 hover:text-red-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function RunHistoryView() {
  const runsQuery = useQuery({
    queryKey: ["runs"],
    queryFn: () =>
      apiRequest<{
        runs: Array<{
          id: string;
          mode: string;
          triggerSource: string;
          prompt: string | null;
          status: string;
          overallSeverity: Severity;
          durationMs: number | null;
          llmProvider: string | null;
          llmModel: string | null;
          tokenUsage: { totalTokens: number } | null;
          createdAt: string;
        }>;
      }>("GET", "/api/runs?limit=50"),
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-semibold">Run History</h2>
          <p className="text-sm text-slate-400">
            Audit trail of live, scheduled, and specific-time forensic runs with latency and LLM token usage.
          </p>
        </div>
        <button
          onClick={() => runsQuery.refetch()}
          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium"
        >
          Refresh
        </button>
      </div>

      <div className="space-y-2">
        {runsQuery.data?.runs.map((r) => (
          <div
            key={r.id}
            className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`px-2 py-0.5 rounded text-xs font-semibold uppercase border ${severityClasses(r.overallSeverity)}`}
                >
                  {r.overallSeverity}
                </span>
                <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300 uppercase">
                  {r.mode}
                </span>
                <span className="text-sm font-medium">{r.triggerSource}</span>
                <span className="text-xs text-slate-500 font-mono">{r.id.slice(0, 8)}</span>
              </div>
              {r.prompt && <p className="text-xs text-slate-300">{r.prompt}</p>}
            </div>
            <div className="text-right text-xs text-slate-400 space-y-0.5">
              <div>
                {r.durationMs !== null ? `${r.durationMs}ms` : r.status} ·{" "}
                {r.tokenUsage ? `${r.tokenUsage.totalTokens} tokens` : "0 LLM tokens"}
              </div>
              <div className="text-slate-500">{new Date(r.createdAt).toLocaleString()}</div>
            </div>
          </div>
        ))}
        {runsQuery.data?.runs.length === 0 && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-8 text-center text-sm text-slate-400">
            No runs recorded yet.
          </div>
        )}
      </div>
    </div>
  );
}

function GitOpsView() {
  const qc = useQueryClient();
  const [yamlText, setYamlText] = useState("");
  const [statusMsg, setStatusMsg] = useState("");

  const exportMutation = useMutation({
    mutationFn: () => apiRequest<{ yaml: string }>("GET", "/api/config/export"),
    onSuccess: (data) => {
      setYamlText(data.yaml);
      setStatusMsg("Exported current configuration (secrets safely replaced by env placeholders).");
    },
  });

  const importMutation = useMutation({
    mutationFn: () =>
      apiRequest<{
        summary: {
          connectionsCreated: number;
          connectionsUpdated: number;
          activationsCreated: number;
          activationsUpdated: number;
          schedulesCreated: number;
          schedulesUpdated: number;
        };
      }>("POST", "/api/config/import", { yaml: yamlText }),
    onSuccess: (data) => {
      const s = data.summary;
      setStatusMsg(
        `Applied YAML: Connections (+${s.connectionsCreated}/~${s.connectionsUpdated}), Activations (+${s.activationsCreated}/~${s.activationsUpdated}), Schedules (+${s.schedulesCreated}/~${s.schedulesUpdated}).`,
      );
      void qc.invalidateQueries();
    },
    onError: (err: Error) => setStatusMsg(`Import failed: ${err.message}`),
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xl font-semibold">GitOps YAML Import / Export</h2>
          <p className="text-sm text-slate-400">
            Export safe <code>moragheb.yaml</code> snapshots (without raw secrets) or paste YAML to idempotently upsert Connections, Activations, and Schedules.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => exportMutation.mutate()}
            className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium"
          >
            Export Current YAML
          </button>
          <button
            onClick={() => importMutation.mutate()}
            disabled={!yamlText.trim() || importMutation.isPending}
            className="px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium"
          >
            Apply YAML
          </button>
        </div>
      </div>

      {statusMsg && (
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 px-3.5 py-2.5 text-xs text-slate-200">
          {statusMsg}
        </div>
      )}

      <textarea
        rows={18}
        value={yamlText}
        onChange={(e) => setYamlText(e.target.value)}
        placeholder="Click 'Export Current YAML' or paste a moragheb.yaml config here..."
        className="w-full rounded-xl bg-slate-950 border border-slate-800 p-4 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
      />
    </div>
  );
}

function PluginCatalogView() {
  const catalogQuery = useQuery({
    queryKey: ["plugins"],
    queryFn: () =>
      apiRequest<{
        sources: Array<{
          type: string;
          displayName: string;
          version: string;
          description: string;
          requiresConnection: boolean;
          capabilities: {
            supportsLive: boolean;
            supportsHistorical: boolean;
            supportsDrillDownTools: boolean;
          };
        }>;
        channels: Array<{
          type: string;
          displayName: string;
          version: string;
          description: string;
          capabilities: {
            supportsOutbound: boolean;
            supportsInboundWebhook: boolean;
            supportsInboundPolling: boolean;
            supportsMessageEdit: boolean;
            supportsThreads: boolean;
          };
        }>;
      }>("GET", "/api/plugins"),
  });

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold">Installed Plugin Catalog</h2>
        <p className="text-sm text-slate-400">
          Built-in Source Plugins and Bidirectional Channel Plugins loaded by the Moragheb daemon.
        </p>
      </div>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
          Source Plugins ({catalogQuery.data?.sources.length ?? 0})
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {catalogQuery.data?.sources.map((p) => (
            <div key={p.type} className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-sm">{p.displayName}</span>
                <code className="text-xs px-2 py-0.5 rounded bg-slate-800 text-indigo-300">{p.type}</code>
              </div>
              <p className="text-xs text-slate-400">{p.description}</p>
              <div className="flex flex-wrap gap-1.5 pt-1 text-[11px]">
                {p.capabilities.supportsHistorical && (
                  <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300">Historical</span>
                )}
                {p.capabilities.supportsDrillDownTools && (
                  <span className="px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300">Stage 2 Tools</span>
                )}
                {p.requiresConnection && (
                  <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300">Shared Auth</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
          Bidirectional Channel Plugins ({catalogQuery.data?.channels.length ?? 0})
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {catalogQuery.data?.channels.map((p) => (
            <div key={p.type} className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-sm">{p.displayName}</span>
                <code className="text-xs px-2 py-0.5 rounded bg-slate-800 text-sky-300">{p.type}</code>
              </div>
              <p className="text-xs text-slate-400">{p.description}</p>
              <div className="flex flex-wrap gap-1.5 pt-1 text-[11px]">
                {p.capabilities.supportsInboundWebhook && (
                  <span className="px-2 py-0.5 rounded bg-sky-500/15 text-sky-300">Webhook</span>
                )}
                {p.capabilities.supportsInboundPolling && (
                  <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300">NAT Polling</span>
                )}
                {p.capabilities.supportsMessageEdit && (
                  <span className="px-2 py-0.5 rounded bg-amber-500/15 text-amber-300">Live Edits</span>
                )}
                {p.capabilities.supportsThreads && (
                  <span className="px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300">Threads</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
