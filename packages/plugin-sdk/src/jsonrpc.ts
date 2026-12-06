import { z } from "zod";
import { CollectResultSchema } from "./telemetry.js";
import { TimeWindowSchema } from "./time-window.js";

export const SubprocessMethodSchema = z.enum([
  "moragheb.healthCheck",
  "moragheb.collect",
  "moragheb.invokeTool",
]);
export type SubprocessMethod = z.infer<typeof SubprocessMethodSchema>;

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: SubprocessMethodSchema,
  params: z.record(z.string(), z.unknown()).default({}),
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

export const JsonRpcResponseSchema = z.union([
  z.object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number(), z.null()]),
    result: z.unknown(),
  }),
  z.object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number(), z.null()]),
    error: JsonRpcErrorSchema,
  }),
]);
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

export const SubprocessCollectParamsSchema = z.object({
  window: TimeWindowSchema,
  scope: z.record(z.string(), z.unknown()),
  authHeaders: z.record(z.string(), z.string()).default({}),
});
export type SubprocessCollectParams = z.infer<typeof SubprocessCollectParamsSchema>;

export const SubprocessCollectResultSchema = CollectResultSchema;
