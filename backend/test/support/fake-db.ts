/**
 * FakeDb — an in-memory DbClient that faithfully models the PostgreSQL
 * semantics the ledger depends on:
 *   - SELECT ... FOR UPDATE acquires row locks held until COMMIT/ROLLBACK
 *   - a second transaction requesting a locked row WAITS for the lock
 *   - ON CONFLICT (idempotency_key) DO NOTHING dedupes concurrent inserts
 *   - writes are buffered per-transaction and applied atomically on commit
 *
 * The concurrency spec drives the REAL LedgerService through this double,
 * so a lock-removal bug in production code makes the race test fail.
 */

import type { DbClient, QueryResult, Tx } from '../../src/ledger/ledger.types';

interface WalletRec {
  id: string;
  ledger_account_id: string;
  available_balance_kobo: string;
  ledger_balance_kobo: string;
  status: string;
  version: number;
}

interface LedgerTxRec {
  id: string;
  idempotency_key: string;
  reference: string;
  kind: string;
  narration: string;
  total_amount_kobo: string;
  status: string;
  external_ref: string | null;
  metadata: string;
}

interface EntryRec {
  id: string;
  transaction_id: string;
  account_id: string;
  direction: 'DEBIT' | 'CREDIT';
  amount_kobo: string;
  narrative: string | null;
}

type Mutation = () => void;

const norm = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

class FakeTx implements Tx {
  private readonly pending: Mutation[] = [];
  private readonly localWallets = new Map<string, WalletRec>();
  private readonly localTxs = new Map<string, LedgerTxRec>();
  private readonly localEntries: EntryRec[] = [];
  private readonly localIdemKeys = new Set<string>();
  readonly releases: Array<() => void> = [];

  constructor(private readonly db: FakeDb) {}

  private async lock(key: string): Promise<void> {
    const { acquired, release } = this.db.acquire(key);
    await acquired;
    this.releases.push(release);
  }

  async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
    const s = norm(sql);

    // ── ledger_transactions idempotent insert ──────────────────────────────
    if (s.startsWith('INSERT INTO ledger_transactions')) {
      const [idemKey, reference, kind, narration, totalAmount, externalRef, metadata] = params as [
        string, string, string, string, string, string | null, string,
      ];
      await this.lock(`idem:${idemKey}`);

      if (this.db.findTxByIdem(idemKey) || this.localIdemKeys.has(idemKey)) {
        return { rows: [], rowCount: 0 } as QueryResult<R>; // ON CONFLICT DO NOTHING
      }
      const rec: LedgerTxRec = {
        id: `ltx-${this.db.nextId()}`,
        idempotency_key: idemKey,
        reference,
        kind,
        narration,
        total_amount_kobo: String(totalAmount),
        status: 'POSTED',
        external_ref: externalRef ?? null,
        metadata: String(metadata ?? '{}'),
      };
      this.localIdemKeys.add(idemKey);
      this.localTxs.set(rec.id, rec);
      this.pending.push(() => this.db.baseTxs.set(rec.id, rec));
      return { rows: [{ id: rec.id }], rowCount: 1 } as QueryResult<R>;
    }

    // ── idempotency replay lookup ─────────────────────────────────────────
    if (s.includes('FROM ledger_transactions WHERE idempotency_key = $1')) {
      const key = params[0] as string;
      const rec = [...this.localTxs.values()].find((t) => t.idempotency_key === key)
        ?? this.db.findTxByIdem(key);
      return {
        rows: rec ? [{ id: rec.id, reference: rec.reference }] : [],
        rowCount: rec ? 1 : 0,
      } as QueryResult<R>;
    }

    // ── bulk wallet lock (postJournal step 2) ─────────────────────────────
    if (s.includes('FROM wallets WHERE ledger_account_id = ANY($1)')) {
      const accountIds = params[0] as string[];
      const matches = this.db.allWallets()
        .filter((w) => accountIds.includes(w.ledger_account_id))
        .sort((a, b) => (a.id < b.id ? -1 : 1)); // deterministic lock order
      const rows: WalletRec[] = [];
      for (const w of matches) {
        await this.lock(`wallet:${w.id}`);
        rows.push(this.visibleWallet(w.id) ?? w);
      }
      return { rows: rows as unknown as R[], rowCount: rows.length };
    }

    // ── single wallet lock (getWalletForUpdate) ───────────────────────────
    if (s.includes('FROM wallets WHERE id = $1 FOR UPDATE')) {
      const id = params[0] as string;
      await this.lock(`wallet:${id}`);
      const w = this.visibleWallet(id);
      return { rows: w ? [w] : [], rowCount: w ? 1 : 0 } as QueryResult<R>;
    }

    // ── entry insert ──────────────────────────────────────────────────────
    if (s.startsWith('INSERT INTO ledger_entries')) {
      const [txId, accountId, direction, amount, narrative] = params as [
        string, string, 'DEBIT' | 'CREDIT', string, string | null,
      ];
      const rec: EntryRec = {
        id: `le-${this.db.nextId()}`,
        transaction_id: txId,
        account_id: accountId,
        direction,
        amount_kobo: String(amount),
        narrative: narrative ?? null,
      };
      this.localEntries.push(rec);
      this.pending.push(() => this.db.baseEntries.push(rec));
      return { rows: [], rowCount: 1 } as QueryResult<R>;
    }

    // ── wallet balance update ─────────────────────────────────────────────
    if (s.startsWith('UPDATE wallets SET available_balance_kobo')) {
      const [avail, ledger, id] = params as [string, string, string];
      const w = this.visibleWallet(id);
      if (!w) return { rows: [], rowCount: 0 } as QueryResult<R>;
      const updated: WalletRec = {
        ...w,
        available_balance_kobo: String(avail),
        ledger_balance_kobo: String(ledger),
        version: w.version + 1,
      };
      this.localWallets.set(id, updated);
      this.pending.push(() => this.db.baseWallets.set(id, updated));
      return { rows: [], rowCount: 1 } as QueryResult<R>;
    }

    // ── system account lookup ─────────────────────────────────────────────
    if (s.includes('FROM ledger_accounts WHERE account_code = $1')) {
      const code = params[0] as string;
      const acc = this.db.accounts.get(code);
      return { rows: acc ? [{ id: acc }] : [], rowCount: acc ? 1 : 0 } as QueryResult<R>;
    }

    // ── reversal reads ────────────────────────────────────────────────────
    if (s.includes('FROM ledger_transactions WHERE id = $1')) {
      const id = params[0] as string;
      const rec = this.localTxs.get(id) ?? this.db.baseTxs.get(id);
      return { rows: rec ? [{ ...rec }] : [], rowCount: rec ? 1 : 0 } as QueryResult<R>;
    }
    if (s.includes('FROM ledger_entries WHERE transaction_id = $1')) {
      const id = params[0] as string;
      const rows = [...this.db.baseEntries, ...this.localEntries].filter((e) => e.transaction_id === id);
      return { rows: rows as unknown as R[], rowCount: rows.length };
    }

    // ── mark original reversed ────────────────────────────────────────────
    if (s.startsWith("UPDATE ledger_transactions SET status = 'REVERSED'")) {
      const id = params[0] as string;
      const rec = this.db.baseTxs.get(id);
      if (rec) {
        const updated = { ...rec, status: 'REVERSED' };
        this.pending.push(() => this.db.baseTxs.set(id, updated));
      }
      return { rows: [], rowCount: 1 } as QueryResult<R>;
    }

    throw new Error(`FakeDb: unhandled SQL: ${s.slice(0, 120)}`);
  }

  private visibleWallet(id: string): WalletRec | undefined {
    return this.localWallets.get(id) ?? this.db.baseWallets.get(id);
  }

  commit(): void {
    for (const m of this.pending) m();
  }

  rollback(): void {
    // pending mutations are simply discarded
  }
}

export class FakeDb implements DbClient {
  readonly baseWallets = new Map<string, WalletRec>();
  readonly baseTxs = new Map<string, LedgerTxRec>();
  readonly baseEntries: EntryRec[] = [];
  readonly accounts = new Map<string, string>(); // account_code -> id
  private idSeq = 1;
  private readonly lockTails = new Map<string, Promise<void>>();

  nextId(): number {
    return this.idSeq++;
  }

  findTxByIdem(key: string): LedgerTxRec | undefined {
    return [...this.baseTxs.values()].find((t) => t.idempotency_key === key);
  }

  allWallets(): WalletRec[] {
    return [...this.baseWallets.values()];
  }

  seedAccount(code: string): string {
    const id = `acct-${code}`;
    this.accounts.set(code, id);
    return id;
  }

  seedWallet(args: {
    walletId: string;
    accountId: string;
    availableKobo: bigint;
    ledgerKobo?: bigint;
    status?: string;
  }): void {
    this.baseWallets.set(args.walletId, {
      id: args.walletId,
      ledger_account_id: args.accountId,
      available_balance_kobo: args.availableKobo.toString(),
      ledger_balance_kobo: (args.ledgerKobo ?? args.availableKobo).toString(),
      status: args.status ?? 'ACTIVE',
      version: 0,
    });
  }

  walletState(walletId: string): { available: bigint; ledger: bigint } {
    const w = this.baseWallets.get(walletId);
    if (!w) throw new Error(`no wallet ${walletId}`);
    return { available: BigInt(w.available_balance_kobo), ledger: BigInt(w.ledger_balance_kobo) };
  }

  /**
   * Row-lock semantics: chained promise per row key. The new tail resolves
   * only after (a) the previous owner's tail and (b) the new owner releasing.
   * `acquired` resolves when the previous owner has finished (committed).
   */
  acquire(key: string): { acquired: Promise<void>; release: () => void } {
    const tail = this.lockTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    this.lockTails.set(key, tail.then(() => held));
    return { acquired: tail.then(() => undefined), release };
  }

  async withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx = new FakeTx(this);
    try {
      const result = await fn(tx);
      tx.commit();
      return result;
    } catch (err) {
      tx.rollback();
      throw err;
    } finally {
      for (const r of tx.releases) r(); // release all row locks
    }
  }
}
