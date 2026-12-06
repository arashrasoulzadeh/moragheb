import { z } from "zod";

export const GrafanaConnectionSchema = z.object({
  baseUrl: z.string().url(),
  orgId: z.number().int().positive().optional(),
  headerName: z.string().optional(),
  username: z.string().optional(),
  tokenUrl: z.string().url().optional(),
  clientId: z.string().optional(),
  scope: z.string().optional(),
});
export type GrafanaConnectionConfig = z.infer<typeof GrafanaConnectionSchema>;

export const GrafanaSecretSchema = z.object({
  token: z.string().optional(),
  apiKey: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  clientId: z.string().optional(),
  clientSecret: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});
export type GrafanaSecret = z.infer<typeof GrafanaSecretSchema>;

export const GrafanaMetricCheckSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  datasourceUid: z.string().min(1).optional(),
  expr: z.string().min(1),
  comparator: z.enum(["gt", "lt"]).default("gt"),
  thresholdWarning: z.number().optional(),
  thresholdCritical: z.number().optional(),
  unit: z.string().optional(),
});
export type GrafanaMetricCheck = z.infer<typeof GrafanaMetricCheckSchema>;

export const GrafanaLogCheckSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  datasourceUid: z.string().min(1).optional(),
  expr: z.string().min(1),
  errorCountWarning: z.number().int().nonnegative().optional(),
  errorCountCritical: z.number().int().nonnegative().optional(),
});
export type GrafanaLogCheck = z.infer<typeof GrafanaLogCheckSchema>;

export const GrafanaActivationScopeSchema = z.object({
  folderUids: z.array(z.string().min(1)).default([]),
  dashboardUids: z.array(z.string().min(1)).default([]),
  alertLabels: z.record(z.string(), z.string()).default({}),
  annotationTags: z.array(z.string().min(1)).default([]),
  prometheusDatasourceUid: z.string().min(1).optional(),
  lokiDatasourceUid: z.string().min(1).optional(),
  metricChecks: z.array(GrafanaMetricCheckSchema).default([]),
  logChecks: z.array(GrafanaLogCheckSchema).default([]),
  includeAlerts: z.boolean().default(true),
  includeAnnotations: z.boolean().default(true),
  maxLogLines: z.number().int().positive().max(500).default(100),
  maxMetricPoints: z.number().int().positive().max(200).default(60),
});
export type GrafanaActivationScope = z.infer<typeof GrafanaActivationScopeSchema>;
