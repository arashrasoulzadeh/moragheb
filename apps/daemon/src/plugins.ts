import { PluginRegistry } from "@moragheb/core";
import { dbHealthPlugin } from "@moragheb/plugin-db-health";
import { grafanaPlugin } from "@moragheb/plugin-grafana";
import { httpMonitorPlugin } from "@moragheb/plugin-http-monitor";
import { kubernetesPlugin } from "@moragheb/plugin-kubernetes";
import { logsPlugin } from "@moragheb/plugin-logs";
import { mcpBridgePlugin } from "@moragheb/plugin-mcp-bridge";
import { sentryPlugin } from "@moragheb/plugin-sentry";
import {
  discordPlugin,
  slackPlugin,
  teamsPlugin,
  telegramPlugin,
} from "@moragheb/channels";

export function createDefaultRegistry(): PluginRegistry {
  return new PluginRegistry()
    .registerSource(grafanaPlugin)
    .registerSource(httpMonitorPlugin)
    .registerSource(logsPlugin)
    .registerSource(dbHealthPlugin)
    .registerSource(sentryPlugin)
    .registerSource(kubernetesPlugin)
    .registerSource(mcpBridgePlugin)
    .registerChannel(telegramPlugin)
    .registerChannel(slackPlugin)
    .registerChannel(discordPlugin)
    .registerChannel(teamsPlugin);
}
