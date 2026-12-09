/**
 * LedgerService — the single code path for ALL money movement.
 *
 * Guarantees:
 *  1. Balanced double-entry journals (Σ debits == Σ credits) — asserted here
 *     and again by the deferred DB constraint trigger.
 *  2. Idempotent posting: (idempotency_key) UNIQUE on ledger_transactions;
 *     retries replay the original journal instead of double-posting.
 *  3. Race-safe wallet updates: wallet rows are locked with SELECT … FOR UPDATE
 *     in deterministic order (ORDER BY id) so concurrent withdrawals serialize
 *     instead of double-spending.
 *  4. Non-negative spendable balances, enforced in code and by DB triggers.
 *
 * All amounts are bigint kobo. No floats. Anywhere. Ever.
 */

import { Inject, Injectable } from '@nestjs/common';
import {
  DbClient,
  LedgerEntryInput,
  PostJournalInput,
  PostedJournal,
  QueryResult,
  Tx,
  WalletRow,
} from './ledger.types';
import { InsufficientFundsError, ValidationError, AppError } from '../common/errors';
import { Kobo, kobo } from '../common/money';

export const DB_CLIENT = 'DB_CLIENT';

@Injectable()
export class LedgerService {
  constructor(@Inject(DB_CLIENT) private readonly db: DbClient) {}

  // ─────────────────────────────────────────────────────────────────────────
  // Journal posting
  // ─────────────────────────────────────────────────────────────────────────

  /** Post a balanced journal inside its own transaction. */
  async postJournal(input: PostJournalInput): Promise<PostedJournal> {
    return this.db.withTransaction((tx) => this.postJournalInTx(tx, input));
  }

  /**
   * Composable variant: post inside an ambient transaction (used by the
   * transfer orchestrator so debit + provider-call + reversal share one unit
   * of atomicity where needed).
   */
  async postJournalInTx(tx: Tx, input: PostJournalInput): Promise<PostedJournal> {
    this.assertBalanced(input.entries);

    // 1. Idempotent insert — conflict means this exact journal already posted.
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO ledger_transactions
         (idempotency_key, reference, kind, narration, total_amount_kobo, external_ref, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        input.idempotencyKey,
        input.reference,
        input.kind,
        input.narration,
        this.totalDebits(input.entries).toString(),
        input.externalRef ?? null,
        JSON.stringify(input.metadata ?? {}),
      ],
    );

    if (inserted.rows.length === 0) {
      const existing = await tx.query<{ id: string; reference: string }>(
        `SELECT id, reference FROM ledger_transactions WHERE idempotency_key = $1`,
        [input.idempotencyKey],
      );
      if (existing.rows.length === 0) {
        // Lost a race with a concurrent identical insert that has not committed
        // yet — PostgreSQL unique-index wait resolved, retry read.
        throw new AppError('IDEMPOTENCY_RETRY', 'Concurrent idempotent insert, retry', 409);
      }
      return {
        transactionId: existing.rows[0].id,
        reference: existing.rows[0].reference,
        replayed: true,
      };
    }
    const txId = inserted.rows[0].id;

    // 2. Lock affected wallet rows in DETERMINISTIC ORDER to serialize
    //    concurrent debits (prevents double-spend under load).
    const walletAccountIds = [...new Set(input.entries.map((e) => e.accountId))];
    const locked = await tx.query<WalletRow>(
      `SELECT id, ledger_account_id, available_balance_kobo, ledger_balance_kobo, status
         FROM wallets
        WHERE ledger_account_id = ANY($1)
        ORDER BY id
          FOR UPDATE`,
      [walletAccountIds],
    );
    const walletByAccount = new Map(locked.rows.map((w) => [w.ledger_account_id, w]));

    // 3. Compute per-wallet deltas and enforce the non-negative invariant.
    interface Delta { wallet: WalletRow; availableDelta: bigint; ledgerDelta: bigint }
    const deltas = new Map<string, Delta>();
    for (const entry of input.entries) {
      const w = walletByAccount.get(entry.accountId);
      if (!w) continue; // system account — no wallet balance to move
      if (w.status !== 'ACTIVE' && w.status !== 'PND') {
        throw new AppError('WALLET_NOT_ACTIVE', `Wallet ${w.id} is ${w.status}`, 422);
      }
      if (w.status === 'PND' && entry.direction === 'DEBIT') {
        throw new AppError('WALLET_PND', `Wallet ${w.id} is Post No Debit`, 403);
      }
      const d = deltas.get(w.id) ?? { wallet: w, availableDelta: 0n, ledgerDelta: 0n };
      // Wallet ledger accounts are CREDIT-normal (customer liability):
      // CREDIT increases spendable balance, DEBIT decreases it.
      const signed = entry.direction === 'CREDIT' ? entry.amountKobo : -entry.amountKobo;
      d.availableDelta += signed;
      d.ledgerDelta += signed;
      deltas.set(w.id, d);
    }

    for (const d of deltas.values()) {
      const avail = BigInt(d.wallet.available_balance_kobo) + d.availableDelta;
      const ledger = BigInt(d.wallet.ledger_balance_kobo) + d.ledgerDelta;
      if (avail < 0n) {
        throw new InsufficientFundsError(BigInt(d.wallet.available_balance_kobo), -d.availableDelta);
      }
      if (ledger < 0n) {
        throw new AppError(
          'NEGATIVE_BALANCE',
          `Ledger balance would go negative for wallet ${d.wallet.id}`,
          500,
        );
      }
    }

    // 4. Insert entry lines (append-only; DB trigger re-checks balance).
    let seq = 0;
    for (const entry of input.entries) {
      await tx.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_kobo, narrative)
         VALUES ($1, $2, $3, $4, $5)`,
        [txId, entry.accountId, entry.direction, entry.amountKobo.toString(), entry.narrative ?? null],
      );
      seq += 1;
    }
    if (seq < 2) {
      throw new ValidationError('A journal needs at least two entries');
    }

    // 5. Apply wallet balance updates on the rows already locked above.
    for (const d of deltas.values()) {
      const avail = (BigInt(d.wallet.available_balance_kobo) + d.availableDelta).toString();
      const ledger = (BigInt(d.wallet.ledger_balance_kobo) + d.ledgerDelta).toString();
      const updated = await tx.query(
        `UPDATE wallets
            SET available_balance_kobo = $1,
                ledger_balance_kobo    = $2,
                version                = version + 1
          WHERE id = $3`,
        [avail, ledger, d.wallet.id],
      );
      if (updated.rowCount !== 1) {
        throw new AppError('WALLET_UPDATE_FAILED', `Wallet ${d.wallet.id} vanished mid-post`, 500);
      }
    }

    return { transactionId: txId, reference: input.reference, replayed: false };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Compensating reversal (failure-recovery invariant)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Post the mirror image of an earlier journal and mark the original
   * REVERSED. Used when an external disbursement fails definitively — the
   * user's wallet is restored atomically with the failure decision.
   */
  async postCompensatingReversal(
    tx: Tx,
    originalTxId: string,
    reversalIdempotencyKey: string,
    reason: string,
  ): Promise<PostedJournal> {
    const original = await tx.query<{ id: string; reference: string; kind: string; status: string }>(
      `SELECT id, reference, kind, status FROM ledger_transactions WHERE id = $1`,
      [originalTxId],
    );
    if (original.rows.length === 0) throw new ValidationError('Original journal not found');
    if (original.rows[0].status === 'REVERSED') {
      return { transactionId: originalTxId, reference: original.rows[0].reference, replayed: true };
    }

    const entries = await tx.query<{ account_id: string; direction: 'DEBIT' | 'CREDIT'; amount_kobo: string; narrative: string | null }>(
      `SELECT account_id, direction, amount_kobo, narrative
         FROM ledger_entries WHERE transaction_id = $1`,
      [originalTxId],
    );

    const mirrored: LedgerEntryInput[] = entries.rows.map((e) => ({
      accountId: e.account_id,
      direction: e.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
      amountKobo: kobo(BigInt(e.amount_kobo)),
      narrative: `REVERSAL: ${reason}`,
    }));

    const posted = await this.postJournalInTx(tx, {
      idempotencyKey: reversalIdempotencyKey,
      reference: `RVSL-${original.rows[0].reference}`,
      kind: 'REVERSAL',
      narration: `Compensating reversal of ${original.rows[0].reference}: ${reason}`,
      entries: mirrored,
      metadata: { originalTxId, reason },
    });

    await tx.query(
      `UPDATE ledger_transactions SET status = 'REVERSED' WHERE id = $1`,
      [originalTxId],
    );
    return posted;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Wallet accessors
  // ─────────────────────────────────────────────────────────────────────────

  /** Lock and return one wallet row (caller must be inside a transaction). */
  async getWalletForUpdate(tx: Tx, walletId: string): Promise<WalletRow> {
    const res = await tx.query<WalletRow>(
      `SELECT id, ledger_account_id, available_balance_kobo, ledger_balance_kobo, status
         FROM wallets WHERE id = $1 FOR UPDATE`,
      [walletId],
    );
    if (res.rows.length === 0) throw new ValidationError(`Wallet ${walletId} not found`);
    return res.rows[0];
  }

  async getBalanceKobo(walletId: string): Promise<Kobo> {
    return this.db.withTransaction(async (tx) => {
      const w = await this.getWalletForUpdate(tx, walletId);
      return kobo(BigInt(w.available_balance_kobo));
    });
  }

  /** Immutable journal history for statements/receipts. */
  async getJournalHistory(tx: Tx, ledgerAccountId: string, limit = 50): Promise<QueryResult> {
    return tx.query(
      `SELECT t.id AS transaction_id, t.reference, t.kind, t.narration, t.status, t.posted_at,
              e.direction, e.amount_kobo, e.balance_after_kobo
         FROM ledger_entries e
         JOIN ledger_transactions t ON t.id = e.transaction_id
        WHERE e.account_id = $1
        ORDER BY t.posted_at DESC
        LIMIT $2`,
      [ledgerAccountId, limit],
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Invariants
  // ─────────────────────────────────────────────────────────────────────────

  private assertBalanced(entries: LedgerEntryInput[]): void {
    if (entries.length < 2) throw new ValidationError('A journal needs at least two entries');
    let debits: bigint = 0n;
    let credits: bigint = 0n;
    for (const e of entries) {
      if (e.amountKobo <= 0n) {
        throw new ValidationError('Entry amounts must be positive kobo', {
          amountKobo: e.amountKobo.toString(),
        });
      }
      if (e.direction === 'DEBIT') debits += e.amountKobo;
      else credits += e.amountKobo;
    }
    if (debits !== credits) {
      throw new ValidationError('UNBALANCED_JOURNAL: sum(debits) must equal sum(credits)', {
        debits: debits.toString(),
        credits: credits.toString(),
      });
    }
  }

  private totalDebits(entries: LedgerEntryInput[]): bigint {
    return entries.reduce((acc, e) => (e.direction === 'DEBIT' ? acc + e.amountKobo : acc), 0n);
  }
}
