/**
 * Exact BigInt Minor-Unit Fixed-Point Ledger Accounting
 * Eliminates IEEE-754 floating-point drift across thousands of fills, fees, and settlements.
 * Default scale: 8 decimal places (1 unit = 100,000,000 minor units).
 */

export const DEFAULT_DECIMAL_SCALE = 8;
const SCALE_POWERS: Readonly<Record<number, bigint>> = Object.freeze({
  0: 1n,
  2: 100n,
  4: 10_000n,
  6: 1_000_000n,
  8: 100_000_000n,
});

export class DecimalLedgerError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DecimalLedgerError';
    this.code = code;
  }
}

export function scaleFactor(scaleDigits: number = DEFAULT_DECIMAL_SCALE): bigint {
  const cached = SCALE_POWERS[scaleDigits];
  if (cached !== undefined) return cached;
  if (!Number.isInteger(scaleDigits) || scaleDigits < 0 || scaleDigits > 18) {
    throw new DecimalLedgerError('INVALID_SCALE', `Unsupported decimal scale: ${scaleDigits}`);
  }
  return 10n ** BigInt(scaleDigits);
}

/**
 * Parses a decimal string (e.g. "-1234.5678") into exact BigInt minor units without float intermediates.
 */
export function decimalFromString(raw: string, scaleDigits: number = DEFAULT_DECIMAL_SCALE): bigint {
  const trimmed = String(raw ?? '').trim();
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new DecimalLedgerError('INVALID_DECIMAL_STRING', `Invalid decimal string '${raw}'.`);
  }
  const negative = trimmed.startsWith('-');
  const unsigned = trimmed.replace(/^[+-]/, '');
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  const paddedFrac = fracPart.padEnd(scaleDigits, '0');
  const keptFrac = paddedFrac.slice(0, scaleDigits);
  const nextDigit = paddedFrac.length > scaleDigits ? Number(paddedFrac[scaleDigits]) : 0;

  let minor = BigInt(intPart) * scaleFactor(scaleDigits) + (keptFrac.length > 0 ? BigInt(keptFrac) : 0n);
  if (nextDigit >= 5) {
    minor += 1n;
  }
  return negative ? -minor : minor;
}

/**
 * Converts a finite JS number into exact BigInt minor units via fixed decimal formatting.
 */
export function decimalFromNumber(value: number, scaleDigits: number = DEFAULT_DECIMAL_SCALE): bigint {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DecimalLedgerError('NON_FINITE_AMOUNT', `Non-finite numeric amount: ${String(value)}`);
  }
  return decimalFromString(value.toFixed(scaleDigits), scaleDigits);
}

export function decimalToString(minorUnits: bigint, scaleDigits: number = DEFAULT_DECIMAL_SCALE): string {
  const negative = minorUnits < 0n;
  const abs = negative ? -minorUnits : minorUnits;
  if (scaleDigits === 0) {
    return `${negative ? '-' : ''}${abs.toString()}`;
  }
  const factor = scaleFactor(scaleDigits);
  const intPart = abs / factor;
  const fracPart = (abs % factor).toString().padStart(scaleDigits, '0');
  return `${negative ? '-' : ''}${intPart.toString()}.${fracPart}`;
}

export function decimalToNumber(minorUnits: bigint, scaleDigits: number = DEFAULT_DECIMAL_SCALE): number {
  return Number(decimalToString(minorUnits, scaleDigits));
}

/**
 * Exact integer half-away-from-zero division: round(numerator / denominator).
 */
export function divRoundBigInt(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new DecimalLedgerError('DIVISION_BY_ZERO', 'Division by zero in exact decimal math.');
  }
  const sign = (numerator < 0n) !== (denominator < 0n) ? -1n : 1n;
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;
  const quotient = (absNum + absDen / 2n) / absDen;
  return sign * quotient;
}

/**
 * Computes exact cost for an amount in minor units given basis points (supports fractional bps via 1e-4 precision).
 * 1 bp = 0.0001 = 1 / 10,000.
 */
export function computeBpsChargeMinor(notionalMinor: bigint, bps: number): bigint {
  if (!Number.isFinite(bps) || bps < 0) {
    throw new DecimalLedgerError('INVALID_BPS', `Basis points must be finite and >= 0, got ${bps}.`);
  }
  const absNotional = notionalMinor < 0n ? -notionalMinor : notionalMinor;
  // Scale bps by 10,000 (supports 0.0001 bps precision cleanly as integer)
  const scaledBps = BigInt(Math.round(bps * 10_000));
  const denom = 10_000n * 10_000n; // 10,000 bps per unit * 10,000 sub-bp precision
  return divRoundBigInt(absNotional * scaledBps, denom);
}

export interface ExactLedgerEntry {
  readonly entryIndex: number;
  readonly refId: string;
  readonly asset: string;
  readonly timestampUtc: string;
  readonly notionalMinor: bigint;
  readonly grossPnlMinor: bigint;
  readonly feeMinor: bigint;
  readonly spreadMinor: bigint;
  readonly slippageMinor: bigint;
  readonly netPnlMinor: bigint;
  readonly balanceAfterMinor: bigint;
}

export interface SerializedLedgerEntry {
  entryIndex: number;
  refId: string;
  asset: string;
  timestampUtc: string;
  notional: string;
  grossPnl: string;
  fee: string;
  spread: string;
  slippage: string;
  netPnl: string;
  balanceAfter: string;
}

export interface LedgerConservationReport {
  conserved: boolean;
  entryCount: number;
  startingBalance: string;
  endingBalance: string;
  totalGrossPnl: string;
  totalFees: string;
  totalSpread: string;
  totalSlippage: string;
  totalNetPnl: string;
  expectedEndingBalance: string;
  discrepancyMinor: string;
}

export class ExactDecimalLedger {
  public readonly scaleDigits: number;
  public readonly startingBalanceMinor: bigint;
  private balanceMinor: bigint;
  private readonly entries: ExactLedgerEntry[] = [];

  constructor(startingBalance: number | string | bigint, scaleDigits: number = DEFAULT_DECIMAL_SCALE) {
    this.scaleDigits = scaleDigits;
    this.startingBalanceMinor =
      typeof startingBalance === 'bigint'
        ? startingBalance
        : typeof startingBalance === 'string'
          ? decimalFromString(startingBalance, scaleDigits)
          : decimalFromNumber(startingBalance, scaleDigits);
    this.balanceMinor = this.startingBalanceMinor;
  }

  public getBalanceMinor(): bigint {
    return this.balanceMinor;
  }

  public getBalanceString(): string {
    return decimalToString(this.balanceMinor, this.scaleDigits);
  }

  public getEntries(): readonly ExactLedgerEntry[] {
    return this.entries;
  }

  public recordFill(params: {
    refId: string;
    asset: string;
    notionalMinor: bigint;
    grossPnlMinor: bigint;
    feeBps: number;
    spreadBps: number;
    slippageBps: number;
    timestampUtc?: string;
  }): ExactLedgerEntry {
    if (params.notionalMinor < 0n) {
      throw new DecimalLedgerError('NEGATIVE_NOTIONAL', 'Notional must be non-negative.');
    }
    const feeMinor = computeBpsChargeMinor(params.notionalMinor, params.feeBps);
    const spreadMinor = computeBpsChargeMinor(params.notionalMinor, params.spreadBps);
    const slippageMinor = computeBpsChargeMinor(params.notionalMinor, params.slippageBps);
    const netPnlMinor = params.grossPnlMinor - feeMinor - spreadMinor - slippageMinor;
    this.balanceMinor = this.balanceMinor + netPnlMinor;

    const entry: ExactLedgerEntry = Object.freeze({
      entryIndex: this.entries.length,
      refId: params.refId,
      asset: params.asset,
      timestampUtc: params.timestampUtc ?? new Date().toISOString(),
      notionalMinor: params.notionalMinor,
      grossPnlMinor: params.grossPnlMinor,
      feeMinor,
      spreadMinor,
      slippageMinor,
      netPnlMinor,
      balanceAfterMinor: this.balanceMinor,
    });
    this.entries.push(entry);
    return entry;
  }

  public serializeEntries(): SerializedLedgerEntry[] {
    return this.entries.map((e) => ({
      entryIndex: e.entryIndex,
      refId: e.refId,
      asset: e.asset,
      timestampUtc: e.timestampUtc,
      notional: decimalToString(e.notionalMinor, this.scaleDigits),
      grossPnl: decimalToString(e.grossPnlMinor, this.scaleDigits),
      fee: decimalToString(e.feeMinor, this.scaleDigits),
      spread: decimalToString(e.spreadMinor, this.scaleDigits),
      slippage: decimalToString(e.slippageMinor, this.scaleDigits),
      netPnl: decimalToString(e.netPnlMinor, this.scaleDigits),
      balanceAfter: decimalToString(e.balanceAfterMinor, this.scaleDigits),
    }));
  }

  public verifyConservation(): LedgerConservationReport {
    let totalGross = 0n;
    let totalFees = 0n;
    let totalSpread = 0n;
    let totalSlippage = 0n;
    let totalNet = 0n;
    let running = this.startingBalanceMinor;
    let runningOk = true;

    for (const e of this.entries) {
      totalGross += e.grossPnlMinor;
      totalFees += e.feeMinor;
      totalSpread += e.spreadMinor;
      totalSlippage += e.slippageMinor;
      const expectedNet = e.grossPnlMinor - e.feeMinor - e.spreadMinor - e.slippageMinor;
      totalNet += e.netPnlMinor;
      running += expectedNet;
      if (expectedNet !== e.netPnlMinor || running !== e.balanceAfterMinor) {
        runningOk = false;
      }
    }

    const expectedEnding = this.startingBalanceMinor + totalGross - totalFees - totalSpread - totalSlippage;
    const discrepancy = this.balanceMinor - expectedEnding;

    return {
      conserved: runningOk && discrepancy === 0n && totalNet === totalGross - totalFees - totalSpread - totalSlippage,
      entryCount: this.entries.length,
      startingBalance: decimalToString(this.startingBalanceMinor, this.scaleDigits),
      endingBalance: decimalToString(this.balanceMinor, this.scaleDigits),
      totalGrossPnl: decimalToString(totalGross, this.scaleDigits),
      totalFees: decimalToString(totalFees, this.scaleDigits),
      totalSpread: decimalToString(totalSpread, this.scaleDigits),
      totalSlippage: decimalToString(totalSlippage, this.scaleDigits),
      totalNetPnl: decimalToString(totalNet, this.scaleDigits),
      expectedEndingBalance: decimalToString(expectedEnding, this.scaleDigits),
      discrepancyMinor: discrepancy.toString(),
    };
  }
}
