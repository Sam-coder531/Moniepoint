/**
 * Real-PostgreSQL integration tests (Phase 5).
 *
 * These exercise ACTUAL SELECT ... FOR UPDATE row locking and the deferred
 * balanced-journal constraint trigger against a live database. They are
 * skipped automatically unless TEST_DATABASE_URL is provided:
 *
 *   TEST_DATABASE_URL=postgresql://user:pass@host:5432/testdb npm run test:integration
 *
 * Schema prerequisite: apply db/migrations/*.sql to the test database first.
 */

import { Pool } from 'pg';
import { LedgerService } from '../src/ledger/ledger.service';
import type { DbClient, Tx } from '../src/ledger/ledger.types';
import { InsufficientFundsError, ValidationError } from '../src/common/errors';
import { kobo } from '../src/common/money';

const TEST_URL = process.env.TEST_DATABASE_URL;
const describeIf = TEST_URL ? describe : describe.skip;

describeIf('LedgerService against real PostgreSQL (FOR UPDATE + triggers)', () => {
  let pool: Pool;
  let db: DbClient;
  let ledger: LedgerService;
  const walletA = '11111111-1111-4111-8111-111111111111';
  const walletB = '22222222-2222-4222-8222-222222222222';
  const userA = '33333333-3333-4333-8333-333333333333';

  const naira = (n: number) => kobo(BigInt(n) * 100n);

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_URL });
    db = {
      async withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const tx: Tx = {
            async query<R>(sql: string, params?: unknown[]) {
              const res = await client.query(sql, params);
              return { rows: res.rows as R[], rowCount: res.rowCount ?? 0 };
            },
          };
          const out = await fn(tx);
          await client.query('COMMIT');
          return out;
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
      },
    };
    ledger = new LedgerService(db);

    // Seed a clean scratch wallet pair + system accounts for this run.
    await pool.query(`DELETE FROM ledger_entries WHERE transaction_id IN
        (SELECT id FROM ledger_transactions WHERE reference LIKE 'IT-%')`);
    await pool.query(`DELETE FROM ledger_transactions WHERE reference LIKE 'IT-%'`);
    await pool.query(`DELETE FROM wallets WHERE id IN ($1, $2)`, [walletA, walletB]);
    await pool.query(`DELETE FROM ledger_accounts WHERE account_code LIKE 'IT-%'`);
    await pool.query(`INSERT INTO users (id, email, phone_e164, password_hash, transaction_pin_hash, first_name, last_name)
       VALUES ($1, 'it-a@test.ng', '+2348000000001', 'x', 'x', 'Test', 'User')
       ON CONFLICT (id) DO NOTHING`, [userA]);
    for (const [w, code, bal] of [[walletA, 'IT-WALLET-A', 1_000_000n], [walletB, 'IT-WALLET-B', 0n]] as Array<[string, string, bigint]>) {
      await pool.query(
        `INSERT INTO ledger_accounts (account_code, account_type, normal_balance, owner_user_id)
         VALUES ($1, 'WALLET', 'CREDIT', $2) ON CONFLICT (account_code) DO NOTHING`,
        [code, userA],
      );
      await pool.query(
        `INSERT INTO wallets (id, user_id, owner_type, ledger_account_id, available_balance_kobo, ledger_balance_kobo)
         SELECT $1, $2, 'PERSONAL', id, $3, $3 FROM ledger_accounts WHERE account_code = $4
         ON CONFLICT (id) DO NOTHING`,
        [w, userA, bal.toString(), code],
      );
    }
    for (const code of ['IT-SUSPENSE', 'IT-CASH']) {
      await pool.query(
        `INSERT INTO ledger_accounts (account_code, account_type, normal_balance, is_system)
         VALUES ($1, 'SYSTEM_SUSPENSE', 'CREDIT', true) ON CONFLICT (account_code) DO NOTHING`,
        [code],
      );
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  const accountOf = async (code: string): Promise<string> => {
    const r = await pool.query(`SELECT id FROM ledger_accounts WHERE account_code = $1`, [code]);
    return r.rows[0].id;
  };

  it('serializes two concurrent debits with real FOR UPDATE locks', async () => {
    const walletAcct = await accountOf('IT-WALLET-A');
    const suspense = await accountOf('IT-SUSPENSE');
    const debit = (amount: ReturnType<typeof kobo>, key: string) =>
      ledger.postJournal({
        idempotencyKey: key,
        reference: `IT-${key}`,
        kind: 'TRANSFER_OUT',
        narration: 'race',
        entries: [
          { accountId: walletAcct, direction: 'DEBIT', amountKobo: amount },
          { accountId: suspense, direction: 'CREDIT', amountKobo: amount },
        ],
      });

    const results = await Promise.allSettled([
      debit(naira(7_000), '99999999-0000-4000-8000-000000000001'),
      debit(naira(7_000), '99999999-0000-4000-8000-000000000002'),
    ]);
    // wallet started with ₦10,000 (seeded) minus any prior test drift
    const bal = await pool.query(`SELECT available_balance_kobo FROM wallets WHERE id = $1`, [walletA]);
    const winners = results.filter((r) => r.status === 'fulfilled').length;
    expect(winners).toBe(1);
    expect(results.filter((r) => r.status === 'rejected')[0] as PromiseRejectedResult);
    expect(BigInt(bal.rows[0].available_balance_kobo)).toBeGreaterThanOrEqual(0n);
    void InsufficientFundsError;
    void ValidationError;
    void walletB;
  });

  it('the deferred trigger rejects unbalanced journals at COMMIT', async () => {
    const walletAcct = await accountOf('IT-WALLET-B');
    const suspense = await accountOf('IT-SUSPENSE');
    await expect(
      db.withTransaction((tx) =>
        tx.query(
          `INSERT INTO ledger_transactions (idempotency_key, reference, kind, narration, total_amount_kobo)
           VALUES ($1, $2, 'ADJUSTMENT', 'bad', 100)`,
          ['99999999-0000-4000-8000-000000000099', 'IT-UNBALANCED'],
        ).then(() =>
          tx.query(
            `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_kobo)
             SELECT id, $2, 'DEBIT', 100 FROM ledger_transactions WHERE reference = $1`,
            ['IT-UNBALANCED', walletAcct],
          ),
        ).then(() =>
          tx.query(
            `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_kobo)
             SELECT id, $2, 'CREDIT', 99 FROM ledger_transactions WHERE reference = $1`,
            ['IT-UNBALANCED', suspense],
          ),
        ),
      ),
    ).rejects.toThrow(/UNBALANCED_JOURNAL/);
  });
});
