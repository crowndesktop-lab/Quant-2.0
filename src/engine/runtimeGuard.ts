export type Stage4AValidationMode = 'OFFLINE_LIBRARY_AND_TEST_ONLY';

export interface Stage3SecurityControls {
  apiAuthentication: boolean;
  secretRedaction: boolean;
  ssrfAndSocks5Removal: boolean;
  zodBodyValidation: boolean;
  rateLimiting: boolean;
  corsAllowlist: boolean;
  voiceIdValidation: boolean;
  concurrencyLocks: boolean;
}

export interface SecurityPostureReport {
  stage: 'STAGE_4A_OFFLINE_INTEGRITY_VALIDATION';
  validationMode: Stage4AValidationMode;
  securityControls: Stage3SecurityControls;
  allSecurityPrerequisitesMet: boolean;
  httpListenerStarted: boolean;
  hostedPreviewAuthorized: boolean;
  mutationSuspensionActive: boolean;
  suspendedMutationPathCount: number;
  suspendedMutationPaths: readonly SuspendedMutationPathDescriptor[];
  binanceLiveMode: 'READ_ONLY_PUBLIC_MARKET_DATA_ONLY';
  binanceTestnetMode: 'READ_ONLY_PUBLIC_MARKET_DATA_ONLY';
  executionCostDefaultMode: 'UNCONFIGURED_BLOCKED';
  generatedAtUtc: string;
}

export type MutationPathId =
  | 'MP1_LOAD_STATE_FORCE_AUTO_EVOLVE'
  | 'MP2_LOAD_STATE_LOSS_TO_WIN_MUTATION'
  | 'MP3_LOAD_STATE_STRATEGY_AUTOPRUNE'
  | 'MP4_INTERVAL_45S_AUTO_EVOLVE'
  | 'MP5_RESOLVE_SIGNAL_POST_EVOLVE_AND_COINFLIP'
  | 'MP6_ROUTE_AUTO_EVOLVE'
  | 'MP7_ROUTE_STRATEGIES_EVOLVE'
  | 'MP8_ROUTE_EVOLVE_SOLO_AND_PINE_OVERWRITE'
  | 'MP9_ROUTE_STRATEGY_POOL_MUTATIONS'
  | 'MP10_BOOT_CLEANUP_AND_REBENCHMARK';

export interface SuspendedMutationPathDescriptor {
  id: MutationPathId;
  location: string;
  description: string;
}

export const STAGE4A_SUSPENDED_MUTATION_PATHS: readonly SuspendedMutationPathDescriptor[] = Object.freeze([
  {
    id: 'MP1_LOAD_STATE_FORCE_AUTO_EVOLVE',
    location: 'server.ts:loadStateFromDisk',
    description: 'Forcing auto_evolve_active = true on disk load',
  },
  {
    id: 'MP2_LOAD_STATE_LOSS_TO_WIN_MUTATION',
    location: 'server.ts:loadStateFromDisk',
    description: 'Mutating historical signal outcomes or win_probability on restart',
  },
  {
    id: 'MP3_LOAD_STATE_STRATEGY_AUTOPRUNE',
    location: 'server.ts:loadStateFromDisk',
    description: 'Auto-pruning or re-indexing strategy pool when strategies > 16',
  },
  {
    id: 'MP4_INTERVAL_45S_AUTO_EVOLVE',
    location: 'server.ts:setInterval(45000)',
    description: 'Background 45-second autonomous solo-pine and pool evolution loop',
  },
  {
    id: 'MP5_RESOLVE_SIGNAL_POST_EVOLVE_AND_COINFLIP',
    location: 'server.ts:resolveSignal',
    description: 'Post-settlement auto-evolution hook and 50/50 coin-flip settlement fallback',
  },
  {
    id: 'MP6_ROUTE_AUTO_EVOLVE',
    location: 'POST /api/strategies/auto-evolve',
    description: 'Toggling and invoking autonomous genetic evolution over HTTP',
  },
  {
    id: 'MP7_ROUTE_STRATEGIES_EVOLVE',
    location: 'POST /api/strategies/evolve',
    description: 'Manual pool genetic crossover evolution over HTTP',
  },
  {
    id: 'MP8_ROUTE_EVOLVE_SOLO_AND_PINE_OVERWRITE',
    location: 'POST /api/strategies/evolve-solo',
    description: 'Solo Pine genome mutation and pine_source overwrite',
  },
  {
    id: 'MP9_ROUTE_STRATEGY_POOL_MUTATIONS',
    location: 'POST /api/strategies/create-smart|/test|/prune|/api/brain/import',
    description: 'Strategy creation, mutating test persistence, pool pruning, and state import overwrites',
  },
  {
    id: 'MP10_BOOT_CLEANUP_AND_REBENCHMARK',
    location: 'server.ts:cleanupAndRebenchmarkLegacyPool',
    description: 'Boot-time pool deduplication and legacy Sharpe re-benchmarking overwrite',
  },
]);

export class Stage4AGuardError extends Error {
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'Stage4AGuardError';
    this.code = code;
    this.details = details;
  }
}

export function getDefaultStage4ASecurityControls(): Stage3SecurityControls {
  return {
    apiAuthentication: false,
    secretRedaction: false,
    ssrfAndSocks5Removal: false,
    zodBodyValidation: false,
    rateLimiting: false,
    corsAllowlist: false,
    voiceIdValidation: false,
    concurrencyLocks: false,
  };
}

export function getActiveStage3SecurityControls(): Stage3SecurityControls {
  return {
    apiAuthentication: true,
    secretRedaction: true,
    ssrfAndSocks5Removal: true,
    zodBodyValidation: true,
    rateLimiting: true,
    corsAllowlist: true,
    voiceIdValidation: true,
    concurrencyLocks: true,
  };
}

export function isStage4AMutationSuspensionActive(): boolean {
  // Stage 4A keeps all 10 production mutation paths suspended by default.
  return process.env.HERMES_STAGE4A_SUSPEND_MUTATIONS !== 'false';
}

export function buildSecurityPostureReport(
  overrides?: Partial<Stage3SecurityControls>
): SecurityPostureReport {
  const securityControls: Stage3SecurityControls = {
    ...getDefaultStage4ASecurityControls(),
    ...(overrides ?? {}),
  };
  const allSecurityPrerequisitesMet = Object.values(securityControls).every(Boolean);

  return {
    stage: 'STAGE_4A_OFFLINE_INTEGRITY_VALIDATION',
    validationMode: 'OFFLINE_LIBRARY_AND_TEST_ONLY',
    securityControls,
    allSecurityPrerequisitesMet,
    httpListenerStarted: false,
    hostedPreviewAuthorized: false,
    mutationSuspensionActive: isStage4AMutationSuspensionActive(),
    suspendedMutationPathCount: STAGE4A_SUSPENDED_MUTATION_PATHS.length,
    suspendedMutationPaths: STAGE4A_SUSPENDED_MUTATION_PATHS,
    binanceLiveMode: 'READ_ONLY_PUBLIC_MARKET_DATA_ONLY',
    binanceTestnetMode: 'READ_ONLY_PUBLIC_MARKET_DATA_ONLY',
    executionCostDefaultMode: 'UNCONFIGURED_BLOCKED',
    generatedAtUtc: new Date().toISOString(),
  };
}

/**
 * Throws SECURITY_PREREQUISITE_UNMET prior to server.listen(...) whenever any
 * Stage 3 security control is absent. Never treats 127.0.0.1 binding or proxy
 * headers (X-Forwarded-For / Forwarded) as authentication.
 */
export function assertHttpServerStartupAllowed(
  posture: SecurityPostureReport = buildSecurityPostureReport(),
  _ignoredNetworkHints?: { bindHost?: string; headers?: Record<string, string | undefined> }
): void {
  const missingControls = Object.entries(posture.securityControls)
    .filter(([, enabled]) => !enabled)
    .map(([name]) => name);

  if (missingControls.length > 0 || !posture.allSecurityPrerequisitesMet) {
    throw new Stage4AGuardError(
      'SECURITY_PREREQUISITE_UNMET',
      `HTTP server startup is blocked in Stage 4A until all Stage 3 security controls are implemented: missing [${missingControls.join(', ')}].`,
      {
        missingControls,
        validationMode: posture.validationMode,
        hostedPreviewAuthorized: false,
      }
    );
  }
}

export function assertMutationAllowed(
  pathId: MutationPathId,
  options?: { mutationSuspensionActive?: boolean }
): void {
  const suspended = options?.mutationSuspensionActive ?? isStage4AMutationSuspensionActive();
  if (suspended) {
    throw new Stage4AGuardError(
      'STAGE4A_VALIDATION_ONLY',
      `Mutation path ${pathId} is suspended during Stage 4A validation mode.`,
      { pathId }
    );
  }
}
