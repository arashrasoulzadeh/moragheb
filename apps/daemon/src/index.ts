import {
  CircuitBreaker,
  CooldownGuard,
  InMemoryCoordinationStore,
  RedisCoordinationStore,
  SecretVault,
  createDb,
  createRedisClient,
  type CoordinationStore,
  type DbHandle,
} from "@moragheb/db";
import {
  ConnectionManager,
  WatchdogOrchestrator,
  createCoreLogger,
} from "@moragheb/core";
import { ChannelGateway } from "@moragheb/channels";
import type { Redis } from "ioredis";
import { loadAndApplyBootstrapFile } from "./bootstrap.js";
import { ChannelPollingManager } from "./channel-poller.js";
import { loadDaemonEnv } from "./config.js";
import { EventStreamHub } from "./event-stream.js";
import { createDefaultRegistry } from "./plugins.js";
import {
  InMemoryDaemonRepository,
  PostgresDaemonRepository,
  type DaemonRepository,
} from "./repository.js";
import { WatchdogScheduler } from "./scheduler.js";
import { createDaemonServer } from "./server.js";
import { DaemonService } from "./service.js";

async function main(): Promise<void> {
  const env = loadDaemonEnv();
  const logger = createCoreLogger(env.LOG_LEVEL);

  if (!env.MORAGHEB_VAULT_KEY) {
    logger.warn("MORAGHEB_VAULT_KEY not set; using ephemeral key (secrets will not survive restart)");
  }
  if (!env.MORAGHEB_API_KEY) {
    logger.warn("MORAGHEB_API_KEY not set; /api/* endpoints are running without API key auth");
  }

  const vault = new SecretVault(env.vaultKey);
  const registry = createDefaultRegistry();

  let dbHandle: DbHandle | null = null;
  let redisClients: Redis[] = [];
  let repo: DaemonRepository;
  let coordStore: CoordinationStore;
  let eventHub: EventStreamHub;

  if (env.MORAGHEB_STORAGE === "memory") {
    logger.warn("Running in MORAGHEB_STORAGE=memory mode (zero-Docker local dev; data is ephemeral)");
    repo = new InMemoryDaemonRepository(vault);
    coordStore = new InMemoryCoordinationStore();
    eventHub = new EventStreamHub();
  } else {
    dbHandle = createDb(env.DATABASE_URL);
    const redisMain = createRedisClient(env.REDIS_URL);
    const redisPub = createRedisClient(env.REDIS_URL);
    const redisSub = createRedisClient(env.REDIS_URL);
    redisClients = [redisMain, redisPub, redisSub];

    repo = new PostgresDaemonRepository(dbHandle.db, vault);
    coordStore = new RedisCoordinationStore(redisMain);
    eventHub = new EventStreamHub(redisPub, redisSub);
  }

  if (env.MORAGHEB_CONFIG_FILE) {
    const summary = await loadAndApplyBootstrapFile(env.MORAGHEB_CONFIG_FILE, repo);
    logger.info({ configFile: env.MORAGHEB_CONFIG_FILE, summary }, "Applied GitOps bootstrap config");
  }

  const connectionManager = new ConnectionManager({ vault, store: coordStore });
  const circuitBreaker = new CircuitBreaker(coordStore);
  const cooldownGuard = new CooldownGuard(coordStore);
  const channelGateway = new ChannelGateway(coordStore, repo);

  const orchestrator = new WatchdogOrchestrator({
    registry,
    connectionManager,
    circuitBreaker,
    cooldownGuard,
    logger,
    snapshotStore: repo,
    webBaseUrl: env.WEB_BASE_URL,
  });

  let scheduler: WatchdogScheduler | null = null;
  let channelPoller: ChannelPollingManager | null = null;

  const service = new DaemonService({
    repo,
    registry,
    connectionManager,
    orchestrator,
    channelGateway,
    eventHub,
    vault,
    logger,
    webBaseUrl: env.WEB_BASE_URL,
    defaultLlm:
      env.DEFAULT_LLM_PROVIDER && env.DEFAULT_LLM_MODEL
        ? {
            provider: env.DEFAULT_LLM_PROVIDER,
            model: env.DEFAULT_LLM_MODEL,
            baseUrl: env.DEFAULT_LLM_BASE_URL,
          }
        : undefined,
    onScheduleChanged: async (schedule) => {
      await scheduler?.syncSchedule(schedule);
    },
    onScheduleDeleted: async (scheduleId) => {
      await scheduler?.removeSchedule(scheduleId);
    },
    onActivationChanged: async (activation) => {
      await channelPoller?.syncActivation(activation);
    },
    onActivationDeleted: async (activationId) => {
      await channelPoller?.stopActivation(activationId);
    },
  });

  channelPoller = new ChannelPollingManager(service, logger);
  await channelPoller.syncAll();

  if (env.MORAGHEB_STORAGE === "postgres") {
    scheduler = new WatchdogScheduler(
      { url: env.REDIS_URL },
      async (scheduleId) => {
        await service.triggerSchedule(scheduleId);
      },
      logger,
    );

    const existingSchedules = await repo.listSchedules();
    for (const schedule of existingSchedules) {
      await scheduler.syncSchedule(schedule);
    }
    logger.info({ count: existingSchedules.length }, "Synchronized schedules with BullMQ");
  }

  const app = await createDaemonServer({
    service,
    apiKey: env.MORAGHEB_API_KEY,
    logger: false,
  });

  await app.listen({ port: env.PORT, host: env.HOST });
  logger.info(
    { host: env.HOST, port: env.PORT, storage: env.MORAGHEB_STORAGE },
    "Moragheb daemon listening",
  );

  const shutdown = async (signalName: string): Promise<void> => {
    logger.info({ signalName }, "Shutting down Moragheb daemon...");
    await app.close();
    await channelPoller?.stopAll();
    await scheduler?.close();
    await Promise.allSettled(redisClients.map((r) => r.quit()));
    await dbHandle?.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error("Moragheb daemon failed to start:", error);
  process.exit(1);
});
