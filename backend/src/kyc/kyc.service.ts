/**
 * KycService — CBN 3-Tier state machine (2026 rules).
 *
 *   TIER_0 (Unverified)  — phone+email verified; no balances, no transactions.
 *   TIER_1 (Basic)       — BVN or NIN e-verified (NEVER self-declared) + name/DOB/
 *                          phone/address. Caps: ₦50,000/day outflow · ₦300,000 balance.
 *   TIER_2 (Standard)    — BVN AND NIN with name+DOB alignment + unexpired govt
 *                          photo ID + selfie liveness. Caps: ₦200,000/day · ₦500,000.
 *   TIER_3 (Full)        — Tier 2 + proof of address (<3 months) + dual-authorization
 *                          manual approval. Caps: ₦5,000,000+/day (token-upgradable),
 *                          unlimited balance.
 *
 * Downgrades/freezes: NIN revalidation failure, rejected address verification,
 * or a BVN watchlist hit → automated downgrade/PND (see transition reasons).
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import type { DbClient, Tx } from '../ledger/ledger.types';
import { DB_CLIENT } from '../ledger/ledger.service';
import { AppError, ValidationError } from '../common/errors';

export type KycTier = 'TIER_0' | 'TIER_1' | 'TIER_2' | 'TIER_3';
export type TransitionReason =
  | 'BVN_VERIFIED' | 'NIN_VERIFIED' | 'BVN_AND_NIN_VERIFIED' | 'GOVERNMENT_ID_VERIFIED'
  | 'LIVENESS_PASSED' | 'ADDRESS_VERIFIED' | 'DUAL_AUTH_APPROVED'
  | 'NIN_REVALIDATION_FAILED' | 'ADDRESS_REJECTED' | 'BVN_WATCHLIST'
  | 'LEGACY_UNLINKED_FUNDED' | 'MANUAL_ADMIN' | 'LIMIT_TOKEN_UPGRADE';

interface Evidence {
  bvnVerified?: boolean;
  ninVerified?: boolean;
  nameDobAligned?: boolean;          // BVN/NIN name+DOB must align exactly
  governmentIdType?: string;
  governmentIdUnexpired?: boolean;
  livenessPassed?: boolean;
  addressDocWithin90Days?: boolean;
  dualAuthApprovedBy?: string;       // admin user id
  bvnFromOfficialDb?: boolean;       // e-verification, never self-declared
  ageAtLeast18?: boolean;
}

const TIER_ORDER: Record<KycTier, number> = { TIER_0: 0, TIER_1: 1, TIER_2: 2, TIER_3: 3 };

/** What each tier requires. `anyOf` = at least one path suffices. */
const TIER_REQUIREMENTS: Record<Exclude<KycTier, 'TIER_0'>, { allOf: Array<keyof Evidence>; anyOf?: Array<keyof Evidence> }> = {
  TIER_1: { allOf: ['bvnFromOfficialDb', 'ageAtLeast18'], anyOf: ['bvnVerified', 'ninVerified'] },
  TIER_2: { allOf: ['bvnVerified', 'ninVerified', 'nameDobAligned', 'governmentIdUnexpired', 'livenessPassed'] },
  TIER_3: { allOf: ['addressDocWithin90Days', 'dualAuthApprovedBy'] },
};

@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);

  constructor(@Inject(DB_CLIENT) private readonly db: DbClient) {}

  /**
   * Evaluate + apply an upgrade transition. Transitions only move UP one tier
   * at a time; evidence is validated against the CBN requirement matrix.
   */
  async upgradeTier(userId: string, targetTier: KycTier, evidence: Evidence, actorUserId?: string): Promise<KycTier> {
    return this.db.withTransaction(async (tx) => {
      const current = await this.getProfile(tx, userId);
      const currentTier = current.tier as KycTier;

      if (TIER_ORDER[targetTier] !== TIER_ORDER[currentTier] + 1) {
        throw new ValidationError(
          `Illegal tier transition ${currentTier} → ${targetTier}: upgrades advance exactly one tier`,
        );
      }

      this.assertEvidence(targetTier, evidence);

      await tx.query(
        `UPDATE kyc_profiles
            SET tier = $2,
                status = 'VERIFIED',
                tier_upgraded_at = now(),
                bvn_verified_at = COALESCE(bvn_verified_at, CASE WHEN $3 THEN now() END),
                nin_verified_at = COALESCE(nin_verified_at, CASE WHEN $4 THEN now() END),
                liveness_check_passed_at = COALESCE(liveness_check_passed_at, CASE WHEN $5 THEN now() END),
                dual_auth_approved_by = COALESCE($6::uuid, dual_auth_approved_by),
                dual_auth_approved_at = COALESCE(dual_auth_approved_at, CASE WHEN $6::uuid IS NOT NULL THEN now() END)
          WHERE user_id = $1`,
        [
          userId,
          targetTier,
          evidence.bvnVerified ?? false,
          evidence.ninVerified ?? false,
          evidence.livenessPassed ?? false,
          evidence.dualAuthApprovedBy ?? null,
        ],
      );

      await this.recordTransition(tx, userId, currentTier, targetTier, this.reasonFor(targetTier), actorUserId, evidence);
      this.logger.log(`user ${userId}: ${currentTier} → ${targetTier}`);
      return targetTier;
    });
  }

  /**
   * Automated downgrade/freeze workflow — NIN revalidation failure, rejected
   * address doc, or BVN watchlist hit. Downgrades move the user to the highest
   * tier their REMAINING evidence supports and mark the profile accordingly.
   */
  async downgradeOrFreeze(
    userId: string,
    reason: 'NIN_REVALIDATION_FAILED' | 'ADDRESS_REJECTED' | 'BVN_WATCHLIST' | 'LEGACY_UNLINKED_FUNDED',
  ): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      const current = await this.getProfile(tx, userId);

      if (reason === 'BVN_WATCHLIST') {
        await tx.query(
          `UPDATE kyc_profiles SET status = 'WATCHLIST_HOLD' WHERE user_id = $1`,
          [userId],
        );
        await tx.query(
          `INSERT INTO watchlist_entries (user_id, reason, risk_score, source, hold_until)
           VALUES ($1, 'BVN_WATCHLIST_HIT', 90, 'RISK_ENGINE', now() + INTERVAL '24 hours')`,
          [userId],
        );
      } else if (reason === 'LEGACY_UNLINKED_FUNDED') {
        // Post No Debit/Credit on any legacy unlinked funded account.
        await tx.query(
          `UPDATE wallets SET status = 'PND' WHERE user_id = $1 AND status = 'ACTIVE'`,
          [userId],
        );
        await tx.query(
          `UPDATE kyc_profiles SET status = 'FROZEN' WHERE user_id = $1`,
          [userId],
        );
      } else {
        const demoted = reason === 'NIN_REVALIDATION_FAILED' ? 'TIER_1' : 'TIER_2';
        const newTier = TIER_ORDER[current.tier as KycTier] > TIER_ORDER[demoted] ? demoted : current.tier;
        await tx.query(
          `UPDATE kyc_profiles
              SET tier = $2, status = 'REVALIDATION_FAILED',
                  nin_verified_at = CASE WHEN $3 THEN NULL ELSE nin_verified_at END,
                  address_verified_at = CASE WHEN $3 THEN NULL ELSE address_verified_at END
            WHERE user_id = $1`,
          [userId, newTier, reason === 'NIN_REVALIDATION_FAILED'],
        );
        await this.recordTransition(tx, userId, current.tier, newTier, reason, undefined, {});
      }
    });
  }

  /** NIN revalidation cron hook — flags stale profiles for the downgrade path. */
  async markRevalidationDue(userId: string): Promise<void> {
    await this.db.withTransaction(async (tx) =>
      tx.query(
        `UPDATE kyc_profiles SET next_revalidation_due = current_date + 365, last_revalidation_at = now()
          WHERE user_id = $1`,
        [userId],
      ),
    );
  }

  // ─────────────────────────────────────────────────────────────────────────

  private assertEvidence(tier: KycTier, evidence: Evidence): void {
    const req = TIER_REQUIREMENTS[tier as Exclude<KycTier, 'TIER_0'>];
    if (!req) throw new ValidationError(`TIER_0 requires no evidence`);

    for (const key of req.allOf) {
      const value = evidence[key];
      if (value === undefined || value === false || value === null) {
        throw new AppError('KYC_EVIDENCE_MISSING', `Missing required evidence '${key}' for ${tier}`, 422, { key, tier });
      }
    }
    if (req.anyOf && !req.anyOf.some((key) => Boolean(evidence[key]))) {
      throw new AppError(
        'KYC_EVIDENCE_MISSING',
        `${tier} requires at least one of: ${req.anyOf.join(', ')}`,
        422,
        { anyOf: req.anyOf },
      );
    }
    if (tier === 'TIER_2' && evidence.nameDobAligned === false) {
      throw new AppError('KYC_NAME_DOB_MISMATCH', 'BVN and NIN name/DOB must align exactly for TIER_2', 422);
    }
    if (tier !== 'TIER_0' && evidence.ageAtLeast18 === false) {
      throw new AppError('KYC_UNDERAGE', 'Minimum age for BVN onboarding is 18', 422);
    }
  }

  private reasonFor(tier: KycTier): TransitionReason {
    switch (tier) {
      case 'TIER_1': return 'BVN_VERIFIED';
      case 'TIER_2': return 'BVN_AND_NIN_VERIFIED';
      case 'TIER_3': return 'DUAL_AUTH_APPROVED';
      default: return 'MANUAL_ADMIN';
    }
  }

  private async getProfile(tx: Tx, userId: string): Promise<{ tier: string; status: string }> {
    const res = await tx.query<{ tier: string; status: string }>(
      `SELECT tier, status FROM kyc_profiles WHERE user_id = $1`,
      [userId],
    );
    if (res.rows.length === 0) throw new ValidationError('KYC profile not found');
    return res.rows[0];
  }

  private async recordTransition(
    tx: Tx,
    userId: string,
    from: string,
    to: string,
    reason: TransitionReason,
    actorUserId?: string,
    metadata: object = {},
  ): Promise<void> {
    await tx.query(
      `INSERT INTO kyc_tier_transitions (user_id, from_tier, to_tier, reason, actor_user_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId, from, to, reason, actorUserId ?? null, JSON.stringify(metadata)],
    );
    await tx.query(
      `INSERT INTO audit_logs (actor_user_id, actor_type, action, entity_type, entity_id, after_state)
       VALUES ($1, 'SYSTEM', 'KYC.TIER_TRANSITION', 'kyc_profile', $2, $3)`,
      [actorUserId ?? null, userId, JSON.stringify({ from, to, reason })],
    );
  }
}
