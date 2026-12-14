import crypto from 'node:crypto';
import net from 'node:net';
import cors from 'cors';
import type { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { z } from 'zod';
import { HermesSqliteStore } from './sqliteStore.js';

/**
 * 1. Secret Redaction
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /sk-[0-9A-Za-z_-]{16,}/g,
  /sk_[0-9A-Za-z_-]{16,}/g,
  /ghp_[0-9A-Za-z]{20,}/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
];

export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let out = String(input ?? '');
  for (const raw of extraSecrets) {
    if (raw && raw.length >= 6) {
      out = out.split(raw).join('[REDACTED]');
    }
  }
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, (match, prefix) => (prefix ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

/**
 * 2. Voice ID Validation
 */
export function isValidElevenLabsVoiceId(voiceId: unknown): voiceId is string {
  return typeof voiceId === 'string' && /^[A-Za-z0-9]{10,40}$/.test(voiceId.trim());
}

/**
 * 3. Outbound SSRF Guard (strict HTTPS, static host allowlist, zero private/loopback/metadata IPs)
 */
export const ALLOWED_OUTBOUND_HOSTS: ReadonlySet<string> = new Set([
  'api.binance.com',
  'api1.binance.com',
  'api2.binance.com',
  'api3.binance.com',
  'data-api.binance.vision',
  'fapi.binance.com',
  'testnet.binance.vision',
  'api1.testnet.binance.vision',
  'api.kucoin.com',
  'api.exchange.coinbase.com',
  'api.freecryptoapi.com',
  'api.alternative.me',
  'api.elevenlabs.io',
]);

export function isPrivateOrReservedIp(host: string): boolean {
  const cleaned = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost') || cleaned.endsWith('.local')) {
    return true;
  }
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    const parts = cleaned.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true; // cloud metadata 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  } else if (ipVersion === 6) {
    if (
      cleaned === '::1' ||
      cleaned === '::' ||
      cleaned.startsWith('fc') ||
      cleaned.startsWith('fd') ||
      cleaned.startsWith('fe80') ||
      cleaned.startsWith('::ffff:127.') ||
      cleaned.startsWith('::ffff:10.') ||
      cleaned.startsWith('::ffff:169.254.') ||
      cleaned.startsWith('::ffff:192.168.')
    ) {
      return true;
    }
  }
  return false;
}

export function validateOutboundMarketUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`SSRF_BLOCKED_INVALID_URL: Malformed outbound URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`SSRF_BLOCKED_PROTOCOL: Only https: is allowed for outbound requests.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`SSRF_BLOCKED_CREDENTIALS: Embedded URL credentials are forbidden.`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (isPrivateOrReservedIp(hostname)) {
    throw new Error(`SSRF_BLOCKED_PRIVATE_HOST: Access to private/loopback/metadata host '${hostname}' is forbidden.`);
  }
  if (!ALLOWED_OUTBOUND_HOSTS.has(hostname)) {
    throw new Error(`SSRF_BLOCKED_HOST_NOT_ALLOWLISTED: Outbound host '${hostname}' is not allowlisted.`);
  }
  return parsed;
}

/**
 * 4. Named Concurrency Mutex (prevents overlapping mutation races)
 */
const activeLocks = new Map<string, Promise<void>>();

export async function withNamedLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
  const prev = activeLocks.get(lockName) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  activeLocks.set(lockName, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (activeLocks.get(lockName) === chained) {
      activeLocks.delete(lockName);
    }
  }
}

/**
 * 5. Zod Request Body Validation Middleware (BOPLA / mass-assignment defense)
 */
export function validateBody<T extends z.ZodTypeAny>(schema: T) {
  return (req: Request, res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_REQUEST_BODY',
        error: 'Request payload failed strict schema validation.',
        details: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }
    req.body = parsed.data;
    return next();
  };
}

/**
 * 6. Server-Side Authentication (Bearer token from env OR claimed scrypt admin password -> signed bearer session)
 */
export class HermesAuthService {
  private readonly store: HermesSqliteStore | null;
  private readonly envToken: string;
  private readonly sessionSecret: Buffer;
  private readonly requireAuthForReads: boolean;

  constructor(options: {
    store?: HermesSqliteStore | null;
    envToken?: string;
    sessionSecret?: string;
    requireAuthForReads?: boolean;
  }) {
    this.store = options.store ?? null;
    this.envToken = (options.envToken ?? process.env.HERMES_API_TOKEN ?? '').trim();
    const rawSecret = (options.sessionSecret ?? process.env.HERMES_SESSION_SECRET ?? '').trim();
    // Session signing key is strictly in-memory / process.env only; NEVER persisted to SQLite or backups.
    this.sessionSecret = rawSecret ? Buffer.from(rawSecret, 'utf8') : crypto.randomBytes(32);
    this.requireAuthForReads = Boolean(options.requireAuthForReads);
  }

  public getForbiddenBackupSecretBuffers(): Buffer[] {
    const out: Buffer[] = [];
    if (this.sessionSecret.length >= 8) {
      out.push(this.sessionSecret);
      out.push(Buffer.from(this.sessionSecret.toString('hex'), 'utf8'));
      out.push(Buffer.from(this.sessionSecret.toString('base64'), 'utf8'));
    }
    if (this.envToken.length >= 8) {
      out.push(Buffer.from(this.envToken, 'utf8'));
    }
    return out;
  }

  public isReadAuthRequired(): boolean {
    return this.requireAuthForReads;
  }

  public isEnvTokenConfigured(): boolean {
    return this.envToken.length > 0;
  }

  public isAdminClaimed(): boolean {
    return Boolean(this.store?.getAuthCredential());
  }

  public getAuthStatus(): {
    authRequiredForMutations: true;
    authRequiredForReads: boolean;
    envTokenConfigured: boolean;
    adminPasswordClaimed: boolean;
    claimAvailable: boolean;
    sessionSecretStoredInSqlite: false;
  } {
    const envTokenConfigured = this.isEnvTokenConfigured();
    const adminPasswordClaimed = this.isAdminClaimed();
    return {
      authRequiredForMutations: true,
      authRequiredForReads: this.requireAuthForReads,
      envTokenConfigured,
      adminPasswordClaimed,
      claimAvailable: !envTokenConfigured && !adminPasswordClaimed && Boolean(this.store),
      sessionSecretStoredInSqlite: false,
    };
  }

  public hashPassword(password: string, saltHex?: string): { salt: string; hash: string } {
    const salt = saltHex ?? crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return { salt, hash: derived };
  }

  public claimFirstRunAdmin(password: string): { token: string; expiresAtUtc: string } {
    if (this.isEnvTokenConfigured()) {
      const err: any = new Error('HERMES_API_TOKEN is already configured via environment variables.');
      err.code = 'ENV_TOKEN_OVERRIDES_CLAIM';
      throw err;
    }
    if (!this.store) {
      throw new Error('AUTH_STORE_UNAVAILABLE');
    }
    if (typeof password !== 'string' || password.length < 12) {
      const err: any = new Error('Admin passcode must be at least 12 characters.');
      err.code = 'WEAK_PASSCODE';
      throw err;
    }
    const { salt, hash } = this.hashPassword(password);
    this.store.claimAuthCredentialOnce(salt, hash);
    return this.issueSessionToken('admin');
  }

  public loginWithPasscode(passcode: string): { token: string; expiresAtUtc: string } | null {
    if (this.isEnvTokenConfigured()) {
      if (this.constantTimeEqual(passcode, this.envToken)) {
        return this.issueSessionToken('env_admin');
      }
      return null;
    }
    const cred = this.store?.getAuthCredential();
    if (!cred) return null;
    const { hash } = this.hashPassword(passcode, cred.scryptSalt);
    if (!this.constantTimeEqual(hash, cred.scryptHash)) {
      return null;
    }
    return this.issueSessionToken('admin');
  }

  public issueSessionToken(subject: string, ttlMs: number = 12 * 3600_000): {
    token: string;
    expiresAtUtc: string;
  } {
    const exp = Date.now() + ttlMs;
    const payload = Buffer.from(JSON.stringify({ sub: subject, exp }), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.sessionSecret).update(payload).digest('base64url');
    return {
      token: `${payload}.${sig}`,
      expiresAtUtc: new Date(exp).toISOString(),
    };
  }

  public verifyBearerToken(rawHeader: string | undefined): boolean {
    if (!rawHeader || !rawHeader.startsWith('Bearer ')) return false;
    const token = rawHeader.slice('Bearer '.length).trim();
    if (!token) return false;

    // 1. Direct env API token match
    if (this.isEnvTokenConfigured() && this.constantTimeEqual(token, this.envToken)) {
      return true;
    }

    // 2. Signed session token match
    const dotIdx = token.indexOf('.');
    if (dotIdx <= 0) return false;
    const payload = token.slice(0, dotIdx);
    const sig = token.slice(dotIdx + 1);
    const expectedSig = crypto
      .createHmac('sha256', this.sessionSecret)
      .update(payload)
      .digest('base64url');
    if (!this.constantTimeEqual(sig, expectedSig)) return false;

    try {
      const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        exp?: number;
      };
      return typeof decoded.exp === 'number' && decoded.exp > Date.now();
    } catch {
      return false;
    }
  }

  public requireAuthMiddleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      if (this.verifyBearerToken(req.headers.authorization)) {
        return next();
      }
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Valid Authorization: Bearer token required for this operation.',
        authStatus: this.getAuthStatus(),
      });
    };
  }

  private constantTimeEqual(a: string, b: string): boolean {
    const ba = Buffer.from(a, 'utf8');
    const bb = Buffer.from(b, 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  }
}

/**
 * 7. Strict CORS Allowlist & Security Headers
 */
export function createStrictCorsMiddleware(extraOriginsCsv: string = '') {
  const configured = new Set(
    extraOriginsCsv
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  if (process.env.APP_URL) {
    try {
      configured.add(new URL(process.env.APP_URL).origin);
    } catch {
      // ignore invalid APP_URL
    }
  }

  return cors((req, callback) => {
    const rawOrigin = req.headers['origin'];
    const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    // Same-origin / server-to-server requests have no Origin header
    if (!origin) {
      return callback(null, { origin: false });
    }

    try {
      const parsedOrigin = new URL(origin);
      const rawForwardedHost = req.headers['x-forwarded-host'];
      const rawHost = req.headers['host'];
      const hostHeader =
        (Array.isArray(rawForwardedHost) ? rawForwardedHost[0] : rawForwardedHost) ||
        (Array.isArray(rawHost) ? rawHost[0] : rawHost) ||
        '';
      const reqHost = hostHeader.split(',')[0]?.trim();
      const isSameHost = Boolean(reqHost && parsedOrigin.host.toLowerCase() === reqHost.toLowerCase());
      const isLocalDev =
        parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1';
      const isExplicitlyAllowed = configured.has(parsedOrigin.origin);

      if (isSameHost || isLocalDev || isExplicitlyAllowed) {
        return callback(null, {
          origin: true,
          methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
          allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
        });
      }
    } catch {
      // malformed Origin header
    }

    return callback(null, { origin: false });
  });
}

export function createSecurityHeadersMiddleware() {
  return helmet({
    // Keep iframe embedding compatible with AI Studio preview while hardening all other headers
    frameguard: false,
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });
}

/**
 * 8. Rate Limiting
 */
export function createApiRateLimiter() {
  return rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => req.path.startsWith('/healthz'),
    message: {
      success: false,
      code: 'RATE_LIMIT_EXCEEDED',
      error: 'Too many requests. Please slow down.',
    },
  });
}

export function createStrictMutationRateLimiter() {
  return rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
      success: false,
      code: 'MUTATION_RATE_LIMIT_EXCEEDED',
      error: 'Too many write/auth/compute requests. Try again shortly.',
    },
  });
}
