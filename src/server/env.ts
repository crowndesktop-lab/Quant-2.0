import { z } from 'zod';

const VALID_NODE_ENVS = new Set(['development', 'production', 'test']);
const VALID_BINANCE_MODES = new Set(['live', 'testnet']);
const VOICE_ID_REGEX = /^[A-Za-z0-9]{10,40}$/;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  GEMINI_API_KEY: z.string().trim().optional().default(''),
  FREECRYPTOAPI_KEY: z.string().trim().optional().default(''),
  ELEVENLABS_API_KEY: z.string().trim().optional().default(''),
  ELEVENLABS_VOICE_ID: z
    .string()
    .trim()
    .regex(VOICE_ID_REGEX)
    .optional()
    .default('EXAVITQu4vr4xnSDxMaL'),
  HERMES_BINANCE_MARKET_MODE: z.enum(['live', 'testnet']).default('live'),
  BYBIT_API_KEY: z.string().trim().optional().default(''),
  BYBIT_API_SECRET: z.string().trim().optional().default(''),
  HERMES_STRICT_GENOME_V2_ONLY: z.boolean().default(false),
  HERMES_API_TOKEN: z.string().trim().optional().default(''),
  HERMES_SESSION_SECRET: z.string().trim().optional().default(''),
  HERMES_REQUIRE_AUTH_FOR_READS: z.boolean().default(false),
  HERMES_ALLOWED_ORIGINS: z.string().trim().optional().default(''),
  HERMES_SQLITE_PATH: z.string().trim().optional().default('data/hermes.sqlite'),
  APP_URL: z.string().trim().optional().default(''),
});

export type ValidatedServerEnv = z.infer<typeof envSchema>;

export function parseServerEnv(rawEnv: Record<string, string | undefined> = process.env): ValidatedServerEnv {
  const normalizedNodeEnv = rawEnv.NODE_ENV?.trim().toLowerCase();
  const safeNodeEnv = normalizedNodeEnv && VALID_NODE_ENVS.has(normalizedNodeEnv) ? normalizedNodeEnv : undefined;

  const rawBinanceMode = rawEnv.HERMES_BINANCE_MARKET_MODE?.trim().toLowerCase();
  let safeBinanceMode: 'live' | 'testnet' | undefined;
  if (rawBinanceMode) {
    if (VALID_BINANCE_MODES.has(rawBinanceMode)) {
      safeBinanceMode = rawBinanceMode as 'live' | 'testnet';
    } else {
      console.warn(
        '[Env] Unrecognized HERMES_BINANCE_MARKET_MODE value detected; falling back to "live" (expected "live" or "testnet").'
      );
      safeBinanceMode = 'live';
    }
  }

  const rawVoiceId = rawEnv.ELEVENLABS_VOICE_ID?.trim();
  const safeVoiceId = rawVoiceId && VOICE_ID_REGEX.test(rawVoiceId) ? rawVoiceId : undefined;

  const rawPort = rawEnv.PORT?.trim();
  const parsedPortNum = rawPort ? Number(rawPort) : NaN;
  const safePort =
    Number.isInteger(parsedPortNum) && parsedPortNum >= 1 && parsedPortNum <= 65535 ? rawPort : undefined;

  const rawRequireAuthForReads = rawEnv.HERMES_REQUIRE_AUTH_FOR_READS?.trim().toLowerCase();
  const requireAuthForReads = rawRequireAuthForReads === 'true' || rawRequireAuthForReads === '1';
  const rawStrictGenomeV2 = rawEnv.HERMES_STRICT_GENOME_V2_ONLY?.trim().toLowerCase();
  const strictGenomeV2Only = rawStrictGenomeV2 === 'true' || rawStrictGenomeV2 === '1';

  const result = envSchema.safeParse({
    NODE_ENV: safeNodeEnv,
    PORT: safePort,
    GEMINI_API_KEY: rawEnv.GEMINI_API_KEY,
    FREECRYPTOAPI_KEY: rawEnv.FREECRYPTOAPI_KEY,
    ELEVENLABS_API_KEY: rawEnv.ELEVENLABS_API_KEY,
    ELEVENLABS_VOICE_ID: safeVoiceId,
    HERMES_BINANCE_MARKET_MODE: safeBinanceMode,
    BYBIT_API_KEY: rawEnv.BYBIT_API_KEY,
    BYBIT_API_SECRET: rawEnv.BYBIT_API_SECRET,
    HERMES_STRICT_GENOME_V2_ONLY: strictGenomeV2Only,
    HERMES_API_TOKEN: rawEnv.HERMES_API_TOKEN,
    HERMES_SESSION_SECRET: rawEnv.HERMES_SESSION_SECRET,
    HERMES_REQUIRE_AUTH_FOR_READS: requireAuthForReads,
    HERMES_ALLOWED_ORIGINS: rawEnv.HERMES_ALLOWED_ORIGINS,
    HERMES_SQLITE_PATH: rawEnv.HERMES_SQLITE_PATH?.trim() || undefined,
    APP_URL: rawEnv.APP_URL,
  });

  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`ENV_VALIDATION_FAILED: ${issues}`);
  }
  return result.data;
}
