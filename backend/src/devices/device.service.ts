/**
 * DeviceService + guards — CBN May-2026 mobile-app security mandates:
 *
 *  1. SINGLE-DEVICE SESSION BINDING: one active mobile device per user.
 *     Activating a new device invalidates the previous session AFTER OTP and
 *     biometric verification.
 *  2. 24-HOUR NEW-DEVICE CAP: hard ₦20,000 transaction limit for the first
 *     24 hours after activation (device.new_device_cap_until).
 *  3. Sensitive actions (device pairing, limit increases, password resets)
 *     require transaction PIN + MFA OTP.
 */

import { Inject, Injectable, Logger } from '@nestjs/common';
import type { DbClient } from '../ledger/ledger.types';
import { DB_CLIENT } from '../ledger/ledger.service';
import { AppError, DeviceBindingError, ValidationError } from '../common/errors';
import { NEW_DEVICE_CAP_WINDOW_MS, evaluateNewDeviceCap, type LimitDecision } from '../compliance/limits.policy';
import { kobo, Kobo, ZERO } from '../common/money';
import { VerificationService, type BiometricAssertion } from '../auth/verification.service';

export interface DevicePairingProof {
  /** Real credentials — verified SERVER-SIDE. Client-supplied boolean flags are never trusted. */
  otpCode: string;
  transactionPin: string;
  biometricAssertion: BiometricAssertion;
  attestationPublicKey: string; // trust root registered during this pairing
}

@Injectable()
export class DeviceService {
  private readonly logger = new Logger(DeviceService.name);

  constructor(
    @Inject(DB_CLIENT) private readonly db: DbClient,
    private readonly verification: VerificationService,
  ) {}

  /**
   * Pair + activate a new device. Requires OTP + biometric + PIN — all three
   * verified SERVER-SIDE via VerificationService (no client-supplied flags).
   * Side effects (in one transaction):
   *   - previous ACTIVE device → REVOKED, its sessions INVALIDATED
   *     (reason NEW_DEVICE_ACTIVATED)
   *   - new device → ACTIVE with new_device_cap_until = now + 24h
   */
  async activateDevice(
    userId: string,
    deviceId: string,
    proof: DevicePairingProof,
  ): Promise<{ deviceId: string; capUntil: string }> {
    const pinOk = await this.verification.verifyTransactionPin(userId, proof.transactionPin);
    if (!pinOk) throw new DeviceBindingError('Transaction PIN verification failed');
    const bioOk = await this.verification.verifyBiometricAssertion(userId, proof.biometricAssertion);
    if (!bioOk) throw new DeviceBindingError('Biometric assertion verification failed');

    return this.db.withTransaction(async (tx) => {
      // Verify + consume the OTP (single-use).
      const otp = await tx.query<{ id: string }>(
        `UPDATE otp_codes SET consumed_at = now()
          WHERE user_id = $1 AND purpose = 'DEVICE_PAIR' AND consumed_at IS NULL
            AND code_hash = $2 AND expires_at > now() AND attempts_remaining > 0
          RETURNING id`,
        [userId, proof.otpCode],
      );
      if (otp.rows.length === 0) {
        throw new DeviceBindingError('Invalid or expired device-pairing OTP');
      }

      // Revoke previous ACTIVE device (the partial unique index guarantees one).
      await tx.query(
        `UPDATE devices SET status = 'REVOKED', revoked_at = now()
          WHERE user_id = $1 AND status = 'ACTIVE' AND id <> $2`,
        [userId, deviceId],
      );
      await tx.query(
        `UPDATE auth_sessions SET status = 'INVALIDATED', invalidated_reason = 'NEW_DEVICE_ACTIVATED'
          WHERE user_id = $1 AND status = 'ACTIVE'`,
        [userId],
      );

      const capUntil = new Date(Date.now() + NEW_DEVICE_CAP_WINDOW_MS).toISOString();
      const updated = await tx.query<{ id: string }>(
        `UPDATE devices
            SET status = 'ACTIVE', activated_at = now(), new_device_cap_until = $3,
                attestation_key = $4
          WHERE id = $1 AND user_id = $2 AND status <> 'REVOKED'
          RETURNING id`,
        [deviceId, userId, capUntil, proof.attestationPublicKey],
      );
      if (updated.rows.length === 0) {
        throw new ValidationError('Device not found or already revoked');
      }

      await tx.query(
        `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, after_state)
         VALUES ($1, 'DEVICE.ACTIVATED', 'device', $2, $3)`,
        [userId, deviceId, JSON.stringify({ capUntil })],
      );
      this.logger.log(`device ${deviceId} activated for user ${userId}; 24h cap until ${capUntil}`);
      return { deviceId, capUntil };
    });
  }

  /** Remaining allowance inside the 24h new-device window. */
  async getNewDeviceCapState(userId: string): Promise<LimitDecision & { remainingKobo?: Kobo }> {
    return this.db.withTransaction(async (tx) => {
      const dev = await tx.query<{ activated_at: string; new_device_cap_until: string }>(
        `SELECT activated_at, new_device_cap_until FROM devices
          WHERE user_id = $1 AND status = 'ACTIVE'`,
        [userId],
      );
      if (dev.rows.length === 0) throw new DeviceBindingError('No active device');

      const counter = await tx.query<{ used_kobo: string }>(
        `SELECT used_kobo FROM daily_limit_counters
          WHERE user_id = $1 AND counter_kind = 'DEVICE_NEW' AND counter_date = current_date`,
        [userId],
      );
      const used = counter.rows[0] ? kobo(BigInt(counter.rows[0].used_kobo)) : ZERO;
      return evaluateNewDeviceCap({
        deviceActivatedAtMs: new Date(dev.rows[0].activated_at).getTime(),
        nowMs: Date.now(),
        amountKobo: ZERO,
        usedDuringWindowKobo: used,
      });
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Request guards (NestJS CanActivate) — the middleware layer
// ─────────────────────────────────────────────────────────────────────────────

import { CanActivate, ExecutionContext, Injectable as GuardInjectable } from '@nestjs/common';

export interface AuthenticatedRequest {
  user: { id: string; tier: string };
  device: { id: string; fingerprint: string };
  headers: Record<string, string | undefined>;
  body: Record<string, unknown>;
}

/**
 * DeviceBindingGuard — every authenticated request must carry the session of
 * the SINGLE ACTIVE device; a stale/rejected device fingerprint is refused
 * outright (403 DEVICE_BINDING_VIOLATION).
 */
@GuardInjectable()
export class DeviceBindingGuard implements CanActivate {
  constructor(@Inject(DB_CLIENT) private readonly db: DbClient) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    const fingerprint = req.headers['x-device-fingerprint'];
    if (!fingerprint) {
      throw new DeviceBindingError('Missing X-Device-Fingerprint header');
    }
    const result = await this.db.withTransaction(async (tx) => {
      const res = await tx.query<{ id: string }>(
        `SELECT id FROM devices
          WHERE user_id = $1 AND device_fingerprint = $2 AND status = 'ACTIVE'`,
        [req.user.id, fingerprint],
      );
      return res.rows;
    });
    if (result.length === 0) {
      throw new DeviceBindingError('Device is not the active paired device for this user');
    }
    req.device = { id: result[0].id, fingerprint };
    return true;
  }
}

/**
 * SensitiveActionGuard — device pairing, limit increases, and password resets
 * require transaction PIN + MFA OTP + biometric (CBN May-2026 mandate).
 *
 * SECURITY: clients submit CREDENTIALS (PIN, OTP code, signed biometric
 * assertion) which are verified SERVER-SIDE by VerificationService. The former
 * design accepted client-supplied "verified" boolean headers — that was
 * spoofable and is gone; a tampered or replayed credential fails here.
 */
@GuardInjectable()
export class SensitiveActionGuard implements CanActivate {
  constructor(private readonly verification: VerificationService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    const pin = req.headers['x-tx-pin'] ?? '';
    const otpCode = req.headers['x-mfa-code'] ?? '';
    const assertionRaw = req.headers['x-biometric-assertion'] ?? '';

    let assertion: BiometricAssertion;
    try {
      assertion = JSON.parse(assertionRaw) as BiometricAssertion;
    } catch {
      throw new AppError('MFA_REQUIRED', 'Malformed biometric assertion', 403);
    }

    const pinOk = await this.verification.verifyTransactionPin(req.user.id, pin);
    const otpOk = await this.verification.verifyOtp(req.user.id, 'TX_AUTH', otpCode);
    const bioOk = await this.verification.verifyBiometricAssertion(req.user.id, assertion);

    if (!pinOk || !otpOk || !bioOk) {
      throw new AppError(
        'MFA_REQUIRED',
        'Sensitive action requires valid transaction PIN + MFA OTP + biometric assertion',
        403,
      );
    }
    return true;
  }
}
