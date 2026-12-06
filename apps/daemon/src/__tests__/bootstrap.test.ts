import { describe, expect, it } from "vitest";
import { SecretVault, generateVaultKeyHex } from "@moragheb/db";
import { applyBootstrapConfig, exportConfigToYaml, parseMoraghebYaml } from "../bootstrap.js";
import { InMemoryDaemonRepository } from "../repository.js";

const SAMPLE_YAML = `
version: 1
connections:
  - name: prod-grafana
    pluginType: grafana
    category: source
    authType: bearer
    config:
      baseUrl: \${GRAFANA_URL:-https://grafana.internal}
    secret:
      token: \${GRAFANA_TOKEN}
  - name: gemini-prod
    pluginType: google
    category: llm
    authType: api_key
    config:
      model: gemini-2.5-flash
    secret:
      apiKey: \${GEMINI_KEY}
  - name: ops-telegram
    pluginType: telegram
    category: channel
    authType: bearer
    config:
      apiBaseUrl: https://api.telegram.org
    secret:
      botToken: \${TG_BOT_TOKEN}

activations:
  - name: grafana-payments
    pluginType: grafana
    category: source
    connectionName: prod-grafana
    tags: [payments, prod]
    scope:
      alertLabels:
        team: payments
      lokiDatasourceUid: loki-main
  - name: grafana-infra
    pluginType: grafana
    category: source
    connectionName: prod-grafana
    tags: [infra, prod]
    scope:
      alertLabels:
        team: infra
  - name: tg-ops-room
    pluginType: telegram
    category: channel
    connectionName: ops-telegram
    scope:
      chatId: "-10012345"
      enablePolling: true

schedules:
  - name: prod-5m-watchdog
    cron: "*/5 * * * *"
    targetTags: [prod]
    channels: [tg-ops-room]
    llmConnection: gemini-prod
    mode: anomaly_only
`;

describe("GitOps moragheb.yaml bootstrap", () => {
  it("interpolates env vars, encrypts secrets into vault, wires shared connections, and is idempotent", async () => {
    const vault = new SecretVault(generateVaultKeyHex());
    const repo = new InMemoryDaemonRepository(vault);

    const parsed = parseMoraghebYaml(SAMPLE_YAML, {
      GRAFANA_TOKEN: "glsa_yaml_secret",
      GEMINI_KEY: "AIza_test_key",
      TG_BOT_TOKEN: "999:BOT",
    });

    const first = await applyBootstrapConfig(repo, parsed);
    expect(first).toEqual({
      connectionsCreated: 3,
      connectionsUpdated: 0,
      activationsCreated: 3,
      activationsUpdated: 0,
      schedulesCreated: 1,
      schedulesUpdated: 0,
    });

    // Verify two Grafana activations share the exact same Connection ID
    const acts = await repo.listActivations();
    const pay = acts.find((a) => a.name === "grafana-payments");
    const inf = acts.find((a) => a.name === "grafana-infra");
    expect(pay?.connectionId).toBeTruthy();
    expect(pay?.connectionId).toBe(inf?.connectionId);

    // Verify secret was encrypted in the vault
    const storedGraf = await repo.getConnectionStored(pay!.connectionId!);
    expect(storedGraf?.secret?.ciphertext).not.toContain("glsa_yaml_secret");
    expect(vault.decryptJson(storedGraf!.secret!, storedGraf!.id)).toEqual({
      token: "glsa_yaml_secret",
    });

    // Re-applying same YAML updates in place with 0 duplicates
    const second = await applyBootstrapConfig(repo, parsed);
    expect(second).toEqual({
      connectionsCreated: 0,
      connectionsUpdated: 3,
      activationsCreated: 0,
      activationsUpdated: 3,
      schedulesCreated: 0,
      schedulesUpdated: 1,
    });
    expect(await repo.listConnections()).toHaveLength(3);
    expect(await repo.listActivations()).toHaveLength(3);
    expect(await repo.listSchedules()).toHaveLength(1);

    // Export YAML never discloses raw secrets and preserves connectionName references
    const exportedYaml = await exportConfigToYaml(repo);
    expect(exportedYaml).not.toContain("glsa_yaml_secret");
    expect(exportedYaml).not.toContain("AIza_test_key");
    expect(exportedYaml).toContain("connectionName: prod-grafana");
    expect(exportedYaml).toContain("${MORAGHEB_SECRET_PROD_GRAFANA}");
  });
});
