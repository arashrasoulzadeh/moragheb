import { EventEmitter } from "node:events";
import type { Redis } from "ioredis";
import { getRunChannelName, type RunStreamEvent } from "@moragheb/db";

/**
 * Streams live run events over SSE. Supports in-process fan-out and optional
 * Redis Pub/Sub bridging so multiple API/Worker replicas stay in sync.
 */
export class EventStreamHub {
  private readonly emitter = new EventEmitter();
  private readonly history = new Map<string, RunStreamEvent[]>();
  private readonly maxHistoryPerRun = 100;

  constructor(
    private readonly pubClient?: Redis,
    private readonly subClient?: Redis,
  ) {
    this.emitter.setMaxListeners(200);
    if (this.subClient) {
      this.subClient.on("message", (_channel: string, message: string) => {
        try {
          const event = JSON.parse(message) as RunStreamEvent;
          this.dispatchLocal(event);
        } catch {
          // Ignore malformed pub/sub payloads
        }
      });
    }
  }

  async publish(event: RunStreamEvent): Promise<void> {
    this.dispatchLocal(event);
    if (this.pubClient) {
      await this.pubClient.publish(getRunChannelName(event.runId), JSON.stringify(event));
    }
  }

  getHistory(runId: string): RunStreamEvent[] {
    return [...(this.history.get(runId) ?? [])];
  }

  async subscribe(
    runId: string,
    listener: (event: RunStreamEvent) => void,
  ): Promise<() => Promise<void>> {
    const channel = getRunChannelName(runId);
    this.emitter.on(channel, listener);
    if (this.subClient) {
      await this.subClient.subscribe(channel);
    }

    return async () => {
      this.emitter.off(channel, listener);
      if (this.subClient && this.emitter.listenerCount(channel) === 0) {
        await this.subClient.unsubscribe(channel);
      }
    };
  }

  private dispatchLocal(event: RunStreamEvent): void {
    const list = this.history.get(event.runId) ?? [];
    list.push(event);
    if (list.length > this.maxHistoryPerRun) {
      list.shift();
    }
    this.history.set(event.runId, list);
    this.emitter.emit(getRunChannelName(event.runId), event);
  }
}
