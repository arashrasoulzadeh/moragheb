# Moragheb

**Moragheb** is a fast, extensible, LLM-powered watchdog platform that monitors infrastructure, observability stacks, logs, and web endpoints across three unified modes:

1. **Live (On-Demand)** — Instant parallel Stage 1 sweep + Stage 2 agentic LLM root-cause analysis via CLI, Web Dashboard, API, or Chat Channels.
2. **Scheduled** — Distributed BullMQ cron sweeps on Redis. Healthy intervals finish in ~1–2s with **0 LLM tokens**; anomalies automatically trigger Stage 2 root-cause investigation and deduplicated chat alerts.
3. **Specific-Time (Historical Forensics)** — Retroactive analysis over any `[from, to]` window, fusing direct historical queries (Grafana/Prometheus/Loki) with Moragheb's PostgreSQL snapshot archive for live-only monitors (HTTP probes).

---

## Core Architecture

- **3-Layer Resource & Auth Model**:
  1. **Plugin Types** (`grafana`, `http-monitor`, `logs`, `db-health`, `sentry`, `kubernetes`, `mcp-bridge`, `telegram`, `slack`, `discord`, `teams`)
  2. **Connections / Auth Profiles** — Reusable, AES-256-GCM encrypted credentials shared across multiple activations (rotate once, update everywhere; Redis-locked OAuth2 refresh & rate limits)
  3. **Plugin Activations** — Independent scoped monitors or chat channels referencing a Connection (`grafana-payments`, `grafana-infra`, `slack-payments`, etc.)
- **Hybrid Plugins**: Fast in-process TypeScript plugins + External MCP (`stdio` / Streamable HTTP) & polyglot Subprocess JSON-RPC 2.0 plugins (Python, Go, Rust, Bash).
- **Bidirectional Channels**: Telegram (Webhook + NAT-friendly Long-Polling), Slack (Block Kit + Events API), Discord (Embeds + Ed25519 Slash Commands), and Microsoft Teams (Adaptive Cards + Bot Framework).
- **Provider-Agnostic LLM + Guardrails**: Gemini, OpenAI, Anthropic, and local Ollama/OpenAI-compatible via Vercel AI SDK — with mandatory Secret/PII redaction, `localOnlyLlm` routing enforcement, read-only time-scoped drill-down tools, and bounded agent loops.

See full diagrams and specs in:
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [docs/PLUGIN_DEVELOPMENT.md](docs/PLUGIN_DEVELOPMENT.md)
- [docs/PHASES.md](docs/PHASES.md)

---

## Quick Start (Local Development)

### Developer shortcuts (Make)

Prerequisites: Node.js 22 recommended (minimum 20.19.0), pnpm 9.11.0, and GNU Make. Docker Compose is needed for persistent storage.

```bash
corepack enable
make install
make build
make demo
```

For persistent local development, run `make env`, configure the vault key in `.env` as described below, then run `make infra-up`, `make migrate`, and `make dev`.

Run `make help` for available targets, `make check` for type checking and tests, or `make docker-up` for the full Docker stack. See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines.

### Instant Zero-Docker Demo Mode

Want to try Moragheb in 10 seconds without PostgreSQL or Redis?

```bash
pnpm install && pnpm build
MORAGHEB_STORAGE=memory pnpm dev
# Daemon API:    http://localhost:4000
# Web Dashboard: http://localhost:5173
```

### 1. Start PostgreSQL 16 + Redis 7 (Production / Persistent Mode)

```bash
cp .env.example .env
# Generate a real 32-byte AES-256-GCM vault key for MORAGHEB_VAULT_KEY:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

docker compose -f docker/docker-compose.yml up -d postgres redis
```

*(Optional)* Add a live local **Grafana 11 + Loki 3 + Prometheus** sandbox:

```bash
docker compose -f docker/docker-compose.yml -f docker/docker-compose.dev.yml up -d
# Grafana: http://localhost:3000 (admin/admin, datasources: prom-main, loki-main)
```

### 2. Install, Build & Migrate

```bash
pnpm install
pnpm build
pnpm db:migrate
```

### 3. Run Daemon + Web Dashboard

*(Optional GitOps bootstrap)* Copy [moragheb.example.yaml](moragheb.example.yaml) to `moragheb.yaml` and set `MORAGHEB_CONFIG_FILE=./moragheb.yaml` in `.env` to auto-provision shared Connections, multi-scope Activations, Channels, and Schedules on startup.

```bash
pnpm dev
# Daemon API:    http://localhost:4000
# Web Dashboard: http://localhost:5173
```

### 4. Use the `moragheb` CLI

```bash
# Fast live Stage 1 sweep (0 LLM tokens)
pnpm --filter @moragheb/cli exec node dist/index.js check --tag payments

# Live agentic LLM investigation
pnpm --filter @moragheb/cli exec node dist/index.js ask "why is checkout returning 502?"

# Specific-time historical forensic postmortem
pnpm --filter @moragheb/cli exec node dist/index.js analyze \
  --from "2026-12-06T14:15:00Z" \
  --to "2026-12-06T14:45:00Z" \
  --prompt "what triggered the latency spike?"

# Scriptable JSON output
pnpm --filter @moragheb/cli exec node dist/index.js check --json
```

---

## Full-Stack Docker Deployment

```bash
docker compose -f docker/docker-compose.yml up -d --build
# Web Dashboard (Nginx + reverse proxy): http://localhost:8080
# Daemon API & Prometheus /metrics:      http://localhost:4000
```

---

## Verification & Testing

```bash
pnpm build       # Compile all 10 packages & apps via Turborepo
pnpm typecheck   # Strict TypeScript checks across workspace
pnpm test        # Run all Vitest unit, contract, API, and E2E suites
```

---

## Security & Operations Notes

- **Vault Key (`MORAGHEB_VAULT_KEY`)**: Must be a persistent 32-byte hex (64 chars) or base64 key stored in your secrets manager. All connection secrets are encrypted with AES-256-GCM using `connection.id` as Additional Authenticated Data (AAD).
- **API Auth (`MORAGHEB_API_KEY`)**: Set a strong random key in production; all `/api/*` endpoints verify `x-api-key` or `Authorization: Bearer <key>` using constant-time comparison.
- **Channel Allowlists**: Always configure `allowedChatIds` and `allowedUserIds` on Channel Activations alongside platform signing secrets (`webhookSecretToken`, `signingSecret`, `publicKeyHex`, or `inboundBearerSecret`).
- **Observability**: Scrape `GET /metrics` (Prometheus exposition format) and monitor `GET /health`.
