import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Gauge,
  RefreshCw,
  Scale,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
  XCircle,
} from 'lucide-react';
import { QuantEdgeDiagnosticsResponse, QuantEdgeReport } from '../types';
import { safeFetchJson } from '../utils/api';

const SYMBOLS = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT', 'BNB/USDT'] as const;
const TIMEFRAMES = ['15m', '30m', '1h', '4h'] as const;

interface QuantEdgePanelProps {
  defaultSymbol?: string;
  defaultTimeframe?: string;
}

function fmtPct(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}

function fmtNum(v: number, digits = 3): string {
  if (!Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}

export const QuantEdgePanel: React.FC<QuantEdgePanelProps> = ({
  defaultSymbol = 'BTC/USDT',
  defaultTimeframe = '15m',
}) => {
  const [symbol, setSymbol] = useState<string>(
    SYMBOLS.includes(defaultSymbol as (typeof SYMBOLS)[number]) ? defaultSymbol : 'BTC/USDT'
  );
  const [timeframe, setTimeframe] = useState<string>(
    TIMEFRAMES.includes(defaultTimeframe as (typeof TIMEFRAMES)[number]) ? defaultTimeframe : '15m'
  );
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [payload, setPayload] = useState<QuantEdgeDiagnosticsResponse | null>(null);

  const loadDiagnostics = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await safeFetchJson<QuantEdgeDiagnosticsResponse>(
        `/api/quant/edge-diagnostics?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&assetClass=CRYPTO`
      );
      if (!res || !res.success || !res.report) {
        setErrorMsg(res?.error || 'Live quantitative diagnostics unavailable.');
        setPayload(null);
      } else {
        setPayload(res);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to load quantitative diagnostics.';
      setErrorMsg(msg);
      setPayload(null);
    } finally {
      setLoading(false);
    }
  }, [symbol, timeframe]);

  useEffect(() => {
    void loadDiagnostics();
  }, [loadDiagnostics]);

  const report: QuantEdgeReport | undefined = payload?.report;
  const latestHmm = report?.hmmRegime.latestPoint ?? null;
  const gates = report?.validation.promotionVerdict.gates;

  const regimeColor =
    latestHmm?.dominantRegime === 'CALM'
      ? 'text-emerald-400'
      : latestHmm?.dominantRegime === 'HIGH_VOL_STRESS'
      ? 'text-rose-400'
      : 'text-amber-300';

  const statusColor =
    report?.validation.promotionVerdict.status === 'PROMOTED'
      ? 'text-emerald-400 border-emerald-500/40 bg-emerald-500/10'
      : report?.validation.promotionVerdict.status === 'CANDIDATE_SHADOW'
      ? 'text-amber-300 border-amber-500/40 bg-amber-500/10'
      : 'text-rose-400 border-rose-500/40 bg-rose-500/10';

  return (
    <div className="flex flex-col gap-4" id="quant-edge-diagnostics-panel">
      {/* HEADER & CONTROLS */}
      <div className="bg-[#0b101e] border border-slate-800 rounded-xl p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-3.5 border-b border-slate-800/80">
          <div>
            <div className="text-[11px] font-mono text-slate-400 uppercase tracking-wider">
              Institutional Quant Edge · Worker-Thread Pipeline · Zero Look-Ahead
            </div>
            <h3 className="text-base sm:text-lg font-display font-bold text-white mt-0.5">
              Causal Regime, Calibration &amp; CPCV Validation Diagnostics
            </h3>
            <p className="text-xs text-slate-400 mt-1 max-w-3xl">
              Live forward-only 3-state HMM filtering, OHLC Garman-Klass / Rogers-Satchell volatility targeting,
              CUSUM + Triple-Barrier meta-labeling, out-of-fold Platt/Beta calibration, and CPCV/PBO/DSR/MinBTL promotion gates.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <select
              aria-label="Diagnostic Symbol"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="bg-[#060911] border border-slate-800 focus:border-indigo-500 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white outline-none cursor-pointer"
            >
              {SYMBOLS.map((sym) => (
                <option key={sym} value={sym}>
                  {sym}
                </option>
              ))}
            </select>

            <div className="flex items-center bg-[#060911] p-0.5 rounded-lg border border-slate-800">
              {TIMEFRAMES.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => setTimeframe(tf)}
                  className={`px-2.5 py-1 text-xs font-mono rounded-md transition-colors cursor-pointer ${
                    timeframe === tf
                      ? 'bg-indigo-600 text-white font-semibold'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => void loadDiagnostics()}
              disabled={loading}
              className="px-3 py-1.5 rounded-lg text-xs font-mono font-semibold bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
              <span>Recompute</span>
            </button>
          </div>
        </div>

        {/* METADATA STRIP (zero-pill hairline text line) */}
        <div className="pt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-slate-400 tabular-nums">
          <div>
            Source: <span className="text-slate-200">{payload?.dataSource || 'Pending live fetch'}</span>
            {report && (
              <>
                {' '}· Bars: <span className="text-slate-200">{report.barsAnalyzed}</span>
                {' '}· Annualization: <span className="text-slate-200">{report.annualizationPeriodsPerYear} / yr</span>
              </>
            )}
          </div>
          {payload?.dbStats && payload?.workerPool && (
            <div>
              SQLite: <span className="text-slate-200">{payload.dbStats.journalMode.toUpperCase()}</span>
              {' '}· Immutable HMM Rows: <span className="text-slate-200">{payload.dbStats.hmmHistoryCount}</span>
              {' '}· Trials N: <span className="text-slate-200">{payload.dbStats.researchTrialsCount}</span>
              {' '}· Workers: <span className="text-slate-200">{payload.workerPool.maxWorkers}</span>
            </div>
          )}
        </div>
      </div>

      {/* LOADING / ERROR STATES */}
      {loading && !report && (
        <div className="bg-[#0b101e] border border-slate-800 rounded-xl p-10 flex flex-col items-center justify-center gap-2 text-slate-400 font-mono text-xs">
          <Cpu size={20} className="text-indigo-400 animate-spin" />
          <span>Running causal HMM, CPCV, PBO, DSR, and calibration pipeline on worker thread...</span>
        </div>
      )}

      {!loading && errorMsg && (
        <div className="bg-[#0b101e] border border-rose-500/40 rounded-xl p-5 flex items-start gap-3">
          <AlertTriangle size={18} className="text-rose-400 shrink-0 mt-0.5" />
          <div className="text-xs font-mono">
            <div className="text-rose-300 font-bold">Live Data / Diagnostics Unavailable</div>
            <p className="text-slate-400 mt-1">{errorMsg}</p>
          </div>
        </div>
      )}

      {report && (
        <>
          {/* ROW 1: HMM REGIME + CAUSAL VOLATILITY + LABELING & CALIBRATION */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* 1. CAUSAL 3-STATE HMM REGIME FILTERING */}
            <div className="bg-[#0b101e] border border-slate-800 rounded-xl p-4 flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-center justify-between pb-2.5 border-b border-slate-800/80">
                  <span className="text-xs font-mono font-bold text-slate-200 uppercase tracking-wider flex items-center gap-1.5">
                    <Activity size={13} className="text-indigo-400" />
                    Causal 3-State HMM
                  </span>
                  <span className="text-[11px] font-mono text-slate-500">
                    Forward-Only P(S_t | Y_1:t)
                  </span>
                </div>

                {latestHmm ? (
                  <div className="mt-3 space-y-3">
                    <div className="flex items-baseline justify-between">
                      <div>
                        <div className="text-[10px] font-mono uppercase text-slate-500">Dominant Regime</div>
                        <div className={`text-lg font-mono font-bold tracking-tight ${regimeColor}`}>
                          {latestHmm.dominantRegime}
                        </div>
                      </div>
                      <div className="text-right font-mono tabular-nums">
                        <div className="text-[10px] uppercase text-slate-500">Exposure Scale</div>
                        <div className="text-lg font-bold text-white">
                          {latestHmm.exposureMultiplier.toFixed(2)}x
                        </div>
                      </div>
                    </div>

                    <div className="space-y-2 font-mono text-xs tabular-nums">
                      {[
                        { label: 'CALM', value: latestHmm.pCalm, bar: 'bg-emerald-500' },
                        { label: 'NEUTRAL_CHOP', value: latestHmm.pChop, bar: 'bg-amber-400' },
                        { label: 'HIGH_VOL_STRESS', value: latestHmm.pStress, bar: 'bg-rose-500' },
                      ].map((row) => (
                        <div key={row.label}>
                          <div className="flex justify-between text-[11px] mb-1">
                            <span className="text-slate-400">{row.label}</span>
                            <span className="text-white font-semibold">{fmtPct(row.value, 1)}</span>
                          </div>
                          <div className="h-1.5 w-full bg-[#060911] rounded-sm overflow-hidden">
                            <div
                              className={`h-full ${row.bar}`}
                              style={{ width: `${Math.max(1, Math.min(100, row.value * 100))}%` }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>

                    {/* Causal 60-Bar Regime Ribbon */}
                    {report.hmmRegime.recentHistory.length > 0 && (
                      <div className="pt-1">
                        <div className="flex justify-between text-[10px] font-mono text-slate-500 mb-1">
                          <span>Immutable Causal History ({report.hmmRegime.recentHistory.length} bars)</span>
                          <span>τ = {report.hmmRegime.temperatureTau.toFixed(1)}</span>
                        </div>
                        <div className="flex h-3 w-full rounded-sm overflow-hidden border border-slate-800/80">
                          {report.hmmRegime.recentHistory.map((pt) => (
                            <div
                              key={pt.ts_utc}
                              title={`${new Date(pt.ts_utc).toISOString()} · ${pt.dominantRegime} (Calm ${fmtPct(pt.pCalm, 0)} / Chop ${fmtPct(pt.pChop, 0)} / Stress ${fmtPct(pt.pStress, 0)})`}
                              className={`flex-1 ${
                                pt.dominantRegime === 'CALM'
                                  ? 'bg-emerald-500/75'
                                  : pt.dominantRegime === 'HIGH_VOL_STRESS'
                                  ? 'bg-rose-500/80'
                                  : 'bg-amber-400/70'
                              }`}
                            />
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="mt-4 text-xs font-mono text-slate-500">
                    Insufficient bars for initial expanding-window HMM fit.
                  </div>
                )}
              </div>

              <div className="pt-2.5 border-t border-slate-800/80 flex items-center justify-between text-[11px] font-mono text-slate-400 tabular-nums">
                <span>Refits Accepted: {report.hmmRegime.refitsAccepted} / {report.hmmRegime.refitsAttempted}</span>
                <span>{latestHmm?.modelVersion || '—'}</span>
              </div>
            </div>

            {/* 2. HIGH-EFFICIENCY VOLATILITY & VOL TARGETING */}
            <div className="bg-[#0b101e] border border-slate-800 rounded-xl p-4 flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-center justify-between pb-2.5 border-b border-slate-800/80">
                  <span className="text-xs font-mono font-bold text-slate-200 uppercase tracking-wider flex items-center gap-1.5">
                    <Gauge size={13} className="text-cyan-400" />
                    OHLC Volatility &amp; Sizing
                  </span>
                  <span className="text-[11px] font-mono text-cyan-300">
                    {report.volatility.latestEstimatorUsed}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5 mt-3 font-mono tabular-nums">
                  <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">Annualized Vol</div>
                    <div className="text-base font-bold text-white mt-0.5">
                      {fmtPct(report.volatility.latestAnnualizedVol, 2)}
                    </div>
                  </div>
                  <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">Lagged t-1 Vol</div>
                    <div className="text-base font-bold text-cyan-300 mt-0.5">
                      {fmtPct(report.volatility.latestLaggedAnnualizedVol, 2)}
                    </div>
                  </div>
                  <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">Executed Weight</div>
                    <div className="text-base font-bold text-white mt-0.5">
                      {fmtNum(report.volatility.volTargetStep.executedWeight, 3)}x
                    </div>
                    <div className="text-[10px] text-slate-500">
                      Ideal: {fmtNum(report.volatility.volTargetStep.idealWeight, 3)}x
                    </div>
                  </div>
                  <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">Turnover Saved</div>
                    <div className="text-base font-bold text-emerald-400 mt-0.5">
                      {report.volatility.turnoverReducedPct.toFixed(1)}%
                    </div>
                    <div className="text-[10px] text-slate-500">
                      Rebalances: {report.volatility.rebalanceCount}
                    </div>
                  </div>
                </div>

                <div className="mt-3 text-[11px] font-mono text-slate-400 space-y-1 tabular-nums">
                  <div className="flex justify-between">
                    <span>Active No-Trade Band</span>
                    <span className="text-slate-200">
                      {fmtPct(report.volatility.volTargetStep.effectiveBand, 1)}
                      {report.volatility.volTargetStep.stressOverrideActive ? ' (Stress Override)' : ' (Standard)'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Rogers-Satchell Drift Fallbacks</span>
                    <span className="text-slate-200">{report.volatility.driftFallbackTriggeredCount} bars</span>
                  </div>
                </div>
              </div>

              <div className="pt-2.5 border-t border-slate-800/80 flex items-center justify-between text-[11px] font-mono text-slate-400 tabular-nums">
                <span>Per-Bar Sigma: {(report.volatility.latestPerBarVol * 100).toFixed(3)}%</span>
                <span>{report.volatility.volTargetStep.rebalanced ? 'REBALANCED' : 'HELD IN BAND'}</span>
              </div>
            </div>

            {/* 3. CUSUM, TRIPLE-BARRIER & CALIBRATION */}
            <div className="bg-[#0b101e] border border-slate-800 rounded-xl p-4 flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-center justify-between pb-2.5 border-b border-slate-800/80">
                  <span className="text-xs font-mono font-bold text-slate-200 uppercase tracking-wider flex items-center gap-1.5">
                    <Scale size={13} className="text-purple-400" />
                    Labeling &amp; Calibration
                  </span>
                  <span className="text-[11px] font-mono text-purple-300">
                    {report.labelingAndCalibration.calibratorMethodUsed}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5 mt-3 font-mono tabular-nums">
                  <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">OOS Brier / ECE-10</div>
                    <div className="text-sm font-bold text-white mt-0.5">
                      {fmtNum(report.labelingAndCalibration.calibrationDiagnostics.brierScore, 4)}
                      <span className="text-slate-500 font-normal"> / </span>
                      <span className={report.labelingAndCalibration.calibrationDiagnostics.ece10 <= 0.08 ? 'text-emerald-400' : 'text-amber-300'}>
                        {fmtPct(report.labelingAndCalibration.calibrationDiagnostics.ece10, 2)}
                      </span>
                    </div>
                  </div>
                  <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">Eff. Indep. Samples</div>
                    <div className="text-sm font-bold text-white mt-0.5">
                      {report.labelingAndCalibration.effectiveIndependentSamples.toFixed(1)}
                    </div>
                    <div className="text-[10px] text-slate-500">
                      Uniqueness: {fmtPct(report.labelingAndCalibration.meanUniqueness, 1)}
                    </div>
                  </div>
                </div>

                <div className="mt-3 space-y-1 text-[11px] font-mono text-slate-400 tabular-nums">
                  <div className="flex justify-between">
                    <span>CUSUM Events / TB Labels</span>
                    <span className="text-slate-200">
                      {report.labelingAndCalibration.cusumEventCount} / {report.labelingAndCalibration.tripleBarrierCount}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Conservative SL Tie-Breaks</span>
                    <span className="text-slate-200">{report.labelingAndCalibration.tieBreakStopLossCount}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Cox Intercept / Slope</span>
                    <span className="text-slate-200">
                      {fmtNum(report.labelingAndCalibration.calibrationDiagnostics.calibrationIntercept, 2)} /{' '}
                      {fmtNum(report.labelingAndCalibration.calibrationDiagnostics.calibrationSlope, 2)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Calibrated Prob / Bet Size</span>
                    <span className="text-slate-200">
                      {fmtPct(report.labelingAndCalibration.latestCalibratedProb, 1)} ·{' '}
                      {fmtNum(report.labelingAndCalibration.latestBetSize, 2)}
                    </span>
                  </div>
                </div>

                {/* Compact 10-Bin Reliability Bar Strip */}
                <div className="mt-3">
                  <div className="flex justify-between text-[10px] font-mono text-slate-500 mb-1">
                    <span>10-Bin OOS Reliability (Observed vs Bin)</span>
                    <span>MCE: {fmtPct(report.labelingAndCalibration.calibrationDiagnostics.mce10, 1)}</span>
                  </div>
                  <div className="grid grid-cols-10 gap-1 h-10 items-end bg-[#060911] p-1.5 rounded-md border border-slate-800/80">
                    {report.labelingAndCalibration.calibrationDiagnostics.reliabilityBins.map((bin) => (
                      <div
                        key={bin.binIndex}
                        className="h-full flex flex-col justify-end"
                        title={`Bin ${bin.binIndex + 1} [${(bin.lowerBound * 100).toFixed(0)}–${(bin.upperBound * 100).toFixed(0)}%]: n=${bin.count}, pred=${fmtPct(bin.meanPredictedProb, 1)}, obs=${fmtPct(bin.observedFrequency, 1)}`}
                      >
                        <div
                          className={`w-full rounded-t-xs ${bin.count > 0 ? 'bg-purple-400/80' : 'bg-slate-800/60'}`}
                          style={{
                            height: `${bin.count > 0 ? Math.max(12, Math.round(bin.observedFrequency * 100)) : 8}%`,
                          }}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <div className="pt-2.5 border-t border-slate-800/80 flex items-center justify-between text-[11px] font-mono text-slate-400 tabular-nums">
                <span>OOS Sample Count: {report.labelingAndCalibration.calibrationDiagnostics.sampleCount}</span>
                <span>Target-Smoothed OOF</span>
              </div>
            </div>
          </div>

          {/* ROW 2: CPCV/PBO/DSR/MINBTL PROMOTION GATE + EXECUTION COST MODEL */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* VALIDATION & PROMOTION GATE SCORECARD */}
            <div className="lg:col-span-8 bg-[#0b101e] border border-slate-800 rounded-xl p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-800/80">
                <div className="flex items-center gap-2">
                  {report.validation.promotionVerdict.allPassed ? (
                    <ShieldCheck size={15} className="text-emerald-400" />
                  ) : (
                    <ShieldAlert size={15} className="text-rose-400" />
                  )}
                  <span className="text-xs font-mono font-bold text-white uppercase tracking-wider">
                    CPCV · PBO (CSCV) · DSR · MinBTL · Lo (2002) Promotion Gate
                  </span>
                </div>
                <span className={`px-2.5 py-0.5 rounded-md border text-[11px] font-mono font-bold ${statusColor}`}>
                  {report.validation.promotionVerdict.status}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 mt-3 font-mono tabular-nums">
                <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                  <div className="text-[10px] uppercase text-slate-500">CPCV P10 / Med SR</div>
                  <div className="text-sm font-bold text-white mt-0.5">
                    {fmtNum(report.validation.cpcv.p10OosSr, 2)} / {fmtNum(report.validation.cpcv.medianOosSr, 2)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    {report.validation.cpcv.totalSplits} splits · {report.validation.cpcv.totalPathsPhi} paths
                  </div>
                </div>

                <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                  <div className="text-[10px] uppercase text-slate-500">PBO (CSCV)</div>
                  <div className={`text-sm font-bold mt-0.5 ${report.validation.pbo.pbo < 0.25 ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {fmtPct(report.validation.pbo.pbo, 1)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    Gate &lt; 25.0% · {report.validation.pbo.combinationsEvaluated} splits
                  </div>
                </div>

                <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                  <div className="text-[10px] uppercase text-slate-500">Deflated Sharpe (DSR)</div>
                  <div className={`text-sm font-bold mt-0.5 ${report.validation.dsrAndMinBtl.dsr >= 0.95 ? 'text-emerald-400' : 'text-amber-300'}`}>
                    {fmtPct(report.validation.dsrAndMinBtl.dsr, 1)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    N = {report.validation.dsrAndMinBtl.trialCountN} trials · Gate ≥ 95%
                  </div>
                </div>

                <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                  <div className="text-[10px] uppercase text-slate-500">Lo (2002) Net SR</div>
                  <div className={`text-sm font-bold mt-0.5 ${report.validation.loSharpe.loAdjustedAnnualizedSr > 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {fmtNum(report.validation.loSharpe.loAdjustedAnnualizedSr, 2)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    Std: {fmtNum(report.validation.loSharpe.standardAnnualizedSr, 2)} · ρ₁={fmtNum(report.validation.loSharpe.lag1Autocorrelation, 2)}
                  </div>
                </div>
              </div>

              {/* 7-GATE PASS/FAIL MATRIX */}
              {gates && (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left font-mono text-[11px] border-collapse tabular-nums">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-500 uppercase text-[10px]">
                        <th className="py-1.5 pr-3">Gate</th>
                        <th className="py-1.5 pr-3">Threshold</th>
                        <th className="py-1.5 pr-3">Observed</th>
                        <th className="py-1.5 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {[
                        {
                          name: 'PBO Overfitting Ceiling',
                          threshold: '< 25.0%',
                          observed: fmtPct(report.validation.pbo.pbo, 1),
                          pass: gates.pboPass,
                        },
                        {
                          name: 'Deflated Sharpe Ratio (DSR)',
                          threshold: '≥ 95.0%',
                          observed: fmtPct(report.validation.dsrAndMinBtl.dsr, 1),
                          pass: gates.dsrPass,
                        },
                        {
                          name: 'CPCV 10th-Percentile OOS SR',
                          threshold: '> 0.000',
                          observed: fmtNum(report.validation.cpcv.p10OosSr, 3),
                          pass: gates.cpcvP10Pass,
                        },
                        {
                          name: 'Lo (2002) Autocorrelation Net SR',
                          threshold: '> 0.000',
                          observed: fmtNum(report.validation.loSharpe.loAdjustedAnnualizedSr, 3),
                          pass: gates.loNetSrPass,
                        },
                        {
                          name: 'Min Backtest Length (MinBTL)',
                          threshold: `≥ ${report.validation.dsrAndMinBtl.minBtlYears.toFixed(2)} yrs`,
                          observed: `${report.validation.dsrAndMinBtl.observedBacktestYears.toFixed(2)} yrs`,
                          pass: gates.minBtlPass,
                        },
                        {
                          name: 'OOS Calibration ECE-10',
                          threshold: '≤ 8.0%',
                          observed: fmtPct(report.labelingAndCalibration.calibrationDiagnostics.ece10, 2),
                          pass: gates.calibrationEcePass,
                        },
                        {
                          name: 'Minimum Evaluation Sample',
                          threshold: '≥ 30 obs',
                          observed: `${report.validation.dsrAndMinBtl.nObs} obs`,
                          pass: gates.minSamplePass,
                        },
                      ].map((row) => (
                        <tr key={row.name}>
                          <td className="py-1.5 pr-3 text-slate-200">{row.name}</td>
                          <td className="py-1.5 pr-3 text-slate-400">{row.threshold}</td>
                          <td className="py-1.5 pr-3 text-white font-semibold">{row.observed}</td>
                          <td className="py-1.5 text-right">
                            <span
                              className={`inline-flex items-center gap-1 font-bold ${
                                row.pass ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {row.pass ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                              {row.pass ? 'PASS' : 'FAIL'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="mt-2.5 text-[11px] font-mono text-slate-500 tabular-nums">
                Purged events: {report.validation.cpcv.totalPurgedEvents} · Embargoed events:{' '}
                {report.validation.cpcv.totalEmbargoedEvents} · Embargo horizon: {report.validation.cpcv.embargoBars} bars
              </div>
            </div>

            {/* SQUARE-ROOT MARKET IMPACT & EXECUTION COST MODEL */}
            <div className="lg:col-span-4 bg-[#0b101e] border border-slate-800 rounded-xl p-4 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between pb-3 border-b border-slate-800/80">
                  <span className="text-xs font-mono font-bold text-white uppercase tracking-wider flex items-center gap-1.5">
                    <TrendingUp size={13} className="text-amber-400" />
                    Execution Cost &amp; Impact
                  </span>
                  <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                    ${report.executionCost.notionalUsd.toLocaleString()}
                  </span>
                </div>

                <div className="mt-3 space-y-2 font-mono text-xs tabular-nums">
                  {[
                    { label: 'Exchange Commission', bps: report.executionCost.commissionBps },
                    { label: 'Half Quoted Spread', bps: report.executionCost.halfSpreadBps },
                    { label: 'Square-Root Market Impact', bps: report.executionCost.squareRootImpactBps },
                    { label: 'Holding Funding Cost', bps: report.executionCost.fundingBps },
                    { label: 'Short Borrow Cost', bps: report.executionCost.borrowBps },
                  ].map((item) => (
                    <div key={item.label} className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-400">{item.label}</span>
                      <span className="text-slate-200 font-semibold">{item.bps.toFixed(3)} bps</span>
                    </div>
                  ))}
                </div>

                <div className="mt-3 pt-3 border-t border-slate-800/80 grid grid-cols-2 gap-2.5 font-mono tabular-nums">
                  <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">One-Way Total</div>
                    <div className="text-base font-bold text-amber-300 mt-0.5">
                      {report.executionCost.totalOneWayCostBps.toFixed(2)} bps
                    </div>
                    <div className="text-[10px] text-slate-500">
                      ${report.executionCost.totalOneWayCostUsd.toFixed(2)}
                    </div>
                  </div>
                  <div className="bg-[#060911] border border-slate-800/80 rounded-lg p-2.5">
                    <div className="text-[10px] uppercase text-slate-500">Round-Trip</div>
                    <div className="text-base font-bold text-white mt-0.5">
                      {report.executionCost.totalRoundTripCostBps.toFixed(2)} bps
                    </div>
                    <div className="text-[10px] text-slate-500">
                      ${(report.executionCost.totalOneWayCostUsd * 2).toFixed(2)}
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-3 pt-2.5 border-t border-slate-800/80 text-[10px] font-mono text-slate-500 space-y-1 tabular-nums">
                <div className="flex justify-between">
                  <span>Ledger Fee (1e8 micro)</span>
                  <span className="text-slate-300">{report.executionCost.feeMicro}</span>
                </div>
                <div className="flex justify-between">
                  <span>Ledger Impact (1e8 micro)</span>
                  <span className="text-slate-300">{report.executionCost.impactMicro}</span>
                </div>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
