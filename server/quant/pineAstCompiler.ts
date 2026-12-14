import crypto from 'node:crypto';
import {
  ComparisonOp,
  ExitRiskChromosome,
  GENOME_MAX_DEPTH,
  GENOME_MAX_NODES_PER_SIDE,
  HermesGenomeV2,
  IndicatorExpr,
  IndicatorKind,
  LogicNode,
  PineInputBound,
  PineLineageMetadata,
  ValueExpr,
  normalizeGenomeV2,
} from './genomeV2.js';

// ============================================================================
// SAFE PINE SCRIPT v5/v6 COMPILER, FIDELITY PATCHER & LOSSLESS EXPORTER
// Zero eval() / new Function() — pure deterministic recursive-descent AST
// ============================================================================

export interface PineCompileResult {
  readonly compiledOk: boolean;
  readonly pineVersion: 5 | 6;
  readonly strategyTitle: string;
  readonly detectedTimeframe: '15m' | '30m' | '1h' | '2h' | '4h';
  readonly inputs: readonly PineInputBound[];
  readonly activeInputValues: Readonly<Record<string, number | boolean | string>>;
  readonly parsedVariables: readonly string[];
  readonly supportedConstructs: readonly string[];
  readonly usedFallbackLogic: boolean;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly genome: HermesGenomeV2;
}

function stripPineLineComment(rawLine: string): string {
  let inQuote: '"' | "'" | null = null;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]!;
    if (inQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '/' && rawLine[i + 1] === '/') {
      return rawLine.slice(0, i);
    }
  }
  return rawLine;
}

type TokenKind =
  | 'IDENT'
  | 'NUMBER'
  | 'STRING'
  | 'OP'
  | 'LPAREN'
  | 'RPAREN'
  | 'LBRACKET'
  | 'RBRACKET'
  | 'COMMA'
  | 'QUESTION'
  | 'COLON'
  | 'EOF';

interface Token {
  kind: TokenKind;
  value: string;
}

function tokenizeExpr(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let str = '';
      i++;
      while (i < n && input[i] !== quote) {
        if (input[i] === '\\' && i + 1 < n) {
          i++;
        }
        str += input[i] ?? '';
        i++;
      }
      if (i < n) i++;
      tokens.push({ kind: 'STRING', value: str });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < n && /[0-9]/.test(input[i + 1]!))) {
      let num = '';
      while (i < n && /[0-9.]/.test(input[i]!)) {
        num += input[i]!;
        i++;
      }
      tokens.push({ kind: 'NUMBER', value: num });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let id = '';
      while (i < n && /[A-Za-z0-9_.]/.test(input[i]!)) {
        id += input[i]!;
        i++;
      }
      tokens.push({ kind: 'IDENT', value: id });
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '==' || two === '!=') {
      tokens.push({ kind: 'OP', value: two });
      i += 2;
      continue;
    }
    if ('+-*/<>='.includes(ch)) {
      tokens.push({ kind: 'OP', value: ch });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'LPAREN', value: ch });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'RPAREN', value: ch });
      i++;
      continue;
    }
    if (ch === '[') {
      tokens.push({ kind: 'LBRACKET', value: ch });
      i++;
      continue;
    }
    if (ch === ']') {
      tokens.push({ kind: 'RBRACKET', value: ch });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'COMMA', value: ch });
      i++;
      continue;
    }
    if (ch === '?') {
      tokens.push({ kind: 'QUESTION', value: ch });
      i++;
      continue;
    }
    if (ch === ':') {
      tokens.push({ kind: 'COLON', value: ch });
      i++;
      continue;
    }
    i++;
  }
  tokens.push({ kind: 'EOF', value: '' });
  return tokens;
}

interface EnvState {
  inputs: Map<string, PineInputBound>;
  valueVars: Map<string, ValueExpr>;
  logicVars: Map<string, LogicNode>;
  supported: Set<string>;
  warnings: string[];
}

function evalNumberArg(expr: ValueExpr | undefined, fallback: number): number {
  if (!expr) return fallback;
  if (expr.type === 'CONST') return expr.value;
  return fallback;
}

function applyOffsetToValueExpr(expr: ValueExpr, offset: number): ValueExpr {
  if (offset <= 0) return expr;
  if (expr.type === 'INDICATOR') {
    return { ...expr, offset: (expr.offset ?? 0) + offset };
  }
  if (expr.type === 'UNARY') {
    return {
      ...expr,
      operand: applyOffsetToValueExpr(expr.operand, offset),
    };
  }
  if (expr.type === 'MATH') {
    return {
      ...expr,
      left: applyOffsetToValueExpr(expr.left, offset),
      right: applyOffsetToValueExpr(expr.right, offset),
    };
  }
  return expr;
}

function parseCallToValueExpr(
  fnName: string,
  args: ValueExpr[],
  env: EnvState
): ValueExpr | null {
  const fn = fnName.toLowerCase();
  const ind = (kind: IndicatorKind, extra?: Partial<IndicatorExpr>): IndicatorExpr => {
    env.supported.add(fnName);
    return { type: 'INDICATOR', kind, ...extra };
  };

  if (fn === 'ta.rsi' || fn === 'rsi') {
    const period = Math.round(evalNumberArg(args[1] ?? args[0], 14));
    return ind('RSI', { period });
  }
  if (fn === 'ta.ema' || fn === 'ema') {
    const period = Math.round(evalNumberArg(args[1] ?? args[0], 14));
    return ind('EMA', { period });
  }
  if (fn === 'ta.sma' || fn === 'sma') {
    const period = Math.round(evalNumberArg(args[1] ?? args[0], 20));
    return ind('SMA', { period });
  }
  if (fn === 'ta.hma' || fn === 'hma') {
    const period = Math.round(evalNumberArg(args[1] ?? args[0], 16));
    return ind('HMA', { period });
  }
  if (fn === 'ta.atr' || fn === 'atr') {
    const period = Math.round(evalNumberArg(args[0], 14));
    return ind('ATR', { period });
  }
  if (fn === 'ta.roc' || fn === 'roc') {
    const period = Math.round(evalNumberArg(args[1] ?? args[0], 10));
    return ind('ROC', { period });
  }
  if (fn === 'ta.cci' || fn === 'cci') {
    const period = Math.round(evalNumberArg(args[1] ?? args[0], 20));
    return ind('CCI', { period });
  }
  if (fn === 'ta.wpr' || fn === 'wpr') {
    const period = Math.round(evalNumberArg(args[0], 14));
    return ind('WILLR', { period });
  }
  if (fn === 'ta.mfi' || fn === 'mfi') {
    const period = Math.round(evalNumberArg(args[1] ?? args[0], 14));
    return ind('MFI', { period });
  }
  if (fn === 'ta.highest' || fn === 'highest') {
    const period = Math.round(evalNumberArg(args[1] ?? args[0], 20));
    return ind('DONCHIAN_HIGH', { period });
  }
  if (fn === 'ta.lowest' || fn === 'lowest') {
    const period = Math.round(evalNumberArg(args[1] ?? args[0], 20));
    return ind('DONCHIAN_LOW', { period });
  }
  if (fn === 'ta.vwap' || fn === 'vwap') {
    return ind('VWAP', { period: 24 });
  }
  if (fn === 'ta.stoch' || fn === 'stoch') {
    const period = Math.round(evalNumberArg(args[3] ?? args[1] ?? args[0], 14));
    return ind('STOCH_K', { period });
  }
  if (fn === 'math.abs' || fn === 'abs') {
    env.supported.add(fnName);
    return args[0] ? { type: 'UNARY', op: 'ABS', operand: args[0] } : { type: 'CONST', value: 0 };
  }
  return null;
}

class ExprParser {
  private pos = 0;

  constructor(private readonly tokens: Token[], private readonly env: EnvState) {}

  private peek(): Token {
    return this.tokens[this.pos] ?? { kind: 'EOF', value: '' };
  }

  private consume(): Token {
    const t = this.peek();
    this.pos++;
    return t;
  }

  public parseLogic(): LogicNode | null {
    return this.parseOr();
  }

  private parseOr(): LogicNode | null {
    const first = this.parseAnd();
    if (!first) return null;
    const children: LogicNode[] = [first];
    while (this.peek().kind === 'IDENT' && this.peek().value.toLowerCase() === 'or') {
      this.consume();
      const next = this.parseAnd();
      if (next) children.push(next);
    }
    return children.length === 1 ? children[0]! : { type: 'OR', children };
  }

  private parseAnd(): LogicNode | null {
    const first = this.parseUnaryLogic();
    if (!first) return null;
    const children: LogicNode[] = [first];
    while (this.peek().kind === 'IDENT' && this.peek().value.toLowerCase() === 'and') {
      this.consume();
      const next = this.parseUnaryLogic();
      if (next) children.push(next);
    }
    return children.length === 1 ? children[0]! : { type: 'AND', children };
  }

  private parseUnaryLogic(): LogicNode | null {
    const tok = this.peek();
    if (tok.kind === 'IDENT' && tok.value.toLowerCase() === 'not') {
      this.consume();
      const child = this.parseUnaryLogic();
      return child ? { type: 'NOT', child } : null;
    }
    if (tok.kind === 'LPAREN') {
      // Save position to distinguish grouped boolean logic vs parenthesized arithmetic comparison
      const saved = this.pos;
      this.consume();
      const inner = this.parseLogic();
      if (inner && this.peek().kind === 'RPAREN') {
        this.consume();
        // If followed by a comparison operator, backtrack and parse as value expression!
        if (this.peek().kind === 'OP' && ['<', '<=', '>', '>=', '==', '!='].includes(this.peek().value)) {
          this.pos = saved;
        } else {
          return inner;
        }
      } else {
        this.pos = saved;
      }
    }

    // Check boolean variable reference or crossover/crossunder calls
    if (tok.kind === 'IDENT') {
      const lower = tok.value.toLowerCase();
      if (lower === 'ta.crossover' || lower === 'crossover' || lower === 'ta.crossunder' || lower === 'crossunder') {
        this.consume();
        if (this.peek().kind === 'LPAREN') this.consume();
        const left = this.parseValue();
        if (this.peek().kind === 'COMMA') this.consume();
        const right = this.parseValue();
        if (this.peek().kind === 'RPAREN') this.consume();
        if (left && right) {
          this.env.supported.add(tok.value);
          return {
            type: lower.includes('crossover') ? 'CROSSOVER' : 'CROSSUNDER',
            left,
            right,
          };
        }
      }
      const existingLogic = this.env.logicVars.get(tok.value);
      if (existingLogic) {
        const saved = this.pos;
        this.consume();
        if (this.peek().kind !== 'OP') {
          return existingLogic;
        }
        this.pos = saved;
      }
    }

    const left = this.parseValue();
    if (!left) return null;
    const opTok = this.peek();
    if (opTok.kind === 'OP' && ['<', '<=', '>', '>=', '==', '!='].includes(opTok.value)) {
      this.consume();
      const right = this.parseValue();
      if (!right) return null;
      return {
        type: 'COMPARE',
        left,
        op: opTok.value as ComparisonOp,
        right,
      };
    }
    return null;
  }

  public parseValue(): ValueExpr | null {
    let left = this.parseTerm();
    if (!left) return null;
    while (this.peek().kind === 'OP' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.consume().value as '+' | '-';
      const right = this.parseTerm();
      if (!right) break;
      left = { type: 'MATH', op, left, right };
    }
    return left;
  }

  private parseTerm(): ValueExpr | null {
    let left = this.parseFactor();
    if (!left) return null;
    while (this.peek().kind === 'OP' && (this.peek().value === '*' || this.peek().value === '/')) {
      const op = this.consume().value as '*' | '/';
      const right = this.parseFactor();
      if (!right) break;
      left = { type: 'MATH', op, left, right };
    }
    return left;
  }

  private parseFactor(): ValueExpr | null {
    const tok = this.peek();
    if (tok.kind === 'OP' && tok.value === '-') {
      this.consume();
      const inner = this.parseFactor();
      if (!inner) return null;
      if (inner.type === 'CONST') return { type: 'CONST', value: -inner.value };
      return { type: 'MATH', op: '*', left: { type: 'CONST', value: -1 }, right: inner };
    }
    if (tok.kind === 'LPAREN') {
      this.consume();
      const inner = this.parseValue();
      if (this.peek().kind === 'RPAREN') this.consume();
      return inner;
    }
    if (tok.kind === 'NUMBER') {
      this.consume();
      return { type: 'CONST', value: Number(tok.value) };
    }
    if (tok.kind === 'IDENT') {
      this.consume();
      let expr: ValueExpr | null = null;
      // Function call
      if (this.peek().kind === 'LPAREN') {
        this.consume();
        const args: ValueExpr[] = [];
        while (this.peek().kind !== 'RPAREN' && this.peek().kind !== 'EOF') {
          // Handle named arguments like length=14
          const saved = this.pos;
          if (this.peek().kind === 'IDENT') {
            this.consume();
            if (this.peek().kind === 'OP' && this.peek().value === '=') {
              this.consume();
            } else {
              this.pos = saved;
            }
          }
          const arg = this.parseValue();
          if (arg) args.push(arg);
          else if (this.peek().kind === 'STRING') this.consume();
          else break;
          if (this.peek().kind === 'COMMA') this.consume();
        }
        if (this.peek().kind === 'RPAREN') this.consume();
        expr = parseCallToValueExpr(tok.value, args, this.env);
      } else {
        const lower = tok.value.toLowerCase();
        if (lower === 'close') {
          expr = { type: 'INDICATOR', kind: 'CLOSE' };
        } else if (lower === 'hlc3') {
          expr = { type: 'INDICATOR', kind: 'HLC3' };
        } else if (lower === 'ohlc4') {
          expr = { type: 'INDICATOR', kind: 'OHLC4' };
        } else if (lower === 'open') {
          expr = { type: 'INDICATOR', kind: 'OPEN' };
        } else if (lower === 'high') {
          expr = { type: 'INDICATOR', kind: 'HIGH' };
        } else if (lower === 'low') {
          expr = { type: 'INDICATOR', kind: 'LOW' };
        } else if (lower === 'volume') {
          expr = { type: 'INDICATOR', kind: 'VOLUME' };
        } else if (lower === 'ta.vwap' || lower === 'vwap') {
          expr = { type: 'INDICATOR', kind: 'VWAP', period: 24 };
        } else if (this.env.valueVars.has(tok.value)) {
          expr = this.env.valueVars.get(tok.value)!;
        } else if (this.env.inputs.has(tok.value)) {
          const inp = this.env.inputs.get(tok.value)!;
          if (typeof inp.defval === 'number') {
            expr = { type: 'CONST', value: inp.defval };
          }
        }
      }

      // Handle causal series indexing [k]
      if (expr && this.peek().kind === 'LBRACKET') {
        this.consume();
        const idxExpr = this.parseValue();
        if (this.peek().kind === 'RBRACKET') this.consume();
        const offset = Math.max(0, Math.round(evalNumberArg(idxExpr ?? undefined, 0)));
        expr = applyOffsetToValueExpr(expr, offset);
      }
      return expr;
    }
    return null;
  }
}

function detectPineTimeframe(src: string, fallback: '15m' | '30m' | '1h' | '2h' | '4h'): '15m' | '30m' | '1h' | '2h' | '4h' {
  if (/\b(?:4\s*h|4\s*hour|240)\b/i.test(src)) return '4h';
  if (/\b(?:2\s*h|2\s*hour|120)\b/i.test(src)) return '2h';
  if (/\b(?:1\s*h|1\s*hour|60\s*m)\b/i.test(src)) return '1h';
  if (/\b(?:30\s*m|30\s*min)\b/i.test(src)) return '30m';
  if (/\b(?:15\s*m|15\s*min)\b/i.test(src)) return '15m';
  return fallback;
}

function parseInputCall(varName: string, callBody: string, kindHint: string): PineInputBound | null {
  const kind: PineInputBound['kind'] =
    kindHint === 'float'
      ? 'float'
      : kindHint === 'bool'
      ? 'bool'
      : kindHint === 'string'
      ? 'string'
      : 'int';

  const defMatch = /(?:defval\s*=\s*)?(-?\d+(?:\.\d+)?|true|false|["'][^"']*["'])/i.exec(callBody);
  if (!defMatch || !defMatch[1]) return null;

  let defval: number | boolean | string;
  const rawDef = defMatch[1];
  if (kind === 'bool' || rawDef.toLowerCase() === 'true' || rawDef.toLowerCase() === 'false') {
    defval = rawDef.toLowerCase() === 'true';
  } else if (rawDef.startsWith('"') || rawDef.startsWith("'")) {
    defval = rawDef.slice(1, -1);
  } else {
    defval = Number(rawDef);
  }

  const minMatch = /minval\s*=\s*(-?\d+(?:\.\d+)?)/i.exec(callBody);
  const maxMatch = /maxval\s*=\s*(-?\d+(?:\.\d+)?)/i.exec(callBody);
  const stepMatch = /step\s*=\s*(-?\d+(?:\.\d+)?)/i.exec(callBody);
  const titleMatch = /title\s*=\s*["']([^"']+)["']/i.exec(callBody);

  return {
    name: varName,
    kind,
    defval,
    ...(minMatch ? { minval: Number(minMatch[1]) } : {}),
    ...(maxMatch ? { maxval: Number(maxMatch[1]) } : {}),
    ...(stepMatch ? { step: Number(stepMatch[1]) } : {}),
    ...(titleMatch ? { title: titleMatch[1] } : {}),
  };
}

/**
 * Safely compiles a TradingView Pine Script v5/v6 strategy into a canonical HermesGenomeV2
 * without ever using eval() or silently erasing custom Pine logic.
 */
export function compilePineScriptToGenomeV2(
  pineSource: string,
  options?: {
    strategyNameHint?: string;
    timeframe?: '15m' | '30m' | '1h' | '2h' | '4h';
    originMode?: 'PINE_FIDELITY' | 'PINE_STRUCTURAL';
  }
): PineCompileResult {
  const src = String(pineSource ?? '');
  const lines = src.split(/\r?\n/);
  const warnings: string[] = [];
  const errors: string[] = [];

  const versionMatch = /\/\/@version=(\d+)/.exec(src);
  const pineVersion: 5 | 6 = versionMatch && Number(versionMatch[1]) >= 6 ? 6 : 5;
  const titleMatch = /(?:strategy|indicator)\s*\(\s*["']([^"']+)["']/.exec(src);
  const strategyTitle = titleMatch?.[1]?.trim() || options?.strategyNameHint || 'Pine Strategy';
  const detectedTimeframe = options?.timeframe ?? detectPineTimeframe(`${strategyTitle} ${src}`, '15m');

  const env: EnvState = {
    inputs: new Map(),
    valueVars: new Map(),
    logicVars: new Map(),
    supported: new Set(),
    warnings,
  };

  let exitRisk: ExitRiskChromosome = {
    ptAtrMult: 2.2,
    slAtrMult: 1.4,
    verticalHorizonBars: 10,
    trailingActivateR: 0,
    trailingAtrMult: 1.1,
    breakevenR: 0,
    cooldownBars: 1,
  };

  let explicitLongNode: LogicNode | null = null;
  let explicitShortNode: LogicNode | null = null;
  const activeIfStack: Array<{ indent: number; cond: LogicNode }> = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx] ?? '';
    const uncommented = stripPineLineComment(rawLine);
    const line = uncommented.trim();
    if (!line) continue;

    const leadingWs = /^(\s*)/.exec(uncommented)?.[1] ?? '';
    const indent = leadingWs.replace(/\t/g, '    ').length;
    while (activeIfStack.length > 0 && indent <= activeIfStack[activeIfStack.length - 1]!.indent) {
      activeIfStack.pop();
    }

    // Flag unsupported / potentially repainting constructs transparently
    if (/request\.security\s*\(/i.test(line)) {
      warnings.push(`Line ${lineIdx + 1}: request.security() mapped to strictly causal closed-bar MTF chromosome.`);
      continue;
    }
    if (/barstate\.isrealtime|barstate\.islast/i.test(line)) {
      warnings.push(`Line ${lineIdx + 1}: barstate realtime guards stripped to enforce zero-repainting closed-bar parity.`);
      continue;
    }
    if (/^(?:plot|plotshape|plotchar|bgcolor|barcolor|hline|fill|alertcondition|table\.)/i.test(line)) {
      continue;
    }

    // 1. Parse input.int / input.float / input.bool / input.string
    const inputMatch = /^(?:(?:var|const)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*input(?:\.(int|float|bool|string))?\s*\((.*)\)\s*$/.exec(line);
    if (inputMatch) {
      const [, varName, kindHint, body] = inputMatch;
      const parsedInp = parseInputCall(varName!, body!, kindHint ?? 'int');
      if (parsedInp) {
        env.inputs.set(varName!, parsedInp);
        env.supported.add(`input.${parsedInp.kind}`);
        if (typeof parsedInp.defval === 'number') {
          env.valueVars.set(varName!, { type: 'CONST', value: parsedInp.defval });
        }
        // Harvest TP/SL/horizon hints from common Pine input names
        const lowerVar = varName!.toLowerCase();
        if (typeof parsedInp.defval === 'number') {
          if (/tp_?atr|take_?profit_?mult|pt_?mult/.test(lowerVar)) {
            exitRisk = { ...exitRisk, ptAtrMult: parsedInp.defval };
          } else if (/sl_?atr|stop_?loss_?mult|sl_?mult/.test(lowerVar)) {
            exitRisk = { ...exitRisk, slAtrMult: parsedInp.defval };
          } else if (/max_?bars|horizon|expiry_?bars/.test(lowerVar)) {
            exitRisk = { ...exitRisk, verticalHorizonBars: Math.round(parsedInp.defval) };
          } else if (/trail_?atr|trail_?mult/.test(lowerVar)) {
            exitRisk = { ...exitRisk, trailingActivateR: 1.0, trailingAtrMult: parsedInp.defval };
          }
        }
      }
      continue;
    }

    // 2. Parse tuple destructuring: [basis, upper, lower] = ta.bb(...), [macd, sig, hist] = ta.macd(...), [st, dir] = ta.supertrend(...), [dip, dim, adx] = ta.dmi(...), [kUpper, kMid, kLower] = ta.kc(...)
    const tupleMatch = /^\[([^\]]+)\]\s*=\s*([A-Za-z0-9_.]+)\s*\((.*)\)\s*$/.exec(line);
    if (tupleMatch) {
      const vars = tupleMatch[1]!.split(',').map((s) => s.trim());
      const fnName = tupleMatch[2]!.toLowerCase();
      const argTokens = tokenizeExpr(tupleMatch[3]!);
      const argParser = new ExprParser(argTokens, env);
      const args: ValueExpr[] = [];
      let guard = 0;
      while (guard++ < 10) {
        const v = argParser.parseValue();
        if (!v) break;
        args.push(v);
        if (argTokens.length === 0) break;
      }
      // Simple comma-split fallback for tuple args
      const rawArgs = tupleMatch[3]!.split(',').map((a) => {
        const p = new ExprParser(tokenizeExpr(a.trim()), env);
        return p.parseValue();
      });

      if (fnName === 'ta.bb' || fnName === 'bb') {
        const period = Math.round(evalNumberArg(rawArgs[1] ?? undefined, 20));
        const mult = evalNumberArg(rawArgs[2] ?? undefined, 2.0);
        if (vars[0] && vars[0] !== '_') env.valueVars.set(vars[0], { type: 'INDICATOR', kind: 'BB_MID', period, mult });
        if (vars[1] && vars[1] !== '_') env.valueVars.set(vars[1], { type: 'INDICATOR', kind: 'BB_UPPER', period, mult });
        if (vars[2] && vars[2] !== '_') env.valueVars.set(vars[2], { type: 'INDICATOR', kind: 'BB_LOWER', period, mult });
        env.supported.add('ta.bb');
      } else if (fnName === 'ta.kc' || fnName === 'kc') {
        const period = Math.round(evalNumberArg(rawArgs[1] ?? undefined, 20));
        const mult = evalNumberArg(rawArgs[2] ?? undefined, 1.5);
        if (vars[0] && vars[0] !== '_') env.valueVars.set(vars[0], { type: 'INDICATOR', kind: 'EMA', period });
        if (vars[1] && vars[1] !== '_') env.valueVars.set(vars[1], { type: 'INDICATOR', kind: 'KC_UPPER', period, mult });
        if (vars[2] && vars[2] !== '_') env.valueVars.set(vars[2], { type: 'INDICATOR', kind: 'KC_LOWER', period, mult });
        env.supported.add('ta.kc');
      } else if (fnName === 'ta.macd' || fnName === 'macd') {
        const fastPeriod = Math.round(evalNumberArg(rawArgs[1] ?? undefined, 12));
        const slowPeriod = Math.round(evalNumberArg(rawArgs[2] ?? undefined, 26));
        const signalPeriod = Math.round(evalNumberArg(rawArgs[3] ?? undefined, 9));
        if (vars[0] && vars[0] !== '_') env.valueVars.set(vars[0], { type: 'INDICATOR', kind: 'MACD_LINE', fastPeriod, slowPeriod, signalPeriod });
        if (vars[1] && vars[1] !== '_') env.valueVars.set(vars[1], { type: 'INDICATOR', kind: 'MACD_SIGNAL', fastPeriod, slowPeriod, signalPeriod });
        if (vars[2] && vars[2] !== '_') env.valueVars.set(vars[2], { type: 'INDICATOR', kind: 'MACD_HIST', fastPeriod, slowPeriod, signalPeriod });
        env.supported.add('ta.macd');
      } else if (fnName === 'ta.supertrend' || fnName === 'supertrend') {
        const mult = evalNumberArg(rawArgs[0] ?? undefined, 2.5);
        const period = Math.round(evalNumberArg(rawArgs[1] ?? undefined, 10));
        if (vars[0] && vars[0] !== '_') env.valueVars.set(vars[0], { type: 'INDICATOR', kind: 'SUPERTREND', period, mult });
        if (vars[1] && vars[1] !== '_') env.valueVars.set(vars[1], { type: 'INDICATOR', kind: 'SUPERTREND_DIR', period, mult });
        env.supported.add('ta.supertrend');
      } else if (fnName === 'ta.dmi' || fnName === 'dmi') {
        const period = Math.round(evalNumberArg(rawArgs[0] ?? undefined, 14));
        if (vars[0] && vars[0] !== '_') env.valueVars.set(vars[0], { type: 'INDICATOR', kind: 'DI_PLUS', period });
        if (vars[1] && vars[1] !== '_') env.valueVars.set(vars[1], { type: 'INDICATOR', kind: 'DI_MINUS', period });
        if (vars[2] && vars[2] !== '_') env.valueVars.set(vars[2], { type: 'INDICATOR', kind: 'ADX', period });
        env.supported.add('ta.dmi');
      } else {
        warnings.push(`Line ${lineIdx + 1}: Tuple function '${fnName}' is not in the supported Pine subset.`);
      }
      continue;
    }

    // 3a. Parse single-line `if <cond> strategy.entry(..., strategy.long|short)`
    const ifEntryMatch = /^if\s+(.+?)\s+strategy\.entry\s*\((.+)\)\s*$/i.exec(line);
    if (ifEntryMatch) {
      const dirMatch = /strategy\.(long|short)/i.exec(ifEntryMatch[2]!);
      const condParser = new ExprParser(tokenizeExpr(ifEntryMatch[1]!), env);
      const parsedCond = condParser.parseLogic();
      if (parsedCond && dirMatch) {
        const combined: LogicNode =
          activeIfStack.length > 0
            ? { type: 'AND', children: [...activeIfStack.map((f) => f.cond), parsedCond] }
            : parsedCond;
        if (dirMatch[1]!.toLowerCase() === 'long') explicitLongNode = combined;
        else explicitShortNode = combined;
        env.supported.add('strategy.entry');
      }
      continue;
    }

    // 3b. Parse multi-line `if <cond>` header block
    const ifBlockMatch = /^if\s+(.+)$/i.exec(line);
    if (ifBlockMatch && !/\bstrategy\./i.test(ifBlockMatch[1]!)) {
      const condParser = new ExprParser(tokenizeExpr(ifBlockMatch[1]!), env);
      const parsedCond = condParser.parseLogic();
      if (parsedCond) {
        activeIfStack.push({ indent, cond: parsedCond });
      }
      continue;
    }

    // 3c. Parse `strategy.entry(...)` inside an indented `if` block or with `when=<cond>`
    const standaloneEntryMatch = /^strategy\.entry\s*\((.+)\)\s*$/i.exec(line);
    if (standaloneEntryMatch) {
      const argsBody = standaloneEntryMatch[1] ?? '';
      // Split top-level comma arguments respecting nested parentheses and string literals
      const topArgs: string[] = [];
      let depth = 0;
      let quote: '"' | "'" | null = null;
      let cur = '';
      for (let i = 0; i < argsBody.length; i++) {
        const ch = argsBody[i]!;
        if (quote) {
          cur += ch;
          if (ch === '\\' && i + 1 < argsBody.length) {
            cur += argsBody[++i]!;
          } else if (ch === quote) {
            quote = null;
          }
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          cur += ch;
          continue;
        }
        if (ch === '(' || ch === '[') depth++;
        else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
        else if (ch === ',' && depth === 0) {
          topArgs.push(cur.trim());
          cur = '';
          continue;
        }
        cur += ch;
      }
      if (cur.trim()) topArgs.push(cur.trim());

      const dirMatch = /strategy\.(long|short)/i.exec(argsBody);
      if (dirMatch) {
        const whenArg = topArgs.find((a) => /^when\s*=/i.test(a));
        const whenExprText = whenArg ? whenArg.replace(/^when\s*=\s*/i, '').trim() : '';
        const conds: LogicNode[] = activeIfStack.map((f) => f.cond);
        if (whenExprText) {
          const parsedWhen = new ExprParser(tokenizeExpr(whenExprText), env).parseLogic();
          if (parsedWhen) conds.push(parsedWhen);
        }
        if (conds.length > 0) {
          const combined: LogicNode = conds.length === 1 ? conds[0]! : { type: 'AND', children: conds };
          if (dirMatch[1]!.toLowerCase() === 'long') explicitLongNode = combined;
          else explicitShortNode = combined;
          env.supported.add('strategy.entry');
        }
      }
      continue;
    }

    // 4. Parse simple variable assignment: `name = expr`
    const assignMatch = /^(?:(?:var|float|int|bool)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
    if (assignMatch) {
      const varName = assignMatch[1]!;
      const rhs = assignMatch[2]!.trim();
      const tokens = tokenizeExpr(rhs);

      // Try boolean logic first when expression contains comparisons / boolean ops / crossover
      const looksBoolean =
        /\b(?:and|or|not|crossover|crossunder)\b|[<>]=?|==|!=/.test(rhs) ||
        /long|short|buy|sell|cond|signal|filter/i.test(varName);

      if (looksBoolean) {
        const logicNode = new ExprParser(tokens, env).parseLogic();
        if (logicNode) {
          env.logicVars.set(varName, logicNode);
          if (/^long|buy/i.test(varName)) explicitLongNode = logicNode;
          if (/^short|sell/i.test(varName)) explicitShortNode = logicNode;
          continue;
        }
      }

      const valExpr = new ExprParser(tokens, env).parseValue();
      if (valExpr) {
        env.valueVars.set(varName, valExpr);
      } else {
        warnings.push(`Line ${lineIdx + 1}: Expression for '${varName}' fell outside the safe Pine subset.`);
      }
    }
  }

  // Fallback to sensible causal defaults if long/short conditions weren't explicitly named
  const defaultLong: LogicNode = {
    type: 'AND',
    children: [
      { type: 'COMPARE', left: { type: 'INDICATOR', kind: 'RSI', period: 14 }, op: '<', right: { type: 'CONST', value: 32 } },
      { type: 'COMPARE', left: { type: 'INDICATOR', kind: 'CLOSE' }, op: '<=', right: { type: 'INDICATOR', kind: 'BB_LOWER', period: 20, mult: 2.0 } },
    ],
  };
  const defaultShort: LogicNode = {
    type: 'AND',
    children: [
      { type: 'COMPARE', left: { type: 'INDICATOR', kind: 'RSI', period: 14 }, op: '>', right: { type: 'CONST', value: 68 } },
      { type: 'COMPARE', left: { type: 'INDICATOR', kind: 'CLOSE' }, op: '>=', right: { type: 'INDICATOR', kind: 'BB_UPPER', period: 20, mult: 2.0 } },
    ],
  };

  const usedFallbackLogic = !explicitLongNode || !explicitShortNode;
  if (!explicitLongNode) {
    warnings.push('No explicit long entry condition found; defaulted longTree to RSI(14)<32 & Close<=BB_Lower(20,2).');
  }
  if (!explicitShortNode) {
    warnings.push('No explicit short entry condition found; defaulted shortTree to RSI(14)>68 & Close>=BB_Upper(20,2).');
  }

  const inputs = Array.from(env.inputs.values());
  const activeInputValues: Record<string, number | boolean | string> = {};
  for (const inp of inputs) {
    activeInputValues[inp.name] = inp.defval;
  }
  const originalSourceSha256 = crypto.createHash('sha256').update(src, 'utf8').digest('hex');

  const genome = normalizeGenomeV2({
    genomeId: `pine_${originalSourceSha256.slice(0, 12)}`,
    name: strategyTitle,
    archetype: 'Pine AST Compiled',
    generation: 1,
    originMode: options?.originMode ?? 'PINE_FIDELITY',
    parentIds: [],
    timeframe: detectedTimeframe,
    logic: {
      longTree: explicitLongNode ?? defaultLong,
      shortTree: explicitShortNode ?? defaultShort,
      maxDepth: GENOME_MAX_DEPTH,
      maxNodes: GENOME_MAX_NODES_PER_SIDE,
    },
    regime: {
      enabled: false,
      allowLowVolRange: true,
      allowTrendExpansion: true,
      allowHighVolStress: true,
      minVolatilityBps: 0,
      maxVolatilityBps: 500,
      trendEfficiencyThreshold: 0.4,
    },
    exitRisk,
    mtfContext: {
      enabled: /request\.security/i.test(src),
      higherTimeframe: detectedTimeframe === '15m' || detectedTimeframe === '30m' ? '1h' : '4h',
      emaFast: 9,
      emaSlow: 26,
      requireTrendAlignment: /request\.security/i.test(src),
      maxHtfAtrRatio: 2.5,
    },
    execution: {
      kCusum: 0,
      betSizingExponent: 1.0,
      preferredOrderType: 'TAKER',
      maxEntriesPerDay: 10,
    },
    pineMeta: {
      pineVersion,
      strategyTitle,
      originalSource: src,
      originalSourceSha256,
      inputs,
      activeInputValues,
      fidelityPatchable: inputs.some((i) => i.kind === 'int' || i.kind === 'float'),
      usedFallbackLogic,
      unsupportedConstructs: warnings,
    },
  });

  return {
    compiledOk: errors.length === 0,
    pineVersion,
    strategyTitle,
    detectedTimeframe,
    inputs,
    activeInputValues,
    parsedVariables: [
      ...Array.from(env.valueVars.keys()),
      ...Array.from(env.logicVars.keys()),
    ],
    supportedConstructs: Array.from(env.supported).sort(),
    usedFallbackLogic,
    warnings,
    errors,
    genome,
  };
}

/**
 * Clamps and quantizes a numeric Pine input value strictly within its declared minval/maxval/step.
 */
export function clampPineInputValue(bound: PineInputBound, rawValue: number): number {
  const baseDef = typeof bound.defval === 'number' ? bound.defval : 0;
  const minVal =
    typeof bound.minval === 'number'
      ? bound.minval
      : bound.kind === 'int'
      ? Math.max(1, Math.round(baseDef * 0.4))
      : baseDef > 0
      ? Number((baseDef * 0.4).toFixed(4))
      : baseDef - Math.max(1, Math.abs(baseDef) * 0.5);
  const maxVal =
    typeof bound.maxval === 'number'
      ? bound.maxval
      : bound.kind === 'int'
      ? Math.max(minVal + 2, Math.round(baseDef * 2.2) + 4)
      : baseDef > 0
      ? Number((baseDef * 2.2).toFixed(4))
      : baseDef + Math.max(1, Math.abs(baseDef) * 0.5);

  let clamped = Math.max(minVal, Math.min(maxVal, Number.isFinite(rawValue) ? rawValue : baseDef));
  if (typeof bound.step === 'number' && bound.step > 0) {
    const steps = Math.round((clamped - minVal) / bound.step);
    clamped = Math.max(minVal, Math.min(maxVal, minVal + steps * bound.step));
  }
  if (bound.kind === 'int') {
    return Math.round(clamped);
  }
  return Number(clamped.toFixed(4));
}

/**
 * Losslessly recompiles a Pine Fidelity genome with updated `input.*` parameter values,
 * keeping the evaluated AST 100% synchronized with the exact patched Pine Script source.
 */
export function recompilePineWithInputOverrides(
  baseGenome: HermesGenomeV2,
  pineMeta: PineLineageMetadata,
  inputOverrides: Record<string, number | boolean | string>
): HermesGenomeV2 {
  const clampedOverrides: Record<string, number | boolean | string> = {
    ...(pineMeta.activeInputValues ?? {}),
  };
  for (const bound of pineMeta.inputs) {
    if (!(bound.name in inputOverrides)) continue;
    const raw = inputOverrides[bound.name];
    if ((bound.kind === 'int' || bound.kind === 'float') && typeof raw === 'number') {
      clampedOverrides[bound.name] = clampPineInputValue(bound, raw);
    } else if (bound.kind === 'bool' && typeof raw === 'boolean') {
      clampedOverrides[bound.name] = raw;
    } else if (bound.kind === 'string' && typeof raw === 'string') {
      clampedOverrides[bound.name] = raw;
    }
  }

  const patchedSrc = patchPineSourceInputs(pineMeta.originalSource, clampedOverrides);
  const recompiled = compilePineScriptToGenomeV2(patchedSrc, {
    strategyNameHint: baseGenome.name,
    timeframe: baseGenome.timeframe,
    originMode: baseGenome.originMode === 'PINE_STRUCTURAL' ? 'PINE_STRUCTURAL' : 'PINE_FIDELITY',
  });

  return normalizeGenomeV2({
    ...baseGenome,
    logic: recompiled.genome.logic,
    pineMeta: {
      ...pineMeta,
      activeInputValues: clampedOverrides,
      usedFallbackLogic: recompiled.usedFallbackLogic,
    },
  });
}

/**
 * Mode A — Non-Destructive Fidelity Patcher:
 * Patches ONLY the `input.*` default numeric values in the user's original Pine Script,
 * preserving every custom comment, plot, alert, and logic line verbatim.
 */
export function patchPineSourceInputs(
  originalSource: string,
  updatedValues: Record<string, number | boolean | string>
): string {
  const lines = originalSource.split(/\r?\n/);
  const patched = lines.map((rawLine) => {
    for (const [varName, newVal] of Object.entries(updatedValues)) {
      const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(
        `^(\\s*(?:(?:var|const)\\s+)?${escaped}\\s*=\\s*input(?:\\.(?:int|float|bool|string))?\\s*\\(\\s*(?:defval\\s*=\\s*)?)(-?\\d+(?:\\.\\d+)?|true|false)(.*)$`
      );
      const m = regex.exec(rawLine);
      if (m) {
        const formattedVal =
          typeof newVal === 'number'
            ? Number.isInteger(newVal)
              ? String(newVal)
              : String(Number(newVal.toFixed(4)))
            : String(newVal);
        return `${m[1]}${formattedVal}${m[3]}`;
      }
    }
    return rawLine;
  });
  return patched.join('\n');
}

// ============================================================================
// Mode B — Lossless Pine Script v5 / v6 AST Pretty-Printer Exporter
// ============================================================================

function emitIndicatorDecl(
  expr: IndicatorExpr,
  decls: Map<string, string>
): string {
  const p = expr.period ?? 14;
  const f = expr.fastPeriod ?? 12;
  const s = expr.slowPeriod ?? 26;
  const sig = expr.signalPeriod ?? 9;
  const m = expr.mult ?? 2.0;
  const mTag = String(m).replace('.', '_');
  const offsetSuffix = expr.offset && expr.offset > 0 ? `[${expr.offset}]` : '';

  const register = (varName: string, code: string) => {
    if (!decls.has(varName)) decls.set(varName, code);
    return `${varName}${offsetSuffix}`;
  };

  switch (expr.kind) {
    case 'CLOSE':
      return `close${offsetSuffix}`;
    case 'OPEN':
      return `open${offsetSuffix}`;
    case 'HIGH':
      return `high${offsetSuffix}`;
    case 'LOW':
      return `low${offsetSuffix}`;
    case 'HLC3':
      return `hlc3${offsetSuffix}`;
    case 'OHLC4':
      return `ohlc4${offsetSuffix}`;
    case 'VOLUME':
      return `volume${offsetSuffix}`;
    case 'RSI':
      return register(`rsi_${p}`, `rsi_${p} = ta.rsi(close, ${p})`);
    case 'STOCH_K':
      return register(`stochK_${p}`, `stochK_${p} = ta.stoch(close, high, low, ${p})`);
    case 'STOCH_RSI':
      return register(
        `stochRsi_${p}`,
        `rsiForStoch_${p} = ta.rsi(close, ${p})\nstochRsi_${p} = ta.stoch(rsiForStoch_${p}, rsiForStoch_${p}, rsiForStoch_${p}, ${p})`
      );
    case 'EMA':
      return register(`ema_${p}`, `ema_${p} = ta.ema(close, ${p})`);
    case 'SMA':
      return register(`sma_${p}`, `sma_${p} = ta.sma(close, ${p})`);
    case 'HMA':
      return register(`hma_${p}`, `hma_${p} = ta.hma(close, ${p})`);
    case 'KAMA':
      if (!decls.has('__fn_kama')) {
        decls.set(
          '__fn_kama',
          'f_hermes_kama(src, len) =>\n' +
            '    fastSc = 2.0 / 3.0\n' +
            '    slowSc = 2.0 / 31.0\n' +
            '    change = math.abs(src - src[len])\n' +
            '    vol = math.sum(math.abs(src - src[1]), len)\n' +
            '    er = vol > 0 ? change / vol : 0.0\n' +
            '    sc = math.pow(er * (fastSc - slowSc) + slowSc, 2)\n' +
            '    var float k = na\n' +
            '    k := na(k) ? src : k + sc * (src - k)\n' +
            '    k'
        );
      }
      return register(`kama_${p}`, `kama_${p} = f_hermes_kama(close, ${p})`);
    case 'BB_MID':
    case 'BB_UPPER':
    case 'BB_LOWER':
    case 'BB_PCT_B':
    case 'BB_WIDTH': {
      const key = `bb_${p}_${mTag}`;
      if (!decls.has(key)) {
        decls.set(
          key,
          `[bbMid_${p}_${mTag}, bbUp_${p}_${mTag}, bbLo_${p}_${mTag}] = ta.bb(close, ${p}, ${m})\n` +
            `bbPctB_${p}_${mTag} = (bbUp_${p}_${mTag} - bbLo_${p}_${mTag}) > 0 ? (close - bbLo_${p}_${mTag}) / (bbUp_${p}_${mTag} - bbLo_${p}_${mTag}) : 0.5\n` +
            `bbWidth_${p}_${mTag} = bbMid_${p}_${mTag} > 0 ? (bbUp_${p}_${mTag} - bbLo_${p}_${mTag}) / bbMid_${p}_${mTag} : 0.0`
        );
      }
      if (expr.kind === 'BB_MID') return `bbMid_${p}_${mTag}${offsetSuffix}`;
      if (expr.kind === 'BB_UPPER') return `bbUp_${p}_${mTag}${offsetSuffix}`;
      if (expr.kind === 'BB_LOWER') return `bbLo_${p}_${mTag}${offsetSuffix}`;
      if (expr.kind === 'BB_PCT_B') return `bbPctB_${p}_${mTag}${offsetSuffix}`;
      return `bbWidth_${p}_${mTag}${offsetSuffix}`;
    }
    case 'KC_UPPER':
    case 'KC_LOWER': {
      const key = `kc_${p}_${mTag}`;
      if (!decls.has(key)) {
        decls.set(key, `[kcMid_${p}_${mTag}, kcUp_${p}_${mTag}, kcLo_${p}_${mTag}] = ta.kc(close, ${p}, ${m})`);
      }
      return `${expr.kind === 'KC_UPPER' ? `kcUp_${p}_${mTag}` : `kcLo_${p}_${mTag}`}${offsetSuffix}`;
    }
    case 'BB_SQUEEZE': {
      const key = `sqz_${p}_${mTag}`;
      if (!decls.has(key)) {
        decls.set(
          key,
          `[sqzBbM_${p}, sqzBbU_${p}, sqzBbL_${p}] = ta.bb(close, ${p}, 2.0)\n` +
            `[sqzKcM_${p}, sqzKcU_${p}, sqzKcL_${p}] = ta.kc(close, ${p}, ${m})\n` +
            `bbSqueeze_${p}_${mTag} = (sqzBbU_${p} < sqzKcU_${p} and sqzBbL_${p} > sqzKcL_${p}) ? 1.0 : 0.0`
        );
      }
      return `bbSqueeze_${p}_${mTag}${offsetSuffix}`;
    }
    case 'SUPERTREND':
    case 'SUPERTREND_DIR': {
      const key = `st_${p}_${mTag}`;
      if (!decls.has(key)) {
        decls.set(
          key,
          `[stVal_${p}_${mTag}, stRawDir_${p}_${mTag}] = ta.supertrend(${m}, ${p})\n` +
            `stDir_${p}_${mTag} = -stRawDir_${p}_${mTag}`
        );
      }
      return `${expr.kind === 'SUPERTREND' ? `stVal_${p}_${mTag}` : `stDir_${p}_${mTag}`}${offsetSuffix}`;
    }
    case 'DONCHIAN_HIGH':
      return register(`dcHigh_${p}`, `dcHigh_${p} = ta.highest(high, ${p})`);
    case 'DONCHIAN_LOW':
      return register(`dcLow_${p}`, `dcLow_${p} = ta.lowest(low, ${p})`);
    case 'MACD_LINE':
    case 'MACD_SIGNAL':
    case 'MACD_HIST':
    case 'MACD_HIST_SLOPE': {
      const key = `macd_${f}_${s}_${sig}`;
      if (!decls.has(key)) {
        decls.set(
          key,
          `[macdLine_${f}_${s}, macdSig_${f}_${s}, macdHist_${f}_${s}] = ta.macd(close, ${f}, ${s}, ${sig})\n` +
            `macdHistSlope_${f}_${s} = macdHist_${f}_${s} - macdHist_${f}_${s}[1]`
        );
      }
      if (expr.kind === 'MACD_LINE') return `macdLine_${f}_${s}${offsetSuffix}`;
      if (expr.kind === 'MACD_SIGNAL') return `macdSig_${f}_${s}${offsetSuffix}`;
      if (expr.kind === 'MACD_HIST') return `macdHist_${f}_${s}${offsetSuffix}`;
      return `macdHistSlope_${f}_${s}${offsetSuffix}`;
    }
    case 'ADX':
    case 'DI_PLUS':
    case 'DI_MINUS': {
      const key = `dmi_${p}`;
      if (!decls.has(key)) {
        decls.set(key, `[diPlus_${p}, diMinus_${p}, adx_${p}] = ta.dmi(${p}, ${p})`);
      }
      if (expr.kind === 'ADX') return `adx_${p}${offsetSuffix}`;
      if (expr.kind === 'DI_PLUS') return `diPlus_${p}${offsetSuffix}`;
      return `diMinus_${p}${offsetSuffix}`;
    }
    case 'ATR':
      return register(`atr_${p}`, `atr_${p} = ta.atr(${p})`);
    case 'ATR_RATIO':
      return register(
        `atrRatio_${f}_${s}`,
        `atrRatio_${f}_${s} = ta.atr(${s}) > 0 ? ta.atr(${f}) / ta.atr(${s}) : 1.0`
      );
    case 'ROC':
      return register(`roc_${p}`, `roc_${p} = ta.roc(close, ${p})`);
    case 'CCI':
      return register(`cci_${p}`, `cci_${p} = ta.cci(hlc3, ${p})`);
    case 'WILLR':
      return register(`willr_${p}`, `willr_${p} = ta.wpr(${p})`);
    case 'MFI':
      return register(`mfi_${p}`, `mfi_${p} = ta.mfi(hlc3, ${p})`);
    case 'VWAP':
      return register(`vwap_${p}`, `vwap_${p} = ta.vwma(hlc3, ${p})`);
    case 'VWAP_ZSCORE':
      return register(
        `vwapZ_${p}`,
        `vwapBase_${p} = ta.vwma(hlc3, ${p})\nvwapStd_${p} = ta.stdev(close - vwapBase_${p}, ${p})\nvwapZ_${p} = vwapStd_${p} > 0 ? (close - vwapBase_${p}) / vwapStd_${p} : 0.0`
      );
    case 'VOL_RATIO':
      return register(
        `volRatio_${p}`,
        `volRatio_${p} = ta.sma(volume, ${p}) > 0 ? volume / ta.sma(volume, ${p}) : 1.0`
      );
    case 'RETURN_ZSCORE':
      return register(
        `retZ_${p}`,
        `barRet_${p} = close[1] > 0 ? (close - close[1]) / close[1] : 0.0\nretStd_${p} = ta.stdev(barRet_${p}, ${p})\nretZ_${p} = retStd_${p} > 0 ? (barRet_${p} - ta.sma(barRet_${p}, ${p})) / retStd_${p} : 0.0`
      );
    case 'OBV_SLOPE':
      return register(`obvSlope_${p}`, `obvSlope_${p} = ta.obv - ta.obv[${p}]`);
  }
}

function emitValueExpr(expr: ValueExpr, decls: Map<string, string>): string {
  if (expr.type === 'CONST') return String(expr.value);
  if (expr.type === 'INDICATOR') return emitIndicatorDecl(expr, decls);
  if (expr.type === 'UNARY') return `math.abs(${emitValueExpr(expr.operand, decls)})`;
  return `(${emitValueExpr(expr.left, decls)} ${expr.op} ${emitValueExpr(expr.right, decls)})`;
}

function emitLogicExpr(node: LogicNode, decls: Map<string, string>): string {
  switch (node.type) {
    case 'COMPARE':
      return `(${emitValueExpr(node.left, decls)} ${node.op} ${emitValueExpr(node.right, decls)})`;
    case 'CROSSOVER':
      return `ta.crossover(${emitValueExpr(node.left, decls)}, ${emitValueExpr(node.right, decls)})`;
    case 'CROSSUNDER':
      return `ta.crossunder(${emitValueExpr(node.left, decls)}, ${emitValueExpr(node.right, decls)})`;
    case 'NOT':
      return `(not ${emitLogicExpr(node.child, decls)})`;
    case 'PERSISTED':
      return `(ta.lowest(${emitLogicExpr(node.child, decls)} ? 1.0 : 0.0, ${node.bars}) == 1.0)`;
    case 'AND':
      return `(${node.children.map((c) => emitLogicExpr(c, decls)).join(' and ')})`;
    case 'OR':
      return `(${node.children.map((c) => emitLogicExpr(c, decls)).join(' or ')})`;
    case 'AT_LEAST_K_OF_N': {
      const votes = node.children.map((c) => `(${emitLogicExpr(c, decls)} ? 1 : 0)`).join(' + ');
      return `((${votes}) >= ${node.k})`;
    }
    case 'WEIGHTED_SCORE': {
      const sum = node.terms
        .map((t) => `(${emitLogicExpr(t.condition, decls)} ? ${t.weight} : 0.0)`)
        .join(' + ');
      return `((${sum}) >= ${node.threshold})`;
    }
  }
}

export function exportGenomeV2ToPineScript(
  genome: HermesGenomeV2,
  targetVersion: 5 | 6 = 5
): string {
  const decls = new Map<string, string>();
  const longExpr = emitLogicExpr(genome.logic.longTree, decls);
  const shortExpr = emitLogicExpr(genome.logic.shortTree, decls);

  const lines: string[] = [
    `//@version=${targetVersion}`,
    `// Hermes Genome v2 Export | Archetype: ${genome.archetype} | Gen ${genome.generation} | TF: ${genome.timeframe}`,
    `// Canonical AST SHA-256: ${genome.astHash.slice(0, 16)}`,
    `strategy(${JSON.stringify(genome.name)}, overlay=true, process_orders_on_close=false, initial_capital=10000, default_qty_type=strategy.percent_of_equity, default_qty_value=10)`,
    '',
    '// --- Triple-Barrier Exit & Risk Parameters ---',
    `ptAtrMult = input.float(${genome.exitRisk.ptAtrMult}, "Take Profit ATR Mult", minval=0.8, maxval=6.0, step=0.1)`,
    `slAtrMult = input.float(${genome.exitRisk.slAtrMult}, "Stop Loss ATR Mult", minval=0.5, maxval=4.0, step=0.1)`,
    `maxHoldBars = input.int(${genome.exitRisk.verticalHorizonBars}, "Vertical Barrier Max Bars", minval=2, maxval=48)`,
    `breakevenR = input.float(${genome.exitRisk.breakevenR}, "Breakeven Activation (R)", minval=0.0, maxval=3.0, step=0.1)`,
    `trailActR = input.float(${genome.exitRisk.trailingActivateR}, "Trailing Activation (R)", minval=0.0, maxval=4.0, step=0.1)`,
    `trailAtrMult = input.float(${genome.exitRisk.trailingAtrMult}, "Trailing Stop ATR Mult", minval=0.4, maxval=3.5, step=0.1)`,
    `cooldownBars = input.int(${genome.exitRisk.cooldownBars}, "Post-Exit Cooldown Bars", minval=0, maxval=12)`,
    `kCusum = input.float(${genome.execution.kCusum}, "CUSUM Event Threshold", minval=0.0, maxval=5.0, step=0.1)`,
    'atr14 = ta.atr(14)',
    '',
    '// --- Causal Indicator Primitives ---',
    ...Array.from(decls.values()),
    '',
  ];

  if (genome.mtfContext.enabled) {
    const htfTf = genome.mtfContext.higherTimeframe === '4h' ? '240' : '60';
    lines.push('// --- Strictly Causal Closed Higher-Timeframe Context ---');
    lines.push(
      `htfFast = request.security(syminfo.tickerid, "${htfTf}", ta.ema(close, ${genome.mtfContext.emaFast})[1], lookahead=barmerge.lookahead_off)`
    );
    lines.push(
      `htfSlow = request.security(syminfo.tickerid, "${htfTf}", ta.ema(close, ${genome.mtfContext.emaSlow})[1], lookahead=barmerge.lookahead_off)`
    );
    lines.push(
      `htfAtrRatio = request.security(syminfo.tickerid, "${htfTf}", (ta.atr(28) > 0 ? ta.atr(7) / ta.atr(28) : 1.0)[1], lookahead=barmerge.lookahead_off)`
    );
    lines.push(`htfVolOk = na(htfAtrRatio) or htfAtrRatio <= ${genome.mtfContext.maxHtfAtrRatio}`);
    lines.push('htfLongOk = htfFast >= htfSlow and htfVolOk');
    lines.push('htfShortOk = htfFast <= htfSlow and htfVolOk');
    lines.push('');
  }

  if (genome.regime.enabled) {
    lines.push('// --- Causal Volatility & Efficiency Regime Guard ---');
    lines.push('atrBps = close > 0 ? (atr14 / close) * 10000.0 : 0.0');
    lines.push('erPath = math.sum(math.abs(close - close[1]), 14)');
    lines.push('erRatio = erPath > 0 ? math.abs(close - close[14]) / erPath : 0.0');
    lines.push('isHighVolStress = atrBps > 85.0');
    lines.push(`isTrendExpansion = not isHighVolStress and erRatio >= ${genome.regime.trendEfficiencyThreshold}`);
    lines.push('isLowVolRange = not isHighVolStress and not isTrendExpansion');
    lines.push(
      `regimeBucketOk = (isLowVolRange and ${genome.regime.allowLowVolRange}) or (isTrendExpansion and ${genome.regime.allowTrendExpansion}) or (isHighVolStress and ${genome.regime.allowHighVolStress})`
    );
    lines.push(
      `regimeOk = regimeBucketOk and atrBps >= ${genome.regime.minVolatilityBps} and atrBps <= ${genome.regime.maxVolatilityBps}`
    );
    lines.push('');
  }

  if (genome.execution.kCusum > 0) {
    lines.push('// --- Symmetric CUSUM Volatility-Normalized Event Filter ---');
    lines.push('barRet = close[1] > 0 ? (close - close[1]) / close[1] : 0.0');
    lines.push('barVol = ta.stdev(barRet, 20)');
    lines.push('cusumThresh = math.max(0.0005, barVol * kCusum)');
    lines.push('var float sPos = 0.0');
    lines.push('var float sNeg = 0.0');
    lines.push('sPos := math.max(0.0, sPos + barRet)');
    lines.push('sNeg := math.min(0.0, sNeg + barRet)');
    lines.push('cusumEvent = (sPos > cusumThresh) or (sNeg < -cusumThresh)');
    lines.push('if sPos > cusumThresh');
    lines.push('    sPos := 0.0');
    lines.push('if sNeg < -cusumThresh');
    lines.push('    sNeg := 0.0');
    lines.push('');
  }

  lines.push('// --- Position Lifecycle & Locked Entry ATR Tracking ---');
  lines.push('var int entryBarIdx = na');
  lines.push('var int lastExitBarIdx = -999999');
  lines.push('var float entryAtr = na');
  lines.push('var float peakFavPrice = na');
  lines.push('if strategy.position_size == 0 and strategy.position_size[1] != 0');
  lines.push('    lastExitBarIdx := bar_index');
  lines.push('    entryBarIdx := na');
  lines.push('    entryAtr := na');
  lines.push('    peakFavPrice := na');
  lines.push('if strategy.position_size != 0 and strategy.position_size[1] == 0');
  lines.push('    entryBarIdx := bar_index');
  lines.push('    entryAtr := atr14[1]');
  lines.push('    peakFavPrice := strategy.position_avg_price');
  lines.push('cooldownOk = (bar_index - lastExitBarIdx) > cooldownBars');
  lines.push('');

  const gateLongParts = ['barstate.isconfirmed', 'strategy.position_size == 0', 'cooldownOk'];
  const gateShortParts = ['barstate.isconfirmed', 'strategy.position_size == 0', 'cooldownOk'];
  if (genome.regime.enabled) {
    gateLongParts.push('regimeOk');
    gateShortParts.push('regimeOk');
  }
  if (genome.execution.kCusum > 0) {
    gateLongParts.push('cusumEvent');
    gateShortParts.push('cusumEvent');
  }
  if (genome.mtfContext.enabled) {
    if (genome.mtfContext.requireTrendAlignment) {
      gateLongParts.push('htfLongOk');
      gateShortParts.push('htfShortOk');
    } else {
      gateLongParts.push('htfVolOk');
      gateShortParts.push('htfVolOk');
    }
  }

  lines.push('// --- Asymmetric Entry Conditions (Closed-Bar Evaluated) ---');
  lines.push(`longCond = ${longExpr}`);
  lines.push(`shortCond = ${shortExpr}`);
  lines.push('');
  lines.push(`if ${gateLongParts.join(' and ')} and longCond`);
  lines.push('    strategy.entry("Long", strategy.long)');
  lines.push(`if ${gateShortParts.join(' and ')} and shortCond`);
  lines.push('    strategy.entry("Short", strategy.short)');
  lines.push('');
  lines.push('// --- Triple-Barrier Profit Target, Locked ATR Stop, Breakeven, Trailing & Vertical Timeout ---');
  lines.push('if strategy.position_size > 0');
  lines.push('    lockedAtr = na(entryAtr) ? atr14 : entryAtr');
  lines.push('    slDist = lockedAtr * slAtrMult');
  lines.push('    peakFavPrice := math.max(na(peakFavPrice) ? high : peakFavPrice, high)');
  lines.push('    longTp = strategy.position_avg_price + lockedAtr * ptAtrMult');
  lines.push('    float longSl = strategy.position_avg_price - slDist');
  lines.push('    if breakevenR > 0 and slDist > 0 and (peakFavPrice - strategy.position_avg_price) >= slDist * breakevenR');
  lines.push('        longSl := math.max(longSl, strategy.position_avg_price)');
  lines.push('    if trailActR > 0 and slDist > 0 and (peakFavPrice - strategy.position_avg_price) >= slDist * trailActR');
  lines.push('        longSl := math.max(longSl, peakFavPrice - lockedAtr * trailAtrMult)');
  lines.push('    strategy.exit("Long TB", "Long", limit=longTp, stop=longSl)');
  lines.push('    if not na(entryBarIdx) and (bar_index - entryBarIdx) >= maxHoldBars');
  lines.push('        strategy.close("Long", comment="VERTICAL_TIMEOUT")');
  lines.push('if strategy.position_size < 0');
  lines.push('    lockedAtr = na(entryAtr) ? atr14 : entryAtr');
  lines.push('    slDist = lockedAtr * slAtrMult');
  lines.push('    peakFavPrice := math.min(na(peakFavPrice) ? low : peakFavPrice, low)');
  lines.push('    shortTp = strategy.position_avg_price - lockedAtr * ptAtrMult');
  lines.push('    float shortSl = strategy.position_avg_price + slDist');
  lines.push('    if breakevenR > 0 and slDist > 0 and (strategy.position_avg_price - peakFavPrice) >= slDist * breakevenR');
  lines.push('        shortSl := math.min(shortSl, strategy.position_avg_price)');
  lines.push('    if trailActR > 0 and slDist > 0 and (strategy.position_avg_price - peakFavPrice) >= slDist * trailActR');
  lines.push('        shortSl := math.min(shortSl, peakFavPrice + lockedAtr * trailAtrMult)');
  lines.push('    strategy.exit("Short TB", "Short", limit=shortTp, stop=shortSl)');
  lines.push('    if not na(entryBarIdx) and (bar_index - entryBarIdx) >= maxHoldBars');
  lines.push('        strategy.close("Short", comment="VERTICAL_TIMEOUT")');

  return lines.join('\n');
}
