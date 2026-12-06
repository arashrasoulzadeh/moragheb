import { describe, expect, it } from "vitest";
import {
  LocalOnlyPolicyError,
  SecretRedactor,
  assertLocalOnlyCompliance,
  isLocalLlmConfig,
} from "../redactor.js";

describe("SecretRedactor & localOnly policy", () => {
  it("redacts tokens, JWTs, Grafana/API keys, URL credentials, and sensitive object keys", () => {
    const redactor = new SecretRedactor([/\bINTERNAL-[0-9]{6}\b/g]);

    const input = {
      authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890",
      message:
        "Failed calling https://admin:superpass@grafana.internal with token=glsa_abcdefghijklmnopqrstuv and key sk-proj-1234567890abcdefghij INTERNAL-998877",
      nested: {
        apiKey: "secret-api-key",
        safeField: "checkout-api latency=420ms",
      },
    };

    const redacted = redactor.redactValue(input);
    expect(redacted.authorization).toBe("[REDACTED]");
    expect(redacted.nested.apiKey).toBe("[REDACTED]");
    expect(redacted.nested.safeField).toBe("checkout-api latency=420ms");
    expect(redacted.message).not.toContain("superpass");
    expect(redacted.message).not.toContain("glsa_");
    expect(redacted.message).not.toContain("sk-proj-");
    expect(redacted.message).not.toContain("INTERNAL-998877");
  });

  it("blocks cloud LLM routing when any activation has localOnlyLlm: true", () => {
    expect(isLocalLlmConfig({ provider: "ollama", model: "llama3.1" })).toBe(true);
    expect(
      isLocalLlmConfig({
        provider: "openai-compatible",
        model: "qwen",
        baseUrl: "http://127.0.0.1:8000/v1",
      }),
    ).toBe(true);
    expect(isLocalLlmConfig({ provider: "google", model: "gemini-2.5-pro" })).toBe(false);

    expect(() =>
      assertLocalOnlyCompliance(
        [
          { name: "grafana-public", localOnlyLlm: false },
          { name: "grafana-pci-payments", localOnlyLlm: true },
        ],
        { provider: "google", model: "gemini-2.5-pro" },
      ),
    ).toThrow(LocalOnlyPolicyError);

    expect(() =>
      assertLocalOnlyCompliance(
        [{ name: "grafana-pci-payments", localOnlyLlm: true }],
        { provider: "ollama", model: "qwen2.5:14b" },
      ),
    ).not.toThrow();
  });
});
