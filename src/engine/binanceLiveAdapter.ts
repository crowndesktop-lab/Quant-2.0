import {
  BinanceSpotTestnetReadOnlyAdapter,
  ReadOnlyHttpTransport,
  TestnetBookTicker,
  toBinanceSpotSymbol,
} from './binanceTestnetAdapter.js';
import {
  CANONICAL_TIMEFRAME_MS,
  CanonicalTimeframe,
  ClosedOhlcvBar,
  SymbolCandleSeries,
  TrustedCandleBundle,
  createTrustedCandleBundleFromAdapter,
} from './candleCache.js';

export const ALLOWED_BINANCE_LIVE_HOSTS: readonly string[] = Object.freeze([
  'api.binance.com',
  'api1.binance.com',
  'api2.binance.com',
  'api3.binance.com',
  'data-api.binance.vision',
]);

export const DEFAULT_BINANCE_LIVE_BASE_URL = 'https://api.binance.com';
export const BINANCE_PUBLIC_DATA_MIRROR_BASE_URL = 'https://data-api.binance.vision';

export const ALLOWED_BINANCE_LIVE_READ_ONLY_PATHS: readonly string[] = Object.freeze([
  '/api/v3/ping',
  '/api/v3/time',
  '/api/v3/klines',
  '/api/v3/ticker/bookTicker',
  '/api/v3/ticker/price',
  '/api/v3/ticker/24hr',
  '/api/v3/depth',
]);

export type BinanceLiveKlineInterval =
  | '1m'
  | '3m'
  | '5m'
  | '15m'
  | '30m'
  | '1h'
  | '2h'
  | '4h'
  | '6h'
  | '12h'
  | '1d';

const ALLOWED_BINANCE_KLINE_INTERVALS = new Set<string>([
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1h',
  '2h',
  '4h',
  '6h',
  '12h',
  '1d',
]);

export type BinanceBookTicker = TestnetBookTicker;

export interface BinanceTicker24hr {
  symbol: string;
  binanceSymbol: string;
  lastPrice: number;
  bidPrice: number;
  askPrice: number;
  highPrice: number;
  lowPrice: number;
  quoteVolume: number;
  priceChangePercent: number;
  closeTimeMs: number;
  endpointHost: string;
}

export interface BinanceLiveKlineBar {
  openTimeMs: number;
  closeTimeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume: number;
  isClosed: boolean;
}

export interface BinanceLiveConnectivityReport {
  adapter: 'BINANCE_SPOT_LIVE_READ_ONLY';
  readOnlyMode: true;
  orderExecutionCapable: false;
  endpointHost: string;
  reachable: boolean;
  pingLatencyMs: number | null;
  serverTimeMs: number | null;
  localTimeMs: number;
  clockSkewMs: number | null;
  bookTickers: BinanceBookTicker[];
  errorCode: string | null;
  errorMessage: string | null;
  checkedAtUtc: string;
}

export class BinanceLiveAdapterError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BinanceLiveAdapterError';
    this.code = code;
  }
}

export function validateBinanceLiveUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BinanceLiveAdapterError(
      'BINANCE_LIVE_INVALID_URL',
      `Malformed Binance Live URL: '${rawUrl}'.`
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new BinanceLiveAdapterError(
      'BINANCE_LIVE_HTTPS_REQUIRED',
      `Binance Live market data requires https:, received '${parsed.protocol}'.`
    );
  }
  if (parsed.username || parsed.password) {
    throw new BinanceLiveAdapterError(
      'BINANCE_LIVE_CREDENTIALS_FORBIDDEN',
      'Embedded URL credentials are forbidden.'
    );
  }
  if (!ALLOWED_BINANCE_LIVE_HOSTS.includes(parsed.hostname.toLowerCase())) {
    throw new BinanceLiveAdapterError(
      'BINANCE_LIVE_HOST_NOT_ALLOWLISTED',
      `Host '${parsed.hostname}' is outside allowed Binance Live public hosts [${ALLOWED_BINANCE_LIVE_HOSTS.join(', ')}].`
    );
  }
  if (!ALLOWED_BINANCE_LIVE_READ_ONLY_PATHS.includes(parsed.pathname)) {
    throw new BinanceLiveAdapterError(
      'BINANCE_LIVE_ENDPOINT_NOT_ALLOWLISTED',
      `Endpoint path '${parsed.pathname}' is not an allowlisted read-only public Binance endpoint.`
    );
  }
  return parsed;
}

const defaultReadOnlyTransport: ReadOnlyHttpTransport = async (url, { timeoutMs }) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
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

export interface BinanceLiveAdapterOptions {
  baseUrl?: string;
  fallbackBaseUrls?: readonly string[];
  timeoutMs?: number;
  transport?: ReadOnlyHttpTransport;
  nowMs?: () => number;
}

/**
 * Strictly read-only Binance Spot Live production public market-data adapter
 * (https://api.binance.com with optional allowlisted mirror https://data-api.binance.vision).
 * Zero API keys, zero signed/account endpoints, zero order placement capability.
 */
export class BinanceSpotLiveReadOnlyAdapter {
  private readonly baseUrls: readonly string[];
  private readonly timeoutMs: number;
  private readonly transport: ReadOnlyHttpTransport;
  private readonly nowMs: () => number;
  private lastSuccessfulHost: string;

  constructor(options?: BinanceLiveAdapterOptions) {
    const primary = (options?.baseUrl ?? DEFAULT_BINANCE_LIVE_BASE_URL).replace(/\/+$/, '');
    const fallbacks =
      options?.fallbackBaseUrls !== undefined
        ? options.fallbackBaseUrls.map((u) => u.replace(/\/+$/, ''))
        : primary === DEFAULT_BINANCE_LIVE_BASE_URL
          ? [BINANCE_PUBLIC_DATA_MIRROR_BASE_URL]
          : [];

    const uniqueBases = Array.from(new Set([primary, ...fallbacks]));
    for (const base of uniqueBases) {
      validateBinanceLiveUrl(`${base}/api/v3/ping`);
    }

    this.baseUrls = uniqueBases;
    this.lastSuccessfulHost = new URL(primary).hostname;
    this.timeoutMs = options?.timeoutMs ?? 3_200;
    this.transport = options?.transport ?? defaultReadOnlyTransport;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  public getActiveHost(): string {
    return this.lastSuccessfulHost;
  }

  private async getJsonWithMeta<T>(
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
      const validated = validateBinanceLiveUrl(urlObj.toString());
      try {
        const response = await this.transport(validated.toString(), {
          method: 'GET',
          timeoutMs: this.timeoutMs,
        });
        if (!response.ok) {
          lastError = new BinanceLiveAdapterError(
            'BINANCE_LIVE_HTTP_ERROR',
            `Binance Live (${validated.hostname}) returned HTTP ${response.status} for ${endpointPath}.`
          );
          continue;
        }
        const data = (await response.json()) as T;
        this.lastSuccessfulHost = validated.hostname;
        return { data, endpointHost: validated.hostname };
      } catch (err) {
        lastError = err;
      }
    }

    if (lastError instanceof BinanceLiveAdapterError) {
      throw lastError;
    }
    throw new BinanceLiveAdapterError(
      'BINANCE_LIVE_UNREACHABLE',
      `Unable to reach allowlisted Binance Live public market endpoints for ${endpointPath}: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`
    );
  }

  public async ping(): Promise<{ ok: true; latencyMs: number; endpointHost: string }> {
    const t0 = this.nowMs();
    const { endpointHost } = await this.getJsonWithMeta<Record<string, unknown>>('/api/v3/ping');
    return { ok: true, latencyMs: Math.max(0, this.nowMs() - t0), endpointHost };
  }

  public async getServerTime(): Promise<{
    serverTimeMs: number;
    localTimeMs: number;
    clockSkewMs: number;
    endpointHost: string;
  }> {
    const { data, endpointHost } = await this.getJsonWithMeta<{ serverTime?: unknown }>('/api/v3/time');
    const serverTimeMs = Number(data?.serverTime);
    if (!Number.isInteger(serverTimeMs) || serverTimeMs <= 0) {
      throw new BinanceLiveAdapterError(
        'BINANCE_LIVE_INVALID_TIME_RESPONSE',
        'Invalid serverTime returned by Binance Live /api/v3/time.'
      );
    }
    const localTimeMs = this.nowMs();
    return {
      serverTimeMs,
      localTimeMs,
      clockSkewMs: serverTimeMs - localTimeMs,
      endpointHost,
    };
  }

  public async getBookTicker(symbol: string): Promise<BinanceBookTicker> {
    const binanceSymbol = toBinanceSpotSymbol(symbol);
    const { data } = await this.getJsonWithMeta<{
      symbol?: string;
      bidPrice?: string;
      bidQty?: string;
      askPrice?: string;
      askQty?: string;
    }>('/api/v3/ticker/bookTicker', { symbol: binanceSymbol });

    const bidPrice = Number(data?.bidPrice);
    const bidQty = Number(data?.bidQty);
    const askPrice = Number(data?.askPrice);
    const askQty = Number(data?.askQty);

    if (
      !Number.isFinite(bidPrice) ||
      !Number.isFinite(askPrice) ||
      !Number.isFinite(bidQty) ||
      !Number.isFinite(askQty) ||
      bidPrice <= 0 ||
      askPrice <= 0 ||
      askPrice < bidPrice
    ) {
      throw new BinanceLiveAdapterError(
        'BINANCE_LIVE_INVALID_BOOK_TICKER',
        `Malformed bookTicker for ${symbol}.`
      );
    }

    const midPrice = (bidPrice + askPrice) / 2;
    const spreadBps = ((askPrice - bidPrice) / midPrice) * 10_000;

    return {
      symbol,
      binanceSymbol,
      bidPrice,
      bidQty,
      askPrice,
      askQty,
      midPrice,
      spreadBps,
    };
  }

  public async getTicker24hr(symbol: string): Promise<BinanceTicker24hr> {
    const binanceSymbol = toBinanceSpotSymbol(symbol);
    const { data, endpointHost } = await this.getJsonWithMeta<{
      symbol?: string;
      lastPrice?: string;
      bidPrice?: string;
      askPrice?: string;
      highPrice?: string;
      lowPrice?: string;
      quoteVolume?: string;
      priceChangePercent?: string;
      closeTime?: number;
    }>('/api/v3/ticker/24hr', { symbol: binanceSymbol });

    const lastPrice = Number(data?.lastPrice);
    const rawBid = Number(data?.bidPrice);
    const rawAsk = Number(data?.askPrice);
    const bidPrice = Number.isFinite(rawBid) && rawBid > 0 ? rawBid : lastPrice;
    const askPrice = Number.isFinite(rawAsk) && rawAsk > 0 ? rawAsk : lastPrice;
    const highPrice = Number.isFinite(Number(data?.highPrice)) && Number(data?.highPrice) > 0
      ? Number(data?.highPrice)
      : lastPrice;
    const lowPrice = Number.isFinite(Number(data?.lowPrice)) && Number(data?.lowPrice) > 0
      ? Number(data?.lowPrice)
      : lastPrice;
    const quoteVolume = Number.isFinite(Number(data?.quoteVolume)) ? Number(data?.quoteVolume) : 0;
    const priceChangePercent = Number.isFinite(Number(data?.priceChangePercent))
      ? Number(data?.priceChangePercent)
      : 0;
    const closeTimeMs =
      typeof data?.closeTime === 'number' && Number.isFinite(data.closeTime) && data.closeTime > 0
        ? data.closeTime
        : this.nowMs();

    if (!Number.isFinite(lastPrice) || lastPrice <= 0) {
      throw new BinanceLiveAdapterError(
        'BINANCE_LIVE_INVALID_TICKER_24HR',
        `Malformed 24hr ticker for ${symbol}.`
      );
    }

    return {
      symbol,
      binanceSymbol,
      lastPrice,
      bidPrice,
      askPrice,
      highPrice,
      lowPrice,
      quoteVolume,
      priceChangePercent,
      closeTimeMs,
      endpointHost,
    };
  }

  public async getLiveKlines(
    symbol: string,
    interval: BinanceLiveKlineInterval,
    limit: number = 140
  ): Promise<{ bars: BinanceLiveKlineBar[]; endpointHost: string }> {
    if (!ALLOWED_BINANCE_KLINE_INTERVALS.has(interval)) {
      throw new BinanceLiveAdapterError(
        'BINANCE_LIVE_INVALID_INTERVAL',
        `Unsupported Binance kline interval '${interval}'.`
      );
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new BinanceLiveAdapterError(
        'BINANCE_LIVE_INVALID_LIMIT',
        'Kline limit must be an integer in [1, 1000].'
      );
    }
    const binanceSymbol = toBinanceSpotSymbol(symbol);
    const { data: rawRows, endpointHost } = await this.getJsonWithMeta<unknown[]>('/api/v3/klines', {
      symbol: binanceSymbol,
      interval,
      limit: String(limit),
    });

    if (!Array.isArray(rawRows)) {
      throw new BinanceLiveAdapterError(
        'BINANCE_LIVE_INVALID_KLINES',
        'Expected array from Binance /api/v3/klines.'
      );
    }

    const nowMs = this.nowMs();
    const bars: BinanceLiveKlineBar[] = [];
    for (const row of rawRows) {
      if (!Array.isArray(row) || row.length < 8) {
        throw new BinanceLiveAdapterError('BINANCE_LIVE_INVALID_KLINE_ROW', 'Malformed kline tuple.');
      }
      const openTimeMs = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5]);
      const binanceInclusiveCloseMs = Number(row[6]);
      const quoteVolume = Number(row[7]) || 0;

      if (
        !Number.isInteger(openTimeMs) ||
        !Number.isInteger(binanceInclusiveCloseMs) ||
        !Number.isFinite(open) ||
        !Number.isFinite(high) ||
        !Number.isFinite(low) ||
        !Number.isFinite(close) ||
        !Number.isFinite(volume)
      ) {
        throw new BinanceLiveAdapterError('BINANCE_LIVE_INVALID_KLINE_ROW', 'Invalid numeric kline values.');
      }

      bars.push({
        openTimeMs,
        closeTimeMs: binanceInclusiveCloseMs + 1,
        open,
        high,
        low,
        close,
        volume,
        quoteVolume,
        isClosed: binanceInclusiveCloseMs < nowMs,
      });
    }

    return { bars, endpointHost };
  }

  public async getClosedKlines(
    symbol: string,
    timeframe: CanonicalTimeframe,
    limit: number = 250
  ): Promise<ClosedOhlcvBar[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new BinanceLiveAdapterError(
        'BINANCE_LIVE_INVALID_LIMIT',
        'Kline limit must be an integer in [1, 1000].'
      );
    }
    const binanceSymbol = toBinanceSpotSymbol(symbol);
    const barDurationMs = CANONICAL_TIMEFRAME_MS[timeframe];
    const [{ serverTimeMs }, { data: rawRows }] = await Promise.all([
      this.getServerTime(),
      this.getJsonWithMeta<unknown[]>('/api/v3/klines', {
        symbol: binanceSymbol,
        interval: timeframe,
        limit: String(limit),
      }),
    ]);

    if (!Array.isArray(rawRows)) {
      throw new BinanceLiveAdapterError('BINANCE_LIVE_INVALID_KLINES', 'Expected array from /api/v3/klines.');
    }

    const closedBars: ClosedOhlcvBar[] = [];
    for (const row of rawRows) {
      if (!Array.isArray(row) || row.length < 7) {
        throw new BinanceLiveAdapterError('BINANCE_LIVE_INVALID_KLINE_ROW', 'Malformed kline tuple.');
      }
      const openTimeMs = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5]);
      const binanceInclusiveCloseMs = Number(row[6]);

      if (!Number.isInteger(openTimeMs) || !Number.isInteger(binanceInclusiveCloseMs)) {
        throw new BinanceLiveAdapterError('BINANCE_LIVE_INVALID_KLINE_ROW', 'Non-integer kline timestamps.');
      }

      // Strictly exclude any in-flight / unclosed bar relative to Binance serverTimeMs
      const halfOpenCloseTimeMs = openTimeMs + barDurationMs;
      if (binanceInclusiveCloseMs >= serverTimeMs || halfOpenCloseTimeMs > serverTimeMs) {
        continue;
      }

      closedBars.push({
        openTimeMs,
        closeTimeMs: halfOpenCloseTimeMs,
        open,
        high,
        low,
        close,
        volume,
      });
    }

    return closedBars;
  }

  public async fetchTrustedCandleBundle(params: {
    symbols: readonly string[];
    timeframe: CanonicalTimeframe;
    limit?: number;
  }): Promise<TrustedCandleBundle> {
    const series: SymbolCandleSeries[] = [];
    for (const sym of params.symbols) {
      const candles = await this.getClosedKlines(sym, params.timeframe, params.limit ?? 250);
      series.push({ symbol: sym, candles });
    }
    return createTrustedCandleBundleFromAdapter({
      producerId: 'BINANCE_SPOT_LIVE_READ_ONLY_ADAPTER',
      exchange: 'binance_spot_live',
      marketType: 'spot_live_read_only',
      dataSourceIdentity: `https://${this.lastSuccessfulHost}/api/v3/klines`,
      timeframe: params.timeframe,
      series,
      fetchedAtUtc: new Date(this.nowMs()).toISOString(),
    });
  }

  public async probeConnectivity(
    symbols: readonly string[] = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT']
  ): Promise<BinanceLiveConnectivityReport> {
    const localTimeMs = this.nowMs();
    try {
      const pingRes = await this.ping();
      const timeRes = await this.getServerTime();
      const tickers: BinanceBookTicker[] = [];
      for (const sym of symbols) {
        tickers.push(await this.getBookTicker(sym));
      }
      return {
        adapter: 'BINANCE_SPOT_LIVE_READ_ONLY',
        readOnlyMode: true,
        orderExecutionCapable: false,
        endpointHost: pingRes.endpointHost,
        reachable: true,
        pingLatencyMs: pingRes.latencyMs,
        serverTimeMs: timeRes.serverTimeMs,
        localTimeMs: timeRes.localTimeMs,
        clockSkewMs: timeRes.clockSkewMs,
        bookTickers: tickers,
        errorCode: null,
        errorMessage: null,
        checkedAtUtc: new Date(this.nowMs()).toISOString(),
      };
    } catch (err: any) {
      return {
        adapter: 'BINANCE_SPOT_LIVE_READ_ONLY',
        readOnlyMode: true,
        orderExecutionCapable: false,
        endpointHost: this.lastSuccessfulHost,
        reachable: false,
        pingLatencyMs: null,
        serverTimeMs: null,
        localTimeMs,
        clockSkewMs: null,
        bookTickers: [],
        errorCode: err?.code ?? 'BINANCE_LIVE_CONNECTIVITY_UNAVAILABLE',
        errorMessage: err?.message ?? String(err),
        checkedAtUtc: new Date(this.nowMs()).toISOString(),
      };
    }
  }
}

export type BinanceMarketFeedMode = 'live' | 'testnet';

export function resolveBinanceMarketFeedMode(
  override?: string | undefined
): BinanceMarketFeedMode {
  const raw = String(override ?? process.env.HERMES_BINANCE_MARKET_MODE ?? 'live')
    .trim()
    .toLowerCase();
  return raw === 'testnet' ? 'testnet' : 'live';
}

export function createBinanceReadOnlyMarketAdapter(options?: {
  mode?: BinanceMarketFeedMode;
  timeoutMs?: number;
  transport?: ReadOnlyHttpTransport;
  nowMs?: () => number;
}): BinanceSpotLiveReadOnlyAdapter | BinanceSpotTestnetReadOnlyAdapter {
  const mode = options?.mode ?? resolveBinanceMarketFeedMode();
  if (mode === 'testnet') {
    return new BinanceSpotTestnetReadOnlyAdapter({
      timeoutMs: options?.timeoutMs,
      transport: options?.transport,
      nowMs: options?.nowMs,
    });
  }
  return new BinanceSpotLiveReadOnlyAdapter({
    timeoutMs: options?.timeoutMs,
    transport: options?.transport,
    nowMs: options?.nowMs,
  });
}
