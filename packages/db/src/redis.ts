import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { compareSeverity, type Severity } from "@moragheb/plugin-sdk";

export function createRedisClient(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  });
}

/**
 * Minimal key-value store abstraction backed by Redis in production
 * and an in-memory implementation in deterministic unit tests.
 */
export interface CoordinationStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs?: number): Promise<void>;
  setNx(key: string, value: string, ttlMs: number): Promise<boolean>;
  del(key: string): Promise<void>;
  pttl(key: string): Promise<number>;
}

export class RedisCoordinationStore implements CoordinationStore {
  constructor(private readonly redis: Redis) {}

  async get(key: string): Promise<string | null> {
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    if (ttlMs !== undefined && ttlMs > 0) {
      await this.redis.set(key, value, "PX", ttlMs);
    } else {
      await this.redis.set(key, value);
    }
  }

  async setNx(key: string, value: string, ttlMs: number): Promise<boolean> {
    const res = await this.redis.set(key, value, "PX", ttlMs, "NX");
    return res === "OK";
  }

  async del(key: string): Promise<void> {
    await this.redis.del(key);
  }

  async pttl(key: string): Promise<number> {
    return this.redis.pttl(key);
  }
}

export class InMemoryCoordinationStore implements CoordinationStore {
  private readonly entries = new Map<string, { value: string; expiresAt: number | null }>();

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  private purgeIfExpired(key: string): void {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= this.nowFn()) {
      this.entries.delete(key);
    }
  }

  async get(key: string): Promise<string | null> {
    this.purgeIfExpired(key);
    return this.entries.get(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    const expiresAt = ttlMs !== undefined && ttlMs > 0 ? this.nowFn() + ttlMs : null;
    this.entries.set(key, { value, expiresAt });
  }

  async setNx(key: string, value: string, ttlMs: number): Promise<boolean> {
    this.purgeIfExpired(key);
    if (this.entries.has(key)) {
      return false;
    }
    this.entries.set(key, { value, expiresAt: this.nowFn() + ttlMs });
    return true;
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async pttl(key: string): Promise<number> {
    this.purgeIfExpired(key);
    const entry = this.entries.get(key);
    if (!entry) return -2;
    if (entry.expiresAt === null) return -1;
    return Math.max(0, entry.expiresAt - this.nowFn());
  }
}

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
  prefix?: string;
}

interface CircuitState {
  failures: number;
  openedUntil: number | null;
}

export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly prefix: string;

  constructor(
    private readonly store: CoordinationStore,
    options?: CircuitBreakerOptions,
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    this.failureThreshold = options?.failureThreshold ?? 3;
    this.cooldownMs = options?.cooldownMs ?? 120_000;
    this.prefix = options?.prefix ?? "moragheb:cb:";
  }

  private key(id: string): string {
    return `${this.prefix}${id}`;
  }

  private async readState(id: string): Promise<CircuitState> {
    const raw = await this.store.get(this.key(id));
    if (!raw) {
      return { failures: 0, openedUntil: null };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<CircuitState>;
      return {
        failures: typeof parsed.failures === "number" ? parsed.failures : 0,
        openedUntil: typeof parsed.openedUntil === "number" ? parsed.openedUntil : null,
      };
    } catch {
      return { failures: 0, openedUntil: null };
    }
  }

  async check(id: string): Promise<{ allowed: boolean; retryAfterMs: number }> {
    const state = await this.readState(id);
    if (state.openedUntil !== null) {
      const remaining = state.openedUntil - this.nowFn();
      if (remaining > 0) {
        return { allowed: false, retryAfterMs: remaining };
      }
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  async recordSuccess(id: string): Promise<void> {
    await this.store.del(this.key(id));
  }

  async recordFailure(id: string): Promise<{ opened: boolean; failures: number }> {
    const state = await this.readState(id);
    const failures = state.failures + 1;
    const opened = failures >= this.failureThreshold;
    const nextState: CircuitState = {
      failures,
      openedUntil: opened ? this.nowFn() + this.cooldownMs : null,
    };
    await this.store.set(this.key(id), JSON.stringify(nextState), this.cooldownMs * 2);
    return { opened, failures };
  }
}

export interface CooldownDecision {
  shouldNotify: boolean;
  reason: "new" | "escalated" | "suppressed";
}

/**
 * Incident deduplication & cooldown guard.
 * Suppresses duplicate alerts for the same fingerprint within `cooldownMs`,
 * while immediately allowing notifications when severity escalates (e.g. warning -> critical).
 */
export class CooldownGuard {
  constructor(
    private readonly store: CoordinationStore,
    private readonly prefix = "moragheb:cooldown:",
  ) {}

  async checkAndMark(
    fingerprint: string,
    severity: Severity,
    cooldownMs: number,
  ): Promise<CooldownDecision> {
    const key = `${this.prefix}${fingerprint}`;
    const existing = (await this.store.get(key)) as Severity | null;

    if (!existing) {
      await this.store.set(key, severity, cooldownMs);
      return { shouldNotify: true, reason: "new" };
    }

    if (compareSeverity(severity, existing) > 0) {
      await this.store.set(key, severity, cooldownMs);
      return { shouldNotify: true, reason: "escalated" };
    }

    return { shouldNotify: false, reason: "suppressed" };
  }
}

export interface LockHandle {
  release: () => Promise<void>;
}

/**
 * Distributed lock for coordinating OAuth2 token refreshes across worker replicas.
 */
export class DistributedLock {
  constructor(
    private readonly store: CoordinationStore,
    private readonly prefix = "moragheb:lock:",
  ) {}

  async acquire(resourceKey: string, ttlMs = 15_000): Promise<LockHandle | null> {
    const key = `${this.prefix}${resourceKey}`;
    const token = randomUUID();
    const acquired = await this.store.setNx(key, token, ttlMs);
    if (!acquired) {
      return null;
    }

    return {
      release: async () => {
        const current = await this.store.get(key);
        if (current === token) {
          await this.store.del(key);
        }
      },
    };
  }
}

export interface RunStreamEvent {
  runId: string;
  type:
    | "run.started"
    | "stage1.activation_complete"
    | "stage1.complete"
    | "stage2.tool_call"
    | "stage2.delta"
    | "run.completed"
    | "run.failed";
  timestamp: string;
  payload: Record<string, unknown>;
}

export function getRunChannelName(runId: string): string {
  return `moragheb:run:${runId}`;
}

export class RunEventBus {
  constructor(private readonly pubClient: Redis) {}

  async publish(event: RunStreamEvent): Promise<void> {
    await this.pubClient.publish(getRunChannelName(event.runId), JSON.stringify(event));
  }
}
