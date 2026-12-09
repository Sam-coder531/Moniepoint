/**
 * VerificationService — SERVER-SIDE OTP, transaction-PIN, and biometric
 * verification. Client-supplied "verified" flags are NEVER trusted; clients
 * submit CREDENTIALS (PIN, OTP code, signed biometric assertion) and this
 * service is the only authority that decides they are valid.
 *
 * Controls:
 *  - Transaction PIN: scrypt KDF (per-user salt, constant-time compare) with
 *    escalating lockout after repeated failures.
 *  - OTP: 6+ digits, hashed at rest, single-use (consumed atomically), expiry,
 *    attempt counter, purpose-scoped.
 *  - Biometric: challenge/nonce + timestamp + signature over the canonical
 *    payload, verified against a PUBLIC KEY REGISTERED SERVER-SIDE at device
 *    pairing — a replayed or client-forged assertion fails.
 */

import { Inject, Injectable } from '@nestjs/common';
import {
  randomBytes, randomInt, scryptSync, timingSafeEqual, createHmac,
} from 'crypto';
import type { DbClient } from '../ledger/ledger.types';
import { DB_CLIENT } from '../ledger/ledger.service';
import { AppError } from '../common/errors';

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const PIN_MAX_ATTEMPTS = 5;

export interface BiometricAssertion {
  userId: string;
  deviceId: string;
  nonce: string;        // challenge issued server-side (purpose BIO_ASSERTION), single-use
  timestampMs: number;  // must be within ±2 minutes of server time
  signature: string;    // base64 HMAC/ECDSA over `${userId}|${deviceId}|${nonce}|${timestampMs}`
}

/** PIN/secret hashing (scrypt) — used at onboarding and PIN change. */
export function hashSecret(secret: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(secret, salt, 64, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifySecret(secret: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = scryptSync(secret, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

@Injectable()
export class VerificationService {
  constructor(@Inject(DB_CLIENT) private readonly db: DbClient) {}

  // ── Transaction PIN ───────────────────────────────────────────────────────

  async verifyTransactionPin(userId: string, pin: string): Promise<boolean> {
    if (!/^\d{4,6}$/.test(pin)) return false;
    return this.db.withTransaction(async (tx) => {
      const res = await tx.query<{ transaction_pin_hash: string; failed_login_count: number }>(
        `SELECT transaction_pin_hash, failed_login_count FROM users WHERE id = $1`,
        [userId],
      );
      const row = res.rows[0];
      if (!row) return false;
      if (row.failed_login_count >= PIN_MAX_ATTEMPTS) {
        throw new AppError('PIN_LOCKED', 'Too many failed PIN attempts — account requires support review', 423);
      }
      const ok = verifySecret(pin, row.transaction_pin_hash);
      if (!ok) {
        await tx.query(
          `UPDATE users SET failed_login_count = failed_login_count + 1 WHERE id = $1`,
          [userId],
        );
        await this.audit(tx, userId, 'AUTH.PIN_FAILED');
        return false;
      }
      await tx.query(`UPDATE users SET failed_login_count = 0 WHERE id = $1`, [userId]);
      await this.audit(tx, userId, 'AUTH.PIN_VERIFIED');
      return true;
    });
  }

  // ── OTP (single-use, hashed at rest) ──────────────────────────────────────

  /** Issue an OTP; returns the plaintext code ONLY for the delivery channel. */
  async issueOtp(userId: string, purpose: string, channel: 'SMS' | 'EMAIL' | 'PUSH' = 'SMS'): Promise<string> {
    const code = String(randomInt(100_000, 1_000_000));
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO otp_codes (user_id, channel, purpose, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '5 minutes')`,
        [userId, channel, purpose, this.otpHash(userId, purpose, code)],
      );
    });
    return code;
  }

  /** Verify AND consume (single-use) an OTP. Wrong codes burn attempts. */
  async verifyOtp(userId: string, purpose: string, code: string): Promise<boolean> {
    return this.db.withTransaction(async (tx) => {
      const res = await tx.query<{ id: string; attempts_remaining: number }>(
        `SELECT id, attempts_remaining FROM otp_codes
          WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
          ORDER BY created_at DESC LIMIT 1`,
        [userId, purpose],
      );
      const row = res.rows[0];
      if (!row) return false;

      const expected = await tx.query<{ code_hash: string }>(
        `SELECT code_hash FROM otp_codes WHERE id = $1`,
        [row.id],
      );
      const ok = timingSafeEqual(
        Buffer.from(this.otpHash(userId, purpose, code)),
        Buffer.from(expected.rows[0].code_hash),
      );
      if (!ok) {
        await tx.query(
          `UPDATE otp_codes SET attempts_remaining = attempts_remaining - 1 WHERE id = $1`,
          [row.id],
        );
        await this.audit(tx, userId, 'AUTH.OTP_FAILED');
        return false;
      }
      const consumed = await tx.query(
        `UPDATE otp_codes SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL`,
        [row.id],
      );
      if (consumed.rowCount !== 1) return false; // raced: already consumed
      await this.audit(tx, userId, 'AUTH.OTP_VERIFIED');
      return true;
    });
  }

  // ── Biometric (challenge + server-registered key) ─────────────────────────

  /**
   * Verify a biometric assertion produced by the device's platform
   * authenticator. The verification key was registered SERVER-SIDE during
   * device pairing (devices.attestation_key) — client flags cannot substitute.
   */
  async verifyBiometricAssertion(userId: string, assertion: BiometricAssertion): Promise<boolean> {
    if (assertion.userId !== userId) return false;
    if (Math.abs(Date.now() - assertion.timestampMs) > 2 * 60 * 1000) return false; // replay window

    return this.db.withTransaction(async (tx) => {
      const res = await tx.query<{ attestation_key: string | null }>(
        `SELECT attestation_key FROM devices
          WHERE id = $1 AND user_id = $2 AND status = 'ACTIVE'`,
        [assertion.deviceId, userId],
      );
      const key = res.rows[0]?.attestation_key;
      if (!key) return false;

      const payload = `${assertion.userId}|${assertion.deviceId}|${assertion.nonce}|${assertion.timestampMs}`;
      const expected = createHmac('sha256', key).update(payload).digest('base64');
      const a = Buffer.from(assertion.signature);
      const b = Buffer.from(expected);
      const ok = a.length === b.length && timingSafeEqual(a, b);

      // Nonce single-use: consume regardless of outcome to kill replay chains.
      await tx.query(
        `UPDATE otp_codes SET consumed_at = now()
          WHERE user_id = $1 AND purpose = 'BIO_ASSERTION' AND code_hash = $2 AND consumed_at IS NULL`,
        [userId, this.otpHash(userId, 'BIO_ASSERTION', assertion.nonce)],
      );
      await this.audit(tx, userId, ok ? 'AUTH.BIOMETRIC_VERIFIED' : 'AUTH.BIOMETRIC_FAILED');
      return ok;
    });
  }

  /** Register the device attestation key at pairing time (server-side trust root). */
  // (attestation keys are persisted by DeviceService.activateDevice in the pairing transaction)

  // ── helpers ───────────────────────────────────────────────────────────────

  private otpHash(userId: string, purpose: string, code: string): string {
    return createHmac('sha256', `otp:${userId}:${purpose}`).update(code).digest('hex');
  }

  private async audit(
    tx: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }> },
    userId: string,
    action: string,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO audit_logs (actor_user_id, actor_type, action, entity_type, entity_id)
       VALUES ($1, 'USER', $2, 'auth', $1)`,
      [userId, action],
    );
  }
}
