#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { Command } from "commander";
import type { Severity } from "@moragheb/plugin-sdk";
import { MoraghebApiClient, type CliStreamEvent, type RunResponse } from "./client.js";
import { formatSeverityBadge, renderRunReport } from "./format.js";

export function buildCliProgram(
  io: { write: (text: string) => void; writeError: (text: string) => void } = {
    write: (text) => process.stdout.write(`${text}\n`),
    writeError: (text) => process.stderr.write(`${text}\n`),
  },
): Command {
  const program = new Command();

  program
    .name("moragheb")
    .description("Moragheb — Fast, plugin-based, LLM-powered watchdog CLI")
    .version("0.1.0")
    .option("--api <url>", "Daemon API base URL", process.env.MORAGHEB_API_URL ?? "http://localhost:4000")
    .option("--api-key <key>", "Daemon API key", process.env.MORAGHEB_API_KEY)
    .option("--json", "Output raw JSON for scripting/CI", false);

  const getClient = (): MoraghebApiClient => {
    const opts = program.opts<{ api: string; apiKey?: string }>();
    return new MoraghebApiClient({ baseUrl: opts.api, apiKey: opts.apiKey });
  };

  const printOutput = (data: unknown, humanRenderer: () => string): void => {
    const opts = program.opts<{ json: boolean }>();
    if (opts.json) {
      io.write(JSON.stringify(data, null, 2));
    } else {
      io.write(humanRenderer());
    }
  };

  const printStreamEvent = (ev: CliStreamEvent): void => {
    const opts = program.opts<{ json: boolean }>();
    if (opts.json) return;
    if (ev.type === "run.started") {
      io.write(`→ Started ${String(ev.payload.mode ?? "live")} run (${ev.runId.slice(0, 8)})...`);
    } else if (ev.type === "stage1.activation_complete") {
      const sev = (ev.payload.severity ?? "ok") as Severity;
      io.write(
        `  ${formatSeverityBadge(sev)} ${String(ev.payload.activationName ?? "plugin")} (${String(ev.payload.pluginType ?? "")} · ${String(ev.payload.latencyMs ?? 0)}ms)`,
      );
    } else if (ev.type === "stage2.tool_call") {
      io.write(
        `  ⚙ [${String(ev.payload.activationName ?? "")}] calling ${String(ev.payload.toolName ?? "")}...`,
      );
    }
  };

  program
    .command("check")
    .description("Run a fast live Stage 1 sweep across enabled plugins (0 LLM tokens)")
    .option("-t, --tag <tags...>", "Filter activations by tag")
    .option("-a, --activation <ids...>", "Filter by activation ID or name")
    .option("--lookback <seconds>", "Lookback window in seconds", "300")
    .option("--stream", "Stream live Stage 1 progress over SSE", false)
    .action(
      async (cmdOpts: {
        tag?: string[];
        activation?: string[];
        lookback: string;
        stream: boolean;
      }) => {
        const params = {
          tags: cmdOpts.tag,
          activationIds: cmdOpts.activation,
          lookbackSeconds: Number(cmdOpts.lookback),
        };
        const result = cmdOpts.stream
          ? await getClient().streamRun("/api/runs/check", params, printStreamEvent)
          : await getClient().check(params);
        printOutput(result, () => renderRunReport(result));
      },
    );

  program
    .command("ask")
    .description("Run a live sweep + Stage 2 LLM root-cause investigation")
    .argument("<prompt...>", "Question or symptom to investigate")
    .option("-t, --tag <tags...>", "Filter activations by tag")
    .option("-a, --activation <ids...>", "Filter by activation ID or name")
    .option("--lookback <seconds>", "Lookback window in seconds", "300")
    .option("--llm <connectionId>", "Override LLM connection ID")
    .option("--stream", "Stream live Stage 1 badges and Stage 2 tool calls over SSE", false)
    .action(
      async (
        promptWords: string[],
        cmdOpts: {
          tag?: string[];
          activation?: string[];
          lookback: string;
          llm?: string;
          stream: boolean;
        },
      ) => {
        const params = {
          prompt: promptWords.join(" "),
          tags: cmdOpts.tag,
          activationIds: cmdOpts.activation,
          lookbackSeconds: Number(cmdOpts.lookback),
          llmConnectionId: cmdOpts.llm,
        };
        const result = cmdOpts.stream
          ? await getClient().streamRun("/api/runs/ask", params, printStreamEvent)
          : await getClient().ask(params);
        printOutput(result, () => renderRunReport(result));
      },
    );

  program
    .command("analyze")
    .description("Run a specific-time historical forensic investigation over [from, to]")
    .requiredOption("--from <iso>", "Window start ISO-8601 timestamp")
    .requiredOption("--to <iso>", "Window end ISO-8601 timestamp")
    .option("-p, --prompt <text>", "Optional focus question")
    .option("-t, --tag <tags...>", "Filter activations by tag")
    .option("-a, --activation <ids...>", "Filter by activation ID or name")
    .option("--llm <connectionId>", "Override LLM connection ID")
    .option("--stream", "Stream live forensic progress over SSE", false)
    .action(
      async (cmdOpts: {
        from: string;
        to: string;
        prompt?: string;
        tag?: string[];
        activation?: string[];
        llm?: string;
        stream: boolean;
      }) => {
        const params = {
          from: new Date(cmdOpts.from).toISOString(),
          to: new Date(cmdOpts.to).toISOString(),
          prompt: cmdOpts.prompt,
          tags: cmdOpts.tag,
          activationIds: cmdOpts.activation,
          llmConnectionId: cmdOpts.llm,
        };
        const result = cmdOpts.stream
          ? await getClient().streamRun("/api/runs/analyze", params, printStreamEvent)
          : await getClient().analyze(params);
        printOutput(result, () => renderRunReport(result));
      },
    );

  const connCmd = program.command("connections").description("Manage shared Auth Connections");
  connCmd.command("list").action(async () => {
    const data = await getClient().request<{
      connections: Array<{ id: string; name: string; pluginType: string; category: string; healthStatus: string }>;
    }>("GET", "/api/connections");
    printOutput(data, () =>
      data.connections.length === 0
        ? "No connections configured."
        : data.connections
            .map((c) => `${c.name} (${c.pluginType}/${c.category}) [${c.healthStatus}]  id=${c.id}`)
            .join("\n"),
    );
  });
  connCmd
    .command("test")
    .argument("<id>", "Connection ID")
    .action(async (id: string) => {
      const res = await getClient().request<{ ok: boolean; status: string; message?: string }>(
        "POST",
        `/api/connections/${encodeURIComponent(id)}/test`,
      );
      printOutput(res, () => `${res.ok ? "OK" : "FAIL"} (${res.status}): ${res.message ?? ""}`);
    });

  const actCmd = program.command("activations").description("Manage scoped Plugin Activations");
  actCmd
    .command("list")
    .option("--category <cat>", "Filter by source or channel")
    .option("--tag <tag>", "Filter by tag")
    .action(async (cmdOpts: { category?: string; tag?: string }) => {
      const qs = new URLSearchParams();
      if (cmdOpts.category) qs.set("category", cmdOpts.category);
      if (cmdOpts.tag) qs.set("tag", cmdOpts.tag);
      const data = await getClient().request<{
        activations: Array<{
          id: string;
          name: string;
          pluginType: string;
          category: string;
          enabled: boolean;
          tags: string[];
        }>;
      }>("GET", `/api/activations${qs.toString() ? `?${qs.toString()}` : ""}`);
      printOutput(data, () =>
        data.activations.length === 0
          ? "No activations configured."
          : data.activations
              .map(
                (a) =>
                  `${a.enabled ? "●" : "○"} ${a.name} (${a.pluginType}/${a.category}) tags=[${a.tags.join(",")}]  id=${a.id}`,
              )
              .join("\n"),
      );
    });
  actCmd
    .command("test")
    .argument("<id>", "Activation ID")
    .action(async (id: string) => {
      const res = await getClient().request<RunResponse>(
        "POST",
        `/api/activations/${encodeURIComponent(id)}/test`,
      );
      printOutput(res, () => renderRunReport(res));
    });

  const schedCmd = program.command("schedules").description("Manage recurring watch schedules");
  schedCmd.command("list").action(async () => {
    const data = await getClient().request<{
      schedules: Array<{ id: string; name: string; cron: string; mode: string; enabled: boolean }>;
    }>("GET", "/api/schedules");
    printOutput(data, () =>
      data.schedules.length === 0
        ? "No schedules configured."
        : data.schedules
            .map((s) => `${s.enabled ? "●" : "○"} ${s.name} [${s.cron}] (${s.mode})  id=${s.id}`)
            .join("\n"),
    );
  });
  schedCmd
    .command("trigger")
    .argument("<id>", "Schedule ID")
    .action(async (id: string) => {
      const res = await getClient().request<RunResponse>(
        "POST",
        `/api/schedules/${encodeURIComponent(id)}/trigger`,
      );
      printOutput(res, () => renderRunReport(res));
    });

  const incCmd = program.command("incidents").description("Inspect and triage incidents");
  incCmd.command("list").action(async () => {
    const data = await getClient().request<{
      incidents: Array<{ id: string; severity: string; status: string; title: string; createdAt: string }>;
    }>("GET", "/api/incidents");
    printOutput(data, () =>
      data.incidents.length === 0
        ? "No incidents recorded."
        : data.incidents
            .map((i) => `[${i.severity.toUpperCase()}] (${i.status}) ${i.title}  id=${i.id}`)
            .join("\n"),
    );
  });
  incCmd
    .command("ack")
    .argument("<id>", "Incident ID")
    .action(async (id: string) => {
      const res = await getClient().request("POST", `/api/incidents/${encodeURIComponent(id)}/ack`, {});
      printOutput(res, () => `Incident ${id} acknowledged.`);
    });
  incCmd
    .command("resolve")
    .argument("<id>", "Incident ID")
    .action(async (id: string) => {
      const res = await getClient().request("POST", `/api/incidents/${encodeURIComponent(id)}/resolve`, {});
      printOutput(res, () => `Incident ${id} resolved.`);
    });

  const cfgCmd = program.command("config").description("Export or import GitOps moragheb.yaml");
  cfgCmd
    .command("export")
    .option("-o, --out <file>", "Write YAML to a file instead of stdout")
    .action(async (cmdOpts: { out?: string }) => {
      const res = await getClient().request<{ yaml: string }>("GET", "/api/config/export");
      if (cmdOpts.out) {
        await writeFile(cmdOpts.out, res.yaml, "utf8");
        printOutput({ written: cmdOpts.out }, () => `Exported GitOps config to ${cmdOpts.out}`);
      } else {
        printOutput(res, () => res.yaml);
      }
    });
  cfgCmd
    .command("import")
    .argument("<file>", "Path to moragheb.yaml file")
    .action(async (file: string) => {
      const yaml = await readFile(file, "utf8");
      const res = await getClient().request<{
        summary: {
          connectionsCreated: number;
          connectionsUpdated: number;
          activationsCreated: number;
          activationsUpdated: number;
          schedulesCreated: number;
          schedulesUpdated: number;
        };
      }>("POST", "/api/config/import", { yaml });
      const s = res.summary;
      printOutput(
        res,
        () =>
          `Applied ${file}: Connections (+${s.connectionsCreated}/~${s.connectionsUpdated}), Activations (+${s.activationsCreated}/~${s.activationsUpdated}), Schedules (+${s.schedulesCreated}/~${s.schedulesUpdated})`,
      );
    });

  return program;
}

const isCliEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/dist/index.js") || process.argv[1].endsWith("/moragheb"));

if (isCliEntry) {
  buildCliProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
