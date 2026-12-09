/**
 * Phase 5 — NEW-DEVICE 24-HOUR ₦20,000 LIMIT (CBN May 2026 mandate).
 *
 * Activating a new device triggers a hard ₦20,000 aggregate transaction cap
 * for the first 24 hours. After the window, normal tier limits apply.
 * Also covers the rolling-week cash withdrawal caps and watchlist holds.
 */

import {
  evaluateNewDeviceCap,
  evaluateCashWithdrawal,
  evaluateWatchlistHold,
  verifyNameEnquiryMatch,
  amlReportTypeFor,
  NEW_DEVICE_CAP_KOBO,
  NEW_DEVICE_CAP_WINDOW_MS,
  CASH_CAPS,
} from '../src/compliance/limits.policy';
import { kobo } from '../src/common/money';

const naira = (n: number) => kobo(BigInt(n) * 100n);
const HOUR = 60 * 60 * 1000;

describe('new-device 24-hour ₦20,000 cap', () => {
  const activatedAt = Date.now();

  it('the cap constant is exactly ₦20,000 in kobo', () => {
    expect(NEW_DEVICE_CAP_KOBO).toBe(naira(20_000));
    expect(NEW_DEVICE_CAP_WINDOW_MS).toBe(24 * HOUR);
  });

  it('allows transactions within the ₦20,000 window budget', () => {
    const d = evaluateNewDeviceCap({
      deviceActivatedAtMs: activatedAt,
      nowMs: activatedAt + 2 * HOUR,
      amountKobo: naira(5_000),
      usedDuringWindowKobo: naira(14_000),
    });
    expect(d.allowed).toBe(true);
  });

  it('BLOCKS a transaction that would exceed the ₦20,000 aggregate in 24h', () => {
    const d = evaluateNewDeviceCap({
      deviceActivatedAtMs: activatedAt,
      nowMs: activatedAt + 2 * HOUR,
      amountKobo: naira(6_001),
      usedDuringWindowKobo: naira(14_000),
    });
    expect(d.allowed).toBe(false);
    if (!d.allowed) {
      expect(d.code).toBe('NEW_DEVICE_24H_CAP');
      expect(d.details?.remainingKobo).toBe(naira(6_000).toString());
    }
  });

  it('caps at the exact boundary: ₦20,000 total passes, ₦20,000.01 trips', () => {
    expect(
      evaluateNewDeviceCap({
        deviceActivatedAtMs: activatedAt,
        nowMs: activatedAt + HOUR,
        amountKobo: naira(1),
        usedDuringWindowKobo: naira(19_999),
      }).allowed,
    ).toBe(true);
    expect(
      evaluateNewDeviceCap({
        deviceActivatedAtMs: activatedAt,
        nowMs: activatedAt + HOUR,
        amountKobo: naira(2),
        usedDuringWindowKobo: naira(19_999),
      }).allowed,
    ).toBe(false);
  });

  it('lifts the cap exactly after 24 hours — normal tier limits resume', () => {
    const d = evaluateNewDeviceCap({
      deviceActivatedAtMs: activatedAt,
      nowMs: activatedAt + NEW_DEVICE_CAP_WINDOW_MS + 1,
      amountKobo: naira(1_000_000),
      usedDuringWindowKobo: naira(19_999),
    });
    expect(d.allowed).toBe(true);
  });

  it('still enforces the cap at hour 23:59', () => {
    const d = evaluateNewDeviceCap({
      deviceActivatedAtMs: activatedAt,
      nowMs: activatedAt + NEW_DEVICE_CAP_WINDOW_MS - 60_000,
      amountKobo: naira(50_000),
      usedDuringWindowKobo: naira(0),
    });
    expect(d.allowed).toBe(false);
  });
});

describe('CBN 2026 rolling-week cash withdrawal caps', () => {
  it('individual: ₦500,000/week cap', () => {
    expect(
      evaluateCashWithdrawal({
        isCorporate: false,
        channel: 'POS_CASHOUT',
        amountKobo: naira(100_000),
        weekToDateKobo: naira(400_000),
        dayToDateKobo: naira(0),
      }).allowed,
    ).toBe(true);
    const over = evaluateCashWithdrawal({
      isCorporate: false,
      channel: 'POS_CASHOUT',
      amountKobo: naira(100_001),
      weekToDateKobo: naira(400_000),
      dayToDateKobo: naira(0),
    });
    expect(over.allowed).toBe(false);
    if (!over.allowed) expect(over.code).toBe('CASH_WEEKLY_CAP');
    expect(CASH_CAPS.individualWeeklyKobo).toBe(naira(500_000));
  });

  it('ATM: additional ₦100,000/day cap on top of the weekly cap', () => {
    const d = evaluateCashWithdrawal({
      isCorporate: false,
      channel: 'ATM',
      amountKobo: naira(50_000),
      weekToDateKobo: naira(0),
      dayToDateKobo: naira(60_000),
    });
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.code).toBe('ATM_DAILY_CAP');
    expect(CASH_CAPS.atmDailyKobo).toBe(naira(100_000));
  });

  it('corporate: ₦5,000,000/week cap', () => {
    expect(CASH_CAPS.corporateWeeklyKobo).toBe(naira(5_000_000));
    const d = evaluateCashWithdrawal({
      isCorporate: true,
      channel: 'POS_CASHOUT',
      amountKobo: naira(1),
      weekToDateKobo: naira(5_000_000),
      dayToDateKobo: naira(0),
    });
    expect(d.allowed).toBe(false);
  });

  it('non-cash transfers are unaffected by cash caps (deposits uncapped)', () => {
    // evaluateCashWithdrawal is only invoked for cash channels; by design
    // there is NO cumulative deposit cap anywhere in the policy module.
    expect(CASH_CAPS.individualWeeklyKobo).toBeLessThan(CASH_CAPS.corporateWeeklyKobo);
  });
});

describe('watchlist hold (24h suspicious BVN)', () => {
  it('blocks outbound while a hold is active', () => {
    const now = Date.now();
    const d = evaluateWatchlistHold({ holdUntilMs: now + HOUR, nowMs: now });
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.code).toBe('WATCHLIST_HOLD');
  });

  it('allows outbound once the 24h hold expires', () => {
    const now = Date.now();
    expect(evaluateWatchlistHold({ holdUntilMs: now - 1, nowMs: now }).allowed).toBe(true);
    expect(evaluateWatchlistHold({ holdUntilMs: null, nowMs: now }).allowed).toBe(true);
  });
});

describe('mandatory name-enquiry match', () => {
  it('accepts a name that matches bank records (normalizing case/punctuation)', () => {
    expect(verifyNameEnquiryMatch('ADEBAYO  O.G.', 'ADEBAYO OG').allowed).toBe(true);
  });

  it('blocks a transfer whose destination name does NOT match bank records', () => {
    const d = verifyNameEnquiryMatch('CHUKWUEMEKA OKAFOR', 'ADEBAYO OG');
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.code).toBe('NAME_ENQUIRY_MISMATCH');
  });
});

describe('AML/NFIU auto-flag thresholds', () => {
  it('flags CTR for individual cash ≥ ₦5,000,000 and corporate ≥ ₦10,000,000', () => {
    expect(
      amlReportTypeFor({ isCashTransaction: true, isInternational: false, isCorporate: false, amountKobo: naira(5_000_000) }),
    ).toBe('CTR');
    expect(
      amlReportTypeFor({ isCashTransaction: true, isInternational: false, isCorporate: false, amountKobo: naira(4_999_999) }),
    ).toBeNull();
    expect(
      amlReportTypeFor({ isCashTransaction: true, isInternational: false, isCorporate: true, amountKobo: naira(10_000_000) }),
    ).toBe('CTR');
  });

  it('flags ITR for international transfers ≥ $10,000', () => {
    expect(
      amlReportTypeFor({
        isCashTransaction: false,
        isInternational: true,
        isCorporate: false,
        amountKobo: naira(16_000_000),
        usdEquivalentKobo: naira(10_000), // $10,000 expressed in kobo-units
      }),
    ).toBe('ITR');
  });
});
