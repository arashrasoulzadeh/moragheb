import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV1 } from "ai";
import { MoraghebError } from "@moragheb/plugin-sdk";
import type { LlmConfig } from "./types.js";

export function createLanguageModel(config: LlmConfig): LanguageModelV1 {
  switch (config.provider) {
    case "google": {
      const google = createGoogleGenerativeAI({
        apiKey: config.apiKey ?? process.env.GOOGLE_GENERATIVE_AI_API_KEY,
        baseURL: config.baseUrl,
      });
      return google(config.model);
    }

    case "openai": {
      const openai = createOpenAI({
        apiKey: config.apiKey ?? process.env.OPENAI_API_KEY,
        baseURL: config.baseUrl,
      });
      return openai(config.model);
    }

    case "anthropic": {
      const anthropic = createAnthropic({
        apiKey: config.apiKey ?? process.env.ANTHROPIC_API_KEY,
        baseURL: config.baseUrl,
      });
      return anthropic(config.model);
    }

    case "ollama": {
      const ollama = createOpenAICompatible({
        name: "ollama",
        baseURL: config.baseUrl ?? process.env.OLLAMA_BASE_URL ?? "http://localhost:11434/v1",
        apiKey: config.apiKey ?? "ollama",
      });
      return ollama.chatModel(config.model);
    }

    case "openai-compatible": {
      if (!config.baseUrl) {
        throw new MoraghebError(
          "LLM_CONFIG_ERROR",
          "openai-compatible provider requires config.baseUrl",
        );
      }
      const compatible = createOpenAICompatible({
        name: "openai-compatible",
        baseURL: config.baseUrl,
        apiKey: config.apiKey,
      });
      return compatible.chatModel(config.model);
    }
  }
}
