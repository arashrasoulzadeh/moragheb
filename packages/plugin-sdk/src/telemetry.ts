import { z } from "zod";
import { SeveritySchema } from "./time-window.js";

export const SignalKindSchema = z.enum([
  "metric",
  "alert",
  "log_summary",
  "annotation",
  "http_probe",
  "tls_cert",
  "custom",
]);
export type SignalKind = z.infer<typeof SignalKindSchema>;

export const SignalSchema = z.object({
  id: z.string().min(1),
  kind: SignalKindSchema,
  name: z.string().min(1),
  timestamp: z.string().datetime({ offset: true }),
  value: z.union([z.number(), z.string(), z.boolean(), z.null()]).optional(),
  unit: z.string().optional(),
  labels: z.record(z.string(), z.string()).default({}),
  summary: z.string().optional(),
  deepLink: z.string().url().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type Signal = z.infer<typeof SignalSchema>;

export const FindingSchema = z.object({
  ruleId: z.string().min(1),
  entity: z.string().min(1),
  severity: SeveritySchema,
  title: z.string().min(1),
  message: z.string().min(1),
  timestamp: z.string().datetime({ offset: true }),
  signalIds: z.array(z.string()).default([]),
  deepLink: z.string().url().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const CollectResultSchema = z.object({
  signals: z.array(SignalSchema),
  /** Optional raw summary metadata (must remain compact; never megabytes of raw logs). */
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CollectResult = z.infer<typeof CollectResultSchema>;

export const EvidenceItemSchema = z.object({
  source: z.string().min(1),
  activationId: z.string().optional(),
  timestamp: z.string().datetime({ offset: true }).optional(),
  summary: z.string().min(1),
  deepLink: z.string().url().optional(),
});
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;

export const TimelineEntrySchema = z.object({
  timestamp: z.string().datetime({ offset: true }),
  source: z.string().min(1),
  event: z.string().min(1),
  severity: SeveritySchema.optional(),
});
export type TimelineEntry = z.infer<typeof TimelineEntrySchema>;

export const IncidentReportSchema = z.object({
  severity: SeveritySchema,
  title: z.string().min(1),
  summary: z.string().min(1),
  rootCause: z.string().min(1),
  confidence: z.enum(["low", "medium", "high"]).default("medium"),
  affectedComponents: z.array(z.string()).default([]),
  timeline: z.array(TimelineEntrySchema).default([]),
  evidence: z.array(EvidenceItemSchema).default([]),
  recommendations: z.array(z.string()).default([]),
});
export type IncidentReport = z.infer<typeof IncidentReportSchema>;
