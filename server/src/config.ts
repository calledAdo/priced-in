import { z } from 'zod'

const booleanFromEnv = z
  .union([z.literal('1'), z.literal('0'), z.literal('true'), z.literal('false')])
  .default('0')
  .transform((value) => value === '1' || value === 'true')

const enabledFromEnv = z
  .union([z.literal('1'), z.literal('0'), z.literal('true'), z.literal('false')])
  .default('true')
  .transform((value) => value === '1' || value === 'true')

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
  PUBLIC_ORIGIN: z.string().url().default('http://localhost:5174'),
  /** Extra comma-separated origins allowed to call /api, or * for any (the packaged glasses app has no fixed origin). */
  CORS_ORIGINS: z.string().default(''),
  DEMO: booleanFromEnv,
  ANTHROPIC_API_KEY: z.string().default(''),
  CLAUDE_MODEL: z.string().min(1).default('claude-opus-5-5'),
  AI_BASE_URL: z.string().default(''),
  AI_API_KEY: z.string().default(''),
  AI_MODEL: z.string().default(''),
  // 'default' omits the field (for gateways that reject it).
  AI_REASONING_EFFORT: z.enum(['low', 'medium', 'high', 'default']).default('low'),
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(6_000),
  DEEPGRAM_API_KEY: z.string().default(''),
  TELEGRAM_BOT_TOKEN: z.string().default(''),
  BROADCAST_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(0),
  TRADING_MODE: z.enum(['paper', 'live']).default('paper'),
  TRADE_MAX_USD: z.coerce.number().positive().default(20),
  TRADE_DAILY_MAX_USD: z.coerce.number().positive().default(100),
  TRADE_DAILY_LOSS_MAX_USD: z.coerce.number().positive().default(50),
  SEC_USER_AGENT: z.string().default(''),
  FOMC_CONFIRM_ENABLED: enabledFromEnv,
  FED_FEED_CONFIRM_ENABLED: enabledFromEnv,
  SEC_CONFIRM_ENABLED: enabledFromEnv,
  BLS_CONFIRM_ENABLED: enabledFromEnv,
}).superRefine((value, context) => {
  if (value.AI_BASE_URL && !value.AI_MODEL.trim()) {
    context.addIssue({
      code: 'custom',
      path: ['AI_MODEL'],
      message: 'AI_MODEL is required when AI_BASE_URL is set',
    })
  }
})

const parsed = envSchema.parse(process.env)

export const config = Object.freeze(parsed)
type ParsedConfig = typeof parsed
type SourceConfigKey =
  | 'SEC_USER_AGENT'
  | 'FOMC_CONFIRM_ENABLED'
  | 'FED_FEED_CONFIRM_ENABLED'
  | 'SEC_CONFIRM_ENABLED'
  | 'BLS_CONFIRM_ENABLED'
type OptionalConfigKey =
  | 'CORS_ORIGINS'
  | SourceConfigKey
  | 'AI_BASE_URL'
  | 'AI_API_KEY'
  | 'AI_MODEL'
  | 'AI_REASONING_EFFORT'
  | 'AI_TIMEOUT_MS'
  | 'TRADING_MODE'
  | 'TRADE_MAX_USD'
  | 'TRADE_DAILY_MAX_USD'
  | 'TRADE_DAILY_LOSS_MAX_USD'
export type Config = Readonly<
  Omit<ParsedConfig, OptionalConfigKey> & Partial<Pick<ParsedConfig, OptionalConfigKey>>
>
