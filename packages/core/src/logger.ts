import pino, { type Logger } from "pino";
import type { PluginLogger } from "@moragheb/plugin-sdk";

export function createCoreLogger(level = process.env.LOG_LEVEL ?? "info"): Logger {
  return pino({
    name: "moragheb",
    level,
    redact: {
      paths: [
        "secret",
        "*.secret",
        "*.token",
        "*.password",
        "*.apiKey",
        "*.authorization",
        "headers.authorization",
        "authHeaders.*",
      ],
      censor: "[REDACTED]",
    },
  });
}

export function createPluginLogger(
  baseLogger: Logger,
  bindings: {
    runId?: string;
    activationId?: string;
    connectionId?: string;
    pluginType: string;
  },
): PluginLogger {
  const child = baseLogger.child(bindings);
  return {
    debug: (msg, meta) => (meta ? child.debug(meta, msg) : child.debug(msg)),
    info: (msg, meta) => (meta ? child.info(meta, msg) : child.info(msg)),
    warn: (msg, meta) => (meta ? child.warn(meta, msg) : child.warn(msg)),
    error: (msg, meta) => (meta ? child.error(meta, msg) : child.error(msg)),
  };
}
