import { describe, expect, it } from "vitest";
import {
  CircuitBreaker,
  CooldownGuard,
  DistributedLock,
  InMemoryCoordinationStore,
} from "../redis.js";

describe("Redis coordination primitives", () => {
  it("opens CircuitBreaker after threshold failures and recovers after cooldown", async () => {
    let now = 1_000_000;
    const store = new InMemoryCoordinationStore(() => now);
    const cb = new CircuitBreaker(store, { failureThreshold: 3, cooldownMs: 60_000 }, () => now);

    expect((await cb.check("act-1")).allowed).toBe(true);

    await cb.recordFailure("act-1");
    await cb.recordFailure("act-1");
    expect((await cb.check("act-1")).allowed).toBe(true);

    const third = await cb.recordFailure("act-1");
    expect(third.opened).toBe(true);

    const blocked = await cb.check("act-1");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBe(60_000);

    now += 61_000;
    expect((await cb.check("act-1")).allowed).toBe(true);

    await cb.recordSuccess("act-1");
    const nextFail = await cb.recordFailure("act-1");
    expect(nextFail.failures).toBe(1);
    expect(nextFail.opened).toBe(false);
  });

  it("suppresses duplicate alerts during cooldown but allows severity escalation", async () => {
    let now = 2_000_000;
    const store = new InMemoryCoordinationStore(() => now);
    const guard = new CooldownGuard(store);

    const first = await guard.checkAndMark("fp-checkout-500", "warning", 300_000);
    expect(first).toEqual({ shouldNotify: true, reason: "new" });

    const duplicate = await guard.checkAndMark("fp-checkout-500", "warning", 300_000);
    expect(duplicate).toEqual({ shouldNotify: false, reason: "suppressed" });

    const escalated = await guard.checkAndMark("fp-checkout-500", "critical", 300_000);
    expect(escalated).toEqual({ shouldNotify: true, reason: "escalated" });

    const dupCritical = await guard.checkAndMark("fp-checkout-500", "critical", 300_000);
    expect(dupCritical).toEqual({ shouldNotify: false, reason: "suppressed" });

    now += 301_000;
    const afterExpiry = await guard.checkAndMark("fp-checkout-500", "warning", 300_000);
    expect(afterExpiry).toEqual({ shouldNotify: true, reason: "new" });
  });

  it("enforces mutual exclusion via DistributedLock", async () => {
    const store = new InMemoryCoordinationStore();
    const lock = new DistributedLock(store);

    const handle1 = await lock.acquire("oauth2:conn-1", 10_000);
    expect(handle1).not.toBeNull();

    const handle2 = await lock.acquire("oauth2:conn-1", 10_000);
    expect(handle2).toBeNull();

    await handle1!.release();
    const handle3 = await lock.acquire("oauth2:conn-1", 10_000);
    expect(handle3).not.toBeNull();
    await handle3!.release();
  });
});
