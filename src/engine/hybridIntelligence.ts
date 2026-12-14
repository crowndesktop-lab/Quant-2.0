import { GoogleGenAI, Type } from '@google/genai';
import { BinanceTestnetConnectivityReport } from './binanceTestnetAdapter.js';
import { canonicalSha256Hex } from './canonicalJson.js';
import { CostConfigSource } from './costModel.js';
import { ReadOnlyPineValidationArtifact } from './pineParser.js';
import { SecurityPostureReport } from './runtimeGuard.js';
import { HoldoutInspectionResult, WalkForwardEvaluationResult } from './walkForwardEvaluator.js';

export type HybridOverallVerdict =
  | 'BLOCKED_FOR_PRODUCTION'
  | 'FIXTURE_VALIDATION_PASSED'
  | 'INSUFFICIENT_SAMPLE'
  | 'HOLDOUT_REJECTED';

export interface DeterministicQuantVerdict {
  readonly schemaVersion: 'stage4a-hybrid-verdict-v1';
  readonly overallStatus: HybridOverallVerdict;
  readonly productionEligible: boolean;
  readonly costValidated: boolean;
  readonly isTestFixtureResult: boolean;
  readonly securityPrerequisitesMet: boolean;
  readonly walkForwardStatus: WalkForwardEvaluationResult['status'] | 'NOT_RUN';
  readonly totalOosTrades: number;
  readonly netWinRate: number | null;
  readonly meanNetReturnBps: number | null;
  readonly holdoutInspected: boolean;
  readonly holdoutNetWinRate: number | null;
  readonly testnetReachable: boolean | null;
  readonly testnetClockSkewMs: number | null;
  readonly testnetMaxSpreadBps: number | null;
  readonly pineSourceSha256: string | null;
  readonly deterministicRiskFlags: readonly string[];
  readonly verdictHash: string;
}

export interface HybridAiAdvisoryBrief {
  readonly modelUsed: string;
  readonly executiveSummary: string;
  readonly regimeRiskObservations: readonly string[];
  readonly recommendedOperatorChecks: readonly string[];
  readonly advisoryOnlyDisclaimer: 'ADVISORY_ONLY_CANNOT_OVERRIDE_DETERMINISTIC_GATES';
}

export interface HybridIntelligenceDiagnosticReport {
  readonly deterministicVerdict: DeterministicQuantVerdict;
  readonly advisoryStatus: 'AI_ADVISORY_ATTACHED' | 'AI_ADVISORY_UNAVAILABLE' | 'AI_ADVISORY_DISABLED_OFFLINE';
  readonly advisoryUnavailableReason: string | null;
  readonly advisory: HybridAiAdvisoryBrief | null;
  readonly generatedAtUtc: string;
}

export interface HybridGeminiTransport {
  generateStructuredAdvisory: (promptPayload: string) => Promise<{
    modelUsed: string;
    parsed: {
      executiveSummary: string;
      regimeRiskObservations: string[];
      recommendedOperatorChecks: string[];
    };
  }>;
}

/**
 * Layer 1: 100% deterministic authoritative quantitative verdict synthesizer.
 * Computes an immutable, canonically hashed verdict BEFORE any optional AI advisory.
 */
export function buildDeterministicQuantVerdict(params: {
  securityPosture: SecurityPostureReport;
  costConfigSource: CostConfigSource;
  walkForward?: WalkForwardEvaluationResult | null;
  holdout?: HoldoutInspectionResult | null;
  testnetReport?: BinanceTestnetConnectivityReport | null;
  pineArtifact?: ReadOnlyPineValidationArtifact | null;
}): DeterministicQuantVerdict {
  const riskFlags: string[] = [];

  if (!params.securityPosture.allSecurityPrerequisitesMet) {
    riskFlags.push('STAGE3_SECURITY_PREREQUISITES_UNMET');
  }
  if (params.costConfigSource === 'UNCONFIGURED_BLOCKED') {
    riskFlags.push('EXECUTION_COSTS_UNCONFIGURED_BLOCKED');
  } else if (params.costConfigSource === 'TEST_FIXTURE_ONLY') {
    riskFlags.push('TEST_FIXTURE_COST_SCHEDULE_ONLY');
  }

  const wf = params.walkForward ?? null;
  const ho = params.holdout ?? null;
  const tn = params.testnetReport ?? null;

  if (wf) {
    if (wf.status === 'INSUFFICIENT_SAMPLE_REJECTED') {
      riskFlags.push('INSUFFICIENT_OOS_TRADES');
    }
    if (wf.meanNetReturnBps !== null && wf.meanNetReturnBps <= 0) {
      riskFlags.push('NEGATIVE_OR_ZERO_WF_NET_EXPECTANCY');
    }
    if (wf.isTestFixtureResult) {
      riskFlags.push('TEST_FIXTURE_EVALUATION_RESULT');
    }
    const fragileRegimes = wf.byRegime.filter((r) => r.trades >= 5 && r.meanNetReturnBps < 0);
    if (fragileRegimes.length > 0) {
      riskFlags.push(`REGIME_FRAGILITY:${fragileRegimes.map((r) => r.key).join(',')}`);
    }
  }

  if (ho && ho.meanNetReturnBps !== null && ho.meanNetReturnBps <= 0) {
    riskFlags.push('NEGATIVE_OR_ZERO_HOLDOUT_NET_EXPECTANCY');
  }

  let testnetMaxSpreadBps: number | null = null;
  if (tn) {
    if (!tn.reachable) {
      riskFlags.push(`TESTNET_UNREACHABLE:${tn.errorCode ?? 'UNKNOWN'}`);
    } else {
      if (tn.clockSkewMs !== null && Math.abs(tn.clockSkewMs) > 1500) {
        riskFlags.push('TESTNET_CLOCK_SKEW_HIGH');
      }
      if (tn.bookTickers.length > 0) {
        testnetMaxSpreadBps = Number(
          Math.max(...tn.bookTickers.map((b) => b.spreadBps)).toFixed(4)
        );
        if (testnetMaxSpreadBps > 25) {
          riskFlags.push('TESTNET_WIDE_SPREAD_OBSERVED');
        }
      }
    }
  }

  if (params.pineArtifact?.legacyUnsupportedTimeframeFound) {
    riskFlags.push(`LEGACY_PINE_TIMEFRAME_DETECTED:${params.pineArtifact.legacyUnsupportedTimeframeFound}`);
  }

  const costValidated = params.costConfigSource === 'OPERATOR_VERIFIED_SCHEDULE';
  const isTestFixtureResult =
    params.costConfigSource === 'TEST_FIXTURE_ONLY' ||
    Boolean(wf?.isTestFixtureResult) ||
    Boolean(ho?.isTestFixtureResult);

  // Production eligibility strictly requires verified costs, met security prerequisites, non-fixture data, and passed WF sample gate
  const productionEligible =
    params.securityPosture.allSecurityPrerequisitesMet &&
    costValidated &&
    !isTestFixtureResult &&
    wf?.status === 'PASSED_SAMPLE_GATE' &&
    (wf.meanNetReturnBps ?? -1) > 0 &&
    (ho ? (ho.meanNetReturnBps ?? -1) > 0 : true);

  let overallStatus: HybridOverallVerdict = 'BLOCKED_FOR_PRODUCTION';
  if (wf?.status === 'INSUFFICIENT_SAMPLE_REJECTED') {
    overallStatus = 'INSUFFICIENT_SAMPLE';
  } else if (ho && (ho.meanNetReturnBps ?? -1) <= 0) {
    overallStatus = 'HOLDOUT_REJECTED';
  } else if (isTestFixtureResult && wf?.status === 'PASSED_SAMPLE_GATE') {
    overallStatus = 'FIXTURE_VALIDATION_PASSED';
  }

  const sortedFlags = Object.freeze([...new Set(riskFlags)].sort());

  const unsignedVerdict: Omit<DeterministicQuantVerdict, 'verdictHash'> = {
    schemaVersion: 'stage4a-hybrid-verdict-v1',
    overallStatus,
    productionEligible,
    costValidated,
    isTestFixtureResult,
    securityPrerequisitesMet: params.securityPosture.allSecurityPrerequisitesMet,
    walkForwardStatus: wf?.status ?? 'NOT_RUN',
    totalOosTrades: wf?.totalOosTrades ?? 0,
    netWinRate: wf?.netWinRate ?? null,
    meanNetReturnBps: wf?.meanNetReturnBps ?? null,
    holdoutInspected: Boolean(ho),
    holdoutNetWinRate: ho?.netWinRate ?? null,
    testnetReachable: tn ? tn.reachable : null,
    testnetClockSkewMs: tn ? tn.clockSkewMs : null,
    testnetMaxSpreadBps,
    pineSourceSha256: params.pineArtifact?.pineSourceSha256 ?? null,
    deterministicRiskFlags: sortedFlags,
  };

  return Object.freeze({
    ...unsignedVerdict,
    verdictHash: canonicalSha256Hex(unsignedVerdict),
  });
}

function createDefaultGeminiAdvisoryTransport(): HybridGeminiTransport {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('GEMINI_API_KEY_NOT_CONFIGURED');
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const modelName = 'gemini-4-hydrogen';

  return {
    generateStructuredAdvisory: async (promptPayload: string) => {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: promptPayload,
        config: {
          systemInstruction:
            'You are a read-only quantitative risk auditor for Hermes Stage 4A. Summarize only the provided deterministic verification JSON without inventing numbers, prices, or overriding deterministic pass/fail gates.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              executiveSummary: { type: Type.STRING },
              regimeRiskObservations: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              recommendedOperatorChecks: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: [
              'executiveSummary',
              'regimeRiskObservations',
              'recommendedOperatorChecks',
            ],
          },
        },
      });

      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        throw new Error('GEMINI_EMPTY_RESPONSE');
      }
      const parsed = JSON.parse(rawText);
      return {
        modelUsed: modelName,
        parsed: {
          executiveSummary: String(parsed.executiveSummary || ''),
          regimeRiskObservations: Array.isArray(parsed.regimeRiskObservations)
            ? parsed.regimeRiskObservations.map(String)
            : [],
          recommendedOperatorChecks: Array.isArray(parsed.recommendedOperatorChecks)
            ? parsed.recommendedOperatorChecks.map(String)
            : [],
        },
      };
    },
  };
}

/**
 * Layer 1 + Layer 2 Hybrid Intelligence entry point.
 * - Deterministic verdict is frozen FIRST and can NEVER be altered by AI output.
 * - When offline, disabled, or unkeyed, explicitly reports AI_ADVISORY_UNAVAILABLE /
 *   AI_ADVISORY_DISABLED_OFFLINE without fabricating synthetic LLM prose.
 */
export async function generateHybridIntelligenceReport(params: {
  securityPosture: SecurityPostureReport;
  costConfigSource: CostConfigSource;
  walkForward?: WalkForwardEvaluationResult | null;
  holdout?: HoldoutInspectionResult | null;
  testnetReport?: BinanceTestnetConnectivityReport | null;
  pineArtifact?: ReadOnlyPineValidationArtifact | null;
  enableRemoteAdvisory?: boolean;
  advisoryTransport?: HybridGeminiTransport;
}): Promise<HybridIntelligenceDiagnosticReport> {
  const deterministicVerdict = buildDeterministicQuantVerdict(params);
  const generatedAtUtc = new Date().toISOString();

  if (params.enableRemoteAdvisory === false) {
    return Object.freeze({
      deterministicVerdict,
      advisoryStatus: 'AI_ADVISORY_DISABLED_OFFLINE',
      advisoryUnavailableReason: 'Offline deterministic validation mode.',
      advisory: null,
      generatedAtUtc,
    });
  }

  try {
    const transport = params.advisoryTransport ?? createDefaultGeminiAdvisoryTransport();
    const promptPayload = JSON.stringify({
      deterministicVerdict,
      walkForwardSummary: params.walkForward
        ? {
            foldsCount: params.walkForward.foldsCount,
            candidatesEvaluatedCount: params.walkForward.candidatesEvaluatedCount,
            wilson95Ci: params.walkForward.wilson95Ci,
            byPair: params.walkForward.byPair,
            byRegime: params.walkForward.byRegime,
          }
        : null,
      testnetSummary: params.testnetReport
        ? {
            reachable: params.testnetReport.reachable,
            endpointHost: params.testnetReport.endpointHost,
            clockSkewMs: params.testnetReport.clockSkewMs,
            bookTickersCount: params.testnetReport.bookTickers.length,
          }
        : null,
    });

    const aiRes = await transport.generateStructuredAdvisory(promptPayload);
    return Object.freeze({
      deterministicVerdict,
      advisoryStatus: 'AI_ADVISORY_ATTACHED',
      advisoryUnavailableReason: null,
      advisory: Object.freeze({
        modelUsed: aiRes.modelUsed,
        executiveSummary: aiRes.parsed.executiveSummary,
        regimeRiskObservations: Object.freeze([...aiRes.parsed.regimeRiskObservations]),
        recommendedOperatorChecks: Object.freeze([...aiRes.parsed.recommendedOperatorChecks]),
        advisoryOnlyDisclaimer: 'ADVISORY_ONLY_CANNOT_OVERRIDE_DETERMINISTIC_GATES',
      }),
      generatedAtUtc,
    });
  } catch (err: any) {
    return Object.freeze({
      deterministicVerdict,
      advisoryStatus: 'AI_ADVISORY_UNAVAILABLE',
      advisoryUnavailableReason: err?.message || 'Remote AI advisory unavailable.',
      advisory: null,
      generatedAtUtc,
    });
  }
}
