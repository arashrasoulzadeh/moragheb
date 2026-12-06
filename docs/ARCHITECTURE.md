# Moragheb — System Architecture

This document is the authoritative architectural reference for **Moragheb**, including system topology, execution flows, hybrid plugin runtime, bidirectional channels, and the 3-layer auth/activation data model.

---

## 1. High-Level System & Scaling Topology

Moragheb separates the **Control Plane** (Fastify API, SSE streaming, Channel Gateway) from the **Execution Workers** (BullMQ scheduler, parallel plugin runners, LLM investigator) using **PostgreSQL 16** and **Redis 7**. Everything can run on a single host via Docker Compose or scale horizontally across multiple worker replicas.

```mermaid
flowchart TD
    subgraph Clients["Clients & Channels"]
        CLI["CLI (moragheb)"]
        WEB["Web Dashboard (React + Vite)"]
        CHANS["Bidirectional Channels (Telegram, Slack, Discord, Teams)"]
    end

    subgraph ControlPlane["Daemon Control Plane (Fastify 5)"]
        REST["REST API"]
        SSE["SSE Live Event Stream"]
        GW["Channel Gateway (Auth, Normalize, Format)"]
    end

    subgraph DataPlane["State & Coordination"]
        REDIS["Redis 7 (BullMQ, Cache, Circuit Breakers, Cooldowns, Pub/Sub)"]
        PG["PostgreSQL 16 (Connections, Activations, Snapshots, Runs, Incidents)"]
    end

    subgraph Workers["Watchdog Workers (Horizontally Scalable)"]
        SCHED["BullMQ Cron Scheduler"]
        ORCH["Watchdog Orchestrator"]
        VAULT["Auth Vault & Connection Pool"]
        HOST["Hybrid Plugin Host"]
        AGENT["Stage 2 LLM Investigator (Vercel AI SDK)"]
        ROUTER["Incident Dedup & Channel Router"]
    end

    subgraph External["External Systems"]
        SRCS["Targets (Grafana, Loki, Sites, MCP Servers, Scripts)"]
        LLMS["LLMs (Gemini, OpenAI, Anthropic, Ollama)"]
    end

    CLI --> REST
    CLI --> SSE
    WEB --> REST
    WEB --> SSE
    CHANS <--> GW

    REST --> PG
    REST --> REDIS
    GW <--> REDIS
    GW --> PG
    REDIS -->|"Pub/Sub Stream"| SSE

    SCHED --> REDIS
    REDIS -->|"Job Queue"| ORCH
    ORCH --> VAULT
    VAULT --> PG
    VAULT --> REDIS
    ORCH --> HOST
    HOST <--> SRCS
    ORCH --> PG
    ORCH --> REDIS
    ORCH --> AGENT
    AGENT <--> LLMS
    AGENT <-->|"Bounded Read-Only Drill-Down"| HOST
    AGENT --> ROUTER
    ROUTER --> PG
    ROUTER --> REDIS
    ROUTER --> GW
```

---

## 2. Two-Stage Analysis Flow (Live vs. Scheduled)

Stage 1 prioritizes **speed and zero LLM cost** for healthy intervals. Stage 2 activates on anomalies, explicit live questions, or historical forensic requests.

```mermaid
sequenceDiagram
    autonumber
    actor Trigger as User (CLI/Web/Chat) or Cron
    participant Orch as Orchestrator
    participant Vault as Auth Vault (Postgres + Redis)
    participant Plugins as Enabled Activations (Parallel)
    participant Redis as Redis (Cache & Cooldowns)
    participant Redact as Secret/PII Redactor
    participant LLM as LLM Investigator (Stage 2)
    participant Channels as Telegram / Slack / Discord / Teams

    Trigger->>Orch: Start Run (mode, timeWindow, scope/tags, optional prompt)
    Orch->>Vault: Resolve shared Connections (decrypted / OAuth2 refreshed once)
    par Parallel Fan-Out (per-activation timeout e.g. 5s + circuit breaker)
        Orch->>Plugins: collect(authCtx, timeWindow) + evaluateRules()
    end
    Plugins-->>Orch: Normalized Signals + Findings + Latency
    Orch-->>Trigger: Stream Stage 1 Status Badges (SSE / Message Edit)

    alt Scheduled Mode AND All Activations Healthy
        Orch->>Redis: Update health cache
        Note over Orch: Persist compact snapshot to PostgreSQL and exit (0 LLM tokens)
    else Anomalies Found OR Live Ask OR Historical Mode
        Orch->>Redact: Strip tokens, keys, PII; enforce localOnly routing
        Redact-->>LLM: Compact Cross-Plugin Context + Read-Only Scoped Tools
        loop Up to maxSteps (default 6) within token budget
            LLM->>Plugins: Tool Call (e.g. grafana_query_loki, grafana_query_prometheus)
            Plugins-->>LLM: Bounded, downsampled telemetry
            LLM-->>Trigger: Stream tool progress & reasoning
        end
        LLM-->>Orch: Structured IncidentReport (root cause, timeline, evidence, actions)
        Orch->>Redis: Check incident fingerprint cooldown
        alt New Incident OR Cooldown Expired OR Severity Escalated
            Orch->>Channels: Dispatch formatted cards (parallel)
        else Duplicate Active Incident
            Note over Orch: Link run to active incident, suppress alert storm
        end
        Orch-->>Trigger: Final IncidentReport
    end
```

---

## 3. Specific-Time (Historical Forensic) Fusion Flow

When investigating a historical range `[from, to]`, Moragheb fuses direct historical queries from time-series/log backends with archived Stage 1 snapshots for live-only monitors.

```mermaid
flowchart LR
    REQ["Forensic Query (from: 14:15, to: 14:45)"] --> TW["Normalize TimeWindow (+ pre-window margin)"]
    TW --> CAP{"Plugin supportsHistorical?"}

    CAP -->|"Yes (Grafana, Loki, Prometheus)"| HIST["Query Plugin Directly for 14:15..14:45"]
    CAP -->|"No (HTTP Site Monitor, Live Probes)"| ARCH["Fetch Archived Snapshots from PostgreSQL (14:15..14:45)"]

    HIST --> FUSE["Timeline Merger & Clock Aligner"]
    ARCH --> FUSE

    FUSE -->|"Unified Chronological Bundle"| AGENT["Stage 2 LLM Investigator"]
    AGENT -->|"Scoped Drill-Down (locked to window)"| HIST
    AGENT --> REP["Retrospective Root-Cause Report + Deep Links"]
```

---

## 4. Three-Layer Plugin, Connection & Activation Model

Credentials are decoupled from watch scopes so a single auth profile (e.g., `prod-grafana-auth`) can power many independent activations (`grafana-payments`, `grafana-infra`, `grafana-slos`) with shared token refresh, rate limiting, and one-place secret rotation.

```mermaid
flowchart TD
    subgraph Blueprints["1. Plugin Types (Installed Code)"]
        PT_G["grafana"]
        PT_H["http-monitor"]
        PT_S["slack"]
    end

    subgraph AuthVault["2. Connections / Auth Profiles (AES-256-GCM Encrypted)"]
        C_PROD["prod-grafana-auth (https://grafana.prod + Service Account Token)"]
        C_STG["staging-grafana-auth (https://grafana.stg + OAuth2)"]
        C_SLK["company-slack-app (Bot Token + Signing Secret)"]
    end

    subgraph Activations["3. Plugin Activations (Independent Scopes)"]
        A_PAY["grafana-payments (Dashboards: pay-*, Loki: app=payments, Tag: payments)"]
        A_INF["grafana-infra (Dashboards: k8s-*, PromQL: node_cpu, Tag: infra)"]
        A_STG["grafana-staging (Folder: staging-alerts, Tag: staging)"]
        A_WEB["http-checkout (Checkout URLs, Tag: payments)"]
        A_CH1["slack-payments (#payments-ops, Tag: payments)"]
        A_CH2["slack-sre (#sre-incidents, Tag: all)"]
    end

    PT_G --> C_PROD
    PT_G --> C_STG
    PT_S --> C_SLK

    C_PROD -->|"Shared Auth & Rate Limiter"| A_PAY
    C_PROD -->|"Shared Auth & Rate Limiter"| A_INF
    C_STG --> A_STG
    PT_H --> A_WEB
    C_SLK --> A_CH1
    C_SLK --> A_CH2
```

---

## 5. Hybrid Plugin Runtime

All Source Plugins share one uniform interface regardless of execution runtime.

```mermaid
flowchart TD
    ORCH["Orchestrator & LLM Tool Router"] --> REG["Plugin Registry"]
    REG --> CB["Per-Activation Timeout & Redis Circuit Breaker"]

    CB --> NATIVE["In-Process TS Adapter (Zero IPC)"]
    CB --> MCP["MCP Client Adapter (stdio / Streamable HTTP)"]
    CB --> SUB["Subprocess JSON-RPC Adapter (Any Language)"]

    NATIVE --> GRAF["Grafana (Alerts, PromQL, LogQL, Annotations)"]
    NATIVE --> HTTP["HTTP/Site Monitor (Status, Latency, TLS)"]
    MCP --> K8S["Any MCP Server (K8s, Sentry, Postgres, AWS)"]
    SUB --> CUSTOM["Custom Scripts (Python, Go, Rust, Bash)"]
```

---

## 6. Bidirectional Channel Gateway

Telegram, Slack, Discord, and Microsoft Teams operate as full **Channel Plugins** supporting both outbound formatted alerts and inbound team commands/thread replies.

```mermaid
flowchart TD
    subgraph Channels["Bidirectional Channel Plugins"]
        TG["Telegram (Webhook or Long-Polling)"]
        SL["Slack (Events API or Socket Mode)"]
        DC["Discord (Slash Commands / Gateway)"]
        TM["MS Teams (Bot Framework / Workflows)"]
    end

    subgraph Gateway["Channel Gateway"]
        AUTH["Signature Verify & User/Channel Allowlist"]
        NORM["Normalize Command (/check, /ask, /analyze, Reply)"]
        FMT["Format Rich Card & Live Message Edits"]
    end

    subgraph Core["Moragheb Core"]
        ORCH["Watchdog Orchestrator"]
        CTX["Thread-to-Incident Context Store (PostgreSQL)"]
    end

    TG <--> AUTH
    SL <--> AUTH
    DC <--> AUTH
    TM <--> AUTH

    AUTH --> NORM
    NORM --> ORCH
    ORCH <--> CTX
    ORCH --> FMT
    FMT --> TG
    FMT --> SL
    FMT --> DC
    FMT --> TM
```

---

## 7. Core PostgreSQL Schema Overview

| Table | Purpose | Key Columns |
| :--- | :--- | :--- |
| `connections` | Reusable encrypted auth profiles (sources, channels, LLMs) | `id`, `plugin_type`, `category (source\|channel\|llm)`, `name`, `auth_type`, `config_jsonb`, `secret_ciphertext`, `secret_iv`, `secret_tag`, `health_status`, `updated_at` |
| `activations` | Scoped plugin instances referencing a connection | `id`, `plugin_type`, `category (source\|channel)`, `connection_id (FK nullable)`, `name`, `enabled`, `tags (text[])`, `local_only_llm`, `scope_config_jsonb`, `timeout_ms` |
| `schedules` | Recurring BullMQ watch jobs | `id`, `name`, `cron`, `target_activation_ids`, `target_tags`, `lookback_seconds`, `mode (anomaly_only\|always_llm\|digest)`, `channel_activation_ids`, `llm_connection_id`, `enabled` |
| `runs` | Every live, scheduled, or historical execution | `id`, `mode (live\|scheduled\|historical)`, `trigger_source`, `prompt`, `window_from`, `window_to`, `status`, `duration_ms`, `llm_provider`, `llm_model`, `token_usage_jsonb`, `created_at` |
| `snapshots` | Per-activation Stage 1 telemetry (indexed for historical fusion) | `id`, `run_id (FK)`, `activation_id (FK)`, `window_from`, `window_to`, `severity`, `signals_jsonb`, `findings_jsonb`, `latency_ms` — index on `(activation_id, window_to DESC)` |
| `incidents` | Stage 2 correlated root-cause reports | `id`, `run_id (FK)`, `fingerprint`, `severity`, `title`, `summary`, `root_cause`, `timeline_jsonb`, `evidence_jsonb`, `recommendations_jsonb`, `status (open\|acknowledged\|resolved)`, `created_at` |
| `channel_threads` | Maps external chat threads to incidents/runs for follow-ups | `id`, `channel_activation_id (FK)`, `external_chat_id`, `external_thread_id`, `incident_id (FK)`, `last_run_id (FK)`, `updated_at` |
| `notification_deliveries` | Delivery audit & retry log | `id`, `incident_id (FK)`, `channel_activation_id (FK)`, `status`, `attempts`, `external_message_id`, `error`, `sent_at` |
