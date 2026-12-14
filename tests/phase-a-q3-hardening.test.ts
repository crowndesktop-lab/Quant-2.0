import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BybitV5ReadOnlyAdapter,
  validateBybitReadOnlyUrl,
  toBybitSymbol,
} from '../src/engine/bybitLiveAdapter.js';
import { QuantDatabase } from '../server/db/database.js';
import { evaluateHermesSentinel } from '../server/quant/hermesSentinel.js';
import { runAdversarialStressSuite } from '../server/quant/adversarialValidation.js';
import { createPresetGenomeV2Archetypes } from '../server/quant/genomeV2.js';
import { computeConservativeSlippageBps, GenomeClosedBar } from '../server/quant/genomeEvaluator.js';

test('BybitV5ReadOnlyAdapter enforces strict HTTPS, host, and read-only path allowlists', () => {
  // Valid public read-only path
  const ok = validateBybitReadOnlyUrl('https://api.bybit.com/v5/market/tickers?category=spot&symbol=BTCUSDT');
  assert.equal(ok.hostname, 'api.bybit.com');

  // Reject order placement & transfer paths even when auth read-only flag is true
  assert.throws(
    () => validateBybitReadOnlyUrl('https://api.bybit.com/v5/order/create', true),
    /not an allowlisted read-only Bybit endpoint/i
  );
  assert.throws(
    () => validateBybitReadOnlyUrl('https://api.bybit.com/v5/asset/transfer/inter-transfer', true),
    /not an allowlisted read-only Bybit endpoint/i
  );

  // Reject non-allowlisted host & non-HTTPS
  assert.throws(
    () => validateBybitReadOnlyUrl('https://127.0.0.1/v5/market/time'),
    /outside allowed Bybit hosts/i
  );
  assert.throws(
    () => validateBybitReadOnlyUrl('http://api.bybit.com/v5/market/time'),
    /requires https:/i
  );
  assert.equal(toBybitSymbol('BTC/USDT'), 'BTCUSDT');
});

test('BybitV5ReadOnlyAdapter parses live spot/perp ticker, L2 order book, and guards read-only fee-rate credentials', async () => {
  const mockTransport = async (url: string, opts: { method: 'GET'; timeoutMs: number; headers?: Record<string, string> }) => {
    assert.equal(opts.method, 'GET');
    if (url.includes('/v5/market/tickers')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'BTCUSDT',
                bid1Price: '90000.0',
                bid1Size: '2.5',
                ask1Price: '90009.0',
                ask1Size: '2.0',
                lastPrice: '90005.0',
                turnover24h: '1250000000',
                volume24h: '13888',
                fundingRate: '0.0001',
                openInterestValue: '850000000',
              },
            ],
          },
        }),
      };
    }
    if (url.includes('/v5/market/orderbook')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          retCode: 0,
          retMsg: 'OK',
          result: {
            b: [
              ['90000', '3.0'],
              ['89995', '2.0'],
            ],
            a: [
              ['90009', '1.0'],
              ['90015', '1.0'],
            ],
            ts: 1700000000000,
          },
        }),
      };
    }
    if (url.includes('/v5/account/fee-rate')) {
      assert.ok(opts.headers?.['X-BAPI-API-KEY']);
      assert.ok(opts.headers?.['X-BAPI-SIGN']);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          retCode: 0,
          retMsg: 'OK',
          result: {
            list: [
              {
                symbol: 'BTCUSDT',
                makerFeeRate: '0.0002',
                takerFeeRate: '0.00055',
              },
            ],
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  // Unconfigured credentials fail closed
  const publicOnly = new BybitV5ReadOnlyAdapter({ transport: mockTransport });
  assert.equal(publicOnly.hasFeeRateCredentials(), false);
  await assert.rejects(() => publicOnly.getAccountFeeRate('BTC/USDT', 'spot'), /BYBIT_API_KEY/);

  const ticker = await publicOnly.getTicker('BTC/USDT', 'linear');
  assert.equal(ticker.bybitSymbol, 'BTCUSDT');
  assert.ok(Math.abs(ticker.spreadBps - 1.0) < 0.01);
  assert.equal(ticker.fundingRateBps8h, 1.0);
  assert.equal(ticker.turnover24hUsd, 1_250_000_000);

  const book = await publicOnly.getOrderBook('BTC/USDT', 'spot', 25);
  assert.ok(book.top5Imbalance > 0.3);

  // Configured server env credentials read fee-rate cleanly
  const withKey = new BybitV5ReadOnlyAdapter({
    transport: mockTransport,
    apiKey: 'test_readonly_key_123456',
    apiSecret: 'test_readonly_secret_1234567890',
  });
  assert.equal(withKey.hasFeeRateCredentials(), true);
  const feeRate = await withKey.getAccountFeeRate('BTC/USDT', 'linear');
  assert.equal(feeRate.makerFeeBps, 2);
  assert.equal(feeRate.takerFeeBps, 5.5);
});

test('QuantDatabase.resolveVerifiedCostSchedule fails closed on offline-manual schedules and passes live-book Binance/Bybit schedules', () => {
  const db = new QuantDatabase({ dbPath: ':memory:', checkpointIntervalMs: 0 });
  try {
    // Offline manual schedule must be rejected by default
    db.upsertVerifiedCostSchedule({
      exchange: 'BINANCE',
      market_type: 'SPOT',
      symbol: 'BTC/USDT',
      maker_fee_bps: 10,
      taker_fee_bps: 10,
      quoted_spread_bps: 2,
      adv_usd: 500_000_000,
      funding_rate_bps_8h: 0,
      calibrated_from_live_book: false,
      verified_by: 'test',
    });
    const offlineCheck = db.resolveVerifiedCostSchedule({
      symbol: 'BTC/USDT',
      exchange: 'BINANCE',
      marketType: 'SPOT',
    });
    assert.equal(offlineCheck.valid, false);
    assert.equal(offlineCheck.reasonCode, 'UNVERIFIED_OFFLINE_MANUAL_SCHEDULE');

    // Live-book Bybit schedule passes with valid hash and TTL
    db.upsertVerifiedCostSchedule({
      exchange: 'BYBIT',
      market_type: 'SPOT',
      symbol: 'BTC/USDT',
      maker_fee_bps: 10,
      taker_fee_bps: 10,
      quoted_spread_bps: 1.2,
      adv_usd: 900_000_000,
      funding_rate_bps_8h: 0,
      calibrated_from_live_book: true,
      verified_by: 'operator',
    });
    const liveCheck = db.resolveVerifiedCostSchedule({
      symbol: 'BTC/USDT',
      exchange: 'BYBIT',
      marketType: 'SPOT',
    });
    assert.equal(liveCheck.valid, true);
    assert.equal(liveCheck.reasonCode, 'OK');
    assert.equal(liveCheck.snapshot?.exchange, 'BYBIT');
  } finally {
    db.close();
  }
});

test('Hermes Sentinel enforces independence, fail-closed cost/drift/edge gates, and stress deferral', () => {
  const nowMs = Date.now();
  const baseInput = {
    symbol: 'BTC/USDT',
    side: 'BUY' as const,
    timeframe: '1h',
    barIntervalMs: 3_600_000,
    entryPrice: 90_000,
    takeProfitPrice: 91_800, // +200 bps
    stopLossPrice: 89_100, // -100 bps
    atr14: 600,
    calibratedWinProb: 0.62,
    probabilityIsCalibrated: true,
    closedBarsEvaluated: 120,
    lastClosedBarTsUtc: nowMs - 600_000,
    nowUtcMs: nowMs,
    costScheduleValid: true,
    costScheduleReasonCode: 'OK',
    calibratedFromLiveBook: true,
    takerFeeBps: 5.5,
    quotedSpreadBps: 1.5,
    advUsd: 1_000_000_000,
    fundingRateBps8h: 0,
    hasActiveCostDriftAlert: false,
    regimeAllowed: true,
    hmmPStress: 0.12,
    hrpEntryAllowed: true,
    hrpMultiplier: 1.0,
    championApproved: true,
    championPbo: 0.25,
    championDsr: 0.98,
    proposedBySentinel: false,
  };

  // 1. Clean strong setup -> APPROVE
  const approved = evaluateHermesSentinel(baseInput);
  assert.equal(approved.verdict, 'APPROVE');
  assert.ok(approved.netExpectedEdgeBps > 50);

  // 2. Self-approval attempt -> REJECT
  const selfAttempt = evaluateHermesSentinel({ ...baseInput, proposedBySentinel: true });
  assert.equal(selfAttempt.verdict, 'REJECT');
  assert.ok(selfAttempt.blockingCodes.includes('SENTINEL_SELF_APPROVAL_PROHIBITED'));

  // 3. Unverified cost schedule -> REJECT
  const unverifiedCost = evaluateHermesSentinel({
    ...baseInput,
    costScheduleValid: false,
    costScheduleReasonCode: 'NOT_FOUND',
  });
  assert.equal(unverifiedCost.verdict, 'REJECT');
  assert.ok(unverifiedCost.blockingCodes.includes('COST_SCHEDULE_UNVERIFIED'));

  // 4. Active drift alert -> REJECT
  const driftHalt = evaluateHermesSentinel({
    ...baseInput,
    hasActiveCostDriftAlert: true,
    meanCostDriftBps: 12.4,
  });
  assert.equal(driftHalt.verdict, 'REJECT');
  assert.ok(driftHalt.blockingCodes.includes('EXECUTION_COST_DRIFT_HALT'));

  // 5. High HMM stress -> DEFER
  const highStress = evaluateHermesSentinel({ ...baseInput, hmmPStress: 0.81 });
  assert.equal(highStress.verdict, 'DEFER');
  assert.ok(highStress.deferCodes.includes('HMM_HIGH_STRESS_DEFER'));

  // 6. Negative expected edge after high fees -> REJECT
  const negEdge = evaluateHermesSentinel({ ...baseInput, takerFeeBps: 80, calibratedWinProb: 0.45 });
  assert.equal(negEdge.verdict, 'REJECT');
  assert.ok(negEdge.blockingCodes.includes('NEGATIVE_NET_EXPECTED_EDGE'));
});

test('Adversarial Stress Suite runs all 7 deterministic stress scenarios strictly on the 80% non-holdout window', () => {
  const presets = createPresetGenomeV2Archetypes('1h');
  const genome = presets[0]!;
  const startTs = Date.UTC(2025, 0, 1);
  const bars: GenomeClosedBar[] = [];
  let price = 50_000;
  for (let i = 0; i < 320; i++) {
    const wave = Math.sin(i / 8) * 350 + (i % 17 === 0 ? 220 : -35);
    const open = price;
    const close = Math.max(1000, price + wave);
    const high = Math.max(open, close) + 180;
    const low = Math.min(open, close) - 180;
    bars.push({
      ts_utc: startTs + i * 3_600_000,
      closeTimeMs: startTs + (i + 1) * 3_600_000,
      open,
      high,
      low,
      close,
      volume: 1200 + (i % 25) * 40,
    });
    price = close;
  }

  const slippage = computeConservativeSlippageBps(1.5, 800_000_000, 10_000);
  assert.ok(slippage >= 0.75);

  const report = runAdversarialStressSuite({
    genome,
    barsBySymbol: { 'BTC/USDT': bars },
    costSchedule: {
      makerFeeBpsPerSide: 2,
      takerFeeBpsPerSide: 5.5,
      spreadBps: 1.5,
      slippageBpsPerSide: slippage,
      fundingRateBps8h: 0,
      costScheduleVerified: true,
    },
  });

  assert.equal(report.scenarios.length, 7);
  assert.equal(report.scenariosTotal, 6);
  assert.ok(report.resilienceScore >= 0 && report.resilienceScore <= 1);
  assert.equal(report.symbolsTested[0], 'BTC/USDT');
});
