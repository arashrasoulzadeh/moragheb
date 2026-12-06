# Moragheb — Plugin & Auth Development Guide

This guide defines the exact contracts for building **Source Plugins**, **Channel Plugins**, **External MCP/Subprocess Plugins**, and **Auth Connections** in `@moragheb/plugin-sdk`.

---

## 1. The 3-Layer Separation Rule

Every plugin cleanly separates:
1. **`connectionSchema` & `secretSchema`** (Auth Vault layer) — Base URL, auth type (`bearer`, `api_key`, `basic`, `oauth2`, `custom_headers`, `mtls`, `none`), tokens, TLS certs. Shared across multiple activations.
2. **`activationSchema`** (Scope layer) — Specific dashboards, folder UIDs, PromQL/LogQL queries, URLs to watch, chat channel IDs, tags, thresholds.
3. **Runtime Logic** — `testConnection()`, `collect()`, `evaluate()`, `tools[]` (for Source Plugins), or `sendReport()` / `startInbound()` (for Channel Plugins).

---

## 2. Source Plugin Contract (`SourcePlugin`)

```ts
export interface TimeWindow {
  mode: "live" | "scheduled" | "historical";
  from: string; // ISO-8601 UTC
  to: string;   // ISO-8601 UTC
}

export interface SourcePlugin<TConn, TSecret, TScope> {
  manifest: {
    type: string;                  // e.g. "grafana", "http-monitor"
    version: string;
    category: "source";
    displayName: string;
    requiresConnection: boolean;
    capabilities: {
      supportsLive: boolean;
      supportsHistorical: boolean; // If false, core falls back to Postgres snapshots
      supportsDrillDownTools: boolean;
    };
  };

  connectionSchema: z.ZodType<TConn>;
  secretSchema: z.ZodType<TSecret>;
  activationSchema: z.ZodType<TScope>;

  testConnection(ctx: ConnectionContext<TConn, TSecret>): Promise<HealthCheckResult>;

  /** Stage 1: Fast telemetry collection bounded by ctx.signal (AbortSignal). */
  collect(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    window: TimeWindow
  ): Promise<CollectResult>;

  /** Stage 1: Fast deterministic rule checks (pure, synchronous or sub-10ms). */
  evaluate(
    signals: Signal[],
    scope: TScope
  ): Finding[];

  /** Stage 2: Read-only drill-down tools exposed to the LLM investigator. */
  getTools?(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    window: TimeWindow
  ): PluginTool[];
}
```

### Source Plugin Rules
- **Respect `ctx.signal`**: Pass `ctx.signal` to every `fetch()` or child process so timeouts cancel immediately.
- **Keep Stage 1 compact**: Return summarized metrics, firing alerts, and capped error counts — never dump megabytes of raw logs in `collect()`. Save raw log drill-downs for Stage 2 tools.
- **Hard-scope Stage 2 tools**: Enforce `[window.from - margin, window.to]` inside tool handlers so the LLM cannot accidentally scan 30 days of logs.
- **Deep links**: Whenever possible, attach a `deepLink` URL (e.g., Grafana Explore link pre-filled with the exact query and time range) to `Signal` and `Finding` objects.
- **Read-only guarantee**: Stage 2 tools MUST NEVER mutate external systems (no POST/PUT/DELETE mutations, restarts, or alert silencing).

---

## 3. Channel Plugin Contract (`ChannelPlugin`)

```ts
export interface ChannelPlugin<TConn, TSecret, TScope> {
  manifest: {
    type: string;                  // e.g. "telegram", "slack", "discord", "teams"
    version: string;
    category: "channel";
    displayName: string;
    capabilities: {
      supportsOutbound: boolean;
      supportsInboundWebhook: boolean;
      supportsInboundPolling: boolean; // Long-polling / Socket Mode / Gateway
      supportsMessageEdit: boolean;    // Live progress updates
      supportsThreads: boolean;        // Follow-up questions on incidents
    };
  };

  connectionSchema: z.ZodType<TConn>;
  secretSchema: z.ZodType<TSecret>;
  activationSchema: z.ZodType<TScope>;

  testConnection(ctx: ConnectionContext<TConn, TSecret>): Promise<HealthCheckResult>;

  sendReport(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    payload: OutboundReport
  ): Promise<{ externalMessageId: string; externalThreadId?: string }>;

  updateMessage?(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    externalMessageId: string,
    payload: OutboundProgress | OutboundReport
  ): Promise<void>;

  /** Verify signature/token & normalize incoming webhook payload into InboundCommand. */
  handleWebhook?(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    req: RawWebhookRequest
  ): Promise<InboundEvent | null>;

  /** Start outbound polling/gateway loop for private networks without public URLs. */
  startListener?(
    ctx: ActivationContext<TConn, TSecret, TScope>,
    onEvent: (event: InboundEvent) => Promise<void>
  ): Promise<{ stop: () => Promise<void> }>;
}
```

### Channel Plugin Rules
- **Verify before parse**: Always verify platform signatures (`X-Slack-Signature`, Discord Ed25519, Telegram secret token header, Bot Framework JWT) before parsing commands.
- **Allowlist enforcement**: Only accept inbound events from configured `allowedChatIds` / `allowedUserIds` (handled centrally by Channel Gateway + validated by plugin).
- **Graceful formatting**: Respect platform message length limits (e.g., Telegram 4096 chars, Discord embed limits, Slack Block Kit limits) and link back to the Web UI incident URL for full timelines.

---

## 4. External Plugins (MCP & Subprocess JSON-RPC)

Teams can integrate plugins in **any language** via `packages/plugins/mcp-bridge`:

1. **MCP Server Mode**
   - Connects via `stdio` or `Streamable HTTP` to any Model Context Protocol server.
   - Maps configured MCP tool calls to Stage 1 health checks and exposes allowlisted read-only MCP tools to Stage 2 LLM (write/destructive MCP tools are denied by default unless explicitly allowlisted as safe read-only).
2. **Subprocess JSON-RPC Mode**
   - Spawns a local executable/script per invocation (or pooled worker) speaking line-delimited JSON-RPC 2.0 over stdin/stdout:
     - `moragheb.healthCheck`
     - `moragheb.collect` (receives `{ window, scope, authHeaders }`)
     - `moragheb.invokeTool` (receives `{ toolName, args, window }`)
   - Enforces strict wall-clock timeout and stdout byte cap (default 1 MB).

---

## 5. Plugin Checklist Before Merging

- [ ] Zod schemas defined for Connection, Secret, and Activation scope.
- [ ] Secrets are never logged or returned in signals/errors.
- [ ] `AbortSignal` propagation verified in timeout unit test.
- [ ] `supportsHistorical` behavior tested for both `live` and `historical` `TimeWindow`.
- [ ] Passes `@moragheb/plugin-sdk` contract test helper (`runSourcePluginContractTests` / `runChannelPluginContractTests`).
