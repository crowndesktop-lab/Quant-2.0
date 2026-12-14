export interface TradingSignal {
  id: number;
  timestamp: string;
  asset: string;
  direction: 'BUY' | 'SELL';
  expiry: string;
  price: number;
  rsi_val: number;
  atr_val: number;
  score: number;
  win_probability: number;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  features: Record<string, any>;
  breakdown: Record<string, string | number>;
  outcome: 'pending' | 'win' | 'loss' | 'timeout';
  actual_payout: number;
  recorded_at?: string;
  strategy_name?: string;
  stop_loss?: number;
  take_profit?: number;
  risk_reward?: number;
  position_size?: number;
  hrp_risk_multiplier?: number;
  hrp_applied?: boolean;
  unified_quant_score?: number | null;
  unified_quant_side?: number | null;
  outcome_5m?: 'win' | 'loss' | 'pending';
  price_5m?: number;
  sentiment_val?: number;
  sentiment_classification?: string;
  sentiment_modulation?: number;
  signal_depth?: 'DEEP EXTREME REVERSION' | 'DEEP WICK ABSORPTION' | 'DEEP CONFLUENCE SHOT' | 'DEEP BREAKOUT CLEARANCE' | string;
  candle_clearance?: string;
  entry_margin_pips?: number;
  deep_conviction?: boolean;
  pure_accuracy_certified?: boolean;
  near_miss_risk?: string;
  session_type?: string;
  engine_name?: string;
  session_position_scale?: string;
  tracked?: boolean;
  quotex_outcome?: 'win' | 'loss' | 'pending' | 'timeout';
  is_live?: boolean;
  expires_at?: string;
  // High-alpha microstructure & momentum metrics
  macd_val?: number;
  macd_signal?: number;
  macd_hist?: number;
  volume_ratio?: number;
  vwap_price?: number;
  vwap_dist_pct?: number;
  orderbook_imbalance?: number;
  funding_rate_bps?: number;
  open_interest_usd?: number;
  // Post-trade MFE/MAE path forensics & Triple-Barrier exit tracking
  mfe_pct?: number;
  mae_pct?: number;
  exit_margin_pct?: number;
  path_diagnosis?: 'CLEAN_FOLLOW_THROUGH' | 'LAST_SECOND_REVERSAL' | 'IMMEDIATE_ADVERSE_SWEEP' | 'CHOPPY_RECOVERY' | string;
  exit_reason?: 'PROFIT_TAKE' | 'STOP_LOSS' | 'TRAILING_STOP' | 'BREAKEVEN_STOP' | 'VERTICAL_TIMEOUT' | string;
  genome_v2_champion_id?: string | null;
  entry_atr?: number;
  trailing_activate_r?: number;
  trailing_atr_mult?: number;
  breakeven_r?: number;
  peak_favorable_price?: number;
  active_stop_loss?: number;
  breakeven_engaged?: boolean;
  trailing_engaged?: boolean;
}

export interface AssetMicrostructure {
  symbol: string;
  orderbook_imbalance: number; // -1.0 (heavy ask wall) to +1.0 (heavy bid wall)
  bid_depth_usd: number;
  ask_depth_usd: number;
  spread_bps: number;
  funding_rate_bps: number; // 8h funding rate in basis points
  mark_index_basis_bps: number; // perp mark vs spot index basis in bps
  open_interest_usd: number;
  source: string;
  updated_at: string;
}

export interface MarketSentiment {
  value: number;
  classification: string;
  timestamp: string;
  source: string;
  last_updated: string;
}

export interface StrategyPairPerformance {
  pair: string;
  win_rate: number;
  total_trades: number;
  avg_score: number;
  profit_factor: number;
  best_timeframe: string;
  status: 'OPTIMAL' | 'STABLE' | 'NEUTRAL' | 'UNDERPERFORMING';
}

export interface OmniTimeframeBreakdownEntry {
  timeframe: string;
  testedCandlesCount: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number;
  sharpeRatio: number;
  maxDrawdownPct: number;
  netReturnPct: number;
  successScore: number;
  isOptimal: boolean;
}

export interface TradingStrategy {
  id: number;
  name: string;
  template_id: string;
  params: Record<string, any>;
  weights: Record<string, number>;
  entry_logic: string;
  filters: string[];
  enabled: boolean;
  generation: number;
  promoted_at: string;
  market: 'forex' | 'crypto';
  last_sharpe: number;
  last_pf: number; // profit factor
  last_wr: number; // win rate
  last_dd: number; // max drawdown
  success_score?: number; // 0 to 100 calculated success score
  best_pairs?: StrategyPairPerformance[];
  total_signals_generated?: number;
  category?: string;
  backtest_history: { date: string; value: number }[];
  isolated_lineage?: boolean;
  pine_source?: string;
  optimal_timeframe?: string;
  omni_timeframe_results?: OmniTimeframeBreakdownEntry[];
  peak_score?: number;
}

export interface PerformanceMetric {
  id: number;
  timestamp: string;
  metric: string;
  value: number;
  period: 'all' | 'daily' | 'weekly';
}

export interface AdaptiveThreshold {
  id: number;
  timestamp: string;
  param_name: string;
  old_value: number;
  new_value: number;
  reason: string;
}

export interface ModelVersion {
  id: number;
  timestamp: string;
  version: number;
  accuracy: number;
  precision_val: number;
  recall: number;
  f1: number;
  auc: number;
  sample_count: number;
  features_used: string[];
}

export interface TradeInsight {
  id: number;
  signal_id: number;
  batch_id: number;
  outcome: 'win' | 'loss';
  contradictions: Record<string, any>;
  insight: string;
  recommendation: string;
  created_at: string;
}

export type MarketSessionType = 
  | 'Asian (Tokyo)'
  | 'London Open'
  | 'London Main Session'
  | 'New York Open'
  | 'London–New York Overlap'
  | 'New York Close'
  | 'Low Liquidity / Holiday Session';

export interface MarketSessionInfo {
  session_type: MarketSessionType;
  engine_name: string;
  status: 'ACTIVE' | 'TRANSITIONING';
  utc_hour: number;
  volatility_mode: string;
  focus: string;
  target_assets: string[];
  recommended_timeframe: string;
  min_win_probability: number;
  position_scale: string;
  last_updated: string;
  custom_override?: boolean;
}

export interface EngineState {
  scanning: boolean;
  activePairsCount: number;
  lastScanTime: string;
  logs: string[];
  session_info?: MarketSessionInfo;
}

export interface AISentimentBriefing {
  commentary: string;
  suggested_action: string;
  risk_level: 'Conservative' | 'Moderate' | 'Aggressive' | 'Neutral';
  last_updated: string;
}

export interface AiAnalystTaskStatus {
  id: string;
  label: string;
  status: 'active' | 'synced' | 'pending';
  detail: string;
}

export interface AiEngineStatus {
  model_id: string;
  preferred_model?: string;
  display_name: string;
  reasoning_level: string;
  fallback_chain: string[];
  api_key_configured: boolean;
  last_sync_at: string;
  last_analyst_run_at?: string | null;
  auto_analyst_active?: boolean;
  synced_trades_count: number;
  analyzed_trades_count?: number;
  unanalyzed_trades_count?: number;
  active_strategies_count: number;
  solo_pine_count: number;
  cognitive_memory_synced?: boolean;
  last_fallback_reason?: string | null;
  analyst_tasks?: AiAnalystTaskStatus[];
}

export interface Stage4ASecurityPostureSummary {
  stage: 'STAGE_4A_OFFLINE_INTEGRITY_VALIDATION';
  validationMode: 'OFFLINE_LIBRARY_AND_TEST_ONLY';
  allSecurityPrerequisitesMet: boolean;
  httpListenerStarted: boolean;
  hostedPreviewAuthorized: boolean;
  mutationSuspensionActive: boolean;
  suspendedMutationPathCount: number;
  binanceTestnetMode: 'READ_ONLY_PUBLIC_MARKET_DATA_ONLY';
  executionCostDefaultMode: 'UNCONFIGURED_BLOCKED';
}

export interface Stage4AHybridAdvisorySummary {
  overallStatus: 'BLOCKED_FOR_PRODUCTION' | 'FIXTURE_VALIDATION_PASSED' | 'INSUFFICIENT_SAMPLE' | 'HOLDOUT_REJECTED';
  productionEligible: boolean;
  costValidated: boolean;
  isTestFixtureResult: boolean;
  verdictHash: string;
  advisoryStatus: 'AI_ADVISORY_ATTACHED' | 'AI_ADVISORY_UNAVAILABLE' | 'AI_ADVISORY_DISABLED_OFFLINE';
}

export interface SqliteHealthSummary {
  ok: boolean;
  schemaVersion: number;
  journalMode: string;
  trialCountN: number;
  labRunCount: number;
  labCandidateCount: number;
  ledgerEntryCount: number;
}

export interface AuthStatusSummary {
  authRequiredForMutations: boolean;
  envTokenConfigured: boolean;
  adminPasswordClaimed: boolean;
  claimAvailable: boolean;
}

export interface QuantAnalyticsSummary {
  persistedTrialCountN: number;
  deflatedSharpeProbability: number;
  observedSharpe: number;
  expectedMaxSharpeNull: number;
  standardAnnualizedSharpe: number;
  loAdjustedAnnualizedSharpe: number;
  lag1Autocorrelation: number;
  shrinkageIntensityDelta: number;
  isPositiveSemiDefinite: boolean;
}

export interface EvolutionLabCandidateSummary {
  candidateId: string;
  runId: string;
  parentStrategyId: number;
  name: string;
  timeframe: string;
  oosTrades: number;
  oosWinRate: number;
  oosSharpe: number;
  loAdjustedSharpe: number;
  deflatedSharpeProb: number;
  trialCountN: number;
  costValidated: boolean;
  isTestFixtureResult: boolean;
  productionEligible: boolean;
  overallStatus: string;
  verdictHash: string;
  createdAtUtc: string;
}

export type QuantAssetClass = 'EQUITY' | 'ETF' | 'FUTURES' | 'FX' | 'CRYPTO';
export type QuantRegimeLabel = 'CALM' | 'NEUTRAL_CHOP' | 'HIGH_VOL_STRESS';

export interface HmmRegimePoint {
  barIndex: number;
  ts_utc: number;
  pCalm: number;
  pChop: number;
  pStress: number;
  dominantRegime: QuantRegimeLabel;
  exposureMultiplier: number;
  modelVersion: string;
}

export interface QuantReliabilityBin {
  binIndex: number;
  lowerBound: number;
  upperBound: number;
  count: number;
  meanPredictedProb: number;
  observedFrequency: number;
  absCalibrationGap: number;
}

export interface QuantEdgeReport {
  symbol: string;
  timeframe: string;
  assetClass: QuantAssetClass;
  barsAnalyzed: number;
  annualizationPeriodsPerYear: number;
  volatility: {
    estimatorRequested: string;
    latestEstimatorUsed: string;
    latestPerBarVol: number;
    latestAnnualizedVol: number;
    latestLaggedAnnualizedVol: number;
    driftFallbackTriggeredCount: number;
    volTargetStep: {
      idealWeight: number;
      executedWeight: number;
      rebalanced: boolean;
      effectiveBand: number;
      stressOverrideActive: boolean;
      turnover: number;
    };
    rebalanceCount: number;
    turnoverReducedPct: number;
  };
  hmmRegime: {
    latestPoint: HmmRegimePoint | null;
    refitsAttempted: number;
    refitsAccepted: number;
    temperatureTau: number;
    recentHistory: HmmRegimePoint[];
  };
  labelingAndCalibration: {
    cusumEventCount: number;
    tripleBarrierCount: number;
    tieBreakStopLossCount: number;
    effectiveIndependentSamples: number;
    meanUniqueness: number;
    calibratorMethodUsed: 'PLATT' | 'BETA' | 'ISOTONIC';
    calibrationDiagnostics: {
      sampleCount: number;
      brierScore: number;
      ece10: number;
      mce10: number;
      calibrationIntercept: number;
      calibrationSlope: number;
      reliabilityBins: QuantReliabilityBin[];
    };
    latestBetSize: number;
    latestCalibratedProb: number;
  };
  executionCost: {
    notionalUsd: number;
    commissionBps: number;
    halfSpreadBps: number;
    squareRootImpactBps: number;
    fundingBps: number;
    borrowBps: number;
    totalOneWayCostBps: number;
    totalRoundTripCostBps: number;
    totalOneWayCostUsd: number;
    feeMicro: string;
    impactMicro: string;
    fundingMicro: string;
    borrowMicro: string;
  };
  validation: {
    cpcv: {
      numGroupsN: number;
      numTestGroupsK: number;
      totalSplits: number;
      totalPathsPhi: number;
      embargoBars: number;
      totalPurgedEvents: number;
      totalEmbargoedEvents: number;
      pathSharpes: number[];
      medianOosSr: number;
      p10OosSr: number;
      meanOosSr: number;
    };
    pbo: {
      numSubsetsS: number;
      combinationsEvaluated: number;
      strategyCountM: number;
      pbo: number;
      medianLogit: number;
      logits: number[];
      probNegativeOosSr: number;
    };
    dsrAndMinBtl: {
      nObs: number;
      trialCountN: number;
      perBarSr: number;
      annualizedSr: number;
      skewnessGamma3: number;
      rawKurtosisGamma4: number;
      expectedMaxSrNull: number;
      dsr: number;
      minBtlYears: number;
      observedBacktestYears: number;
      passesDsrGate: boolean;
      passesMinBtlGate: boolean;
    };
    loSharpe: {
      perBarSr: number;
      standardAnnualizedSr: number;
      loAdjustedAnnualizedSr: number;
      lag1Autocorrelation: number;
      etaQ: number;
      overstatementRatio: number;
    };
    promotionVerdict: {
      status: 'PROMOTED' | 'CANDIDATE_SHADOW' | 'REJECTED';
      allPassed: boolean;
      gates: {
        pboPass: boolean;
        dsrPass: boolean;
        cpcvP10Pass: boolean;
        loNetSrPass: boolean;
        minBtlPass: boolean;
        calibrationEcePass: boolean;
        minSamplePass: boolean;
      };
      unmetReasons: string[];
    };
  };
  generatedAtUtc: string;
}

export interface QuantEdgeDiagnosticsResponse {
  success: boolean;
  dataSource?: string;
  report?: QuantEdgeReport;
  workerPool?: {
    maxWorkers: number;
    activeWorkers: number;
    busyWorkers: number;
    queuedTasks: number;
    shuttingDown: boolean;
  };
  dbStats?: {
    ok: boolean;
    schemaVersion: number;
    journalMode: string;
    ohlcvBarsCount: number;
    hmmHistoryCount: number;
    researchTrialsCount: number;
    ledgerEntriesCount: number;
    appStateKvCount: number;
  };
  code?: string;
  error?: string;
}

export interface ResearchTrialSummary {
  trial_id: string;
  strategy_id: string;
  params_json: string;
  created_at: string;
  n_obs: number;
  per_bar_sr: number;
  ann_sr: number;
  skew: number;
  raw_kurt: number;
  net_sr_lo: number;
  cpcv_p10_sr: number;
  pbo: number;
  dsr: number;
  min_btl_years: number;
  oos_brier: number;
  oos_ece: number;
  promoted_status: string;
}





