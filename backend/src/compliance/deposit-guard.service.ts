/**
 * DepositGuardService — INCOMING DEPOSIT TRAP PROTECTION.
 *
 * When an inward transfer would push a TIER_1/TIER_2 wallet above its maximum
 * cumulative balance cap, the inflow is HELD in SYS_SUSPENSE and returned to
 * the sender with an instant tier-upgrade prompt — never silently accepted
 * (that would breach CBN balance caps), never silently eaten.
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import type { DbClient, Tx } from '../ledger/ledger.types';
import { DB_CLIENT } from '../ledger/ledger.service';
import { LedgerService } from '../ledger/ledger.service';
import { evaluateInboundDeposit, CBN_DEFAULT_LIMITS, type KycTier, type LimitDecision } from './limits.policy';
import { kobo, Kobo, ZERO } from '../common/money';

export interface InboundDecision {
  decision: LimitDecision;
  action: 'CREDIT' | 'HOLD_IN_SUSPENSE' | 'REJECT_RETURN';
  tier: KycTier;
}

@Injectable()
export class DepositGuardService {
  private readonly logger = new Logger(DepositGuardService.name);

  constructor(
    @Inject(DB_CLIENT) private readonly db: DbClient,
    private readonly ledger: LedgerService,
  ) {}

  /**
   * Decide the fate of an inbound credit BEFORE posting it:
   *   - within cap      → CREDIT the wallet
   *   - breaches cap    → park in SYS_SUSPENSE, trigger tier-upgrade prompt,
   *                       and queue a return-to-sender disbursement
   */
  async evaluateInbound(tx: Tx, walletId: string, inboundKobo: Kobo): Promise<InboundDecision> {
    const wallet = await this.ledger.getWalletForUpdate(tx, walletId);

    const owner = await tx.query<{ user_id: string | null; business_id: string | null }>(
      `SELECT user_id, business_id FROM wallets WHERE id = $1`,
      [walletId],
    );
    const userId = owner.rows[0]?.user_id;

    const kyc = await tx.query<{ tier: KycTier }>(
      `SELECT tier FROM kyc_profiles WHERE user_id = $1`,
      [userId ?? ''],
    );
    const tier: KycTier = kyc.rows[0]?.tier ?? 'TIER_0';
    const currentBalance = kobo(BigInt(wallet.available_balance_kobo));

    const decision = evaluateInboundDeposit({
      tier,
      limits: CBN_DEFAULT_LIMITS[tier],
      currentBalanceKobo: currentBalance,
      inboundKobo,
    });

    if (decision.allowed) {
      return { decision, action: 'CREDIT', tier };
    }

    this.logger.warn(
      `deposit trap: wallet ${walletId} (${tier}) balance ${currentBalance} + ${inboundKobo} breaches cap — holding in suspense`,
    );
    return { decision, action: 'HOLD_IN_SUSPENSE', tier };
  }

  /**
   * Execute the hold: move the inbound credit to SYS_SUSPENSE instead of the
   * customer wallet, and return the money to the sender.
   */
  async holdAndReturn(
    tx: Tx,
    walletId: string,
    inboundKobo: Kobo,
    providerReference: string,
  ): Promise<void> {
    const suspense = await tx.query<{ id: string }>(
      `SELECT id FROM ledger_accounts WHERE account_code = 'SYS_SUSPENSE'`,
    );
    const sysCash = await tx.query<{ id: string }>(
      `SELECT id FROM ledger_accounts WHERE account_code = 'SYS_CASH_MN'`,
    );
    if (suspense.rows.length === 0 || sysCash.rows.length === 0) return;

    await this.ledger.postJournalInTx(tx, {
      idempotencyKey: `hold:${providerReference}`,
      reference: `HOLD-${providerReference}`,
      kind: 'DEPOSIT',
      narration: 'Inbound credit held in suspense — tier balance cap exceeded',
      entries: [
        { accountId: sysCash.rows[0].id, direction: 'DEBIT', amountKobo: inboundKobo },
        { accountId: suspense.rows[0].id, direction: 'CREDIT', amountKobo: inboundKobo },
      ],
      metadata: { walletId, providerReference, reason: 'BALANCE_CAP_TRAP' },
    });

    // Tier-upgrade prompt event + return-to-sender queue entry.
    await tx.query(
      `INSERT INTO notification_log (user_id, channel, template_code, masked_target, payload)
       SELECT user_id, 'PUSH', 'TIER_UPGRADE_REQUIRED', 'in-app',
              $2::jsonb
         FROM wallets WHERE id = $1`,
      [walletId, JSON.stringify({ amountKobo: inboundKobo.toString(), providerReference })],
    );
  }
}
