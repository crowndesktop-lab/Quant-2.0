import {
  CANONICAL_TIMEFRAME_MS,
  CanonicalTimeframe,
  ClosedOhlcvBar,
  SymbolCandleSeries,
  TrustedCandleBundle,
  createTrustedCandleBundleFromAdapter,
} from './candleCache.js';

export const ALLOWED_BINANCE_TESTNET_HOSTS: readonly string[] = Object.freeze([
  'testnet.binance.vision',
  'api1.testnet.binance.vision',
]);

export const DEFAULT_BINANCE_TESTNET_BASE_URL = 'https://testnet.binance.vision';

export interface ReadOnlyHttpResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

export type ReadOnlyHttpTransport = (
  url: string,
  options: { method: 'GET'; timeoutMs: number }
) => Promise<ReadOnlyHttpResponse>;

export interface TestnetBookTicker {
  symbol: string;
  binanceSymbol: string;
  bidPrice: number;
  bidQty: number;
  askPrice: number;
  askQty: number;
  midPrice: number;
  spreadBps: number;
}

export interface BinanceTestnetConnectivityReport {
  adapter: 'BINANCE_SPOT_TESTNET_READ_ONLY';
  readOnlyMode: true;
  orderExecutionCapable: false;
  endpointHost: string;
  reachable: boolean;
  pingLatencyMs: number | null;
  serverTimeMs: number | null;
  localTimeMs: number;
  clockSkewMs: number | null;
  bookTickers: TestnetBookTicker[];
  errorCode: string | null;
  errorMessage: string | null;
  checkedAtUtc: string;
}

export class BinanceTestnetAdapterError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BinanceTestnetAdapterError';
    this.code = code;
  }
}

export function validateBinanceTestnetUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BinanceTestnetAdapterError(
      'TESTNET_INVALID_URL',
      `Malformed Binance Testnet URL: '${rawUrl}'.`
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new BinanceTestnetAdapterError(
      'TESTNET_HTTPS_REQUIRED',
      `Binance Testnet requires https:, received '${parsed.protocol}'.`
    );
  }
  if (parsed.username || parsed.password) {
    throw new BinanceTestnetAdapterError(
      'TESTNET_CREDENTIALS_FORBIDDEN',
      'Embedded URL credentials are forbidden.'
    );
  }
  if (!ALLOWED_BINANCE_TESTNET_HOSTS.includes(parsed.hostname.toLowerCase())) {
    throw new BinanceTestnetAdapterError(
      'TESTNET_HOST_NOT_ALLOWLISTED',
      `Host '${parsed.hostname}' is outside allowed Binance Testnet hosts [${ALLOWED_BINANCE_TESTNET_HOSTS.join(', ')}].`
    );
  }
  // Strictly allow only public read-only market data endpoints under /api/v3/
  const allowedPaths = [
    '/api/v3/ping',
    '/api/v3/time',
    '/api/v3/klines',
    '/api/v3/ticker/bookTicker',
    '/api/v3/ticker/price',
  ];
  if (!allowedPaths.includes(parsed.pathname)) {
    throw new BinanceTestnetAdapterError(
      'TESTNET_ENDPOINT_NOT_ALLOWLISTED',
      `Endpoint path '${parsed.pathname}' is not an allowlisted read-only public endpoint.`
    );
  }
  return parsed;
}

export function toBinanceSpotSymbol(symbol: string): string {
  const normalized = String(symbol || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z0-9]{5,20}$/.test(normalized)) {
    throw new BinanceTestnetAdapterError(
      'TESTNET_INVALID_SYMBOL',
      `Invalid trading symbol '${symbol}'.`
    );
  }
  return normalized;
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

export interface BinanceTestnetAdapterOptions {
  baseUrl?: string;
  timeoutMs?: number;
  transport?: ReadOnlyHttpTransport;
  nowMs?: () => number;
}

/**
 * Strictly read-only Binance Spot Testnet connectivity & public market-data adapter.
 * Zero authentication keys, zero account endpoints, zero order placement capabilities.
 */
export class BinanceSpotTestnetReadOnlyAdapter {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly transport: ReadOnlyHttpTransport;
  private readonly nowMs: () => number;

  constructor(options?: BinanceTestnetAdapterOptions) {
    const rawBase = (options?.baseUrl ?? DEFAULT_BINANCE_TESTNET_BASE_URL).replace(/\/+$/, '');
    // Validate base URL against allowlist using /api/v3/ping probe path
    validateBinanceTestnetUrl(`${rawBase}/api/v3/ping`);
    this.baseUrl = rawBase;
    this.timeoutMs = options?.timeoutMs ?? 4_000;
    this.transport = options?.transport ?? defaultReadOnlyTransport;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  private async getJson<T>(endpointPath: string, query?: Record<string, string>): Promise<T> {
    const urlObj = new URL(`${this.baseUrl}${endpointPath}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        urlObj.searchParams.set(k, v);
      }
    }
    const validated = validateBinanceTestnetUrl(urlObj.toString());
    const response = await this.transport(validated.toString(), {
      method: 'GET',
      timeoutMs: this.timeoutMs,
    });
    if (!response.ok) {
      throw new BinanceTestnetAdapterError(
        'TESTNET_HTTP_ERROR',
        `Binance Testnet returned HTTP ${response.status} for ${endpointPath}.`
      );
    }
    return (await response.json()) as T;
  }

  public async ping(): Promise<{ ok: true; latencyMs: number }> {
    const t0 = this.nowMs();
    await this.getJson<Record<string, unknown>>('/api/v3/ping');
    return { ok: true, latencyMs: Math.max(0, this.nowMs() - t0) };
  }

  public async getServerTime(): Promise<{ serverTimeMs: number; localTimeMs: number; clockSkewMs: number }> {
    const data = await this.getJson<{ serverTime?: unknown }>('/api/v3/time');
    const serverTimeMs = Number(data?.serverTime);
    if (!Number.isInteger(serverTimeMs) || serverTimeMs <= 0) {
      throw new BinanceTestnetAdapterError(
        'TESTNET_INVALID_TIME_RESPONSE',
        'Invalid serverTime returned by Binance Testnet /api/v3/time.'
      );
    }
    const localTimeMs = this.nowMs();
    return {
      serverTimeMs,
      localTimeMs,
      clockSkewMs: serverTimeMs - localTimeMs,
    };
  }

  public async getBookTicker(symbol: string): Promise<TestnetBookTicker> {
    const binanceSymbol = toBinanceSpotSymbol(symbol);
    const data = await this.getJson<{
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
      throw new BinanceTestnetAdapterError(
        'TESTNET_INVALID_BOOK_TICKER',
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

  public async getClosedKlines(
    symbol: string,
    timeframe: CanonicalTimeframe,
    limit: number = 250
  ): Promise<ClosedOhlcvBar[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new BinanceTestnetAdapterError('TESTNET_INVALID_LIMIT', 'Kline limit must be in [1, 1000].');
    }
    const binanceSymbol = toBinanceSpotSymbol(symbol);
    const barDurationMs = CANONICAL_TIMEFRAME_MS[timeframe];
    const [{ serverTimeMs }, rawRows] = await Promise.all([
      this.getServerTime(),
      this.getJson<unknown[]>('/api/v3/klines', {
        symbol: binanceSymbol,
        interval: timeframe,
        limit: String(limit),
      }),
    ]);

    if (!Array.isArray(rawRows)) {
      throw new BinanceTestnetAdapterError('TESTNET_INVALID_KLINES', 'Expected array from /api/v3/klines.');
    }

    const closedBars: ClosedOhlcvBar[] = [];
    for (const row of rawRows) {
      if (!Array.isArray(row) || row.length < 7) {
        throw new BinanceTestnetAdapterError('TESTNET_INVALID_KLINE_ROW', 'Malformed kline tuple.');
      }
      const openTimeMs = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5]);
      const binanceInclusiveCloseMs = Number(row[6]);

      if (!Number.isInteger(openTimeMs) || !Number.isInteger(binanceInclusiveCloseMs)) {
        throw new BinanceTestnetAdapterError('TESTNET_INVALID_KLINE_ROW', 'Non-integer kline timestamps.');
      }
      // Strictly exclude any in-flight / unclosed bar relative to Testnet serverTimeMs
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
      producerId: 'BINANCE_SPOT_TESTNET_READ_ONLY_ADAPTER',
      exchange: 'binance_spot_testnet',
      marketType: 'spot_testnet_read_only',
      dataSourceIdentity: `${this.baseUrl}/api/v3/klines`,
      timeframe: params.timeframe,
      series,
      fetchedAtUtc: new Date(this.nowMs()).toISOString(),
    });
  }

  public async probeConnectivity(
    symbols: readonly string[] = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT']
  ): Promise<BinanceTestnetConnectivityReport> {
    const endpointHost = new URL(this.baseUrl).hostname;
    const localTimeMs = this.nowMs();
    try {
      const pingRes = await this.ping();
      const timeRes = await this.getServerTime();
      const tickers: TestnetBookTicker[] = [];
      for (const sym of symbols) {
        tickers.push(await this.getBookTicker(sym));
      }
      return {
        adapter: 'BINANCE_SPOT_TESTNET_READ_ONLY',
        readOnlyMode: true,
        orderExecutionCapable: false,
        endpointHost,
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
        adapter: 'BINANCE_SPOT_TESTNET_READ_ONLY',
        readOnlyMode: true,
        orderExecutionCapable: false,
        endpointHost,
        reachable: false,
        pingLatencyMs: null,
        serverTimeMs: null,
        localTimeMs,
        clockSkewMs: null,
        bookTickers: [],
        errorCode: err?.code ?? 'TESTNET_CONNECTIVITY_UNAVAILABLE',
        errorMessage: err?.message ?? String(err),
        checkedAtUtc: new Date(this.nowMs()).toISOString(),
      };
    }
  }
}
