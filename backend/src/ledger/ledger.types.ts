import type { Kobo } from '../common/money';

/** Minimal DB surface the ledger needs — lets tests inject a locking fake. */
export interface QueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number;
}

export interface Tx {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<R>>;
}

export interface DbClient {
  withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export type EntryDirection = 'DEBIT' | 'CREDIT';

export interface LedgerEntryInput {
  /** ledger_accounts.id of the account to post against */
  accountId: string;
  direction: EntryDirection;
  amountKobo: Kobo;
  narrative?: string;
}

export type LedgerTxKind =
  | 'DEPOSIT' | 'TRANSFER_OUT' | 'TRANSFER_IN' | 'BILL_VEND' | 'CARD_CHARGE'
  | 'FEE' | 'CASHBACK' | 'REFERRAL_REWARD' | 'HONEyMOON_BONUS' | 'SAVINGS_INTEREST'
  | 'SAVINGS_TRANSFER' | 'LOAN_DISBURSEMENT' | 'LOAN_REPAYMENT' | 'LOAN_INTEREST'
  | 'POS_SETTLEMENT' | 'REVERSAL' | 'ADJUSTMENT' | 'CASH_WITHDRAWAL' | 'REMITTANCE';

export interface PostJournalInput {
  /** API-edge idempotency key (UUID). Replays return the original transaction. */
  idempotencyKey: string;
  /** Business reference — globally unique (transfer ref, vend ref …). */
  reference: string;
  kind: LedgerTxKind;
  narration: string;
  entries: LedgerEntryInput[];
  externalRef?: string;
  metadata?: Record<string, unknown>;
}

export interface PostedJournal {
  transactionId: string;
  reference: string;
  /** true when this call replayed an already-committed journal (idempotent retry) */
  replayed: boolean;
}

export interface WalletRow {
  id: string;
  ledger_account_id: string;
  available_balance_kobo: string; // pg returns BIGINT as string
  ledger_balance_kobo: string;
  status: string;
}
