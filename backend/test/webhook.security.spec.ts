/**
 * Phase 5 — WEBHOOK SIGNATURE SPOOFING.
 *
 * Verifies the Monnify webhook security module against forgery:
 *   - valid HMAC-SHA512 signature over the raw body is accepted
 *   - ANY tampering (body, secret, signature) is rejected
 *   - uppercase-hex / malformed signatures are rejected
 *   - unsigned webhooks are rejected outside sandbox mode
 *   - source IP allowlist enforcement
 */

import { createHmac } from 'crypto';
import {
  computeMonnifySignature,
  verifyMonnifySignature,
  assertWebhookSourceAllowed,
  WebhookSecurityConfig,
} from '../src/payments/monnify/monnify.webhook-security';
import { WebhookSecurityError } from '../src/common/errors';

const SECRET = 'super-secret-monnify-client-secret';

const liveCfg: WebhookSecurityConfig = {
  clientSecret: SECRET,
  ipAllowlist: ['35.242.133.146'],
  allowUnsignedSandboxWebhooks: false,
  nodeEnv: 'production',
};

const sandboxCfg: WebhookSecurityConfig = {
  ...liveCfg,
  allowUnsignedSandboxWebhooks: true,
  nodeEnv: 'sandbox',
};

const body = JSON.stringify({
  eventType: 'SUCCESSFUL_COLLECTION',
  transactionReference: 'MNF|2026|001',
  transaction: { amountPaid: 150000.55 },
});

const sign = (payload: string, secret = SECRET): string =>
  createHmac('sha512', secret).update(payload).digest('hex');

describe('Monnify webhook signature verification (HMAC-SHA512)', () => {
  it('computes the exact 128-lowercase-hex HMAC-SHA512 of the raw body', () => {
    const sig = computeMonnifySignature(body, SECRET);
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    expect(sig).toBe(sign(body));
  });

  it('accepts a correctly signed webhook', () => {
    expect(() => verifyMonnifySignature(body, sign(body), liveCfg)).not.toThrow();
  });

  it('SPOOFING: rejects a forged signature', () => {
    const forged = sign(body, 'attacker-guess');
    expect(() => verifyMonnifySignature(body, forged, liveCfg)).toThrow(WebhookSecurityError);
  });

  it('SPOOFING: rejects a valid signature replayed against a TAMPERED body', () => {
    const legitSig = sign(body);
    const tampered = body.replace('150000.55', '999999999.99'); // attacker raises the amount
    expect(() => verifyMonnifySignature(tampered, legitSig, liveCfg)).toThrow(WebhookSecurityError);
  });

  it('SPOOFING: rejects a signature made with the wrong secret', () => {
    expect(() => verifyMonnifySignature(body, sign(body, 'wrong-secret'), liveCfg)).toThrow(WebhookSecurityError);
  });

  it('rejects UPPERCASE hex (spec: 128 LOWERCASE hex chars)', () => {
    const upper = sign(body).toUpperCase();
    expect(() => verifyMonnifySignature(body, upper, liveCfg)).toThrow(WebhookSecurityError);
  });

  it('rejects malformed signatures (truncated, non-hex, over-long)', () => {
    for (const bad of [
      sign(body).slice(0, 127),
      sign(body) + '0',
      'z'.repeat(128),
      'deadbeef'.repeat(16).replace(/[0-9a-f]/g, 'x'),
    ]) {
      expect(() => verifyMonnifySignature(body, bad, liveCfg)).toThrow(WebhookSecurityError);
    }
  });

  it('rejects a MISSING signature in production / staging', () => {
    expect(() => verifyMonnifySignature(body, undefined, liveCfg)).toThrow(WebhookSecurityError);
    const staging: WebhookSecurityConfig = { ...liveCfg, nodeEnv: 'staging' };
    expect(() => verifyMonnifySignature(body, undefined, staging)).toThrow(WebhookSecurityError);
    // Even the sandbox flag enabled must NOT permit unsigned webhooks in prod:
    const dangerous: WebhookSecurityConfig = { ...liveCfg, allowUnsignedSandboxWebhooks: true, nodeEnv: 'production' };
    expect(() => verifyMonnifySignature(body, undefined, dangerous)).toThrow(WebhookSecurityError);
    expect(() => verifyMonnifySignature(body, sign(body), dangerous)).not.toThrow();
  });

  it('allows unsigned webhooks ONLY in sandbox mode (Monnify Sandbox does not sign)', () => {
    expect(() => verifyMonnifySignature(body, undefined, sandboxCfg)).not.toThrow();
  });

  it('accepts Buffer raw bodies exactly as received (byte-exact HMAC)', () => {
    const raw = Buffer.from(body, 'utf8');
    expect(() => verifyMonnifySignature(raw, sign(body), liveCfg)).not.toThrow();
  });
});

describe('Webhook source IP allowlist', () => {
  it('accepts the live Monnify egress IP', () => {
    expect(assertWebhookSourceAllowed('35.242.133.146', undefined, liveCfg)).toBe('35.242.133.146');
  });

  it('uses the leftmost X-Forwarded-For entry as the client IP', () => {
    expect(
      assertWebhookSourceAllowed('10.0.0.1', '35.242.133.146, 10.0.0.1', liveCfg),
    ).toBe('35.242.133.146');
  });

  it('rejects any other source', () => {
    expect(() => assertWebhookSourceAllowed('203.0.113.9', undefined, liveCfg)).toThrow(WebhookSecurityError);
    expect(() => assertWebhookSourceAllowed('::ffff:203.0.113.9', undefined, liveCfg)).toThrow(WebhookSecurityError);
    expect(() => assertWebhookSourceAllowed(undefined, undefined, liveCfg)).toThrow(WebhookSecurityError);
  });
});

describe('config boot guard (ALLOW_UNSIGNED_SANDBOX_WEBHOOKS)', () => {
  it('refuses to boot when unsigned webhooks are enabled outside sandbox', async () => {
    const { loadConfig, ConfigError } = await import('../src/config/env.validation');
    const base = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://x',
      MONNIFY_CLIENT_SECRET: SECRET,
      ALLOW_UNSIGNED_SANDBOX_WEBHOOKS: 'true',
    };
    expect(() => loadConfig(base as NodeJS.ProcessEnv)).toThrow(ConfigError);

    const sandboxed = { ...base, NODE_ENV: 'sandbox' };
    expect(() => loadConfig(sandboxed as NodeJS.ProcessEnv)).not.toThrow();
  });
});
