import { z } from "zod";

export const RunModeSchema = z.enum(["live", "scheduled", "historical"]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const TimeWindowSchema = z
  .object({
    mode: RunModeSchema,
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
  })
  .refine((w) => Date.parse(w.from) <= Date.parse(w.to), {
    message: "TimeWindow 'from' must be earlier than or equal to 'to'",
    path: ["from"],
  });

export type TimeWindow = z.infer<typeof TimeWindowSchema>;

export const SeveritySchema = z.enum(["ok", "info", "warning", "critical"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const SEVERITY_RANK: Record<Severity, number> = {
  ok: 0,
  info: 1,
  warning: 2,
  critical: 3,
};

export function compareSeverity(a: Severity, b: Severity): number {
  return SEVERITY_RANK[a] - SEVERITY_RANK[b];
}

export function maxSeverity(severities: readonly Severity[]): Severity {
  let highest: Severity = "ok";
  for (const severity of severities) {
    if (SEVERITY_RANK[severity] > SEVERITY_RANK[highest]) {
      highest = severity;
    }
  }
  return highest;
}

export function isAnomalousSeverity(severity: Severity): boolean {
  return severity === "warning" || severity === "critical";
}

export function normalizeTimeWindow(input: {
  mode: RunMode;
  from: Date | string;
  to: Date | string;
}): TimeWindow {
  const fromIso =
    input.from instanceof Date ? input.from.toISOString() : new Date(input.from).toISOString();
  const toIso =
    input.to instanceof Date ? input.to.toISOString() : new Date(input.to).toISOString();

  return TimeWindowSchema.parse({
    mode: input.mode,
    from: fromIso,
    to: toIso,
  });
}

export function expandWindowWithPreMargin(
  window: TimeWindow,
  preMarginMs: number,
): { from: string; to: string } {
  const clampedMargin = Math.max(0, preMarginMs);
  const fromMs = Date.parse(window.from) - clampedMargin;
  return {
    from: new Date(fromMs).toISOString(),
    to: window.to,
  };
}
