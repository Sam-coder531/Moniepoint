/**
 * Phase 5 — TIER 1/2 DEPOSIT CAP TRAPS (CBN cumulative balance caps).
 *
 * An inward transfer that would push a TIER_1 (₦300,000) or TIER_2 (₦500,000)
 * wallet above its cap must be HELD/RETURNED with a tier-upgrade prompt —
 * never silently credited. TIER_3 has no balance cap; TIER_0 holds nothing.
 */

import {
  evaluateInboundDeposit,
  evaluateOutboundTransfer,
  CBN_DEFAULT_LIMITS,
} from '../src/compliance/limits.policy';
import { kobo } from '../src/common/money';

const naira = (n: number) => kobo(BigInt(n) * 100n);

describe('TIER_1 deposit trap protection (₦300,000 cap)', () => {
  it('allows an inbound credit that stays within the cap', () => {
    const d = evaluateInboundDeposit({
      tier: 'TIER_1',
      currentBalanceKobo: naira(250_000),
      inboundKobo: naira(50_000),
    });
    expect(d.allowed).toBe(true);
  });

  it('TRAP: holds an inbound credit that would breach the ₦300,000 cap', () => {
    const d = evaluateInboundDeposit({
      tier: 'TIER_1',
      currentBalanceKobo: naira(280_000),
      inboundKobo: naira(50_000),
    });
    expect(d.allowed).toBe(false);
    if (!d.allowed) {
      expect(d.code).toBe('BALANCE_CAP_TRAP');
      expect(d.details?.maxBalanceKobo).toBe(naira(300_000).toString());
    }
  });

  it('TRAP: a credit landing exactly ON the cap is allowed; one kobo more is held', () => {
    expect(
      evaluateInboundDeposit({ tier: 'TIER_1', currentBalanceKobo: naira(299_999), inboundKobo: naira(1) }).allowed,
    ).toBe(true);
    expect(
      evaluateInboundDeposit({ tier: 'TIER_1', currentBalanceKobo: naira(299_999), inboundKobo: naira(2) }).allowed,
    ).toBe(false);
  });

  it('rejects ALL inbound credits to a TIER_0 wallet (cannot hold balances)', () => {
    const d = evaluateInboundDeposit({ tier: 'TIER_0', currentBalanceKobo: naira(0), inboundKobo: naira(1) });
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.code).toBe('KYC_TIER_INSUFFICIENT');
  });
});

describe('TIER_2 deposit trap protection (₦500,000 cap)', () => {
  it('allows up to the ₦500,000 cap', () => {
    const d = evaluateInboundDeposit({
      tier: 'TIER_2',
      currentBalanceKobo: naira(400_000),
      inboundKobo: naira(100_000),
    });
    expect(d.allowed).toBe(true);
  });

  it('TRAP: holds anything that would exceed ₦500,000', () => {
    const d = evaluateInboundDeposit({
      tier: 'TIER_2',
      currentBalanceKobo: naira(400_000),
      inboundKobo: naira(100_001),
    });
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.code).toBe('BALANCE_CAP_TRAP');
  });

  it('TIER_2 cap is higher than TIER_1 but still finite', () => {
    expect(
      evaluateInboundDeposit({ tier: 'TIER_2', currentBalanceKobo: naira(300_000), inboundKobo: naira(1) }).allowed,
    ).toBe(true); // TIER_1 would trap here, TIER_2 does not
  });
});

describe('TIER_3 unlimited balance', () => {
  it('never traps inbound credits', () => {
    const d = evaluateInboundDeposit({
      tier: 'TIER_3',
      currentBalanceKobo: naira(900_000_000),
      inboundKobo: naira(50_000_000),
    });
    expect(d.allowed).toBe(true);
    expect(CBN_DEFAULT_LIMITS.TIER_3.maxBalanceKobo).toBe(0n); // 0 = unlimited
  });
});

describe('outbound tier limits (CBN daily ceilings)', () => {
  it('TIER_0 cannot transact at all', () => {
    const d = evaluateOutboundTransfer({ tier: 'TIER_0', amountKobo: naira(1), dailyOutflowUsedKobo: naira(0) });
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.code).toBe('KYC_TIER_INSUFFICIENT');
  });

  it('TIER_1 enforces ₦50,000 daily outflow', () => {
    expect(
      evaluateOutboundTransfer({ tier: 'TIER_1', amountKobo: naira(20_000), dailyOutflowUsedKobo: naira(30_000) }).allowed,
    ).toBe(true);
    const over = evaluateOutboundTransfer({
      tier: 'TIER_1',
      amountKobo: naira(20_001),
      dailyOutflowUsedKobo: naira(30_000),
    });
    expect(over.allowed).toBe(false);
    if (!over.allowed) expect(over.code).toBe('DAILY_OUTFLOW_LIMIT');
  });

  it('TIER_2 enforces ₦200,000 daily outflow', () => {
    const d = evaluateOutboundTransfer({
      tier: 'TIER_2',
      amountKobo: naira(200_001),
      dailyOutflowUsedKobo: naira(0),
    });
    expect(d.allowed).toBe(false);
  });

  it('TIER_3 allows ₦5,000,000/day by default (token-upgradable)', () => {
    expect(
      evaluateOutboundTransfer({ tier: 'TIER_3', amountKobo: naira(5_000_000), dailyOutflowUsedKobo: naira(0) }).allowed,
    ).toBe(true);
    expect(
      evaluateOutboundTransfer({ tier: 'TIER_3', amountKobo: naira(5_000_001), dailyOutflowUsedKobo: naira(0) }).allowed,
    ).toBe(false);
  });

  it('institutions may configure LOWER caps via tier_limit_configs (limits param)', () => {
    const stricter = { ...CBN_DEFAULT_LIMITS.TIER_1, dailyOutflowLimitKobo: naira(20_000) };
    const d = evaluateOutboundTransfer({
      tier: 'TIER_1',
      limits: stricter,
      amountKobo: naira(20_001),
      dailyOutflowUsedKobo: naira(0),
    });
    expect(d.allowed).toBe(false);
  });
});
