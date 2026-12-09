/**
 * Server-side MFA — VerificationService behaviour.
 *
 * The critical security property: PIN/OTP/biometric validity is decided
 * SERVER-SIDE from real credentials. Client-supplied "verified" flags are no
 * longer read anywhere; a forged flag cannot pass a guard or pair a device.
 */
import {
  VerificationService,
  hashSecret,
  verifySecret,
  type BiometricAssertion,
} from '../src/auth/verification.service';
import { createHmac } from 'crypto';

interface Row { [k: string]: unknown }

/** Minimal in-memory DbClient exercising the exact SQL the service issues. */
class MemoryDb {
  users = new Map<string, Row>();
  otps: Row[] = [];
  devices = new Map<string, Row>();
  audits: Row[] = [];

  async withTransaction<T>(fn: (tx: this) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async query(sql: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount: number }> {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT transaction_pin_hash')) {
      const u = this.users.get(params[0] as string);
      return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
    }
    if (s.startsWith('UPDATE users SET failed_login_count = failed_login_count + 1')) {
      const u = this.users.get(params[0] as string);
      if (u) u.failed_login_count = (u.failed_login_count as number) + 1;
      return { rows: [], rowCount: u ? 1 : 0 };
    }
    if (s.startsWith('UPDATE users SET failed_login_count = 0')) {
      const u = this.users.get(params[0] as string);
      if (u) u.failed_login_count = 0;
      return { rows: [], rowCount: u ? 1 : 0 };
    }
    if (s.startsWith('INSERT INTO otp_codes')) {
      this.otps.push({
        id: `otp-${this.otps.length}`,
        user_id: params[0], channel: params[1], purpose: params[2],
        code_hash: params[3], attempts_remaining: 3, consumed_at: null, created_at: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('SELECT id, attempts_remaining')) {
      const found = this.otps.find(
        (o) => o.user_id === params[0] && o.purpose === params[1] && !o.consumed_at,
      );
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (s.startsWith('SELECT code_hash')) {
      const found = this.otps.find((o) => o.id === params[0]);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (s.startsWith('UPDATE otp_codes SET attempts_remaining')) {
      const found = this.otps.find((o) => o.id === params[0]);
      if (found) found.attempts_remaining = (found.attempts_remaining as number) - 1;
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    if (s.startsWith('UPDATE otp_codes SET consumed_at')) {
      if (s.includes('AND code_hash')) {
        const found = this.otps.find(
          (o) => o.user_id === params[0] && o.purpose === 'BIO_ASSERTION' &&
                 o.code_hash === params[1] && !o.consumed_at,
        );
        if (found) found.consumed_at = new Date();
        return { rows: [], rowCount: found ? 1 : 0 };
      }
      const found = this.otps.find((o) => o.id === params[0] && !o.consumed_at);
      if (found) found.consumed_at = new Date();
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    if (s.startsWith('SELECT attestation_key')) {
      const d = this.devices.get(params[0] as string);
      const ok = d && d.user_id === params[1] && d.status === 'ACTIVE';
      return { rows: ok ? [d as Row] : [], rowCount: ok ? 1 : 0 };
    }
    if (s.startsWith('INSERT INTO audit_logs')) {
      this.audits.push({ actor: params[0], action: params[1] });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`MemoryDb: unhandled SQL: ${s}`);
  }
}

describe('VerificationService (server-side MFA)', () => {
  const userId = '55555555-5555-4555-8555-555555555555';
  let db: MemoryDb;
  let svc: VerificationService;

  beforeEach(() => {
    db = new MemoryDb();
    db.users.set(userId, { transaction_pin_hash: hashSecret('1234'), failed_login_count: 0 });
    svc = new VerificationService(db as never);
  });

  describe('transaction PIN', () => {
    it('accepts the correct PIN and resets the failure counter', async () => {
      db.users.get(userId)!.failed_login_count = 2;
      await expect(svc.verifyTransactionPin(userId, '1234')).resolves.toBe(true);
      expect(db.users.get(userId)!.failed_login_count).toBe(0);
    });

    it('rejects a wrong PIN and counts the attempt', async () => {
      await expect(svc.verifyTransactionPin(userId, '9999')).resolves.toBe(false);
      expect(db.users.get(userId)!.failed_login_count).toBe(1);
    });

    it('locks the PIN after repeated failures (PIN_LOCKED)', async () => {
      for (let i = 0; i < 5; i++) await svc.verifyTransactionPin(userId, '0000');
      await expect(svc.verifyTransactionPin(userId, '1234')).rejects.toThrow('Too many failed PIN attempts');
    });

    it('rejects malformed PIN input without a DB roundtrip decision', async () => {
      await expect(svc.verifyTransactionPin(userId, 'abc')).resolves.toBe(false);
    });
  });

  describe('OTP', () => {
    it('verifies once then refuses reuse (single-use)', async () => {
      const code = await svc.issueOtp(userId, 'TX_AUTH');
      await expect(svc.verifyOtp(userId, 'TX_AUTH', code)).resolves.toBe(true);
      await expect(svc.verifyOtp(userId, 'TX_AUTH', code)).resolves.toBe(false);
    });

    it('rejects a wrong code and burns an attempt', async () => {
      const code = await svc.issueOtp(userId, 'TX_AUTH');
      await expect(svc.verifyOtp(userId, 'TX_AUTH', '000000')).resolves.toBe(false);
      const row = db.otps[0];
      expect(row.attempts_remaining).toBe(2);
      await expect(svc.verifyOtp(userId, 'TX_AUTH', code)).resolves.toBe(true);
    });
  });

  describe('biometric assertion', () => {
    const key = 'attestation-key-registered-at-pairing';
    const deviceId = '66666666-6666-4666-8666-666666666666';

    function sign(over: string): string {
      return createHmac('sha256', key).update(over).digest('base64');
    }

    beforeEach(() => {
      db.devices.set(deviceId, { id: deviceId, user_id: userId, status: 'ACTIVE', attestation_key: key });
    });

    it('accepts a properly signed assertion', async () => {
      const timestampMs = Date.now();
      const assertion: BiometricAssertion = {
        userId, deviceId, nonce: 'nonce-1', timestampMs,
        signature: sign(`${userId}|${deviceId}|nonce-1|${timestampMs}`),
      };
      await expect(svc.verifyBiometricAssertion(userId, assertion)).resolves.toBe(true);
    });

    it('rejects a TAMPERED signature (forged biometric flag cannot pass)', async () => {
      const timestampMs = Date.now();
      const assertion: BiometricAssertion = {
        userId, deviceId, nonce: 'nonce-2', timestampMs, signature: Buffer.from('forged').toString('base64'),
      };
      await expect(svc.verifyBiometricAssertion(userId, assertion)).resolves.toBe(false);
    });

    it('rejects a stale timestamp (replay window)', async () => {
      const timestampMs = Date.now() - 10 * 60 * 1000;
      const assertion: BiometricAssertion = {
        userId, deviceId, nonce: 'nonce-3', timestampMs,
        signature: sign(`${userId}|${deviceId}|nonce-3|${timestampMs}`),
      };
      await expect(svc.verifyBiometricAssertion(userId, assertion)).resolves.toBe(false);
    });

    it('rejects an assertion for another user', async () => {
      const timestampMs = Date.now();
      const other = '77777777-7777-4777-8777-777777777777';
      const assertion: BiometricAssertion = {
        userId: other, deviceId, nonce: 'nonce-4', timestampMs,
        signature: sign(`${other}|${deviceId}|nonce-4|${timestampMs}`),
      };
      await expect(svc.verifyBiometricAssertion(userId, assertion)).resolves.toBe(false);
    });
  });

  describe('secret hashing', () => {
    it('round-trips and rejects wrong secrets (constant-time path)', () => {
      const h = hashSecret('482913');
      expect(verifySecret('482913', h)).toBe(true);
      expect(verifySecret('482914', h)).toBe(false);
    });
  });
});
