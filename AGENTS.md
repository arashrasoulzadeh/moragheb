# AGENTS.md — Moragheb Engineering & AI Agent Guide

This file is the **single source of truth** for AI coding agents and human contributors working on **Moragheb**.

For full system diagrams, sequence flows, and database design, read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
For building Source Plugins, Channel Plugins, MCP bridges, or Auth Connections, read [docs/PLUGIN_DEVELOPMENT.md](docs/PLUGIN_DEVELOPMENT.md).
For the phased implementation roadmap and exit criteria, read [docs/PHASES.md](docs/PHASES.md).

---

## 1. What Moragheb Is

**Moragheb** is a fast, extensible, LLM-powered watchdog platform that monitors infrastructure, observability stacks, logs, and web endpoints across three modes:

1. **Live (On-Demand)** — Instant parallel sweep + streaming LLM root-cause analysis via CLI, Web Dashboard, API, or Chat Channels.
2. **Scheduled** — Distributed cron/interval sweeps via BullMQ. Fast deterministic Stage 1 rules run in ~1–2s with **0 LLM tokens** when healthy; Stage 2 LLM investigation triggers automatically on anomalies or scheduled digests.
3. **Specific-Time (Historical Forensic)** — Retroactive analysis over an arbitrary `[from, to]` window, fusing direct historical queries (e.g., Grafana/Loki/Prometheus) with Moragheb's PostgreSQL snapshot archive for live-only monitors (e.g., HTTP probes).

---

## 2. Tech Stack & Monorepo Structure

- **Runtime & Language**: Node.js 22+ (ESM), TypeScript 5 (`strict: true`), `pnpm` workspaces + Turborepo.
- **API & Streaming**: Fastify 5 + Server-Sent Events (SSE) / Redis Pub/Sub.
- **Scheduling & Queues**: BullMQ on Redis 7.
- **Database**: PostgreSQL 16 + Drizzle ORM (JSONB snapshots + indexed time-range queries).
- **LLM Layer**: Vercel AI SDK (`ai`) — provider-agnostic (`@ai-sdk/google`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible` for Ollama/vLLM/OpenRouter).
- **Validation**: Zod (single source of truth for configs, SDK contracts, API payloads, and structured LLM outputs).
- **Frontend**: React 19 + Vite + Tailwind CSS + TanStack Query.
- **CLI**: Commander + streaming terminal renderer + `--json` output mode.
- **Testing & Logging**: Vitest + Pino structured JSON logging.

```text
moragheb/
├── apps/
│   ├── daemon/                 # Fastify API, SSE live stream, Channel Gateway, BullMQ workers/scheduler
│   ├── web/                    # React + Vite dashboard
│   └── cli/                    # `moragheb` CLI binary
├── packages/
│   ├── core/                   # Orchestrator, TimeWindow engine, Stage 1 rules, Stage 2 LLM agent, redactor, dedup
│   ├── plugin-sdk/             # Public SDK interfaces, Zod schemas, Connection/Auth types, MCP/subprocess protocol, test harness
│   ├── db/                     # Drizzle schema, PostgreSQL migrations, AES-256-GCM vault helpers, Redis clients
│   ├── channels/               # Bidirectional Channel Plugins: Telegram, Slack, Discord, Microsoft Teams
│   └── plugins/
│       ├── grafana/            # Flagship Source Plugin: Alerts, Dashboards, PromQL, Loki LogQL, Annotations
│       ├── http-monitor/       # Fast Website/API uptime, latency, status, TLS cert checks
│       └── mcp-bridge/         # External MCP server (stdio/HTTP) & subprocess JSON-RPC host
├── docs/
│   ├── ARCHITECTURE.md         # System topology, flow diagrams, data model
│   ├── PLUGIN_DEVELOPMENT.md   # Contract & guide for writing plugins and auth providers
│   └── PHASES.md               # Phased implementation roadmap & exit criteria
└── docker/
    ├── docker-compose.yml      # Postgres 16, Redis 7, Daemon, Web
    └── docker-compose.dev.yml  # Adds local Grafana + Loki + Prometheus sandbox
```

---

## 3. Core Architectural Invariants (Do Not Violate)

### 3.1 Three-Layer Plugin & Auth Model
Never embed raw credentials directly inside a plugin instance configuration. Always enforce:
1. **Plugin Type (`plugin_types`)** — Installed code/blueprint (`grafana`, `http-monitor`, `slack`, `mcp-bridge`).
2. **Connection / Auth Profile (`connections`)** — Reusable, AES-256-GCM encrypted credentials & base endpoint (e.g., `prod-grafana-auth`, `company-slack-app`, `gemini-prod`). One Connection can be shared by many Activations. Token refresh (OAuth2/JWT) and rate-limit buckets are coordinated centrally via Redis at the Connection level.
3. **Plugin Activation (`activations`)** — A scoped monitor or channel binding referencing `connection_id` (e.g., `grafana-payments`, `grafana-infra`, `slack-payments`) with its own dashboards, queries, tags, schedules, and routing rules.

### 3.2 Two Plugin Categories
- **Source Plugins** (collect telemetry & provide Stage 2 drill-down tools): `grafana`, `http-monitor`, `mcp-bridge`, custom subprocess plugins.
- **Channel Plugins** (bidirectional human interfaces): `telegram`, `slack`, `discord`, `teams`. Must support outbound formatted reports/live edits AND optional inbound commands (`/check`, `/ask`, `/analyze`) + thread follow-ups mapped to `incident_id`.

### 3.3 Speed & Fault Isolation (Stage 1)
- Always fan out plugin executions in parallel with `Promise.allSettled`.
- Every plugin call MUST have a strict `AbortSignal` timeout (default 5s) and Redis circuit breaker. A hung or broken plugin must emit a `plugin_unhealthy` finding and NEVER block or fail the overall sweep.
- Scheduled runs with zero `warning`/`critical` findings MUST exit after Stage 1 without calling any LLM (unless explicitly configured as `mode: "digest"` or `mode: "always_llm"`).

### 3.4 LLM Safety, Privacy & Cost Guardrails (Stage 2)
- **Redaction is mandatory:** All logs, headers, payloads, and signal metadata MUST pass through `packages/core/src/redactor` before entering any LLM prompt.
- **Local-only routing:** Honor `localOnly: true` on any Activation or Connection — never route its data to cloud LLM providers.
- **Read-only drill-down tools:** Every tool exposed to Stage 2 LLM MUST be strictly read-only, bounded in output size (line/series caps + downsampling), and hard-scoped to the run's `TimeWindow` (plus configured pre-window margin).
- **Bounded agent loops:** Always enforce `maxSteps` (default 6) and a per-run token budget.
- **Structured outputs:** Stage 2 MUST return a Zod-validated `IncidentReport` with deep-link evidence references whenever available.

### 3.5 Unified `TimeWindow` & Historical Fusion
- Every `collect(ctx, window)` and drill-down tool accepts a normalized `TimeWindow` (`{ mode, from, to }`).
- In `historical` mode, plugins with `supportsHistorical: true` query the upstream system directly for `[from, to]`; plugins with `supportsHistorical: false` automatically read archived Stage 1 snapshots from PostgreSQL for `[from, to]`.

### 3.6 Security & Channel Access Control
- Encrypt all `connections.secret_payload` at rest using AES-256-GCM; never log decrypted tokens or return secrets from API endpoints.
- Every inbound Channel Plugin handler MUST verify cryptographic signatures/tokens and enforce `allowedChannels` / `allowedUsers` allowlists + Redis rate limits before invoking the Orchestrator.

---

## 4. Coding & Quality Conventions

- **TypeScript**: Strict mode, explicit return types on exported functions, no `any` (use `unknown` + Zod parsing at boundaries).
- **ESM**: Use native ESM imports; follow workspace package naming `@moragheb/<pkg>`.
- **Error Handling**: Never swallow errors silently. Use typed domain errors with `{ cause }` and structured Pino logs containing `runId`, `activationId`, `connectionId`, and `pluginType` (never raw secrets).
- **Validation**: Validate all external inputs (HTTP requests, plugin configs, MCP/subprocess JSON-RPC responses, webhook payloads, LLM structured output) with Zod.
- **Database**: All schema changes go through Drizzle migrations in `packages/db`. Never write unindexed queries against `snapshots` or `runs` time ranges.
- **Tests**: Write unit and contract tests in Vitest alongside each package:
  - Test Stage 1 rules, circuit breakers, redactor, dedup cooldowns, and historical fusion deterministically with mocks.
  - Every new Source or Channel plugin MUST pass the `@moragheb/plugin-sdk` contract test suite.

---

## 5. Common Commands (Once Scaffolded)

```bash
pnpm install              # Install workspace dependencies
pnpm dev                  # Start daemon + web in watch mode
pnpm build                # Build all packages & apps via Turborepo
pnpm test                 # Run Vitest unit & contract test suites
pnpm typecheck            # Run TypeScript checks across workspace
pnpm lint                 # Lint all packages
pnpm db:migrate           # Apply PostgreSQL Drizzle migrations
docker compose -f docker/docker-compose.yml up -d
```

---

## 6. Agent Workflow Rules

- Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before making structural or schema changes.
- Read [docs/PLUGIN_DEVELOPMENT.md](docs/PLUGIN_DEVELOPMENT.md) before creating or modifying any plugin or auth provider.
- Keep changes modular and strictly aligned with the package boundaries above (e.g., `packages/core` must never import Fastify or React; `packages/plugin-sdk` must remain lightweight with zero DB/Redis dependencies).
- Run `pnpm typecheck` and `pnpm test` after code changes and report exact verification results.
