import { z } from 'zod';

const optional = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);

const envSchema = z.object({
  /** Unset picks the first provider with a key; `local` ignores keys. */
  CHAT_MODE: z.enum(['local', 'anthropic', 'openai']).optional(),
  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_BASE_URL: optional,
  ANTHROPIC_MODEL: z.string().default('claude-opus-5-5'),
  OPENAI_API_KEY: optional,
  OPENAI_BASE_URL: optional,
  OPENAI_MODEL: z.string().default('gpt-6.3-astra'),
});

export type Provider = 'anthropic' | 'openai';

export type ChatConfig =
  | { kind: 'local'; reason: string }
  | { kind: 'model'; provider: Provider; apiKey: string; baseURL: string | undefined; model: string };

/**
 * What an hour of outside cover costs, from AGENCY_RATE, for the estimate on an
 * outside-cover request. Unset or not a positive number, no estimate is shown.
 */
export function agencyRate(env: NodeJS.ProcessEnv): number | null {
  const rate = Number(env.AGENCY_RATE);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/** Which interpreter reads chat messages, from the environment. */
export function chatConfig(env: NodeJS.ProcessEnv): ChatConfig {
  const e = envSchema.parse(env);
  if (e.CHAT_MODE === 'local') return { kind: 'local', reason: 'CHAT_MODE=local' };
  const providers = {
    anthropic: { apiKey: e.ANTHROPIC_API_KEY, baseURL: e.ANTHROPIC_BASE_URL, model: e.ANTHROPIC_MODEL },
    openai: { apiKey: e.OPENAI_API_KEY, baseURL: e.OPENAI_BASE_URL, model: e.OPENAI_MODEL },
  };
  const provider = e.CHAT_MODE ?? (['anthropic', 'openai'] as const).find((p) => providers[p].apiKey);
  if (!provider) return { kind: 'local', reason: 'no API key' };
  const { apiKey, ...rest } = providers[provider];
  if (!apiKey) return { kind: 'local', reason: `${provider.toUpperCase()}_API_KEY not set` };
  return { kind: 'model', provider, apiKey, ...rest };
}
