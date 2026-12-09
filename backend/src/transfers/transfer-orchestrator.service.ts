/**
 * TransferOrchestrator — the end-to-end outbound money movement pipeline.
 *
 * Order of checks (every one of them regulatory):
 *   1. Watchlist hold (24h suspicious-BVN WATCHLIST_HOLD)
 *   2. KYC tier outbound limits (TIER_0 blocked; daily outflow + single-tx caps)
 *   3. New-device 24-hour ₦20,000 cap (CBN May 2026)
 *   4. Rolling-week cash withdrawal cap (when channel is cash-out)
 *   5. MANDATORY name enquiry — destinationAccountName must match bank records
 *   6. Balance check + atomic debit journal (idempotent, row-locked)
 *   7. Disbursement via PaymentRailAdapter
 *      - DefinitiveFailureError → compensating reversal journal (wallet restored)
 *      - IndeterminateError     → status PENDING + TSQ polling scheduled
 *      - PENDING_AUTHORIZATION  → surface OTP/TVC challenge to the client
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import { LedgerService, DB_CLIENT } from '../ledger/ledger.service';
import type { DbClient, Tx } from '../ledger/ledger.types';
import {
  DefinitiveFailureError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IndeterminateError,
  InsufficientFundsError,
  LimitExceededError,
  KycTierError,
  WatchlistHoldError,
  ValidationError,
} from '../common/errors';
import { Kobo, kobo, addKobo, ZERO } from '../common/money';
import { deterministicUuid } from '../common/uuid';
import { createHash } from 'crypto';
import {
  evaluateCashWithdrawal,
  evaluateNewDeviceCap,
  evaluateOutboundTransfer,
  evaluateWatchlistHold,
  verifyNameEnquiryMatch,
  CBN_DEFAULT_LIMITS,
  type KycTier,
} from '../compliance/limits.policy';
import type { DisbursementRequest, PaymentRailAdapter } from '../payments/payment-rail.adapter';

export const PAYMENT_ADAPTER = 'PAYMENT_ADAPTER';

export interface TransferCommand {
  userId: string;
  walletId: string;
  idempotencyKey: string;
  amountKobo: Kobo;
  feeKobo?: Kobo;
  destinationAccountNumber: string;
  destinationBankCode: string;
  /** Must equal the name the bank returns in name enquiry. */
  destinationAccountName: string;
  narration: string;
  /** Set for POS cash-out / ATM flows so weekly caps engage. */
  cashChannel?: 'ATM' | 'POS_CASHOUT' | 'OTC_CHEQUE';
  businessId?: string;
  beneficiaryId?: string;
}

export interface TransferResult {
  transferId: string;
  reference: string;
  status: 'PENDING' | 'PENDING_AUTHORIZATION' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'REVERSED' | 'ON_HOLD';
  requiresAuthorization?: boolean;
  authorizationRef?: string;
  failureReason?: string;
}

interface TransferContext {
  tier: KycTier;
  device: { id: string; activatedAtMs: number; usedDuringWindowKobo: Kobo } | null;
  dailyOutflowUsedKobo: Kobo;
  weekCashUsedKobo: Kobo;
  dayAtmUsedKobo: Kobo;
  watchlistHoldUntilMs: number | null;
  isCorporate: boolean;
}

@Injectable()
export class TransferOrchestrator {
  private readonly logger = new Logger(TransferOrchestrator.name);

  constructor(
    private readonly ledger: LedgerService,
    @Inject(DB_CLIENT) private readonly db: DbClient,
    @Inject(PAYMENT_ADAPTER) private readonly adapter: PaymentRailAdapter,
    @Inject('TSQ_SCHEDULER') private readonly tsqScheduler: {
      schedule(transferId: string, providerReference: string, attempt: number): Promise<void>;
    },
  ) {}

  async initiate(cmd: TransferCommand): Promise<TransferResult> {
    try {
      const result = await this.run(cmd);
      await this.finalizeIdempotency(cmd, result);
      return result;
    } catch (err) {
      // Release the in-progress key so a retry can re-attempt safely — the
      // ledger-level idempotency key guarantees any money moves exactly once.
      await this.releaseIdempotency(cmd).catch(() => undefined);
      throw err;
    }
  }

  private async run(cmd: TransferCommand): Promise<TransferResult> {
    const fee = cmd.feeKobo ?? ZERO;
    const totalDebit = addKobo(cmd.amountKobo, fee);
    const reference = this.newReference();

    // ── API-edge idempotency: replay-safe, conflict-safe ────────────────────
    const replay = await this.registerIdempotency(cmd);
    if (replay) return replay;

    // ── 1–4: regulatory gates ──────────────────────────────────────────────
    const ctx = await this.loadContext(cmd);
    this.enforceGates(cmd, totalDebit, ctx);

    // ── 5: MANDATORY name enquiry with exact-match verification ────────────
    const enquiry = await this.adapter.nameEnquiry({
      accountNumber: cmd.destinationAccountNumber,
      bankCode: cmd.destinationBankCode,
    });
    const match = verifyNameEnquiryMatch(enquiry.accountName, cmd.destinationAccountName);
    if (!match.allowed) {
      throw new ValidationError(match.message, match.details);
    }

    // Persist the authoritative bank-record name captured at transfer time
    // (audit record + FK for the transfers row).
    const nameEnquiryId = await this.db.withTransaction(async (tx) => {
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO name_enquiries
           (user_id, account_number, bank_code, account_name_returned, provider_reference, is_verified_match)
         VALUES ($1, $2, $3, $4, $5, true)
         RETURNING id`,
        [cmd.userId, cmd.destinationAccountNumber, cmd.destinationBankCode, enquiry.accountName, enquiry.sessionRef],
      );
      return inserted.rows[0].id;
    });

    // ── 6: debit journal (locked, idempotent, atomic) ──────────────────────
    const posted = await this.db.withTransaction(async (tx) => {
      const wallet = await this.ledger.getWalletForUpdate(tx, cmd.walletId);
      const available = BigInt(wallet.available_balance_kobo);
      if (available < totalDebit) throw new InsufficientFundsError(available, totalDebit);

      const sysSuspense = await this.requireSystemAccount(tx, 'SYS_SUSPENSE');
      const feeIncome = fee > ZERO ? await this.requireSystemAccount(tx, 'SYS_FEE_INCOME') : null;

      const entries = [
        {
          accountId: wallet.ledger_account_id,
          direction: 'DEBIT' as const,
          amountKobo: totalDebit,
          narrative: `Transfer ${reference}`,
        },
        { accountId: sysSuspense.id, direction: 'CREDIT' as const, amountKobo: cmd.amountKobo, narrative: 'in-flight disbursement' },
      ];
      if (feeIncome && fee > ZERO) {
        entries.push({ accountId: feeIncome.id, direction: 'CREDIT' as const, amountKobo: fee, narrative: 'transfer fee' });
      }

      const journal = await this.ledger.postJournalInTx(tx, {
        idempotencyKey: cmd.idempotencyKey,
        reference,
        kind: 'TRANSFER_OUT',
        narration: cmd.narration,
        entries,
      });

      const transfer = await tx.query<{ id: string }>(
        `INSERT INTO transfers
           (reference, idempotency_key, user_id, business_id, wallet_id, source_ledger_tx_id,
            channel, amount_kobo, fee_kobo, destination_account_number, destination_bank_code,
            destination_account_name, name_enquiry_id, beneficiary_id, status)
         VALUES ($1,$2,$3,$4,$5,$6,'MONNIFY',$7,$8,$9,$10,$11,$12,$13,'PROCESSING')
         RETURNING id`,
        [
          reference,
          cmd.idempotencyKey,
          cmd.userId,
          cmd.businessId ?? null,
          cmd.walletId,
          journal.transactionId,
          cmd.amountKobo.toString(),
          fee.toString(),
          cmd.destinationAccountNumber,
          cmd.destinationBankCode,
          cmd.destinationAccountName,
          nameEnquiryId,
          cmd.beneficiaryId ?? null,
        ],
      );

      // Usage counters (tier daily outflow; device 24h window; cash windows).
      await this.bumpCounters(tx, cmd, totalDebit);

      return { transferId: transfer.rows[0].id, journalTxId: journal.transactionId };
    });

    // ── 7: provider disbursement + failure classification ──────────────────
    const disbReq: DisbursementRequest = {
      reference,
      amountKobo: cmd.amountKobo,
      destinationAccountNumber: cmd.destinationAccountNumber,
      destinationBankCode: cmd.destinationBankCode,
      destinationAccountName: enquiry.accountName,
      narration: cmd.narration,
      nameEnquirySessionRef: enquiry.sessionRef,
    };

    try {
      const result = await this.adapter.disburseSingle(disbReq);

      if (result.requiresAuthorization) {
        await this.markStatus(posted.transferId, 'PENDING_AUTHORIZATION');
        return {
          transferId: posted.transferId,
          reference,
          status: 'PENDING_AUTHORIZATION',
          requiresAuthorization: true,
          authorizationRef: result.authorizationRef,
        };
      }
      if (result.status === 'COMPLETED') {
        await this.settle(posted.transferId, posted.journalTxId, result.providerReference);
        return { transferId: posted.transferId, reference, status: 'COMPLETED' };
      }
      await this.markStatus(posted.transferId, 'PROCESSING', result.providerReference);
      await this.tsqScheduler.schedule(posted.transferId, result.providerReference, 0);
      return { transferId: posted.transferId, reference, status: 'PROCESSING' };
    } catch (err) {
      return this.handleProviderFailure(err, posted.transferId, posted.journalTxId, reference);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Failure handling — the money-safety core
  // ─────────────────────────────────────────────────────────────────────────

  private async handleProviderFailure(
    err: unknown,
    transferId: string,
    journalTxId: string,
    reference: string,
  ): Promise<TransferResult> {
    if (err instanceof DefinitiveFailureError) {
      // The disbursement definitively did NOT happen → restore the wallet.
      await this.db.withTransaction(async (tx) => {
        const reversal = await this.ledger.postCompensatingReversal(
          tx,
          journalTxId,
          deterministicUuid(`rvsl:${reference}`),
          err.message,
        );
        await tx.query(
          `UPDATE transfers SET status = 'REVERSED', reversal_ledger_tx_id = $2,
                                failure_reason = $3, completed_at = now() WHERE id = $1`,
          [transferId, reversal.transactionId, err.message],
        );
        await tx.query(
          `INSERT INTO disbursements (transfer_id, provider, amount_kobo, destination_account_number,
              destination_bank_code, destination_account_name, status, provider_response)
           SELECT id, $2, amount_kobo, destination_account_number, destination_bank_code,
                  destination_account_name, 'FAILED', $3
             FROM transfers WHERE id = $1`,
          [transferId, this.adapter.name, JSON.stringify({ error: err.message, providerCode: err.providerCode })],
        );
      });
      this.logger.warn(`transfer ${reference} definitively failed — reversed: ${err.message}`);
      return { transferId, reference, status: 'REVERSED', failureReason: err.message };
    }

    if (err instanceof IndeterminateError) {
      // Unknown outcome (timeout, D06 egress drift…) → NEVER auto-reverse:
      // the money may have left. Hold PENDING and let TSQ/recon decide.
      await this.db.withTransaction(async (tx) => {
        await tx.query(
          `UPDATE transfers SET status = 'PENDING', failure_reason = $2, next_tsq_at = now() WHERE id = $1`,
          [transferId, err.message],
        );
      });
      await this.tsqScheduler.schedule(transferId, reference, 0);
      this.logger.warn(`transfer ${reference} indeterminate — queued for TSQ: ${err.message}`);
      return { transferId, reference, status: 'PENDING', failureReason: err.message };
    }
    throw err;
  }

  /** Terminal success path: release suspense, mark completed. */
  async settle(transferId: string, journalTxId: string, providerReference: string): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      const sysSuspense = await this.requireSystemAccount(tx, 'SYS_SUSPENSE');
      const sysCash = await this.requireSystemAccount(tx, 'SYS_CASH_MN');
      const entries = await tx.query<{ amount_kobo: string }>(
        `SELECT amount_kobo FROM ledger_entries
          WHERE transaction_id = $1 AND account_id = $2 AND direction = 'CREDIT'`,
        [journalTxId, sysSuspense.id],
      );
      const amount = kobo(BigInt(entries.rows[0]?.amount_kobo ?? '0'));
      if (amount > ZERO) {
        await this.ledger.postJournalInTx(tx, {
          idempotencyKey: deterministicUuid(`settle:${transferId}`),
          reference: `SETTLE-${transferId.slice(0, 8)}`,
          kind: 'TRANSFER_OUT',
          narration: 'disbursement settled — release suspense',
          entries: [
            { accountId: sysSuspense.id, direction: 'DEBIT', amountKobo: amount },
            { accountId: sysCash.id, direction: 'CREDIT', amountKobo: amount },
          ],
        });
      }
      await tx.query(
        `UPDATE transfers SET status = 'COMPLETED', provider_reference = $2, completed_at = now(), next_tsq_at = NULL WHERE id = $1`,
        [transferId, providerReference],
      );
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Gates
  // ─────────────────────────────────────────────────────────────────────────

  private enforceGates(cmd: TransferCommand, totalDebit: Kobo, ctx: TransferContext): void {
    const hold = evaluateWatchlistHold({ holdUntilMs: ctx.watchlistHoldUntilMs, nowMs: Date.now() });
    if (!hold.allowed) throw new WatchlistHoldError(hold.details?.holdUntil ?? '');

    const tierGate = evaluateOutboundTransfer({
      tier: ctx.tier,
      limits: CBN_DEFAULT_LIMITS[ctx.tier],
      amountKobo: totalDebit,
      dailyOutflowUsedKobo: ctx.dailyOutflowUsedKobo,
    });
    if (!tierGate.allowed) {
      if (tierGate.code === 'KYC_TIER_INSUFFICIENT') {
        throw new KycTierError('TIER_1', ctx.tier, tierGate.message);
      }
      throw new LimitExceededError(tierGate.code, tierGate.message, tierGate.details);
    }

    if (ctx.device) {
      const deviceGate = evaluateNewDeviceCap({
        deviceActivatedAtMs: ctx.device.activatedAtMs,
        nowMs: Date.now(),
        amountKobo: totalDebit,
        usedDuringWindowKobo: ctx.device.usedDuringWindowKobo,
      });
      if (!deviceGate.allowed) {
        throw new LimitExceededError('NEW_DEVICE_24H_CAP', deviceGate.message, deviceGate.details);
      }
    }

    if (cmd.cashChannel) {
      const cashGate = evaluateCashWithdrawal({
        isCorporate: ctx.isCorporate,
        channel: cmd.cashChannel,
        amountKobo: totalDebit,
        weekToDateKobo: ctx.weekCashUsedKobo,
        dayToDateKobo: ctx.dayAtmUsedKobo,
      });
      if (!cashGate.allowed) {
        throw new LimitExceededError(cashGate.code, cashGate.message, cashGate.details);
      }
    }
  }

  private async loadContext(cmd: TransferCommand): Promise<TransferContext> {
    return this.db.withTransaction(async (tx) => {
      const kyc = await tx.query<{ tier: KycTier }>(
        `SELECT tier FROM kyc_profiles WHERE user_id = $1`,
        [cmd.userId],
      );
      const device = await tx.query<{ id: string; activated_at: string; new_device_cap_until: string | null }>(
        `SELECT id, activated_at, new_device_cap_until FROM devices
          WHERE user_id = $1 AND status = 'ACTIVE'`,
        [cmd.userId],
      );
      const counters = await tx.query<{ counter_kind: string; used_kobo: string; counter_date: string }>(
        `SELECT counter_kind, used_kobo, counter_date FROM daily_limit_counters
          WHERE user_id = $1 AND counter_date IN (current_date, date_trunc('week', now())::date)`,
        [cmd.userId],
      );
      const watch = await tx.query<{ hold_until: string }>(
        `SELECT hold_until FROM watchlist_entries
          WHERE user_id = $1 AND resolved_at IS NULL AND hold_until > now()
          ORDER BY hold_until DESC LIMIT 1`,
        [cmd.userId],
      );
      const walletOwner = await tx.query<{ business_id: string | null }>(
        `SELECT business_id FROM wallets WHERE id = $1`,
        [cmd.walletId],
      );

      const usage = (kind: string): Kobo => {
        const row = counters.rows.find((c) => c.counter_kind === kind);
        return row ? kobo(BigInt(row.used_kobo)) : ZERO;
      };

      const dev = device.rows[0];
      return {
        tier: kyc.rows[0]?.tier ?? 'TIER_0',
        device: dev
          ? {
              id: dev.id,
              activatedAtMs: new Date(dev.activated_at).getTime(),
              usedDuringWindowKobo: usage('DEVICE_NEW'),
            }
          : null,
        dailyOutflowUsedKobo: usage('TIER_OUTFLOW'),
        weekCashUsedKobo: usage('CASH_WEEKLY'),
        dayAtmUsedKobo: usage('ATM_DAILY'),
        watchlistHoldUntilMs: watch.rows[0] ? new Date(watch.rows[0].hold_until).getTime() : null,
        isCorporate: walletOwner.rows[0]?.business_id != null,
      };
    });
  }

  private async bumpCounters(tx: Tx, cmd: TransferCommand, totalDebit: Kobo): Promise<void> {
    const kinds: Array<[string, string]> = [['TIER_OUTFLOW', 'current_date']];
    if (cmd.cashChannel) {
      kinds.push(['CASH_WEEKLY', `date_trunc('week', now())::date`]);
      if (cmd.cashChannel === 'ATM') kinds.push(['ATM_DAILY', 'current_date']);
    }
    kinds.push(['DEVICE_NEW', 'current_date']);

    for (const [kind, dateExpr] of kinds) {
      await tx.query(
        `INSERT INTO daily_limit_counters (user_id, counter_date, counter_kind, used_kobo)
         VALUES ($1, ${dateExpr}, $2, $3)
         ON CONFLICT (user_id, counter_date, counter_kind)
         DO UPDATE SET used_kobo = daily_limit_counters.used_kobo + $3`,
        [cmd.userId, kind, totalDebit.toString()],
      );
    }
    await tx.query(
      `UPDATE wallets SET daily_outflow_used_kobo = daily_outflow_used_kobo + $2,
                          daily_outflow_date = current_date
        WHERE id = $1`,
      [cmd.walletId, totalDebit.toString()],
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────────────

  /** Persist the terminal result so later retries REPLAY it instead of colliding. */
  private async finalizeIdempotency(cmd: TransferCommand, result: TransferResult): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `UPDATE api_idempotency_keys
            SET state = 'COMPLETED', response_status = 201, response_body = $3, completed_at = now()
          WHERE user_id = $1 AND endpoint = 'transfers.initiate' AND idempotency_key = $2`,
        [cmd.userId, cmd.idempotencyKey, JSON.stringify(result)],
      );
    });
  }

  /** Drop a stuck IN_PROGRESS key after an error so the client may retry. */
  private async releaseIdempotency(cmd: TransferCommand): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `DELETE FROM api_idempotency_keys
          WHERE user_id = $1 AND endpoint = 'transfers.initiate' AND idempotency_key = $2
            AND state = 'IN_PROGRESS'`,
        [cmd.userId, cmd.idempotencyKey],
      );
    });
  }

  private async registerIdempotency(cmd: TransferCommand): Promise<TransferResult | null> {
    const requestHash = createHash('sha256')
      .update(`${cmd.walletId}:${cmd.amountKobo}:${cmd.destinationAccountNumber}:${cmd.destinationBankCode}`)
      .digest('hex');
    return this.db.withTransaction(async (tx) => {
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO api_idempotency_keys (idempotency_key, user_id, endpoint, request_hash, state)
         VALUES ($1, $2, 'transfers.initiate', $3, 'IN_PROGRESS')
         ON CONFLICT (user_id, endpoint, idempotency_key) DO NOTHING
         RETURNING id`,
        [cmd.idempotencyKey, cmd.userId, requestHash],
      );
      if (inserted.rows.length === 0) {
        const existing = await tx.query<{ request_hash: string; state: string; response_body: Record<string, unknown> | null }>(
          `SELECT request_hash, state, response_body FROM api_idempotency_keys
            WHERE user_id = $1 AND endpoint = 'transfers.initiate' AND idempotency_key = $2`,
          [cmd.userId, cmd.idempotencyKey],
        );
        const row = existing.rows[0];
        if (!row) throw new IdempotencyInProgressError();
        if (row.request_hash !== requestHash) throw new IdempotencyConflictError();
        if (row.state === 'COMPLETED' && row.response_body) {
          return row.response_body as unknown as TransferResult;
        }
        throw new IdempotencyInProgressError();
      }
      return null;
    });
  }

  private async markStatus(transferId: string, status: string, providerReference?: string): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `UPDATE transfers SET status = $2, provider_reference = COALESCE($3, provider_reference) WHERE id = $1`,
        [transferId, status, providerReference ?? null],
      );
    });
  }

  private async requireSystemAccount(tx: Tx, code: string): Promise<{ id: string }> {
    const res = await tx.query<{ id: string }>(
      `SELECT id FROM ledger_accounts WHERE account_code = $1`,
      [code],
    );
    if (res.rows.length === 0) throw new ValidationError(`System account ${code} not seeded`);
    return res.rows[0];
  }

  private newReference(): string {
    return `PAY-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  }
}
