import { MoraghebError } from "@moragheb/plugin-sdk";
import type { LlmConfig, StoredActivation } from "./types.js";

const REDACTED = "[REDACTED]";

const SENSITIVE_KEY_PATTERN =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|password|passwd|pwd|private[-_]?key|client[-_]?secret|signing[-_]?secret|webhook[-_]?secret)$/i;

const DEFAULT_VALUE_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // PEM private keys
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  // Bearer tokens & JWTs
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: `$1 ${REDACTED}`,
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  // Common provider tokens (Grafana service accounts, OpenAI, Anthropic, GitHub, Slack, AWS)
  {
    pattern: /\bglsa_[A-Za-z0-9_]{16,}\b/g,
    replacement: "[REDACTED_GRAFANA_TOKEN]",
  },
  {
    pattern: /\b(?:sk-ant-|sk-proj-|sk-)[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SLACK_TOKEN]",
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_AWS_KEY]",
  },
  // Inline key=value / key: value secrets in log lines
  {
    pattern:
      /\b(password|passwd|secret|api_key|apikey|access_token|refresh_token|client_secret|token)\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    replacement: `$1$2${REDACTED}`,
  },
  // Credentials embedded in URLs: https://user:pass@host
  {
    pattern: /\b(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
    replacement: `$1$2:${REDACTED}@`,
  },
];

export class LocalOnlyPolicyError extends MoraghebError {
  constructor(activationNames: string[], provider: string) {
    super(
      "LOCAL_ONLY_LLM_VIOLATION",
      `Refusing to route localOnly activation(s) [${activationNames.join(", ")}] to non-local LLM provider '${provider}'`,
      { details: { activationNames, provider } },
    );
  }
}

export function isLocalLlmConfig(config: LlmConfig): boolean {
  if (config.provider === "ollama") {
    return true;
  }
  if (config.isLocal === true) {
    return true;
  }
  if (config.provider === "openai-compatible" && config.baseUrl) {
    try {
      const host = new URL(config.baseUrl).hostname.toLowerCase();
      return (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host === "host.docker.internal" ||
        host.endsWith(".local")
      );
    } catch {
      return false;
    }
  }
  return false;
}

export function assertLocalOnlyCompliance(
  activations: ReadonlyArray<Pick<StoredActivation, "name" | "localOnlyLlm">>,
  llmConfig: LlmConfig,
): void {
  const localOnlyActivations = activations.filter((a) => a.localOnlyLlm);
  if (localOnlyActivations.length > 0 && !isLocalLlmConfig(llmConfig)) {
    throw new LocalOnlyPolicyError(
      localOnlyActivations.map((a) => a.name),
      llmConfig.provider,
    );
  }
}

export class SecretRedactor {
  private readonly customPatterns: RegExp[];

  constructor(customPatterns: RegExp[] = []) {
    this.customPatterns = customPatterns;
  }

  redactString(input: string): string {
    let output = input;
    for (const rule of DEFAULT_VALUE_PATTERNS) {
      output = output.replace(rule.pattern, rule.replacement);
    }
    for (const pattern of this.customPatterns) {
      output = output.replace(pattern, REDACTED);
    }
    return output;
  }

  redactValue<T>(value: T): T {
    return this.redactUnknown(value, 0) as T;
  }

  private redactUnknown(value: unknown, depth: number): unknown {
    if (depth > 20) {
      return "[REDACTED_MAX_DEPTH]";
    }
    if (typeof value === "string") {
      return this.redactString(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactUnknown(item, depth + 1));
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (SENSITIVE_KEY_PATTERN.test(k)) {
          out[k] = REDACTED;
        } else {
          out[k] = this.redactUnknown(v, depth + 1);
        }
      }
      return out;
    }
    return value;
  }
}
