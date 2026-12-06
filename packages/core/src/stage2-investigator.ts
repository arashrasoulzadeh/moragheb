import { generateText, tool, type CoreTool } from "ai";
import {
  IncidentReportSchema,
  MoraghebError,
  expandWindowWithPreMargin,
  maxSeverity,
  type ActivationContext,
  type IncidentReport,
  type PluginTool,
  type TimeWindow,
} from "@moragheb/plugin-sdk";
import type { RunStreamEvent, TokenUsageRecord } from "@moragheb/db";
import { createLanguageModel } from "./llm-factory.js";
import { SecretRedactor, assertLocalOnlyCompliance } from "./redactor.js";
import type { PluginRegistry } from "./registry.js";
import type { ActivationSnapshot, LlmConfig } from "./types.js";

export interface Stage2ToolDescriptor {
  id: string;
  activationId: string;
  activationName: string;
  pluginTool: PluginTool<unknown>;
}

export interface Stage2LlmInput {
  systemPrompt: string;
  userPrompt: string;
  llmConfig: LlmConfig;
  tools: readonly Stage2ToolDescriptor[];
  invokeTool: (toolId: string, args: unknown) => Promise<unknown>;
  signal?: AbortSignal;
}

export interface Stage2LlmOutput {
  report: IncidentReport;
  tokenUsage?: TokenUsageRecord;
}

export type Stage2LlmExecutor = (input: Stage2LlmInput) => Promise<Stage2LlmOutput>;

export interface Stage2InvestigateOptions {
  runId: string;
  window: TimeWindow;
  prompt?: string;
  snapshots: readonly ActivationSnapshot[];
  resolvedContexts: ReadonlyMap<
    string,
    ActivationContext<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>
  >;
  llmConfig: LlmConfig;
  preWindowMarginMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: RunStreamEvent) => Promise<void> | void;
}

function sanitizeToolId(activationName: string, toolName: string): string {
  const slug = activationName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  const cleanTool = toolName.toLowerCase().replace(/[^a-z0-9_]+/g, "_");
  return `${slug}__${cleanTool}`.slice(0, 64);
}

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  // Strip optional ```json ... ``` fence
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    throw new MoraghebError("LLM_INVALID_JSON", "LLM response did not contain valid JSON");
  }
}

const SYSTEM_PROMPT = `You are Moragheb, a senior SRE and observability watchdog AI.
Analyze the cross-plugin telemetry snapshot from Stage 1 and, if helpful, call the provided read-only drill-down tools to determine the root cause.

Rules:
1. Only cite facts observed in Stage 1 snapshots or tool outputs. Never fabricate logs, metrics, or URLs.
2. Preserve any deepLink URLs from signals/tools inside the evidence array.
3. Keep investigation focused and stop calling tools once you have sufficient evidence.
4. Respond with ONLY a single valid JSON object matching this exact schema:
{
  "severity": "ok" | "info" | "warning" | "critical",
  "title": "short incident title",
  "summary": "concise executive summary",
  "rootCause": "probable root cause grounded in evidence",
  "confidence": "low" | "medium" | "high",
  "affectedComponents": ["service-a"],
  "timeline": [{ "timestamp": "ISO-8601", "source": "activation-name", "event": "what happened", "severity": "warning" }],
  "evidence": [{ "source": "activation-name", "timestamp": "ISO-8601", "summary": "fact", "deepLink": "https://..." }],
  "recommendations": ["concrete next step"]
}`;

export class Stage2Investigator {
  private readonly redactor: SecretRedactor;
  private readonly llmExecutor: Stage2LlmExecutor;

  constructor(
    private readonly registry: PluginRegistry,
    options?: {
      redactor?: SecretRedactor;
      llmExecutor?: Stage2LlmExecutor;
    },
  ) {
    this.redactor = options?.redactor ?? new SecretRedactor();
    this.llmExecutor = options?.llmExecutor ?? this.defaultVercelAiExecutor.bind(this);
  }

  async investigate(options: Stage2InvestigateOptions): Promise<Stage2LlmOutput> {
    // Enforce localOnly privacy policy before any data is prepared for the LLM.
    assertLocalOnlyCompliance(
      options.snapshots.map((s) => ({
        name: s.activationName,
        localOnlyLlm: s.localOnlyLlm,
      })),
      options.llmConfig,
    );

    const redactedSnapshots = this.redactor.redactValue(options.snapshots);
    const redactedPrompt = options.prompt ? this.redactor.redactString(options.prompt) : undefined;
    const maxToolOutputChars = options.llmConfig.maxToolOutputChars ?? 12_000;

    // Scope Stage 2 drill-down tools strictly to [window.from - margin, window.to].
    const scopedRange = expandWindowWithPreMargin(
      options.window,
      options.preWindowMarginMs ?? 10 * 60 * 1000,
    );
    const toolWindow: TimeWindow = {
      mode: options.window.mode,
      from: scopedRange.from,
      to: scopedRange.to,
    };

    const toolDescriptors: Stage2ToolDescriptor[] = [];
    const toolMap = new Map<string, Stage2ToolDescriptor>();

    for (const snapshot of options.snapshots) {
      const plugin = this.registry.getSource(snapshot.pluginType);
      const actCtx = options.resolvedContexts.get(snapshot.activationId);
      if (!plugin?.getTools || !actCtx) {
        continue;
      }

      const tools = plugin.getTools(actCtx, toolWindow);
      for (const pluginTool of tools) {
        if (pluginTool.readOnly !== true) {
          throw new MoraghebError(
            "UNSAFE_TOOL",
            `Refusing to expose non-read-only tool '${pluginTool.name}' from '${snapshot.activationName}'`,
          );
        }

        const id = sanitizeToolId(snapshot.activationName, pluginTool.name);
        const descriptor: Stage2ToolDescriptor = {
          id,
          activationId: snapshot.activationId,
          activationName: snapshot.activationName,
          pluginTool,
        };
        toolDescriptors.push(descriptor);
        toolMap.set(id, descriptor);
      }
    }

    const invokeTool = async (toolId: string, rawArgs: unknown): Promise<unknown> => {
      const descriptor = toolMap.get(toolId);
      if (!descriptor) {
        throw new MoraghebError("UNKNOWN_TOOL", `Tool '${toolId}' is not registered for this run`);
      }

      await options.onEvent?.({
        runId: options.runId,
        type: "stage2.tool_call",
        timestamp: new Date().toISOString(),
        payload: {
          toolId,
          activationId: descriptor.activationId,
          activationName: descriptor.activationName,
          toolName: descriptor.pluginTool.name,
        },
      });

      const toolSignal = options.signal ?? AbortSignal.timeout(10_000);
      const result = await descriptor.pluginTool.execute(rawArgs, toolSignal);
      const redactedResult = this.redactor.redactValue(result);

      const serialized = JSON.stringify(redactedResult);
      if (serialized.length > maxToolOutputChars) {
        return {
          truncated: true,
          deepLink: redactedResult.deepLink,
          preview: serialized.slice(0, maxToolOutputChars),
        };
      }
      return redactedResult;
    };

    const userPrompt = this.buildUserPrompt(options.window, redactedPrompt, redactedSnapshots);
    const result = await this.llmExecutor({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt,
      llmConfig: options.llmConfig,
      tools: toolDescriptors,
      invokeTool,
      signal: options.signal,
    });

    const validatedReport = IncidentReportSchema.parse(result.report);
    return {
      report: validatedReport,
      tokenUsage: result.tokenUsage,
    };
  }

  private buildUserPrompt(
    window: TimeWindow,
    prompt: string | undefined,
    snapshots: readonly ActivationSnapshot[],
  ): string {
    const payload = {
      mode: window.mode,
      timeWindow: { from: window.from, to: window.to },
      userQuestion: prompt ?? "Analyze all telemetry signals and report any problems or root causes.",
      overallStage1Severity: maxSeverity(snapshots.map((s) => s.severity)),
      activations: snapshots.map((s) => ({
        activationId: s.activationId,
        activationName: s.activationName,
        pluginType: s.pluginType,
        tags: s.tags,
        source: s.source,
        severity: s.severity,
        latencyMs: s.latencyMs,
        error: s.error,
        findings: s.findings,
        signals: s.signals,
      })),
    };

    return JSON.stringify(payload, null, 2);
  }

  private async defaultVercelAiExecutor(input: Stage2LlmInput): Promise<Stage2LlmOutput> {
    const model = createLanguageModel(input.llmConfig);
    const aiTools: Record<string, CoreTool> = {};

    for (const desc of input.tools) {
      aiTools[desc.id] = tool({
        description: `[${desc.activationName}] ${desc.pluginTool.description}`,
        parameters: desc.pluginTool.inputSchema,
        execute: async (args) => input.invokeTool(desc.id, args),
      });
    }

    const response = await generateText({
      model,
      system: input.systemPrompt,
      prompt: input.userPrompt,
      tools: Object.keys(aiTools).length > 0 ? aiTools : undefined,
      maxSteps: input.llmConfig.maxSteps ?? 6,
      maxTokens: input.llmConfig.maxTokens ?? 2048,
      abortSignal: input.signal,
    });

    const parsedJson = extractJsonObject(response.text);
    const report = IncidentReportSchema.parse(parsedJson);

    const tokenUsage: TokenUsageRecord | undefined =
      response.usage && Number.isFinite(response.usage.totalTokens)
        ? {
            promptTokens: response.usage.promptTokens,
            completionTokens: response.usage.completionTokens,
            totalTokens: response.usage.totalTokens,
          }
        : undefined;

    return { report, tokenUsage };
  }
}
