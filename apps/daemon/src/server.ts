import { timingSafeEqual } from "node:crypto";
import cors from "@fastify/cors";
import Fastify, { type FastifyInstance } from "fastify";
import { z, ZodError } from "zod";
import {
  AuthTypeSchema,
  ChannelUnauthorizedError,
  ConnectionCategorySchema,
  MoraghebError,
} from "@moragheb/plugin-sdk";
import {
  applyBootstrapConfig,
  exportConfigToYaml,
  parseMoraghebYaml,
} from "./bootstrap.js";
import type { DaemonService } from "./service.js";

export interface DaemonServerOptions {
  service: DaemonService;
  apiKey?: string;
  logger?: boolean;
}

const CreateConnectionBody = z.object({
  pluginType: z.string().min(1),
  category: ConnectionCategorySchema,
  name: z.string().min(1),
  authType: AuthTypeSchema.default("none"),
  config: z.record(z.string(), z.unknown()).default({}),
  secret: z.record(z.string(), z.unknown()).optional(),
});

const UpdateConnectionBody = z.object({
  name: z.string().min(1).optional(),
  authType: AuthTypeSchema.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  secret: z.record(z.string(), z.unknown()).nullable().optional(),
});

const CreateActivationBody = z.object({
  pluginType: z.string().min(1),
  category: z.enum(["source", "channel"]),
  connectionId: z.string().uuid().nullable().optional(),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  tags: z.array(z.string()).default([]),
  localOnlyLlm: z.boolean().default(false),
  scopeConfig: z.record(z.string(), z.unknown()).default({}),
  timeoutMs: z.number().int().positive().max(60_000).default(5000),
});

const UpdateActivationBody = CreateActivationBody.partial();

const CreateScheduleBody = z.object({
  name: z.string().min(1),
  cron: z.string().min(1),
  targetActivationIds: z.array(z.string()).default([]),
  targetTags: z.array(z.string()).default([]),
  lookbackSeconds: z.number().int().positive().default(300),
  mode: z.enum(["anomaly_only", "always_llm", "digest"]).default("anomaly_only"),
  channelActivationIds: z.array(z.string()).default([]),
  llmConnectionId: z.string().uuid().nullable().optional(),
  enabled: z.boolean().default(true),
});

const CheckRunBody = z.object({
  activationIds: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  lookbackSeconds: z.number().int().positive().optional(),
  channelActivationIds: z.array(z.string()).optional(),
  async: z.boolean().default(false),
});

const AskRunBody = z.object({
  prompt: z.string().min(1),
  activationIds: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  lookbackSeconds: z.number().int().positive().optional(),
  channelActivationIds: z.array(z.string()).optional(),
  llmConnectionId: z.string().uuid().optional(),
  async: z.boolean().default(false),
});

const AnalyzeRunBody = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
  prompt: z.string().optional(),
  activationIds: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  channelActivationIds: z.array(z.string()).optional(),
  llmConnectionId: z.string().uuid().optional(),
  async: z.boolean().default(false),
});

function verifyApiKey(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

declare module "fastify" {
  interface FastifyRequest {
    rawBodyText?: string;
  }
}

export async function createDaemonServer(
  options: DaemonServerOptions,
): Promise<FastifyInstance> {
  const { service, apiKey } = options;
  const app = Fastify({ logger: options.logger ?? false });

  await app.register(cors, { origin: true });

  // Preserve exact raw JSON body for cryptographic webhook signature verification.
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (req, body, done) => {
      const text = typeof body === "string" ? body : body.toString("utf8");
      req.rawBodyText = text;
      if (!text.trim()) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(text));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  // API key auth on /api/*
  app.addHook("onRequest", async (req, reply) => {
    if (!apiKey || !req.url.startsWith("/api/")) {
      return;
    }
    const headerKey = req.headers["x-api-key"];
    const authHeader = req.headers.authorization;
    const bearer =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7)
        : undefined;
    const candidate = typeof headerKey === "string" ? headerKey : bearer;

    if (!verifyApiKey(apiKey, candidate)) {
      return reply.code(401).send({ error: "UNAUTHORIZED", message: "Invalid or missing API key" });
    }
  });

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: "VALIDATION_ERROR",
        message: "Invalid request payload",
        issues: error.issues,
      });
    }
    if (error instanceof ChannelUnauthorizedError) {
      return reply.code(401).send({ error: error.code, message: error.message });
    }
    if (error instanceof MoraghebError) {
      const status =
        error.code === "NOT_FOUND"
          ? 404
          : error.code === "LOCAL_ONLY_LLM_VIOLATION"
            ? 403
            : 400;
      return reply.code(status).send({ error: error.code, message: error.message });
    }
    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? ((error as { statusCode: number }).statusCode)
        : 500;
    return reply.code(statusCode).send({
      error: "INTERNAL_ERROR",
      message: error instanceof Error ? error.message : String(error),
    });
  });

  // Health & Metrics
  app.get("/health", async () => ({
    status: "ok",
    service: "moragheb-daemon",
    timestamp: new Date().toISOString(),
  }));

  app.get("/metrics", async (_req, reply) => {
    const [conns, acts, runsList, incs] = await Promise.all([
      service.repo.listConnections(),
      service.repo.listActivations(),
      service.repo.listRuns(100),
      service.repo.listIncidents(100),
    ]);
    const openIncidents = incs.filter((i) => i.status === "open").length;
    const lines = [
      "# TYPE moragheb_connections_total gauge",
      `moragheb_connections_total ${conns.length}`,
      "# TYPE moragheb_activations_total gauge",
      `moragheb_activations_total ${acts.length}`,
      "# TYPE moragheb_runs_recent_total gauge",
      `moragheb_runs_recent_total ${runsList.length}`,
      "# TYPE moragheb_incidents_open gauge",
      `moragheb_incidents_open ${openIncidents}`,
    ];
    return reply.type("text/plain; version=0.0.4").send(`${lines.join("\n")}\n`);
  });

  // Installed plugin catalog
  app.get("/api/plugins", async () => service.listPluginManifests());

  // GitOps YAML Export & Import (secrets are NEVER exported)
  app.get("/api/config/export", async (req, reply) => {
    const yaml = await exportConfigToYaml(service.repo);
    const accept = req.headers.accept ?? "";
    if (accept.includes("text/yaml") || accept.includes("application/yaml")) {
      return reply.type("text/yaml; charset=utf-8").send(yaml);
    }
    return { yaml };
  });

  app.post("/api/config/import", async (req) => {
    const body = z.object({ yaml: z.string().min(1) }).parse(req.body);
    const parsed = parseMoraghebYaml(body.yaml);
    const summary = await applyBootstrapConfig(service.repo, parsed);

    // Sync updated schedules and polling channels immediately
    const [allScheds, allActs] = await Promise.all([
      service.repo.listSchedules(),
      service.repo.listActivations({ category: "channel" }),
    ]);
    for (const s of allScheds) {
      await service.notifyScheduleChanged(s);
    }
    for (const a of allActs) {
      await service.notifyActivationChanged(a);
    }
    return { summary };
  });

  // Connections (Layer 2 Auth Profiles — NEVER returns raw secrets)
  app.get("/api/connections", async () => ({
    connections: await service.repo.listConnections(),
  }));

  app.post("/api/connections", async (req, reply) => {
    const body = CreateConnectionBody.parse(req.body);
    const created = await service.repo.createConnection(body);
    return reply.code(201).send(created);
  });

  app.get<{ Params: { id: string } }>("/api/connections/:id", async (req, reply) => {
    const conn = await service.repo.getConnectionPublic(req.params.id);
    if (!conn) return reply.code(404).send({ error: "NOT_FOUND", message: "Connection not found" });
    return conn;
  });

  app.patch<{ Params: { id: string } }>("/api/connections/:id", async (req, reply) => {
    const body = UpdateConnectionBody.parse(req.body);
    const updated = await service.repo.updateConnection(req.params.id, body);
    if (!updated) return reply.code(404).send({ error: "NOT_FOUND", message: "Connection not found" });
    return updated;
  });

  app.delete<{ Params: { id: string } }>("/api/connections/:id", async (req, reply) => {
    const deleted = await service.repo.deleteConnection(req.params.id);
    if (!deleted) return reply.code(404).send({ error: "NOT_FOUND", message: "Connection not found" });
    return { deleted: true };
  });

  app.post<{ Params: { id: string } }>("/api/connections/:id/test", async (req) => {
    return service.testConnection(req.params.id);
  });

  // Activations (Layer 3 Scoped Instances)
  app.get<{ Querystring: { category?: "source" | "channel"; tag?: string } }>(
    "/api/activations",
    async (req) => ({
      activations: await service.repo.listActivations({
        category: req.query.category,
        tag: req.query.tag,
      }),
    }),
  );

  app.post("/api/activations", async (req, reply) => {
    const body = CreateActivationBody.parse(req.body);
    const created = await service.repo.createActivation(body);
    await service.notifyActivationChanged(created);
    return reply.code(201).send(created);
  });

  app.get<{ Params: { id: string } }>("/api/activations/:id", async (req, reply) => {
    const act = await service.repo.getActivation(req.params.id);
    if (!act) return reply.code(404).send({ error: "NOT_FOUND", message: "Activation not found" });
    return act;
  });

  app.patch<{ Params: { id: string } }>("/api/activations/:id", async (req, reply) => {
    const body = UpdateActivationBody.parse(req.body);
    const updated = await service.repo.updateActivation(req.params.id, body);
    if (!updated) return reply.code(404).send({ error: "NOT_FOUND", message: "Activation not found" });
    await service.notifyActivationChanged(updated);
    return updated;
  });

  app.delete<{ Params: { id: string } }>("/api/activations/:id", async (req, reply) => {
    const deleted = await service.repo.deleteActivation(req.params.id);
    if (!deleted) return reply.code(404).send({ error: "NOT_FOUND", message: "Activation not found" });
    await service.notifyActivationDeleted(req.params.id);
    return { deleted: true };
  });

  app.post<{ Params: { id: string } }>("/api/activations/:id/test", async (req) => {
    return service.testActivation(req.params.id);
  });

  // Schedules
  app.get("/api/schedules", async () => ({
    schedules: await service.repo.listSchedules(),
  }));

  app.post("/api/schedules", async (req, reply) => {
    const body = CreateScheduleBody.parse(req.body);
    const created = await service.repo.createSchedule(body);
    await service.notifyScheduleChanged(created);
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { id: string } }>("/api/schedules/:id", async (req, reply) => {
    const body = CreateScheduleBody.partial().parse(req.body);
    const updated = await service.repo.updateSchedule(req.params.id, body);
    if (!updated) return reply.code(404).send({ error: "NOT_FOUND", message: "Schedule not found" });
    await service.notifyScheduleChanged(updated);
    return updated;
  });

  app.delete<{ Params: { id: string } }>("/api/schedules/:id", async (req, reply) => {
    const deleted = await service.repo.deleteSchedule(req.params.id);
    if (!deleted) return reply.code(404).send({ error: "NOT_FOUND", message: "Schedule not found" });
    await service.notifyScheduleDeleted(req.params.id);
    return { deleted: true };
  });

  app.post<{ Params: { id: string } }>("/api/schedules/:id/trigger", async (req) => {
    return service.triggerSchedule(req.params.id);
  });

  // Runs (Live Check, Live Ask, Specific-Time Forensic Analyze + SSE Stream)
  app.post("/api/runs/check", async (req, reply) => {
    const body = CheckRunBody.parse(req.body ?? {});
    const params = {
      mode: "live" as const,
      triggerSource: "api:check",
      activationIds: body.activationIds,
      tags: body.tags,
      lookbackSeconds: body.lookbackSeconds,
      channelActivationIds: body.channelActivationIds,
      skipLlm: true,
    };
    if (body.async) {
      return reply.code(202).send(await service.startRunAsync(params));
    }
    return service.executeRun(params);
  });

  app.post("/api/runs/ask", async (req, reply) => {
    const body = AskRunBody.parse(req.body);
    const params = {
      mode: "live" as const,
      triggerSource: "api:ask",
      prompt: body.prompt,
      activationIds: body.activationIds,
      tags: body.tags,
      lookbackSeconds: body.lookbackSeconds,
      channelActivationIds: body.channelActivationIds,
      llmConnectionId: body.llmConnectionId,
    };
    if (body.async) {
      return reply.code(202).send(await service.startRunAsync(params));
    }
    return service.executeRun(params);
  });

  app.post("/api/runs/analyze", async (req, reply) => {
    const body = AnalyzeRunBody.parse(req.body);
    const params = {
      mode: "historical" as const,
      triggerSource: "api:analyze",
      from: body.from,
      to: body.to,
      prompt: body.prompt,
      activationIds: body.activationIds,
      tags: body.tags,
      channelActivationIds: body.channelActivationIds,
      llmConnectionId: body.llmConnectionId,
    };
    if (body.async) {
      return reply.code(202).send(await service.startRunAsync(params));
    }
    return service.executeRun(params);
  });

  app.get<{ Querystring: { limit?: string } }>("/api/runs", async (req) => {
    const limit = req.query.limit ? Math.min(200, Math.max(1, Number(req.query.limit))) : 50;
    return { runs: await service.repo.listRuns(limit) };
  });

  app.get<{ Params: { id: string } }>("/api/runs/:id", async (req, reply) => {
    const detail = await service.repo.getRun(req.params.id);
    if (!detail) return reply.code(404).send({ error: "NOT_FOUND", message: "Run not found" });
    return detail;
  });

  app.get<{ Params: { id: string } }>("/api/runs/:id/stream", async (req, reply) => {
    const runId = req.params.id;
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const writeEvent = (event: { type: string; payload: unknown; timestamp: string }): void => {
      reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };

    const history = service.eventHub.getHistory(runId);
    for (const ev of history) {
      writeEvent(ev);
      if (ev.type === "run.completed" || ev.type === "run.failed") {
        reply.raw.end();
        return reply;
      }
    }

    const unsubscribe = await service.eventHub.subscribe(runId, (ev) => {
      writeEvent(ev);
      if (ev.type === "run.completed" || ev.type === "run.failed") {
        void unsubscribe().then(() => {
          reply.raw.end();
        });
      }
    });

    req.raw.on("close", () => {
      void unsubscribe();
    });

    return reply;
  });

  // Incidents
  app.get<{ Querystring: { limit?: string } }>("/api/incidents", async (req) => {
    const limit = req.query.limit ? Math.min(200, Math.max(1, Number(req.query.limit))) : 50;
    return { incidents: await service.repo.listIncidents(limit) };
  });

  app.get<{ Params: { id: string } }>("/api/incidents/:id", async (req, reply) => {
    const inc = await service.repo.getIncident(req.params.id);
    if (!inc) return reply.code(404).send({ error: "NOT_FOUND", message: "Incident not found" });
    return inc;
  });

  app.post<{ Params: { id: string } }>("/api/incidents/:id/ack", async (req, reply) => {
    const body = z.object({ actor: z.string().optional() }).parse(req.body ?? {});
    const updated = await service.repo.updateIncidentStatus(req.params.id, "acknowledged", body.actor);
    if (!updated) return reply.code(404).send({ error: "NOT_FOUND", message: "Incident not found" });
    return updated;
  });

  app.post<{ Params: { id: string } }>("/api/incidents/:id/resolve", async (req, reply) => {
    const updated = await service.repo.updateIncidentStatus(req.params.id, "resolved");
    if (!updated) return reply.code(404).send({ error: "NOT_FOUND", message: "Incident not found" });
    return updated;
  });

  app.post<{ Params: { id: string } }>("/api/incidents/:id/follow-up", async (req) => {
    const body = z.object({ question: z.string().min(1) }).parse(req.body);
    return service.followUpIncident(req.params.id, body.question);
  });

  app.get<{ Params: { id: string } }>("/api/incidents/:id/deliveries", async (req) => ({
    deliveries: await service.repo.listDeliveriesForIncident(req.params.id),
  }));

  // Bidirectional Channel Plugin Webhooks (signature verified inside plugin)
  app.post<{ Params: { activationId: string } }>(
    "/webhooks/channels/:activationId",
    async (req, reply) => {
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k] = Array.isArray(v) ? v[0] : v;
      }
      const query: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries((req.query ?? {}) as Record<string, unknown>)) {
        query[k] = typeof v === "string" ? v : undefined;
      }

      const result = await service.handleChannelWebhook(req.params.activationId, {
        headers,
        rawBody: req.rawBodyText ?? JSON.stringify(req.body ?? {}),
        body: req.body,
        query,
      });

      if (result.challenge !== undefined) {
        return reply.code(200).send(result.challenge);
      }
      return { ok: true, handled: result.handled, runId: result.runId };
    },
  );

  return app;
}
