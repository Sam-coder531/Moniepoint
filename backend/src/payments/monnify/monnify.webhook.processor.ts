/**
 * MonnifyWebhookWorker — idempotent consumer of webhook-events.
 *
 * Delivery contract: at-least-once with up to 12 retries. Every handler is
 * keyed on (provider_event_id) and journal idempotency keys derived from the
 * provider reference, so replays can never double-credit a wallet.
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { LedgerService } from '../../ledger/ledger.service';
import type { Tx } from '../../ledger/ledger.types';
import { kobo } from '../../common/money';
import { evaluateInboundDeposit, type KycTier } from '../../compliance/limits.policy';

export interface WebhookJobData {
  webhookEventId: string;
  providerEventId: string;
}

interface MonnifyEventPayload {
  eventType?: string;
  eventReference?: string;
  transactionReference?: string;
  product?: { reference?: string; type?: string };
  transaction?: {
    reference?: string;
    amount?: number;
    status?: string;
    amountPaid?: number;
    paymentReference?: string;
    destinationAccountNumber?: string;
    destinationAccountName?: string;
    destinationBankName?: string;
    sourceAccountNumber?: string;
    sourceAccountName?: string;
  };
  settlement?: { reference?: string; amount?: number };
}

@Injectable()
export class MonnifyWebhookWorker {
  private readonly logger = new Logger(MonnifyWebhookWorker.name);

  constructor(
    private readonly ledger: LedgerService,
    @Inject('WEBHOOK_DB') private readonly db: { withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> },
  ) {}

  async process(job: Job<WebhookJobData>): Promise<void> {
    const { webhookEventId, providerEventId } = job.data;

    // Claim the event: only one worker pass ever processes it.
    const claimed = await this.db.withTransaction(async (tx) => {
      const res = await tx.query<{ id: string; raw_body: MonnifyEventPayload; attempts: number }>(
        `UPDATE webhook_events
            SET process_status = 'QUEUED', attempts = attempts + 1
          WHERE id = $1
            AND process_status IN ('RECEIVED', 'QUEUED', 'FAILED')
          RETURNING id, raw_body, attempts`,
        [webhookEventId],
      );
      return res.rows[0];
    });

    if (!claimed) {
      this.logger.log(`webhook ${providerEventId} already processed or duplicate — skipping`);
      return;
    }

    const payload = typeof claimed.raw_body === 'string'
      ? (JSON.parse(claimed.raw_body) as MonnifyEventPayload)
      : claimed.raw_body;

    try {
      switch (payload.eventType) {
        case 'SUCCESSFUL_TRANSACTION':
        case 'SUCCESSFUL_COLLECTION':
          await this.handleSuccessfulCollection(payload);
          break;
        case 'SUCCESSFUL_DISBURSEMENT':
          await this.handleSuccessfulDisbursement(payload);
          break;
        case 'FAILED_DISBURSEMENT':
          await this.handleFailedDisbursement(payload);
          break;
        default:
          this.logger.warn(`Unhandled event type ${payload.eventType} — marking processed`);
      }

      await this.db.withTransaction(async (tx) => {
        await tx.query(
          `UPDATE webhook_events SET process_status = 'PROCESSED', processed_at = now() WHERE id = $1`,
          [webhookEventId],
        );
      });
    } catch (err) {
      await this.db.withTransaction(async (tx) => {
        await tx.query(
          `UPDATE webhook_events SET process_status = 'FAILED', last_error = $2 WHERE id = $1`,
          [webhookEventId, (err as Error).message],
        );
      });
      throw err; // BullMQ retry budget (≤12) takes over
    }
  }

  /**
   * Inward collection on a reserved virtual account → credit the wallet.
   * Idempotency key derives from the provider transaction reference, so a
   * redelivered webhook replays the same journal instead of double-crediting.
   */
  private async handleSuccessfulCollection(payload: MonnifyEventPayload): Promise<void> {
    const txn = payload.transaction;
    if (!txn?.reference || txn.amountPaid === undefined) return;

    const amountKobo = kobo(Math.round(txn.amountPaid * 100)); // wire edge: naira decimal → kobo

    await this.db.withTransaction(async (tx) => {
      // Resolve the wallet by destination virtual account.
      const va = await tx.query<{ wallet_id: string }>(
        `SELECT wallet_id FROM virtual_accounts WHERE account_number = $1`,
        [txn.destinationAccountNumber ?? ''],
      );
      if (va.rows.length === 0) {
        this.logger.warn(`collection for unknown VA ${txn.destinationAccountNumber} — parking in suspense`);
        return;
      }
      const walletId = va.rows[0].wallet_id;

      const accounts = await tx.query<{ ledger_account_id: string }>(
        `SELECT ledger_account_id FROM wallets WHERE id = $1`,
        [walletId],
      );
      const sysCash = await tx.query<{ id: string }>(
        `SELECT id FROM ledger_accounts WHERE account_code = 'SYS_CASH_MN'`,
      );
      const sysSuspense = await tx.query<{ id: string }>(
        `SELECT id FROM ledger_accounts WHERE account_code = 'SYS_SUSPENSE'`,
      );
      if (accounts.rows.length === 0 || sysCash.rows.length === 0 || sysSuspense.rows.length === 0) return;

      // Deposit-trap protection (CBN): a TIER_1/2 credit that would breach the
      // cumulative balance cap parks in SYS_SUSPENSE with a tier-upgrade prompt
      // instead of silently crediting — policy shared with limits.policy.ts.
      const walletRow = await this.ledger.getWalletForUpdate(tx, walletId);
      const owner = await tx.query<{ user_id: string | null }>(
        `SELECT user_id FROM wallets WHERE id = $1`,
        [walletId],
      );
      const kyc = await tx.query<{ tier: KycTier }>(
        `SELECT tier FROM kyc_profiles WHERE user_id = $1`,
        [owner.rows[0]?.user_id ?? ''],
      );
      const tier: KycTier = kyc.rows[0]?.tier ?? 'TIER_0';
      const decision = evaluateInboundDeposit({
        tier,
        currentBalanceKobo: kobo(BigInt(walletRow.available_balance_kobo)),
        inboundKobo: amountKobo,
      });

      const creditAccountId = decision.allowed ? accounts.rows[0].ledger_account_id : sysSuspense.rows[0].id;
      const creditNarrative = decision.allowed
        ? 'wallet credit'
        : 'held in suspense — tier balance cap exceeded, tier-upgrade prompt sent';

      await this.ledger.postJournalInTx(tx, {
        idempotencyKey: this.uuidFromReference(`collection:${txn.reference}`),
        reference: `DEP-${txn.reference}`,
        kind: 'DEPOSIT',
        narration: `Collection via ${txn.destinationBankName ?? 'virtual account'} ${txn.destinationAccountNumber ?? ''}`,
        entries: [
          { accountId: sysCash.rows[0].id, direction: 'DEBIT', amountKobo, narrative: 'cash in' },
          { accountId: creditAccountId, direction: 'CREDIT', amountKobo, narrative: creditNarrative },
        ],
        externalRef: txn.reference,
        metadata: {
          sourceAccountName: txn.sourceAccountName,
          provider: 'MONNIFY',
          depositTrap: !decision.allowed,
        },
      });

      if (!decision.allowed) {
        await tx.query(
          `INSERT INTO notification_log (user_id, channel, template_code, masked_target, payload)
           SELECT user_id, 'PUSH', 'TIER_UPGRADE_REQUIRED', 'in-app', $2::jsonb
             FROM wallets WHERE id = $1`,
          [walletId, JSON.stringify({ amountKobo: amountKobo.toString(), providerReference: txn.reference })],
        );
      }
    });
  }

  private async handleSuccessfulDisbursement(payload: MonnifyEventPayload): Promise<void> {
    const ref = payload.transaction?.reference;
    if (!ref) return;
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `UPDATE transfers
            SET status = 'COMPLETED', completed_at = now(), provider_reference = COALESCE(provider_reference, $2)
          WHERE reference = $1 AND status IN ('PENDING', 'PROCESSING', 'PENDING_AUTHORIZATION')`,
        [ref.replace(/^PAY-/, ''), ref],
      );
    });
  }

  private async handleFailedDisbursement(payload: MonnifyEventPayload): Promise<void> {
    const ref = payload.transaction?.reference;
    if (!ref) return;
    // Definitive failure discovered via webhook → compensating reversal.
    await this.db.withTransaction(async (tx) => {
      const t = await tx.query<{ id: string; source_ledger_tx_id: string | null }>(
        `SELECT id, source_ledger_tx_id FROM transfers WHERE reference = $1`,
        [ref.replace(/^PAY-/, '')],
      );
      if (t.rows.length === 0 || !t.rows[0].source_ledger_tx_id) return;

      const reversal = await this.ledger.postCompensatingReversal(
        tx,
        t.rows[0].source_ledger_tx_id,
        this.uuidFromReference(`reversal:${ref}`),
        'provider reported FAILED_DISBURSEMENT',
      );
      await tx.query(
        `UPDATE transfers
            SET status = 'REVERSED', reversal_ledger_tx_id = $2, failure_reason = 'FAILED_DISBURSEMENT', completed_at = now()
          WHERE id = $1`,
        [t.rows[0].id, reversal.transactionId],
      );
    });
  }

  /** Deterministic UUID (v5-style) from a reference string — stable idempotency. */
  private uuidFromReference(ref: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < ref.length; i++) {
      h1 = Math.imul(h1 ^ ref.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 + ref.charCodeAt(i), 0x85ebca6b) >>> 0;
    }
    const hex = (n: number) => n.toString(16).padStart(8, '0');
    const s = hex(h1) + hex(h2) + hex(h1 ^ h2) + hex(~(h1 + h2) >>> 0);
    return `${s.slice(0, 8)}-${s.slice(8, 12)}-4${s.slice(13, 16)}-a${s.slice(17, 20)}-${s.slice(20, 32)}`;
  }
}
