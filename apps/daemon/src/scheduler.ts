import { Queue, Worker, type ConnectionOptions } from "bullmq";
import type { Logger } from "pino";
import type { ScheduleRecord } from "./repository.js";

const QUEUE_NAME = "moragheb-watch-schedules";

export interface ScheduleJobPayload {
  scheduleId: string;
}

export class WatchdogScheduler {
  private readonly queue: Queue<ScheduleJobPayload>;
  private readonly worker: Worker<ScheduleJobPayload>;

  constructor(
    connection: ConnectionOptions,
    onTriggerSchedule: (scheduleId: string) => Promise<void>,
    private readonly logger: Logger,
    concurrency = 4,
  ) {
    this.queue = new Queue<ScheduleJobPayload>(QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: 2,
        backoff: { type: "exponential", delay: 3000 },
        removeOnComplete: 200,
        removeOnFail: 200,
      },
    });

    this.worker = new Worker<ScheduleJobPayload>(
      QUEUE_NAME,
      async (job) => {
        this.logger.info(
          { jobId: job.id, scheduleId: job.data.scheduleId },
          "Executing scheduled watchdog sweep",
        );
        await onTriggerSchedule(job.data.scheduleId);
      },
      { connection, concurrency },
    );

    this.worker.on("failed", (job, err) => {
      this.logger.error(
        { jobId: job?.id, scheduleId: job?.data.scheduleId, error: err.message },
        "Scheduled watchdog job failed",
      );
    });
  }

  async syncSchedule(schedule: ScheduleRecord): Promise<void> {
    if (!schedule.enabled) {
      await this.removeSchedule(schedule.id);
      return;
    }
    await this.queue.upsertJobScheduler(
      `schedule:${schedule.id}`,
      { pattern: schedule.cron },
      {
        name: `schedule:${schedule.name}`,
        data: { scheduleId: schedule.id },
      },
    );
  }

  async removeSchedule(scheduleId: string): Promise<void> {
    await this.queue.removeJobScheduler(`schedule:${scheduleId}`);
  }

  async enqueueNow(scheduleId: string): Promise<void> {
    await this.queue.add(`manual:${scheduleId}`, { scheduleId });
  }

  async close(): Promise<void> {
    await this.worker.close();
    await this.queue.close();
  }
}
