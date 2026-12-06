import { createHash } from "node:crypto";
import {
  isAnomalousSeverity,
  type IncidentReport,
  type Severity,
} from "@moragheb/plugin-sdk";
import type { CooldownDecision, CooldownGuard } from "@moragheb/db";
import type { ActivationSnapshot } from "./types.js";

/**
 * Deterministic incident fingerprint derived from anomalous findings
 * (activationId + ruleId + entity), independent of transient timestamps or values.
 */
export function computeIncidentFingerprint(
  snapshots: readonly ActivationSnapshot[],
  fallbackTitle?: string,
): string {
  const keys: string[] = [];

  for (const snapshot of snapshots) {
    for (const finding of snapshot.findings) {
      if (isAnomalousSeverity(finding.severity)) {
        keys.push(`${snapshot.activationId}:${finding.ruleId}:${finding.entity}`);
      }
    }
  }

  keys.sort();
  const uniqueKeys = Array.from(new Set(keys));
  const canonical =
    uniqueKeys.length > 0 ? uniqueKeys.join("|") : `manual:${(fallbackTitle ?? "incident").toLowerCase().trim()}`;

  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

export class IncidentDeduplicator {
  constructor(
    private readonly cooldownGuard: CooldownGuard,
    private readonly defaultCooldownMs = 15 * 60 * 1000,
  ) {}

  async evaluate(
    snapshots: readonly ActivationSnapshot[],
    report: IncidentReport,
    cooldownMs?: number,
  ): Promise<{ fingerprint: string; decision: CooldownDecision }> {
    const fingerprint = computeIncidentFingerprint(snapshots, report.title);
    const decision = await this.cooldownGuard.checkAndMark(
      fingerprint,
      report.severity as Severity,
      cooldownMs ?? this.defaultCooldownMs,
    );

    return { fingerprint, decision };
  }
}
