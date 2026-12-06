import type { Logger } from "pino";
import type { StoredActivation } from "@moragheb/core";
import type { DaemonService } from "./service.js";

/**
 * Manages outbound polling/gateway listeners (e.g., Telegram long-polling) for
 * enabled Channel Activations whose plugin supports `supportsInboundPolling: true`
 * and whose `scopeConfig.enablePolling === true`.
 */
export class ChannelPollingManager {
  private readonly activeStops = new Map<string, () => Promise<void>>();

  constructor(
    private readonly service: DaemonService,
    private readonly logger: Logger,
  ) {}

  async syncAll(): Promise<void> {
    const channels = await this.service.repo.listActivations({ category: "channel" });
    for (const activation of channels) {
      await this.syncActivation(activation);
    }
  }

  async syncActivation(activation: StoredActivation): Promise<void> {
    await this.stopActivation(activation.id);

    if (activation.category !== "channel" || !activation.enabled) {
      return;
    }

    const plugin = this.service.registry.getChannel(activation.pluginType);
    if (!plugin?.manifest.capabilities.supportsInboundPolling || !plugin.startListener) {
      return;
    }

    if (activation.scopeConfig.enablePolling !== true) {
      return;
    }

    try {
      const actCtx = await this.service.buildChannelActivationContext(
        activation,
        `poll:${activation.id}`,
      );
      const handle = await plugin.startListener(actCtx, async (event) => {
        try {
          await this.service.handleInboundEvent(activation, event);
        } catch (err) {
          this.logger.warn(
            {
              activationId: activation.id,
              pluginType: activation.pluginType,
              error: err instanceof Error ? err.message : String(err),
            },
            "Inbound polling event rejected or failed",
          );
        }
      });

      this.activeStops.set(activation.id, handle.stop);
      this.logger.info(
        { activationId: activation.id, activationName: activation.name, pluginType: activation.pluginType },
        "Started inbound channel polling listener",
      );
    } catch (error) {
      this.logger.error(
        {
          activationId: activation.id,
          pluginType: activation.pluginType,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to start inbound channel polling listener",
      );
    }
  }

  async stopActivation(activationId: string): Promise<void> {
    const stop = this.activeStops.get(activationId);
    if (!stop) return;
    this.activeStops.delete(activationId);
    await stop();
  }

  activeCount(): number {
    return this.activeStops.size;
  }

  async stopAll(): Promise<void> {
    const stops = Array.from(this.activeStops.values());
    this.activeStops.clear();
    await Promise.allSettled(stops.map((fn) => fn()));
  }
}
