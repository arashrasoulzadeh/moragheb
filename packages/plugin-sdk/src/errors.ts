export class MoraghebError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(message, { cause: options?.cause });
    this.name = new.target.name;
    this.code = code;
    this.details = options?.details;
  }
}

export class PluginConfigError extends MoraghebError {
  constructor(message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super("PLUGIN_CONFIG_ERROR", message, options);
  }
}

export class PluginAuthError extends MoraghebError {
  constructor(message: string, options?: { cause?: unknown; details?: Record<string, unknown> }) {
    super("PLUGIN_AUTH_ERROR", message, options);
  }
}

export class PluginTimeoutError extends MoraghebError {
  constructor(
    activationId: string,
    timeoutMs: number,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(
      "PLUGIN_TIMEOUT",
      `Plugin activation '${activationId}' timed out after ${timeoutMs}ms`,
      { ...options, details: { activationId, timeoutMs, ...options?.details } },
    );
  }
}

export class CircuitBreakerOpenError extends MoraghebError {
  constructor(activationId: string, retryAfterMs: number) {
    super(
      "CIRCUIT_BREAKER_OPEN",
      `Circuit breaker open for activation '${activationId}'; retry after ${retryAfterMs}ms`,
      { details: { activationId, retryAfterMs } },
    );
  }
}

export class ChannelUnauthorizedError extends MoraghebError {
  constructor(message: string, options?: { details?: Record<string, unknown> }) {
    super("CHANNEL_UNAUTHORIZED", message, options);
  }
}
