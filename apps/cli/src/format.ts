import type { Severity } from "@moragheb/plugin-sdk";
import type { RunResponse } from "./client.js";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  green: "\x1b[32m",
  cyan: "\x1b[36m",
};

export function formatSeverityBadge(severity: Severity): string {
  switch (severity) {
    case "critical":
      return `${ANSI.red}${ANSI.bold}[CRITICAL]${ANSI.reset}`;
    case "warning":
      return `${ANSI.yellow}${ANSI.bold}[WARNING]${ANSI.reset}`;
    case "info":
      return `${ANSI.cyan}[INFO]${ANSI.reset}`;
    case "ok":
      return `${ANSI.green}[OK]${ANSI.reset}`;
  }
}

export function renderRunReport(run: RunResponse): string {
  const lines: string[] = [];

  lines.push(
    `${formatSeverityBadge(run.overallSeverity)} ${ANSI.bold}Moragheb ${run.mode.toUpperCase()} Run${ANSI.reset} ${ANSI.dim}(${run.runId} · ${run.durationMs}ms)${ANSI.reset}`,
  );
  lines.push("");

  lines.push(`${ANSI.bold}Stage 1 — Activations (${run.snapshots.length})${ANSI.reset}`);
  if (run.snapshots.length === 0) {
    lines.push(`  ${ANSI.dim}No matching enabled source activations.${ANSI.reset}`);
  } else {
    for (const snap of run.snapshots) {
      lines.push(
        `  ${formatSeverityBadge(snap.severity)} ${snap.activationName} ${ANSI.dim}[${snap.pluginType} · ${snap.source} · ${snap.latencyMs}ms · ${snap.signals.length} signals]${ANSI.reset}`,
      );
      for (const finding of snap.findings) {
        lines.push(`      ↳ ${finding.title}: ${finding.message}`);
        if (finding.deepLink) {
          lines.push(`        ${ANSI.cyan}${finding.deepLink}${ANSI.reset}`);
        }
      }
    }
  }

  if (run.incidentReport) {
    const rep = run.incidentReport;
    lines.push("");
    lines.push(`${ANSI.bold}Stage 2 — LLM Root-Cause Analysis${ANSI.reset}`);
    lines.push(`  ${ANSI.bold}Title:${ANSI.reset} ${rep.title}`);
    lines.push(`  ${ANSI.bold}Summary:${ANSI.reset} ${rep.summary}`);
    lines.push(`  ${ANSI.bold}Root Cause:${ANSI.reset} ${rep.rootCause} ${ANSI.dim}(confidence: ${rep.confidence})${ANSI.reset}`);
    if (rep.affectedComponents.length > 0) {
      lines.push(`  ${ANSI.bold}Affected:${ANSI.reset} ${rep.affectedComponents.join(", ")}`);
    }
    if (rep.evidence.length > 0) {
      lines.push(`  ${ANSI.bold}Evidence:${ANSI.reset}`);
      for (const ev of rep.evidence) {
        const link = ev.deepLink ? ` (${ANSI.cyan}${ev.deepLink}${ANSI.reset})` : "";
        lines.push(`    • [${ev.source}] ${ev.summary}${link}`);
      }
    }
    if (rep.recommendations.length > 0) {
      lines.push(`  ${ANSI.bold}Recommendations:${ANSI.reset}`);
      for (const rec of rep.recommendations) {
        lines.push(`    • ${rec}`);
      }
    }
  }

  return lines.join("\n");
}
