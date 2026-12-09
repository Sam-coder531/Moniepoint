/**
 * TsqWorker — Transaction Status Query polling for stuck transfers.
 *
 * Backoff schedule: 30s → 2m → 5m → 15m, capped at 15m for 24h. Terminal
 * provider states settle (COMPLETED) or compensate (REVERSED). Anything still
 * indeterminate after the polling horizon is escalated to the reconciliation
 * worker, which queries the provider settlement report before forcing a
 * decision — we NEVER reverse money whose fate is unknown.
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { LedgerService } from '../ledger/ledger.service';
import type { DbClient, Tx } from '../ledger/ledger.types';
import type { PaymentRailAdapter } from '../payments/payment-rail.adapter';
import { PAYMENT_ADAPTER } from './transfer-orchestrator.service';
import { TransferOrchestrator } from './transfer-orchestrator.service';
import { deterministicUuid } from '../common/uuid';

export interface TsqJobData {
  transferId: string;
  providerReference: string;
  attempt: number;
}

const BACKOFF_SECONDS = [30, 120, 300, 900];
const MAX_POLLING_SECONDS = 24 * 60 * 60;

@Injectable()
export class TsqWorker {
  private readonly logger = new Logger(TsqWorker.name);

  constructor(
    private readonly ledger: LedgerService,
    private readonly orchestrator: TransferOrchestrator,
    @Inject('DB_CLIENT') private readonly db: DbClient,
    @Inject(PAYMENT_ADAPTER) private readonly adapter: PaymentRailAdapter,
    @Inject('TSQ_SCHEDULER') private readonly scheduler: {
      schedule(transferId: string, providerReference: string, attempt: number, delaySeconds: number): Promise<void>;
    },
  ) {}

  async process(job: Job<TsqJobData>): Promise<void> {
    const { transferId, providerReference, attempt } = job.data;

    const transfer = await this.db.withTransaction(async (tx) =>
      tx.query<{ id: string; reference: string; status: string; source_ledger_tx_id: string | null; created_at: string }>(
        `SELECT id, reference, status, source_ledger_tx_id, created_at FROM transfers WHERE id = $1`,
        [transferId],
      ),
    );
    const row = transfer.rows[0];
    if (!row || ['COMPLETED', 'REVERSED', 'FAILED'].includes(row.status)) return; // terminal

    const result = await this.adapter.transactionStatusQuery(providerReference);

    if (result.status === 'COMPLETED') {
      await this.orchestrator.settle(transferId, row.source_ledger_tx_id ?? '', result.providerReference);
      this.logger.log(`TSQ resolved ${row.reference} → COMPLETED`);
      return;
    }

    if (result.status === 'FAILED') {
      // Terminal failure confirmed by TSQ → compensating reversal restores the wallet.
      await this.db.withTransaction(async (tx: Tx) => {
        const reversal = await this.ledger.postCompensatingReversal(
          tx,
          row.source_ledger_tx_id ?? '',
          deterministicUuid(`tsq-rvsl:${row.reference}`),
          result.failureReason ?? 'TSQ reported FAILED',
        );
        await tx.query(
          `UPDATE transfers SET status = 'REVERSED', reversal_ledger_tx_id = $2,
                                failure_reason = $3, completed_at = now() WHERE id = $1`,
          [transferId, reversal.transactionId, result.failureReason ?? 'TSQ FAILED'],
        );
      });
      this.logger.log(`TSQ resolved ${row.reference} → FAILED, reversed`);
      return;
    }

    // Still PENDING/PROCESSING at the provider.
    const elapsedSec = (Date.now() - new Date(row.created_at).getTime()) / 1000;
    if (elapsedSec > MAX_POLLING_SECONDS) {
      await this.db.withTransaction(async (tx) =>
        tx.query(
          `UPDATE transfers SET status = 'ON_HOLD', failure_reason = 'TSQ horizon exhausted — escalated to reconciliation'
            WHERE id = $1`,
          [transferId],
        ),
      );
      this.logger.warn(`TSQ horizon exhausted for ${row.reference} — escalated to reconciliation`);
      return;
    }

    const delaySec = BACKOFF_SECONDS[Math.min(attempt, BACKOFF_SECONDS.length - 1)];
    await this.scheduler.schedule(transferId, providerReference, attempt + 1, delaySec);
  }
}
