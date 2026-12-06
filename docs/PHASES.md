# Moragheb — Implementation Phases & Roadmap

This document tracks the phased delivery plan for **Moragheb**. Each phase has concrete deliverables, package scope, and exit criteria so human developers and AI agents can execute incrementally without breaking architectural invariants.

Status legend: `[x]` Done · `[-]` In Progress · `[ ]` Planned

---

## Phase 0 — Architecture & Agent Foundations `[x]`

**Goal:** Lock in system architecture, 3-layer auth/activation design, plugin contracts, and AI agent guidelines before writing code.

- [x] Initialize Git repository and connect `origin/main`
- [x] Author [AGENTS.md](../AGENTS.md), [CLAUDE.md](../CLAUDE.md), and [GEMINI.md](../GEMINI.md)
- [x] Document system topology, sequence flows, and DB schema in [docs/ARCHITECTURE.md](ARCHITECTURE.md)
- [x] Document Source Plugin, Channel Plugin, MCP/Subprocess, and Auth contracts in [docs/PLUGIN_DEVELOPMENT.md](PLUGIN_DEVELOPMENT.md)
- [x] Define phased delivery roadmap in `docs/PHASES.md`

---

## Phase 1 — Monorepo Scaffold, Database & Plugin SDK `[x]`

**Goal:** Establish the TypeScript workspace, infrastructure dependencies, encrypted auth vault, and core SDK contracts.

**Packages & Files:**
- Root workspace: `package.json`, `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, ESLint/Prettier, Vitest config
- `docker/docker-compose.yml`: PostgreSQL 16 + Redis 7
- `packages/db`:
  - Drizzle ORM schema & initial migrations (`connections`, `activations`, `schedules`, `runs`, `snapshots`, `incidents`, `channel_threads`, `notification_deliveries`)
  - Indexed time-range queries on `snapshots(activation_id, window_to DESC)` and `runs(created_at DESC)`
  - AES-256-GCM secret encryption/decryption helpers (`vault.ts`)
  - Redis client utilities (hot cache, circuit breaker state, OAuth2 refresh lock, incident cooldowns, Pub/Sub)
- `packages/plugin-sdk`:
  - Zod schemas and TypeScript interfaces for `TimeWindow`, `Signal`, `Finding`, `PluginTool`, `IncidentReport`, `SourcePlugin`, `ChannelPlugin`, and Connection/Auth types
  - Contract test harnesses (`runSourcePluginContractTests`, `runChannelPluginContractTests`)

**Exit Criteria:**
- `pnpm install`, `pnpm typecheck`, `pnpm build`, and `pnpm test` pass cleanly.
- `pnpm db:migrate` applies all tables and indexes against PostgreSQL 16 in Docker.
- AES-256-GCM vault round-trip and tamper-detection tests pass.

---

## Phase 2 — Core Watchdog Engine & Two-Stage LLM Investigator `[x]`

**Goal:** Build the fast, fault-isolated orchestration core, historical forensic fusion, redaction pipeline, and provider-agnostic LLM agent.

**Packages:**
- `packages/core`:
  - **Connection Manager**: resolves shared `connections`, decrypts secrets in memory, coordinates OAuth2/JWT refresh via Redis lock, enforces per-connection rate-limit buckets.
  - **Stage 1 Runner**: parallel `Promise.allSettled` fan-out across activations with per-activation `AbortSignal` timeouts, Redis circuit breakers, and snapshot persistence.
  - **Historical Fusion Engine**: dispatches `[from, to]` directly to `supportsHistorical: true` plugins and automatically hydrates archived PostgreSQL snapshots for `supportsHistorical: false` plugins.
  - **Secret / PII Redactor**: strips bearer tokens, API keys, passwords, and custom patterns prior to LLM prompts; enforces `localOnly` routing policy.
  - **Stage 2 LLM Investigator**: Vercel AI SDK (`ai`) integration supporting `@ai-sdk/google`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, and `@ai-sdk/openai-compatible` (Ollama/vLLM/OpenRouter) with bounded `maxSteps`, token budgets, read-only time-scoped drill-down tools, and structured `IncidentReport` output + streaming events.
  - **Incident Correlator & Dedup Router**: fingerprinting, Redis cooldown suppression, severity escalation detection, and channel target resolution.

**Exit Criteria:**
- Deterministic Vitest tests verify: Stage 1 timeout isolation, Redis circuit breaker open/half-open/close, 0-LLM-token exit for healthy scheduled runs, historical fusion, redaction of secrets, `localOnly` enforcement, mocked LLM multi-step tool loop, and alert cooldown deduplication.

---

## Phase 3 — Flagship Source Plugins & Hybrid External Bridge `[x]`

**Goal:** Deliver production-ready built-in plugins and prove external polyglot plugin extensibility.

**Packages:**
- `packages/plugins/grafana` *(Flagship)*:
  - Shared Connection auth (`service_account` bearer token, API key, basic auth, OAuth2, custom headers/CA).
  - Multiple independent Activations scoped by dashboard UIDs, alert folders/labels, datasource UIDs, and tags.
  - Stage 1: firing/pending Unified Alerts, configured health PromQL/LogQL checks, deploy annotations.
  - Stage 2 read-only tools: `grafana_list_dashboards`, `grafana_query_prometheus` (auto-downsampled), `grafana_query_loki` (line-capped), `grafana_get_annotations` — all hard-scoped to `TimeWindow` with Grafana Explore deep links.
- `packages/plugins/http-monitor`:
  - Fast parallel HTTP/HTTPS endpoint checks (status code, latency, JSON/text assertions, TLS certificate expiry).
  - Validates live-only plugin (`supportsHistorical: false`) seamlessly fusing with PostgreSQL snapshot archive in forensic mode.
- `packages/plugins/mcp-bridge`:
  - Connects external MCP servers (`stdio` and Streamable HTTP) and custom subprocess JSON-RPC 2.0 scripts (Python, Go, Rust, Bash).
  - Strict timeout, stdout byte cap, and read-only tool allowlisting.

**Exit Criteria:**
- All three Source Plugins pass `@moragheb/plugin-sdk` contract tests.
- Mocked integration tests confirm multi-activation shared Grafana auth and cross-plugin correlation (Grafana + HTTP Monitor + sample subprocess plugin).

---

## Phase 4 — Bidirectional Channel Plugins `[x]`

**Goal:** Enable both formatted alert delivery and interactive ChatOps (`/check`, `/ask`, `/analyze`, thread follow-ups) across all four target chat platforms.

**Packages:**
- `packages/channels`:
  - **Channel Gateway**: signature/token verification, `allowedChannels` & `allowedUsers` allowlists, Redis rate limits, command parser, and `channel_threads -> incident_id` context manager.
  - **Telegram Plugin**: Webhook + Long-Polling mode (no public URL needed), MarkdownV2 formatting, live message edits, inline buttons, thread/reply follow-ups.
  - **Slack Plugin**: Events API + Socket Mode, Block Kit incident cards, live updates, thread follow-ups.
  - **Discord Plugin**: Slash commands / Gateway, color-coded Embeds, thread follow-ups.
  - **Microsoft Teams Plugin**: Outbound Workflows Webhook Adaptive Cards + optional Bot Framework inbound handler.

**Exit Criteria:**
- All four Channel Plugins pass `runChannelPluginContractTests`.
- Unit tests verify invalid signatures and unauthorized users/channels are rejected before reaching Core.

---

## Phase 5 — Daemon API, SSE Streaming & BullMQ Scheduler `[x]`

**Goal:** Expose the production HTTP/SSE control plane and horizontally scalable background scheduling/worker runtime.

**Packages:**
- `apps/daemon`:
  - Fastify 5 REST API:
    - `/api/connections` (CRUD + `/test`, never returns raw secrets)
    - `/api/activations` (CRUD + `/test` + enable/disable)
    - `/api/schedules` (CRUD + manual trigger)
    - `/api/runs` (`POST /check`, `POST /ask`, `POST /analyze`, `GET /:id`, `GET /:id/stream` via SSE)
    - `/api/incidents` (list, detail, acknowledge, resolve, thread follow-up)
    - `/webhooks/channels/:activationId` (inbound chat webhooks)
    - `/health` and `/metrics`
  - BullMQ workers & repeatable cron scheduler backed by Redis 7.
  - Redis Pub/Sub event bridge so API replicas stream live progress from any worker replica.
  - API key / team auth middleware for v1.

**Exit Criteria:**
- Integration tests verify full lifecycle via HTTP API + BullMQ: create Connection -> create multiple Activations -> trigger live/scheduled/forensic run -> stream SSE events -> persist incident & delivery log.

---

## Phase 6 — CLI & Web Dashboard `[x]`

**Goal:** Deliver fast terminal and browser workflows for live triage, historical forensics, and zero-friction plugin/auth management.

**Packages:**
- `apps/cli` (`moragheb`):
  - `moragheb check [--tag ...] [--activation ...]`
  - `moragheb ask "<question>" [--tag ...]` (live streaming output)
  - `moragheb analyze --from "<iso>" --to "<iso>" [--prompt "..."]`
  - `moragheb connections list|test`, `moragheb activations list|test`, `moragheb schedules list`
  - `--json` flag for scripting and CI pipelines.
- `apps/web` (React 19 + Vite + Tailwind CSS + TanStack Query):
  - **Live & Forensic Command Center**: ask bar, live/specific-time mode toggle, real-time Stage 1 plugin badges, live Stage 2 tool-call trace, and rendered `IncidentReport` with deep links.
  - **Incidents & Follow-Ups**: filterable feed, timeline view, acknowledge/resolve actions, conversational follow-up input.
  - **Connections / Auth Vault**: manage shared auth profiles (Grafana, Slack, Telegram, LLMs) with test button and one-click credential rotation.
  - **Activations, Schedules & Channels**: visual forms generated/validated from plugin Zod schemas.

**Exit Criteria:**
- `apps/cli` and `apps/web` build cleanly (`pnpm build`) and exercise live, scheduled, and specific-time workflows end-to-end against `apps/daemon`.

---

## Phase 7 — Dev Sandbox, E2E Verification & Production Hardening `[x]`

**Goal:** Validate real-world observability scenarios end-to-end and polish deployment ergonomics.

**Deliverables:**
- `docker/docker-compose.dev.yml`: adds local Grafana + Loki + Prometheus + a sample service with toggleable fault injection (500 errors, latency spikes, noisy logs).
- Automated E2E test suite verifying:
  1. Fast healthy scheduled sweep (`< 2s`, `0` LLM tokens).
  2. Synthetic outage -> Stage 1 anomaly -> Stage 2 Grafana Loki/PromQL drill-down -> deduplicated chat alert.
  3. Specific-time forensic query fusing Grafana historical data + archived HTTP monitor snapshots.
- Production `Dockerfile`s for `daemon` and `web`, backup/key-rotation runbook, and final `README.md` quickstart.

---

## Phase 8 — Real-Time SSE Streaming UX & NAT-Friendly Channel Polling `[x]`

**Goal:** Deliver live real-time progress across Web UI, CLI, and bidirectional chat channels without requiring public webhooks.

**Deliverables:**
- `apps/daemon`:
  - `async: true` mode on `/api/runs/check`, `/api/runs/ask`, and `/api/runs/analyze` returning `202 Accepted` with `{ runId, streamUrl }` and enriched `run.completed` SSE payloads.
  - `ChannelPollingManager` (`channel-poller.ts`) automatically starting/stopping NAT-friendly outbound polling listeners (e.g., Telegram `getUpdates` when `enablePolling: true`) on startup and activation CRUD changes.
  - Live chat message progress edits (`updateMessage`) during Stage 1 & Stage 2 execution, plus Stage 1 summary responses for `/check` commands.
- `apps/cli`: `--stream` SSE mode on `check`, `ask`, and `analyze` rendering live Stage 1 activation badges and Stage 2 LLM tool calls.
- `apps/web`: Command Center live SSE investigation stream displaying real-time activation completions and LLM tool calls before rendering the final `IncidentReport`.

---

## Phase 9 — Log Collector Plugin & GitOps `moragheb.yaml` Bootstrap `[x]`

**Goal:** Add first-class local file and Docker container log monitoring alongside declarative GitOps configuration bootstrapping.

**Deliverables:**
- `packages/plugins/logs`: Tail-bounded local log file reader + Docker Engine Unix socket/HTTP log collector with historical `[from, to]` filtering, regex error/ignore matching, and source-allowlisted `logs_search_pattern` Stage 2 tool.
- `apps/daemon/src/bootstrap.ts`: Idempotent `MORAGHEB_CONFIG_FILE` YAML loader with `${ENV_VAR:-default}` secret interpolation directly into the AES-256-GCM vault, wiring shared Connections by `connectionName`.
- `moragheb.example.yaml`: Ready-to-customize multi-activation production example.

---

## Phase 10 — PostgreSQL & Redis Health Plugin + GitOps Export/Import UI `[x]`

**Goal:** Expand native infrastructure monitoring to databases/caches and make GitOps configuration management self-service from API and Web UI.

**Deliverables:**
- `packages/plugins/db-health`: Monitors PostgreSQL (query latency, connection saturation ratio, long-running/lock-blocked queries, read-only `db_pg_slow_queries` tool) and Redis (`PING` latency, `used_memory/maxmemory`, blocked clients, evictions, read-only `db_redis_info` tool).
- `apps/daemon`: Added `GET /api/config/export` (safe secret-placeholder YAML export) and `POST /api/config/import` (live idempotent upsert + BullMQ/polling re-sync).
- `apps/web`: Added **Run History** audit view (latency + LLM token usage) and **GitOps YAML** export/import view.

---

## Phase 11 — Sentry Plugin, CLI GitOps Commands & GitHub Actions CI `[x]`

**Goal:** Add first-class Sentry error tracking correlation, CLI YAML import/export, and continuous integration on GitHub.

**Deliverables:**
- `packages/plugins/sentry`: Shared Sentry org Connection powering per-project Activations, historical `[from, to]` issue queries, event/user spike detection, deep links, and read-only `sentry_get_issue_latest_event` + `sentry_search_issues` Stage 2 tools.
- `apps/cli`: Added `moragheb config export [--out <file>]` and `moragheb config import <file>`.
- `.github/workflows/ci.yml`: Automated Node 22 + pnpm CI pipeline running `pnpm build`, `pnpm typecheck`, and `pnpm test`.

---

## Phase 12 — Kubernetes Plugin & Web Dashboard Catalog/CRUD Polish `[x]`

**Goal:** Add native Kubernetes cluster & pod health monitoring and complete self-service CRUD and plugin discovery in the Web Dashboard.

**Deliverables:**
- `packages/plugins/kubernetes`: Shared Kubernetes cluster Connection powering per-namespace/label Activations, pod CrashLoopBackOff/OOMKilled/restart monitoring, Warning event correlation, and namespace-locked `k8s_get_pod_logs` + `k8s_list_events` Stage 2 tools.
- `apps/web`: Added live **Plugin Catalog** view with capability badges (`Historical`, `Stage 2 Tools`, `Webhook`, `NAT Polling`, `Live Edits`, `Threads`) plus Enable/Disable toggle, Test, and Delete actions across Connections, Activations, and Schedules.

---

## Phase 13 — Notification Delivery Audit Trail, Zero-Docker Mode & Guided Presets `[x]`

**Goal:** Complete operational auditability for outbound alerts and eliminate onboarding friction for local development and Web UI setup.

**Deliverables:**
- `packages/core` & `apps/daemon`: Persisted every outbound channel delivery outcome (`status`, `externalMessageId`, `externalThreadId`, `error`, `sentAt`) into `notification_deliveries` and exposed `GET /api/incidents/:id/deliveries`.
- `apps/daemon`: Added opt-in `MORAGHEB_STORAGE=memory` mode so developers can launch `MORAGHEB_STORAGE=memory pnpm dev` instantly without Docker/Postgres/Redis.
- `apps/web`: Added 13 Connection preset templates and 11 Activation preset templates (`apps/web/src/presets.ts`) for one-click JSON scaffolding.
