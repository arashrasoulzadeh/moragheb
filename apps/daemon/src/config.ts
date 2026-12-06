import { z } from "zod";
import { generateVaultKeyHex } from "@moragheb/db";

export const DaemonEnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().default("0.0.0.0"),
  MORAGHEB_STORAGE: z.enum(["postgres", "memory"]).default("postgres"),
  DATABASE_URL: z
    .string()
    .default("postgresql://moragheb:moragheb@localhost:5432/moragheb"),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  MORAGHEB_VAULT_KEY: z.string().optional(),
  MORAGHEB_API_KEY: z.string().optional(),
  MORAGHEB_CONFIG_FILE: z.string().optional(),
  WEB_BASE_URL: z.string().url().optional(),
  LOG_LEVEL: z.string().default("info"),
  DEFAULT_LLM_PROVIDER: z
    .enum(["google", "openai", "anthropic", "ollama", "openai-compatible"])
    .optional(),
  DEFAULT_LLM_MODEL: z.string().optional(),
  DEFAULT_LLM_BASE_URL: z.string().url().optional(),
});

export type DaemonEnv = z.infer<typeof DaemonEnvSchema>;

export function loadDaemonEnv(env: Record<string, string | undefined> = process.env): DaemonEnv & {
  vaultKey: string;
} {
  const parsed = DaemonEnvSchema.parse(env);
  const vaultKey = parsed.MORAGHEB_VAULT_KEY ?? generateVaultKeyHex();
  return { ...parsed, vaultKey };
}
