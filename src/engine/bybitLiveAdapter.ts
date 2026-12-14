import crypto from 'node:crypto';
import type { ReadOnlyHttpTransport } from './binanceTestnetAdapter.js';

export const ALLOWED_BYBIT_LIVE_HOSTS: readonly string[] = Object.freeze([
  'api.bybit.com',
  'api.bytick.com',
]);

export const DEFAULT_BYBIT_LIVE_BASE_URL = 'https://api.bybit.com';

export const ALLOWED_BYBIT_PUBLIC_READ_ONLY_PATHS: readonly string[] = Object.freeze([
  '/v5/market/time',
  '/v5/market/tickers',
  '/v5/market/orderbook',
  '/v5/market/kline',
]);

/**
 * Strictly read-only authenticated endpoint allowlist.
 * Order, position, transfer, and withdrawal paths are structurally forbidden.
 */
export const ALLOWED_BYBIT_AUTH_READ_ONLY_PATHS: readonly string[] = Object.freeze([
  '/v5/account/fee-rate',
]);

export type BybitCategory = 'spot' | 'linear';

export interface BybitBookTicker {
  symbol: string;
  bybitSymbol: string;
  category: BybitCategory;
  bidPrice: number;
  bidQty: number;
  askPrice: number;
  askQty: number;
  lastPrice: number;
  midPrice: number;
  spreadBps: number;
  turnover24hUsd: number;
  volume24h: number;
  fundingRateBps8h: number | null;
  openInterestUsd: number | null;
  endpointHost: string;
  observedAtUtc: string;
}

export interface BybitOrderBookSnapshot {
  symbol: string;
  bybitSymbol: string;
  category: BybitCategory;
  bids: Array<{ price: number; qty: number }>;
  asks: Array<{ price: number; qty: number }>;
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadBps: number;
  top5Imbalance: number;
  top20Imbalance: number;
  bidDepthUsdTop20: number;
  askDepthUsdTop20: number;
  exchangeTsMs: number;
  endpointHost: string;
}

export interface BybitFeeRateSnapshot {
  symbol: string;
  bybitSymbol: string;
  category: BybitCategory;
  makerFeeBps: number;
  takerFeeBps: number;
  endpointHost: string;
  observedAtUtc: string;
  source: 'BYBIT_V5_ACCOUNT_FEE_RATE';
}

export interface BybitConnectivityReport {
  adapter: 'BYBIT_V5_LIVE_READ_ONLY';
  readOnlyMode: true;
  orderExecutionCapable: false;
  feeRateCredentialsConfigured: boolean;
  endpointHost: string;
  reachable: boolean;
  serverTimeMs: number | null;
  localTimeMs: number;
  clockSkewMs: number | null;
  tickers: BybitBookTicker[];
  errorCode: string | null;
  errorMessage: string | null;
  checkedAtUtc: string;
}

export class BybitLiveAdapterError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BybitLiveAdapterError';
    this.code = code;
  }
}

export function toBybitSymbol(symbol: string): string {
  const cleaned = symbol.trim().toUpperCase().replace(/[-/\s]/g, '');
  if (!/^[A-Z0-9]{4,20}$/.test(cleaned)) {
    throw new BybitLiveAdapterError('BYBIT_INVALID_SYMBOL', `Invalid Bybit symbol '${symbol}'.`);
  }
  return cleaned;
}

export function validateBybitReadOnlyUrl(rawUrl: string, allowAuthReadOnlyPath: boolean = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BybitLiveAdapterError('BYBIT_INVALID_URL', `Malformed Bybit URL: '${rawUrl}'.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new BybitLiveAdapterError(
      'BYBIT_HTTPS_REQUIRED',
      `Bybit read-only market data requires https:, received '${parsed.protocol}'.`
    );
  }
  if (parsed.username || parsed.password) {
    throw new BybitLiveAdapterError(
      'BYBIT_CREDENTIALS_FORBIDDEN_IN_URL',
      'Embedded URL credentials are forbidden.'
    );
  }
  if (!ALLOWED_BYBIT_LIVE_HOSTS.includes(parsed.hostname.toLowerCase())) {
    throw new BybitLiveAdapterError(
      'BYBIT_HOST_NOT_ALLOWLISTED',
      `Host '${parsed.hostname}' is outside allowed Bybit hosts [${ALLOWED_BYBIT_LIVE_HOSTS.join(', ')}].`
    );
  }
  const allowedPaths = allowAuthReadOnlyPath
    ? [...ALLOWED_BYBIT_PUBLIC_READ_ONLY_PATHS, ...ALLOWED_BYBIT_AUTH_READ_ONLY_PATHS]
    : ALLOWED_BYBIT_PUBLIC_READ_ONLY_PATHS;
  if (!allowedPaths.includes(parsed.pathname)) {
    throw new BybitLiveAdapterError(
      'BYBIT_ENDPOINT_NOT_ALLOWLISTED',
      `Endpoint path '${parsed.pathname}' is not an allowlisted read-only Bybit endpoint.`
    );
  }
  return parsed;
}

export type BybitSignedHttpTransport = (
  url: string,
  opts: { method: 'GET'; timeoutMs: number; headers?: Record<string, string> }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const defaultBybitTransport: BybitSignedHttpTransport = async (url, { timeoutMs, headers }) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(headers ?? {}),
      },
    });
    return {
      ok: res.ok,
      status: res.status,
      json: () => res.json(),
    };
  } finally {
    clearTimeout(timer);
  }
};

export interface BybitReadOnlyAdapterOptions {
  baseUrl?: string;
  fallbackBaseUrls?: readonly string[];
  timeoutMs?: number;
  transport?: ReadOnlyHttpTransport | BybitSignedHttpTransport;
  nowMs?: () => number;
  /** Optional server-env credentials strictly for read-only GET /v5/account/fee-rate */
  apiKey?: string;
  apiSecret?: string;
}

/**
 * Strictly read-only Bybit V5 live market-data & optional fee-tier verification adapter.
 * - Public order-book/ticker/funding endpoints require zero API keys.
 * - Optional read-only /v5/account/fee-rate reads credentials ONLY from server environment options.
 * - Zero order placement, zero position mutation, zero transfer/withdrawal endpoints.
 */
export class BybitV5ReadOnlyAdapter {
  private readonly baseUrls: readonly string[];
  private readonly timeoutMs: number;
  private readonly transport: BybitSignedHttpTransport;
  private readonly nowMs: () => number;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private lastSuccessfulHost: string;

  constructor(options?: BybitReadOnlyAdapterOptions) {
    const primary = (options?.baseUrl ?? DEFAULT_BYBIT_LIVE_BASE_URL).replace(/\/+$/, '');
    const fallbacks =
      options?.fallbackBaseUrls !== undefined
        ? options.fallbackBaseUrls.map((u) => u.replace(/\/+$/, ''))
        : primary === DEFAULT_BYBIT_LIVE_BASE_URL
          ? ['https://api.bytick.com']
          : [];

    const uniqueBases = Array.from(new Set([primary, ...fallbacks]));
    for (const base of uniqueBases) {
      validateBybitReadOnlyUrl(`${base}/v5/market/time`, false);
    }

    this.baseUrls = uniqueBases;
    this.lastSuccessfulHost = new URL(primary).hostname;
    this.timeoutMs = options?.timeoutMs ?? 3_500;
    this.transport = (options?.transport as BybitSignedHttpTransport) ?? defaultBybitTransport;
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.apiKey = (options?.apiKey ?? '').trim();
    this.apiSecret = (options?.apiSecret ?? '').trim();
  }

  public hasFeeRateCredentials(): boolean {
    return this.apiKey.length >= 8 && this.apiSecret.length >= 8;
  }

  public getActiveHost(): string {
    return this.lastSuccessfulHost;
  }

  private async getPublicJson<T>(
    endpointPath: string,
    query?: Record<string, string>
  ): Promise<{ data: T; endpointHost: string }> {
    let lastError: unknown = null;
    for (const base of this.baseUrls) {
      const urlObj = new URL(`${base}${endpointPath}`);
      if (query) {
        for (const [k, v] of Object.entries(query)) {
          urlObj.searchParams.set(k, v);
        }
      }
      const validated = validateBybitReadOnlyUrl(urlObj.toString(), false);
      try {
        const res = await this.transport(validated.toString(), {
          method: 'GET',
          timeoutMs: this.timeoutMs,
        });
        if (!res.ok) {
          lastError = new BybitLiveAdapterError(
            'BYBIT_HTTP_ERROR',
            `Bybit (${validated.hostname}) returned HTTP ${res.status} for ${endpointPath}.`
          );
          continue;
        }
        const json = (await res.json()) as { retCode?: number; retMsg?: string; result?: T };
        if (json?.retCode !== 0 || json?.result === undefined) {
          lastError = new BybitLiveAdapterError(
            'BYBIT_API_ERROR',
            `Bybit API error (${json?.retCode ?? 'unknown'}): ${json?.retMsg ?? 'Malformed response'}`
          );
          continue;
        }
        this.lastSuccessfulHost = validated.hostname;
        return { data: json.result, endpointHost: validated.hostname };
      } catch (err) {
        lastError = err;
      }
    }

    if (lastError instanceof BybitLiveAdapterError) {
      throw lastError;
    }
    throw new BybitLiveAdapterError(
      'BYBIT_UNREACHABLE',
      `Unable to reach allowlisted Bybit V5 public endpoints for ${endpointPath}: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`
    );
  }

  public async getServerTime(): Promise<{
    serverTimeMs: number;
    localTimeMs: number;
    clockSkewMs: number;
    endpointHost: string;
  }> {
    const { data, endpointHost } = await this.getPublicJson<{
      timeSecond?: string;
      timeNano?: string;
    }>('/v5/market/time');

    const sec = Number(data?.timeSecond);
    const nano = Number(data?.timeNano);
    const serverTimeMs =
      Number.isFinite(nano) && nano > 0
        ? Math.floor(nano / 1_000_000)
        : Number.isFinite(sec) && sec > 0
          ? Math.floor(sec * 1000)
          : NaN;

    if (!Number.isInteger(serverTimeMs) || serverTimeMs <= 0) {
      throw new BybitLiveAdapterError('BYBIT_INVALID_TIME', 'Invalid server time from Bybit /v5/market/time.');
    }
    const localTimeMs = this.nowMs();
    return {
      serverTimeMs,
      localTimeMs,
      clockSkewMs: serverTimeMs - localTimeMs,
      endpointHost,
    };
  }

  public async getTicker(
    symbol: string,
    category: BybitCategory = 'spot'
  ): Promise<BybitBookTicker> {
    const bybitSymbol = toBybitSymbol(symbol);
    const { data, endpointHost } = await this.getPublicJson<{
      list?: Array<{
        symbol?: string;
        bid1Price?: string;
        bid1Size?: string;
        ask1Price?: string;
        ask1Size?: string;
        lastPrice?: string;
        turnover24h?: string;
        volume24h?: string;
        fundingRate?: string;
        openInterestValue?: string;
      }>;
    }>('/v5/market/tickers', {
      category,
      symbol: bybitSymbol,
    });

    const row = Array.isArray(data?.list) ? data.list[0] : undefined;
    if (!row) {
      throw new BybitLiveAdapterError(
        'BYBIT_TICKER_NOT_FOUND',
        `No Bybit ${category} ticker returned for ${symbol}.`
      );
    }

    const bidPrice = Number(row.bid1Price);
    const bidQty = Number(row.bid1Size);
    const askPrice = Number(row.ask1Price);
    const askQty = Number(row.ask1Size);
    const lastPrice = Number(row.lastPrice);
    const turnover24hUsd = Number(row.turnover24h);
    const volume24h = Number(row.volume24h);

    if (
      !Number.isFinite(bidPrice) ||
      !Number.isFinite(askPrice) ||
      bidPrice <= 0 ||
      askPrice <= 0 ||
      askPrice < bidPrice ||
      !Number.isFinite(lastPrice) ||
      lastPrice <= 0
    ) {
      throw new BybitLiveAdapterError(
        'BYBIT_INVALID_TICKER',
        `Malformed Bybit ${category} bid/ask ticker for ${symbol}.`
      );
    }

    const midPrice = (bidPrice + askPrice) / 2;
    const spreadBps = ((askPrice - bidPrice) / midPrice) * 10_000;
    const rawFunding = row.fundingRate !== undefined && row.fundingRate !== '' ? Number(row.fundingRate) : NaN;
    const fundingRateBps8h = Number.isFinite(rawFunding) ? Number((rawFunding * 10_000).toFixed(4)) : null;
    const rawOi = row.openInterestValue !== undefined && row.openInterestValue !== '' ? Number(row.openInterestValue) : NaN;
    const openInterestUsd = Number.isFinite(rawOi) && rawOi >= 0 ? Number(rawOi.toFixed(2)) : null;

    return {
      symbol: symbol.trim().toUpperCase(),
      bybitSymbol,
      category,
      bidPrice,
      bidQty: Number.isFinite(bidQty) ? bidQty : 0,
      askPrice,
      askQty: Number.isFinite(askQty) ? askQty : 0,
      lastPrice,
      midPrice,
      spreadBps: Number(spreadBps.toFixed(4)),
      turnover24hUsd: Number.isFinite(turnover24hUsd) && turnover24hUsd > 0 ? Number(turnover24hUsd.toFixed(2)) : 0,
      volume24h: Number.isFinite(volume24h) && volume24h >= 0 ? volume24h : 0,
      fundingRateBps8h,
      openInterestUsd,
      endpointHost,
      observedAtUtc: new Date(this.nowMs()).toISOString(),
    };
  }

  public async getOrderBook(
    symbol: string,
    category: BybitCategory = 'spot',
    limit: number = 25
  ): Promise<BybitOrderBookSnapshot> {
    const bybitSymbol = toBybitSymbol(symbol);
    const boundedLimit = Math.max(5, Math.min(50, Math.floor(limit)));
    const { data, endpointHost } = await this.getPublicJson<{
      b?: Array<[string, string]>;
      a?: Array<[string, string]>;
      ts?: number;
    }>('/v5/market/orderbook', {
      category,
      symbol: bybitSymbol,
      limit: String(boundedLimit),
    });

    const parseLevels = (raw?: Array<[string, string]>) =>
      (Array.isArray(raw) ? raw : [])
        .map(([p, q]) => ({ price: Number(p), qty: Number(q) }))
        .filter((l) => Number.isFinite(l.price) && l.price > 0 && Number.isFinite(l.qty) && l.qty >= 0);

    const bids = parseLevels(data?.b);
    const asks = parseLevels(data?.a);
    if (bids.length === 0 || asks.length === 0 || asks[0]!.price < bids[0]!.price) {
      throw new BybitLiveAdapterError(
        'BYBIT_INVALID_ORDERBOOK',
        `Malformed Bybit ${category} order book for ${symbol}.`
      );
    }

    const bestBid = bids[0]!.price;
    const bestAsk = asks[0]!.price;
    const midPrice = (bestBid + bestAsk) / 2;
    const spreadBps = ((bestAsk - bestBid) / midPrice) * 10_000;

    const sumUsd = (levels: Array<{ price: number; qty: number }>, count: number) =>
      levels.slice(0, count).reduce((acc, l) => acc + l.price * l.qty, 0);

    const bidTop5 = sumUsd(bids, 5);
    const askTop5 = sumUsd(asks, 5);
    const bidTop20 = sumUsd(bids, 20);
    const askTop20 = sumUsd(asks, 20);

    const top5Imbalance = bidTop5 + askTop5 > 0 ? (bidTop5 - askTop5) / (bidTop5 + askTop5) : 0;
    const top20Imbalance = bidTop20 + askTop20 > 0 ? (bidTop20 - askTop20) / (bidTop20 + askTop20) : 0;

    return {
      symbol: symbol.trim().toUpperCase(),
      bybitSymbol,
      category,
      bids,
      asks,
      bestBid,
      bestAsk,
      midPrice,
      spreadBps: Number(spreadBps.toFixed(4)),
      top5Imbalance: Number(top5Imbalance.toFixed(4)),
      top20Imbalance: Number(top20Imbalance.toFixed(4)),
      bidDepthUsdTop20: Number(bidTop20.toFixed(2)),
      askDepthUsdTop20: Number(askTop20.toFixed(2)),
      exchangeTsMs: typeof data?.ts === 'number' && Number.isFinite(data.ts) ? data.ts : this.nowMs(),
      endpointHost,
    };
  }

  /**
   * Optional authenticated read-only fee-rate lookup via GET /v5/account/fee-rate.
   * Uses ONLY server environment credentials (BYBIT_API_KEY / BYBIT_API_SECRET).
   * Never places orders, never logs or returns secrets.
   */
  public async getAccountFeeRate(
    symbol: string,
    category: BybitCategory = 'spot'
  ): Promise<BybitFeeRateSnapshot> {
    if (!this.hasFeeRateCredentials()) {
      throw new BybitLiveAdapterError(
        'BYBIT_CREDENTIALS_UNCONFIGURED',
        'BYBIT_API_KEY and BYBIT_API_SECRET server environment variables are not configured for read-only fee lookup.'
      );
    }

    const bybitSymbol = toBybitSymbol(symbol);
    const recvWindow = '5000';
    const timestamp = String(this.nowMs());
    const queryStr = `category=${encodeURIComponent(category)}&symbol=${encodeURIComponent(bybitSymbol)}`;
    const prehash = `${timestamp}${this.apiKey}${recvWindow}${queryStr}`;
    const signature = crypto.createHmac('sha256', this.apiSecret).update(prehash).digest('hex');

    let lastError: unknown = null;
    for (const base of this.baseUrls) {
      const fullUrl = `${base}/v5/account/fee-rate?${queryStr}`;
      const validated = validateBybitReadOnlyUrl(fullUrl, true);
      try {
        const res = await this.transport(validated.toString(), {
          method: 'GET',
          timeoutMs: this.timeoutMs,
          headers: {
            'X-BAPI-API-KEY': this.apiKey,
            'X-BAPI-TIMESTAMP': timestamp,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': signature,
          },
        });
        if (!res.ok) {
          lastError = new BybitLiveAdapterError(
            'BYBIT_FEE_RATE_HTTP_ERROR',
            `Bybit fee-rate endpoint returned HTTP ${res.status}.`
          );
          continue;
        }
        const json = (await res.json()) as {
          retCode?: number;
          retMsg?: string;
          result?: {
            list?: Array<{
              symbol?: string;
              takerFeeRate?: string;
              makerFeeRate?: string;
            }>;
          };
        };
        if (json?.retCode !== 0) {
          throw new BybitLiveAdapterError(
            'BYBIT_FEE_RATE_API_ERROR',
            `Bybit fee-rate lookup rejected (${json?.retCode ?? 'unknown'}): ${json?.retMsg ?? 'Check read-only API key permissions.'}`
          );
        }
        const entry = Array.isArray(json?.result?.list) ? json.result!.list![0] : undefined;
        const makerRaw = Number(entry?.makerFeeRate);
        const takerRaw = Number(entry?.takerFeeRate);
        if (!Number.isFinite(makerRaw) || !Number.isFinite(takerRaw) || makerRaw < 0 || takerRaw < 0) {
          throw new BybitLiveAdapterError(
            'BYBIT_INVALID_FEE_RATE',
            `Malformed maker/taker fee rate returned by Bybit for ${symbol}.`
          );
        }
        this.lastSuccessfulHost = validated.hostname;
        return {
          symbol: symbol.trim().toUpperCase(),
          bybitSymbol,
          category,
          makerFeeBps: Number((makerRaw * 10_000).toFixed(4)),
          takerFeeBps: Number((takerRaw * 10_000).toFixed(4)),
          endpointHost: validated.hostname,
          observedAtUtc: new Date(this.nowMs()).toISOString(),
          source: 'BYBIT_V5_ACCOUNT_FEE_RATE',
        };
      } catch (err) {
        if (err instanceof BybitLiveAdapterError && err.code === 'BYBIT_FEE_RATE_API_ERROR') {
          throw err;
        }
        lastError = err;
      }
    }

    if (lastError instanceof BybitLiveAdapterError) {
      throw lastError;
    }
    throw new BybitLiveAdapterError(
      'BYBIT_FEE_RATE_UNREACHABLE',
      'Unable to reach Bybit V5 fee-rate endpoint.'
    );
  }

  public async probeConnectivity(
    symbols: readonly string[] = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'],
    category: BybitCategory = 'spot'
  ): Promise<BybitConnectivityReport> {
    const localTimeMs = this.nowMs();
    try {
      const timeRes = await this.getServerTime();
      const tickers: BybitBookTicker[] = [];
      for (const sym of symbols) {
        tickers.push(await this.getTicker(sym, category));
      }
      return {
        adapter: 'BYBIT_V5_LIVE_READ_ONLY',
        readOnlyMode: true,
        orderExecutionCapable: false,
        feeRateCredentialsConfigured: this.hasFeeRateCredentials(),
        endpointHost: timeRes.endpointHost,
        reachable: true,
        serverTimeMs: timeRes.serverTimeMs,
        localTimeMs: timeRes.localTimeMs,
        clockSkewMs: timeRes.clockSkewMs,
        tickers,
        errorCode: null,
        errorMessage: null,
        checkedAtUtc: new Date(this.nowMs()).toISOString(),
      };
    } catch (err: any) {
      return {
        adapter: 'BYBIT_V5_LIVE_READ_ONLY',
        readOnlyMode: true,
        orderExecutionCapable: false,
        feeRateCredentialsConfigured: this.hasFeeRateCredentials(),
        endpointHost: this.lastSuccessfulHost,
        reachable: false,
        serverTimeMs: null,
        localTimeMs,
        clockSkewMs: null,
        tickers: [],
        errorCode: err?.code ?? 'BYBIT_UNREACHABLE',
        errorMessage: err?.message ?? String(err),
        checkedAtUtc: new Date(this.nowMs()).toISOString(),
      };
    }
  }
}
