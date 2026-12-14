import { canonicalSha256Hex } from './canonicalJson.js';

export type CostConfigSource =
  | 'UNCONFIGURED_BLOCKED'
  | 'TEST_FIXTURE_ONLY'
  | 'OPERATOR_VERIFIED_SCHEDULE';

export type ExecutionPriceBasis = 'MID_OR_CLOSE_CANDLE' | 'LIVE_EXECUTABLE_BID_ASK';
export type ExecutionOrderType = 'MAKER' | 'TAKER';

export interface ExchangeCostConfig {
  configSource: CostConfigSource;
  exchange: string;
  marketType: string;
  makerFeeBps: number | null;
  takerFeeBps: number | null;
  spreadBpsBySymbol: Record<string, number> | null;
  slippageBpsBySymbol: Record<string, number> | null;
  legacyBrokerSlippagePipsUntouched?: number;
}

export interface EvaluatedExecutionCost {
  symbol: string;
  configSource: CostConfigSource;
  priceBasis: ExecutionPriceBasis;
  orderType: ExecutionOrderType;
  appliedFeeBpsPerSide: number;
  appliedSpreadBps: number;
  appliedSlippageBpsPerSide: number;
  totalRoundTripCostBps: number;
  costConfigHash: string;
  isTestFixtureResult: boolean;
  costValidated: boolean;
  productionEligible: boolean;
}

export class CostModelError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CostModelError';
    this.code = code;
  }
}

export function createDefaultBlockedCostConfig(
  legacyBrokerSlippagePips: number = 0.4
): ExchangeCostConfig {
  return {
    configSource: 'UNCONFIGURED_BLOCKED',
    exchange: 'UNCONFIGURED',
    marketType: 'UNCONFIGURED',
    makerFeeBps: null,
    takerFeeBps: null,
    spreadBpsBySymbol: null,
    slippageBpsBySymbol: null,
    // Preserved untouched and NEVER converted into bps
    legacyBrokerSlippagePipsUntouched: legacyBrokerSlippagePips,
  };
}

export function createTestFixtureCostConfig(params: {
  exchange?: string;
  marketType?: string;
  makerFeeBps: number;
  takerFeeBps: number;
  spreadBpsBySymbol: Record<string, number>;
  slippageBpsBySymbol: Record<string, number>;
}): ExchangeCostConfig {
  const cfg: ExchangeCostConfig = {
    configSource: 'TEST_FIXTURE_ONLY',
    exchange: params.exchange ?? 'TEST_FIXTURE_EXCHANGE',
    marketType: params.marketType ?? 'SPOT_FIXTURE',
    makerFeeBps: params.makerFeeBps,
    takerFeeBps: params.takerFeeBps,
    spreadBpsBySymbol: { ...params.spreadBpsBySymbol },
    slippageBpsBySymbol: { ...params.slippageBpsBySymbol },
  };
  validateConfiguredCostSchedule(cfg);
  return cfg;
}

function assertNonNegativeFiniteBps(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 5_000) {
    throw new CostModelError(
      'INVALID_COST_BPS',
      `${label} must be a finite number in [0, 5000] bps.`
    );
  }
  return value;
}

export function validateConfiguredCostSchedule(config: ExchangeCostConfig): void {
  if (!config || config.configSource === 'UNCONFIGURED_BLOCKED') {
    throw new CostModelError(
      'EXECUTION_COSTS_UNCONFIGURED_BLOCKED',
      'Execution costs are locked to UNCONFIGURED_BLOCKED until verified maker/taker/spread/slippage schedules are supplied.'
    );
  }
  assertNonNegativeFiniteBps(config.makerFeeBps, 'makerFeeBps');
  assertNonNegativeFiniteBps(config.takerFeeBps, 'takerFeeBps');
  if (!config.spreadBpsBySymbol || Object.keys(config.spreadBpsBySymbol).length === 0) {
    throw new CostModelError('INVALID_COST_CONFIG', 'spreadBpsBySymbol map is required.');
  }
  if (!config.slippageBpsBySymbol || Object.keys(config.slippageBpsBySymbol).length === 0) {
    throw new CostModelError('INVALID_COST_CONFIG', 'slippageBpsBySymbol map is required.');
  }
  for (const [sym, val] of Object.entries(config.spreadBpsBySymbol)) {
    assertNonNegativeFiniteBps(val, `spreadBpsBySymbol[${sym}]`);
  }
  for (const [sym, val] of Object.entries(config.slippageBpsBySymbol)) {
    assertNonNegativeFiniteBps(val, `slippageBpsBySymbol[${sym}]`);
  }
}

export function computeCostConfigHash(config: ExchangeCostConfig): string {
  return canonicalSha256Hex({
    configSource: config.configSource,
    exchange: config.exchange,
    marketType: config.marketType,
    makerFeeBps: config.makerFeeBps,
    takerFeeBps: config.takerFeeBps,
    spreadBpsBySymbol: config.spreadBpsBySymbol,
    slippageBpsBySymbol: config.slippageBpsBySymbol,
  });
}

export function evaluateExecutionCost(params: {
  config: ExchangeCostConfig;
  symbol: string;
  orderType: ExecutionOrderType;
  priceBasis: ExecutionPriceBasis;
}): EvaluatedExecutionCost {
  const { config, symbol, orderType, priceBasis } = params;
  validateConfiguredCostSchedule(config);

  const feeBpsPerSide =
    orderType === 'MAKER'
      ? (config.makerFeeBps as number)
      : (config.takerFeeBps as number);

  const configuredSpreadBps = config.spreadBpsBySymbol?.[symbol];
  if (configuredSpreadBps === undefined) {
    throw new CostModelError(
      'SYMBOL_COST_MISSING',
      `Missing spreadBpsBySymbol entry for '${symbol}'.`
    );
  }

  const configuredSlippageBps = config.slippageBpsBySymbol?.[symbol];
  if (configuredSlippageBps === undefined) {
    throw new CostModelError(
      'SYMBOL_COST_MISSING',
      `Missing slippageBpsBySymbol entry for '${symbol}'.`
    );
  }

  // Anti-double-counting rule: LIVE_EXECUTABLE_BID_ASK already includes the bid/ask spread
  const appliedSpreadBps = priceBasis === 'LIVE_EXECUTABLE_BID_ASK' ? 0 : configuredSpreadBps;
  const totalRoundTripCostBps =
    2 * feeBpsPerSide + appliedSpreadBps + 2 * configuredSlippageBps;

  const isFixture = config.configSource === 'TEST_FIXTURE_ONLY';
  const isVerified = config.configSource === 'OPERATOR_VERIFIED_SCHEDULE';

  return {
    symbol,
    configSource: config.configSource,
    priceBasis,
    orderType,
    appliedFeeBpsPerSide: feeBpsPerSide,
    appliedSpreadBps,
    appliedSlippageBpsPerSide: configuredSlippageBps,
    totalRoundTripCostBps,
    costConfigHash: computeCostConfigHash(config),
    isTestFixtureResult: isFixture,
    costValidated: isVerified,
    productionEligible: isVerified,
  };
}
