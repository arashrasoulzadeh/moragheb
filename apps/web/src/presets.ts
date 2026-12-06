export interface ConnectionPreset {
  pluginType: string;
  category: "source" | "channel" | "llm";
  label: string;
  authType: string;
  config: Record<string, unknown>;
  secret: Record<string, unknown>;
}

export interface ActivationPreset {
  pluginType: string;
  category: "source" | "channel";
  label: string;
  scope: Record<string, unknown>;
}

export const CONNECTION_PRESETS: ConnectionPreset[] = [
  {
    pluginType: "grafana",
    category: "source",
    label: "Grafana (Service Account)",
    authType: "bearer",
    config: { baseUrl: "http://localhost:3000", orgId: 1 },
    secret: { token: "glsa_..." },
  },
  {
    pluginType: "sentry",
    category: "source",
    label: "Sentry Organization",
    authType: "bearer",
    config: { baseUrl: "https://sentry.io", organizationSlug: "my-org" },
    secret: { token: "sntrys_..." },
  },
  {
    pluginType: "kubernetes",
    category: "source",
    label: "Kubernetes Cluster",
    authType: "bearer",
    config: { apiServerUrl: "https://kubernetes.default.svc", clusterName: "prod" },
    secret: { token: "sa-jwt-token" },
  },
  {
    pluginType: "db-health",
    category: "source",
    label: "PostgreSQL / Redis",
    authType: "none",
    config: { engine: "postgres" },
    secret: { connectionUrl: "postgresql://user:pass@localhost:5432/app" },
  },
  {
    pluginType: "mcp-bridge",
    category: "source",
    label: "External MCP / Subprocess",
    authType: "bearer",
    config: { transport: "mcp_http", endpointUrl: "http://localhost:8085/mcp" },
    secret: { token: "" },
  },
  {
    pluginType: "telegram",
    category: "channel",
    label: "Telegram Bot",
    authType: "bearer",
    config: { apiBaseUrl: "https://api.telegram.org" },
    secret: { botToken: "123456:ABC...", webhookSecretToken: "" },
  },
  {
    pluginType: "slack",
    category: "channel",
    label: "Slack App",
    authType: "bearer",
    config: { apiBaseUrl: "https://slack.com/api" },
    secret: { botToken: "xoxb-...", signingSecret: "" },
  },
  {
    pluginType: "discord",
    category: "channel",
    label: "Discord Bot / Webhook",
    authType: "bearer",
    config: { apiBaseUrl: "https://discord.com/api/v10", publicKeyHex: "" },
    secret: { botToken: "", webhookUrl: "" },
  },
  {
    pluginType: "teams",
    category: "channel",
    label: "Microsoft Teams Workflows",
    authType: "none",
    config: {},
    secret: { webhookUrl: "https://prod.logic.azure.com/...", inboundBearerSecret: "" },
  },
  {
    pluginType: "google",
    category: "llm",
    label: "Google Gemini",
    authType: "api_key",
    config: { model: "gemini-2.5-flash", maxSteps: 6 },
    secret: { apiKey: "" },
  },
  {
    pluginType: "openai",
    category: "llm",
    label: "OpenAI",
    authType: "api_key",
    config: { model: "gpt-4.1-mini", maxSteps: 6 },
    secret: { apiKey: "" },
  },
  {
    pluginType: "anthropic",
    category: "llm",
    label: "Anthropic Claude",
    authType: "api_key",
    config: { model: "claude-sonnet-4-20250514", maxSteps: 6 },
    secret: { apiKey: "" },
  },
  {
    pluginType: "ollama",
    category: "llm",
    label: "Local Ollama (Private)",
    authType: "none",
    config: { model: "qwen2.5:14b", baseUrl: "http://localhost:11434/v1", isLocal: true },
    secret: {},
  },
];

export const ACTIVATION_PRESETS: ActivationPreset[] = [
  {
    pluginType: "grafana",
    category: "source",
    label: "Grafana Scope",
    scope: {
      alertLabels: { team: "payments" },
      prometheusDatasourceUid: "prom-main",
      lokiDatasourceUid: "loki-main",
      annotationTags: ["deploy"],
    },
  },
  {
    pluginType: "http-monitor",
    category: "source",
    label: "HTTP / Website Monitor",
    scope: {
      targets: [
        {
          id: "main-site",
          name: "Main Website",
          url: "https://example.com",
          maxLatencyWarningMs: 800,
          checkTls: true,
        },
      ],
    },
  },
  {
    pluginType: "logs",
    category: "source",
    label: "Log Files / Docker Logs",
    scope: {
      sources: [{ id: "app-log", name: "App Log", kind: "file", path: "/var/log/app.log" }],
      errorCountWarning: 1,
      errorCountCritical: 10,
    },
  },
  {
    pluginType: "db-health",
    category: "source",
    label: "PostgreSQL / Redis Health",
    scope: { pgConnRatioWarning: 0.75, pgConnRatioCritical: 0.9, pgLongQuerySeconds: 30 },
  },
  {
    pluginType: "sentry",
    category: "source",
    label: "Sentry Project",
    scope: { projectSlug: "checkout-api", environment: "production", query: "is:unresolved" },
  },
  {
    pluginType: "kubernetes",
    category: "source",
    label: "Kubernetes Namespace",
    scope: { namespace: "default", labelSelector: "app=api", restartWarningThreshold: 3 },
  },
  {
    pluginType: "mcp-bridge",
    category: "source",
    label: "External MCP / Script",
    scope: { stage1ToolCalls: [], allowedReadOnlyTools: ["list_pods"] },
  },
  {
    pluginType: "telegram",
    category: "channel",
    label: "Telegram Room",
    scope: { chatId: "-100123456", allowedChatIds: ["-100123456"], enablePolling: true },
  },
  {
    pluginType: "slack",
    category: "channel",
    label: "Slack Channel",
    scope: { channelId: "C0123456", allowedChatIds: ["C0123456"] },
  },
  {
    pluginType: "discord",
    category: "channel",
    label: "Discord Channel",
    scope: { channelId: "1234567890", allowedChatIds: ["1234567890"] },
  },
  {
    pluginType: "teams",
    category: "channel",
    label: "MS Teams Channel",
    scope: { conversationId: "default" },
  },
];
