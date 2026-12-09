/**
 * limits.policy.ts — PURE policy functions for every CBN 2026 limit.
 *
 * Kept side-effect-free so the security/compliance suite exercises the exact
 * production logic. The orchestrator and guards call these; the DB holds only
 * the configuration and usage counters.
 */

import { Kobo, kobo } from '../common/money';

export type KycTier = 'TIER_0' | 'TIER_1' | 'TIER_2' | 'TIER_3';

export interface TierLimits {
  tier: KycTier;
  dailyOutflowLimitKobo: Kobo;
  maxBalanceKobo: Kobo; // 0n = unlimited (TIER_3)
  singleTxLimitKobo: Kobo;
}

export const CBN_DEFAULT_LIMITS: Record<KycTier, TierLimits> = {
  TIER_0: { tier: 'TIER_0', dailyOutflowLimitKobo: kobo(0n), maxBalanceKobo: kobo(0n), singleTxLimitKobo: kobo(0n) },
  TIER_1: { tier: 'TIER_1', dailyOutflowLimitKobo: kobo(5_000_000n), maxBalanceKobo: kobo(30_000_000n), singleTxLimitKobo: kobo(5_000_000n) },
  TIER_2: { tier: 'TIER_2', dailyOutflowLimitKobo: kobo(20_000_000n), maxBalanceKobo: kobo(50_000_000n), singleTxLimitKobo: kobo(20_000_000n) },
  TIER_3: { tier: 'TIER_3', dailyOutflowLimitKobo: kobo(500_000_000n), maxBalanceKobo: kobo(0n), singleTxLimitKobo: kobo(500_000_000n) },
};

export type LimitDecision =
  | { allowed: true }
  | { allowed: false; code: string; message: string; details?: Record<string, string> };

const deny = (code: string, message: string, details?: Record<string, string>): LimitDecision =>
  ({ allowed: false, code, message, details });

// ─────────────────────────────────────────────────────────────────────────────
// Outbound: tier daily outflow + single-tx + TIER_0 block
// ─────────────────────────────────────────────────────────────────────────────
export function evaluateOutboundTransfer(args: {
  tier: KycTier;
  limits?: TierLimits;
  amountKobo: Kobo;
  dailyOutflowUsedKobo: Kobo;
}): LimitDecision {
  const limits = args.limits ?? CBN_DEFAULT_LIMITS[args.tier];

  if (args.tier === 'TIER_0') {
    return deny('KYC_TIER_INSUFFICIENT', 'TIER_0 accounts cannot transact — verify BVN or NIN first', {
      requiredTier: 'TIER_1',
    });
  }
  if (limits.singleTxLimitKobo > 0n && args.amountKobo > limits.singleTxLimitKobo) {
    return deny('SINGLE_TX_LIMIT', `Amount exceeds single-transaction limit for ${args.tier}`, {
      limitKobo: limits.singleTxLimitKobo.toString(),
    });
  }
  if (args.dailyOutflowUsedKobo + args.amountKobo > limits.dailyOutflowLimitKobo) {
    return deny('DAILY_OUTFLOW_LIMIT', `Daily outflow limit for ${args.tier} would be exceeded`, {
      limitKobo: limits.dailyOutflowLimitKobo.toString(),
      usedKobo: args.dailyOutflowUsedKobo.toString(),
      requestedKobo: args.amountKobo.toString(),
    });
  }
  return { allowed: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// Inbound: DEPOSIT TRAP PROTECTION (TIER_1/2 cumulative balance caps)
// An inward transfer that would breach the cap must be HELD/RETURNED with a
// tier-upgrade prompt — never silently accepted.
// ─────────────────────────────────────────────────────────────────────────────
export function evaluateInboundDeposit(args: {
  tier: KycTier;
  limits?: TierLimits;
  currentBalanceKobo: Kobo;
  inboundKobo: Kobo;
}): LimitDecision {
  const limits = args.limits ?? CBN_DEFAULT_LIMITS[args.tier];

  if (args.tier === 'TIER_0') {
    return deny('KYC_TIER_INSUFFICIENT', 'TIER_0 wallets cannot hold balances', { requiredTier: 'TIER_1' });
  }
  // maxBalanceKobo === 0n means unlimited (TIER_3).
  if (limits.maxBalanceKobo === 0n) return { allowed: true };

  const resulting = args.currentBalanceKobo + args.inboundKobo;
  if (resulting > limits.maxBalanceKobo) {
    return deny(
      'BALANCE_CAP_TRAP',
      `This credit would exceed the ${args.tier} maximum balance — upgrade your tier to receive it`,
      {
        maxBalanceKobo: limits.maxBalanceKobo.toString(),
        currentBalanceKobo: args.currentBalanceKobo.toString(),
        inboundKobo: args.inboundKobo.toString(),
      },
    );
  }
  return { allowed: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// CBN May-2026 device rules: 24-hour ₦20,000 cap on a newly activated device
// ─────────────────────────────────────────────────────────────────────────────
export const NEW_DEVICE_CAP_KOBO: Kobo = kobo(2_000_000n); // ₦20,000
export const NEW_DEVICE_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;

export function evaluateNewDeviceCap(args: {
  deviceActivatedAtMs: number;
  nowMs: number;
  amountKobo: Kobo;
  usedDuringWindowKobo: Kobo;
}): LimitDecision {
  const elapsed = args.nowMs - args.deviceActivatedAtMs;
  if (elapsed < 0) return deny('CLOCK_SKEW', 'Device activation timestamp is in the future');
  if (elapsed >= NEW_DEVICE_CAP_WINDOW_MS) return { allowed: true };

  const remaining = NEW_DEVICE_CAP_KOBO - args.usedDuringWindowKobo;
  if (args.amountKobo > remaining) {
    return deny(
      'NEW_DEVICE_24H_CAP',
      'Transactions on a new device are capped at ₦20,000 for the first 24 hours',
      {
        capKobo: NEW_DEVICE_CAP_KOBO.toString(),
        usedKobo: args.usedDuringWindowKobo.toString(),
        remainingKobo: (remaining > 0n ? remaining : 0n).toString(),
      },
    );
  }
  return { allowed: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// CBN 2026 cash withdrawal caps (rolling week):
//   individual ₦500,000/week · ATM ₦100,000/day · corporate ₦5,000,000/week
// No cumulative deposit caps or excess-deposit fees — deposits are uncapped.
// ─────────────────────────────────────────────────────────────────────────────
export const CASH_CAPS = {
  individualWeeklyKobo: 50_000_000n,
  corporateWeeklyKobo: 500_000_000n,
  atmDailyKobo: 10_000_000n,
} as const;

export function evaluateCashWithdrawal(args: {
  isCorporate: boolean;
  channel: 'ATM' | 'POS_CASHOUT' | 'OTC_CHEQUE';
  amountKobo: Kobo;
  weekToDateKobo: Kobo;
  dayToDateKobo: Kobo;
}): LimitDecision {
  const weeklyCap = args.isCorporate ? CASH_CAPS.corporateWeeklyKobo : CASH_CAPS.individualWeeklyKobo;

  if (args.weekToDateKobo + args.amountKobo > weeklyCap) {
    return deny('CASH_WEEKLY_CAP', 'Rolling-week cash withdrawal cap would be exceeded', {
      weeklyCapKobo: weeklyCap.toString(),
      usedKobo: args.weekToDateKobo.toString(),
    });
  }
  if (args.channel === 'ATM' && args.dayToDateKobo + args.amountKobo > CASH_CAPS.atmDailyKobo) {
    return deny('ATM_DAILY_CAP', 'ATM withdrawals are capped at ₦100,000 per day', {
      dailyCapKobo: CASH_CAPS.atmDailyKobo.toString(),
      usedKobo: args.dayToDateKobo.toString(),
    });
  }
  return { allowed: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// Mandatory name-enquiry match: destinationAccountName must match bank records
// ─────────────────────────────────────────────────────────────────────────────
export function verifyNameEnquiryMatch(
  returnedAccountName: string,
  expectedAccountName: string,
): LimitDecision {
  const norm = (s: string) => s.toUpperCase().replace(/[^A-Z]/g, '');
  if (norm(returnedAccountName) !== norm(expectedAccountName)) {
    return deny(
      'NAME_ENQUIRY_MISMATCH',
      'Destination account name does not match bank records — transfer blocked',
      { returned: returnedAccountName, expected: expectedAccountName },
    );
  }
  return { allowed: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// 24-hour suspicious-BVN watchlist hold
// ─────────────────────────────────────────────────────────────────────────────
export function evaluateWatchlistHold(args: {
  holdUntilMs: number | null;
  nowMs: number;
}): LimitDecision {
  if (args.holdUntilMs !== null && args.nowMs < args.holdUntilMs) {
    return deny('WATCHLIST_HOLD', 'Outbound transactions are paused pending identity verification', {
      holdUntil: new Date(args.holdUntilMs).toISOString(),
    });
  }
  return { allowed: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// AML auto-flag thresholds (NFIU 24-hour reporting hooks)
// ─────────────────────────────────────────────────────────────────────────────
export function amlReportTypeFor(args: {
  isCashTransaction: boolean;
  isInternational: boolean;
  isCorporate: boolean;
  amountKobo: Kobo;
  usdEquivalentKobo?: Kobo;
}): 'STR' | 'CTR' | 'ITR' | null {
  if (args.isInternational && args.usdEquivalentKobo !== undefined && args.usdEquivalentKobo >= 1_000_000n) {
    return 'ITR'; // $10,000+ international transfers (USD minor units: $10,000 = 1,000,000)
  }
  if (args.isCashTransaction) {
    const threshold = args.isCorporate ? 1_000_000_000n : 500_000_000n; // ₦10m corporate / ₦5m individual
    if (args.amountKobo >= threshold) return 'CTR';
  }
  return null; // STR is risk-engine driven, not threshold driven
}
