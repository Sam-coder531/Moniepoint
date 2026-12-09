/**
 * Phase 5 — CONCURRENT WITHDRAWAL RACE CONDITIONS.
 *
 * Drives the real LedgerService against a lock-faithful fake DB.
 *
 * Scenario: wallet holds ₦10,000; two ₦7,000 withdrawals fire concurrently.
 * With SELECT ... FOR UPDATE serialization exactly ONE succeeds and the wallet
 * ends at ₦3,000. If locking were removed from LedgerService, both would pass
 * the balance check and the wallet would go negative — this test fails then.
 *
 * Also verifies: idempotent retries never double-debit, and compensating
 * reversals restore the wallet after definitive failures.
 */

import { LedgerService } from '../src/ledger/ledger.service';
import { FakeDb } from './support/fake-db';
import { kobo, Kobo } from '../src/common/money';
import { InsufficientFundsError, ValidationError } from '../src/common/errors';
import type { LedgerEntryInput } from '../src/ledger/ledger.types';

const naira = (n: number): Kobo => kobo(BigInt(n) * 100n);

describe('Ledger concurrency — pessimistic row locking', () => {
  let db: FakeDb;
  let ledger: LedgerService;

  beforeEach(() => {
    db = new FakeDb();
    ledger = new LedgerService(db);
    db.seedAccount('SYS_SUSPENSE');
    db.seedAccount('SYS_FEE_INCOME');
    db.seedAccount('WALLET_MAIN');
    db.seedWallet({
      walletId: 'wallet-1',
      accountId: 'WALLET_MAIN',
      availableKobo: naira(10_000),
    });
  });

  const debitWallet = (amount: Kobo, idem: string, ref: string) =>
    ledger.postJournal({
      idempotencyKey: idem,
      reference: ref,
      kind: 'TRANSFER_OUT',
      narration: 'withdrawal',
      entries: [
        { accountId: 'WALLET_MAIN', direction: 'DEBIT', amountKobo: amount },
        { accountId: db.accounts.get('SYS_SUSPENSE')!, direction: 'CREDIT', amountKobo: amount },
      ],
    });

  it('serializes concurrent debits: exactly one of two racy ₦7,000 withdrawals wins', async () => {
    const results = await Promise.allSettled([
      debitWallet(naira(7_000), 'a1111111-0000-4000-8000-000000000001', 'PAY-RACE-1'),
      debitWallet(naira(7_000), 'a1111111-0000-4000-8000-000000000002', 'PAY-RACE-2'),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(InsufficientFundsError);

    const state = db.walletState('wallet-1');
    expect(state.available).toBe(naira(3_000)); // 10,000 − 7,000 — NEVER -4,000
    expect(state.ledger).toBe(naira(3_000));
  });

  it('keeps the journal balanced under a 20-way concurrent debit storm', async () => {
    // ₦10,000 balance, 20 × ₦1,000 withdrawals — only 10 may succeed.
    const attempts = Array.from({ length: 20 }, (_, i) =>
      debitWallet(naira(1_000), `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`, `PAY-STORM-${i}`),
    );
    const results = await Promise.allSettled(attempts);

    const winners = results.filter((r) => r.status === 'fulfilled');
    expect(winners).toHaveLength(10);
    expect(db.walletState('wallet-1').available).toBe(naira(0));

    // Σ debits == Σ credits across every posted journal
    for (const tx of db.baseTxs.values()) {
      const entries = db.baseEntries.filter((e) => e.transaction_id === tx.id);
      const debits = entries.filter((e) => e.direction === 'DEBIT').reduce((a, e) => a + BigInt(e.amount_kobo), 0n);
      const credits = entries.filter((e) => e.direction === 'CREDIT').reduce((a, e) => a + BigInt(e.amount_kobo), 0n);
      expect(debits).toBe(credits);
    }
  });

  it('rejects an unbalanced journal outright', async () => {
    const bad: LedgerEntryInput[] = [
      { accountId: 'WALLET_MAIN', direction: 'DEBIT', amountKobo: naira(1_000) },
      { accountId: db.accounts.get('SYS_SUSPENSE')!, direction: 'CREDIT', amountKobo: naira(999) },
    ];
    await expect(
      ledger.postJournal({
        idempotencyKey: 'c0000000-0000-4000-8000-000000000001',
        reference: 'PAY-BAD',
        kind: 'TRANSFER_OUT',
        narration: 'unbalanced',
        entries: bad,
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('idempotent retry replays the original journal — never a second debit', async () => {
    const key = 'd0000000-0000-4000-8000-000000000001';
    const first = await debitWallet(naira(2_000), key, 'PAY-IDEM');
    const retry = await debitWallet(naira(2_000), key, 'PAY-IDEM');

    expect(first.replayed).toBe(false);
    expect(retry.replayed).toBe(true);
    expect(retry.transactionId).toBe(first.transactionId);
    expect(db.walletState('wallet-1').available).toBe(naira(8_000)); // debited ONCE
  });

  it('concurrent identical retries post exactly once', async () => {
    const key = 'e0000000-0000-4000-8000-000000000001';
    const results = await Promise.allSettled([
      debitWallet(naira(1_500), key, 'PAY-DOUBLE-RETRY'),
      debitWallet(naira(1_500), key, 'PAY-DOUBLE-RETRY'),
      debitWallet(naira(1_500), key, 'PAY-DOUBLE-RETRY'),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    expect(db.walletState('wallet-1').available).toBe(naira(8_500)); // debited ONCE
  });

  it('compensating reversal restores the wallet after a definitive failure', async () => {
    const posted = await debitWallet(naira(4_000), 'f0000000-0000-4000-8000-000000000001', 'PAY-REVERSE');
    expect(db.walletState('wallet-1').available).toBe(naira(6_000));

    await db.withTransaction((tx) =>
      ledger.postCompensatingReversal(tx, posted.transactionId, 'f0000000-0000-4000-8000-000000000002', 'provider failed'),
    );

    const state = db.walletState('wallet-1');
    expect(state.available).toBe(naira(10_000)); // fully restored
    expect(db.baseTxs.get(posted.transactionId)!.status).toBe('REVERSED');
  });

  it('a reversal is itself idempotent', async () => {
    const posted = await debitWallet(naira(1_000), 'f1000000-0000-4000-8000-000000000001', 'PAY-REVERSE-IDEM');
    await db.withTransaction((tx) =>
      ledger.postCompensatingReversal(tx, posted.transactionId, 'f1000000-0000-4000-8000-000000000002', 'fail'),
    );
    await db.withTransaction((tx) =>
      ledger.postCompensatingReversal(tx, posted.transactionId, 'f1000000-0000-4000-8000-000000000003', 'fail again'),
    );
    // Second reversal replays instead of crediting twice
    expect(db.walletState('wallet-1').available).toBe(naira(10_000));
  });
});
