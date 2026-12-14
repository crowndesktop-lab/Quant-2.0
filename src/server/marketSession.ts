import { MarketSessionInfo, MarketSessionType } from '../types.js';

export interface RegionalClockSnapshot {
  timezone: string;
  localDateIso: string; // YYYY-MM-DD
  weekday: number; // 0 = Sun ... 6 = Sat
  hour: number;
  minute: number;
  minutesSinceMidnight: number;
  isHoliday: boolean;
  isOpen: boolean;
  subSession: string;
}

export interface GlobalMarketClockReport {
  tokyoTse: RegionalClockSnapshot;
  londonLse: RegionalClockSnapshot;
  newYorkNyse: RegionalClockSnapshot;
}

/**
 * Fixed & observed major exchange holiday dates (YYYY-MM-DD) for 2025-2027.
 * Evaluates in each venue's local IANA timezone.
 */
const EXCHANGE_HOLIDAYS: Readonly<Record<'JP' | 'UK' | 'US', ReadonlySet<string>>> = Object.freeze({
  JP: new Set([
    // 2025
    '2025-01-01', '2025-01-02', '2025-01-03', '2025-01-13', '2025-02-11', '2025-02-24',
    '2025-03-20', '2025-04-29', '2025-05-05', '2025-05-06', '2025-07-21', '2025-08-11',
    '2025-09-15', '2025-09-23', '2025-10-13', '2025-11-03', '2025-11-24', '2025-12-31',
    // 2026
    '2026-01-01', '2026-01-02', '2026-01-03', '2026-01-12', '2026-02-11', '2026-02-23',
    '2026-03-20', '2026-04-29', '2026-05-04', '2026-05-05', '2026-05-06', '2026-07-20',
    '2026-08-11', '2026-09-21', '2026-09-22', '2026-09-23', '2026-10-12', '2026-11-03',
    '2026-11-23', '2026-12-31',
    // 2027
    '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-11', '2027-02-11', '2027-02-23',
    '2027-03-22', '2027-04-29', '2027-05-03', '2027-05-04', '2027-05-05', '2027-07-19',
    '2027-08-11', '2027-09-20', '2027-09-23', '2027-10-11', '2027-11-03', '2027-11-23',
    '2027-12-31',
  ]),
  UK: new Set([
    // 2025
    '2025-01-01', '2025-04-18', '2025-04-21', '2025-05-05', '2025-05-26', '2025-08-25',
    '2025-12-25', '2025-12-26',
    // 2026
    '2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25', '2026-08-31',
    '2026-12-25', '2026-12-28',
    // 2027
    '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30',
    '2027-12-27', '2027-12-28',
  ]),
  US: new Set([
    // 2025
    '2025-01-01', '2025-01-20', '2025-02-17', '2025-04-18', '2025-05-26', '2025-06-19',
    '2025-07-04', '2025-09-01', '2025-11-27', '2025-12-25',
    // 2026
    '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19',
    '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
    // 2027
    '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18',
    '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  ]),
});

const WEEKDAY_MAP: Readonly<Record<string, number>> = Object.freeze({
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
});

function getLocalClockParts(now: Date, timeZone: string): {
  localDateIso: string;
  weekday: number;
  hour: number;
  minute: number;
  minutesSinceMidnight: number;
} {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

  const parts = formatter.formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const weekdayStr = get('weekday');
  const rawHour = Number(get('hour'));
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(get('minute'));

  return {
    localDateIso: `${year}-${month}-${day}`,
    weekday: WEEKDAY_MAP[weekdayStr] ?? 0,
    hour,
    minute,
    minutesSinceMidnight: hour * 60 + minute,
  };
}

/**
 * Evaluates live regional exchange hours using dynamic IANA timezones (DST-aware)
 * and annual holiday calendars, including the post-Nov-5-2024 Tokyo Stock Exchange
 * 15:30 JST close (09:00-11:30 AM, 11:30-12:30 break, 12:30-15:25 PM, 15:25-15:30 closing auction).
 */
export function evaluateGlobalMarketClocks(now: Date = new Date()): GlobalMarketClockReport {
  // 1. Tokyo Stock Exchange (Asia/Tokyo, JST = UTC+9, no DST)
  const jp = getLocalClockParts(now, 'Asia/Tokyo');
  const jpHoliday = EXCHANGE_HOLIDAYS.JP.has(jp.localDateIso);
  const jpWeekday = jp.weekday >= 1 && jp.weekday <= 5 && !jpHoliday;
  let jpSubSession = 'CLOSED';
  let jpOpen = false;
  if (jpWeekday) {
    if (jp.minutesSinceMidnight >= 540 && jp.minutesSinceMidnight < 690) {
      jpOpen = true;
      jpSubSession = 'TSE_MORNING_SESSION (09:00-11:30 JST)';
    } else if (jp.minutesSinceMidnight >= 690 && jp.minutesSinceMidnight < 750) {
      jpOpen = false;
      jpSubSession = 'TSE_MIDDAY_BREAK (11:30-12:30 JST)';
    } else if (jp.minutesSinceMidnight >= 750 && jp.minutesSinceMidnight < 925) {
      jpOpen = true;
      jpSubSession = 'TSE_AFTERNOON_SESSION (12:30-15:25 JST)';
    } else if (jp.minutesSinceMidnight >= 925 && jp.minutesSinceMidnight < 930) {
      jpOpen = true;
      jpSubSession = 'TSE_CLOSING_AUCTION (15:25-15:30 JST)';
    }
  }

  // 2. London Stock Exchange (Europe/London, automatic GMT/BST DST)
  const uk = getLocalClockParts(now, 'Europe/London');
  const ukHoliday = EXCHANGE_HOLIDAYS.UK.has(uk.localDateIso);
  const ukWeekday = uk.weekday >= 1 && uk.weekday <= 5 && !ukHoliday;
  let ukSubSession = 'CLOSED';
  let ukOpen = false;
  if (ukWeekday && uk.minutesSinceMidnight >= 480 && uk.minutesSinceMidnight < 990) {
    ukOpen = true;
    ukSubSession =
      uk.minutesSinceMidnight < 600
        ? 'LONDON_OPEN (08:00-10:00 Local)'
        : 'LONDON_MAIN (10:00-16:30 Local)';
  }

  // 3. New York Stock Exchange (America/New_York, automatic EST/EDT DST)
  const us = getLocalClockParts(now, 'America/New_York');
  const usHoliday = EXCHANGE_HOLIDAYS.US.has(us.localDateIso);
  const usWeekday = us.weekday >= 1 && us.weekday <= 5 && !usHoliday;
  let usSubSession = 'CLOSED';
  let usOpen = false;
  if (usWeekday && us.minutesSinceMidnight >= 570 && us.minutesSinceMidnight < 960) {
    usOpen = true;
    if (us.minutesSinceMidnight < 630) {
      usSubSession = 'NY_OPEN (09:30-10:30 Local)';
    } else if (us.minutesSinceMidnight >= 900) {
      usSubSession = 'NY_CLOSE (15:00-16:00 Local)';
    } else {
      usSubSession = 'NY_MAIN (10:30-15:00 Local)';
    }
  }

  return {
    tokyoTse: {
      timezone: 'Asia/Tokyo',
      ...jp,
      isHoliday: jpHoliday,
      isOpen: jpOpen,
      subSession: jpHoliday ? 'HOLIDAY' : jpSubSession,
    },
    londonLse: {
      timezone: 'Europe/London',
      ...uk,
      isHoliday: ukHoliday,
      isOpen: ukOpen,
      subSession: ukHoliday ? 'HOLIDAY' : ukSubSession,
    },
    newYorkNyse: {
      timezone: 'America/New_York',
      ...us,
      isHoliday: usHoliday,
      isOpen: usOpen,
      subSession: usHoliday ? 'HOLIDAY' : usSubSession,
    },
  };
}

/**
 * DST-aware and holiday-aware global market session detector replacing hardcoded UTC offsets.
 */
export function detectMarketSessionDynamic(now: Date = new Date()): MarketSessionInfo & {
  regional_clocks: GlobalMarketClockReport;
} {
  const clocks = evaluateGlobalMarketClocks(now);
  const utcDay = now.getUTCDay();
  const utcHour = now.getUTCHours();

  const allThreeHoliday =
    clocks.tokyoTse.isHoliday && clocks.londonLse.isHoliday && clocks.newYorkNyse.isHoliday;
  const isWeekend =
    utcDay === 6 ||
    (utcDay === 0 && clocks.tokyoTse.weekday === 0 && clocks.tokyoTse.minutesSinceMidnight < 540);

  let sessionType: MarketSessionType;
  let engineName: string;
  let volatilityMode: string;
  let focus: string;
  let targetAssets: string[];
  let recommendedTf: string;
  let minWinProb: number;
  let positionScale: string;

  if (isWeekend || allThreeHoliday) {
    sessionType = 'Low Liquidity / Holiday Session';
    engineName = 'Hermes Off-Hours Preservation & Micro-Scalp Engine';
    volatilityMode = 'Low / Consolidated Volatility';
    focus = 'Capital Preservation, Off-Hours Spread Monitoring & Micro-Scalp Guardrails';
    targetAssets = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];
    recommendedTf = '15 min';
    minWinProb = 0.85;
    positionScale = '0.5x Scaled Down';
  } else if (clocks.londonLse.isOpen && clocks.newYorkNyse.isOpen) {
    sessionType = 'London–New York Overlap';
    engineName = 'Hermes High-Volume Overlap Confluence Engine';
    volatilityMode = 'Peak Global Liquidity & Institutional Volume';
    focus = 'Peak Global Volume Execution, High-Confluence Filter & Deep Wick Absorption';
    targetAssets = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];
    recommendedTf = '30 min';
    minWinProb = 0.9;
    positionScale = '1.25x Peak Liquidity';
  } else if (clocks.newYorkNyse.isOpen && clocks.newYorkNyse.subSession.startsWith('NY_OPEN')) {
    sessionType = 'New York Open';
    engineName = 'Hermes Wall Street Liquidity Injection Engine';
    volatilityMode = 'High Wall Street Opening Spikes';
    focus = 'Wall Street Opening Volatility, Macro Data Injections & Fast Multi-Asset Confluence';
    targetAssets = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];
    recommendedTf = '30 min';
    minWinProb = 0.88;
    positionScale = '1.0x Standard';
  } else if (clocks.newYorkNyse.isOpen) {
    sessionType = 'New York Close';
    engineName = 'Hermes Afternoon Settlement & Liquidity Sweep Engine';
    volatilityMode = 'Moderate-High Late-Day Positioning';
    focus = 'US Afternoon Settlement Flows, Institutional Rebalancing & Breakout Confirmation';
    targetAssets = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];
    recommendedTf = '30 min';
    minWinProb = 0.87;
    positionScale = '1.0x Standard';
  } else if (clocks.londonLse.isOpen && clocks.londonLse.subSession.startsWith('LONDON_OPEN')) {
    sessionType = 'London Open';
    engineName = 'Hermes London Opening Range Momentum Engine';
    volatilityMode = 'High Opening Volatility & European Liquidity Surge';
    focus = 'European Opening Range Breakouts (ORB), Fast EMA Alignment & Volume Surge Absorption';
    targetAssets = ['ETH/USDT', 'BTC/USDT', 'SOL/USDT'];
    recommendedTf = '15 min';
    minWinProb = 0.88;
    positionScale = '1.0x Standard';
  } else if (clocks.londonLse.isOpen) {
    sessionType = 'London Main Session';
    engineName = 'Hermes European Trend Continuation & Momentum Engine';
    volatilityMode = 'Sustained European Trend Volatility';
    focus = 'Institutional Trend Continuation, Momentum Pullback Re-entries & Volatility Expansion';
    targetAssets = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];
    recommendedTf = '30 min';
    minWinProb = 0.88;
    positionScale = '1.2x Enhanced';
  } else if (
    clocks.tokyoTse.isOpen ||
    clocks.tokyoTse.subSession.startsWith('TSE_MIDDAY_BREAK')
  ) {
    sessionType = 'Asian (Tokyo)';
    engineName = 'Hermes Tokyo Range Reversion & Mean Reversion Engine';
    volatilityMode =
      clocks.tokyoTse.subSession.startsWith('TSE_CLOSING_AUCTION')
        ? 'TSE 15:25-15:30 JST Closing Auction Burst'
        : clocks.tokyoTse.subSession.startsWith('TSE_MIDDAY_BREAK')
          ? 'TSE 11:30-12:30 JST Midday Break Lull'
          : 'Low-Medium Range-Bound Volatility';
    focus = 'Mean Reversion, Support/Resistance Boundary Absorption & Dynamic Bollinger Pinball';
    targetAssets = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];
    recommendedTf = '15 min';
    minWinProb = 0.86;
    positionScale = '1.0x Standard';
  } else {
    sessionType = 'Low Liquidity / Holiday Session';
    engineName = 'Hermes Off-Hours Preservation & Micro-Scalp Engine';
    volatilityMode = 'Inter-Session Transition Liquidity';
    focus = 'Spread Discipline, Low-Slippage Patience & Breakout Readiness';
    targetAssets = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];
    recommendedTf = '15 min';
    minWinProb = 0.86;
    positionScale = '0.75x Cautious';
  }

  return {
    session_type: sessionType,
    engine_name: engineName,
    status: 'ACTIVE',
    volatility_mode: volatilityMode,
    focus,
    target_assets: targetAssets,
    recommended_timeframe: recommendedTf,
    min_win_probability: minWinProb,
    position_scale: positionScale,
    utc_hour: utcHour,
    custom_override: false,
    last_updated: now.toISOString(),
    regional_clocks: clocks,
  };
}
