/**
 * Monnify webhook security — CRITICAL infrastructure, kept as pure functions
 * so the security suite can verify it exhaustively.
 *
 * Rules (from the Monnify integration spec):
 *  1. Source IP allowlist (Live: 35.242.133.146 — configurable via env).
 *  2. `monnify-signature` = HMAC-SHA512(clientSecret, rawCompactJsonBody)
 *     rendered as 128 LOWERCASE hex chars; compare in constant time.
 *  3. Sandbox does NOT send the signature. Unsigned acceptance requires
 *     ALLOW_UNSIGNED_SANDBOX_WEBHOOKS=true AND NODE_ENV==='sandbox' — the
 *     config loader refuses to boot otherwise.
 *  4. Respond 200 ONLY after verification; processing is queued (≤12 retries).
 */

import { createHmac, timingSafeEqual } from 'crypto';
import { WebhookSecurityError } from '../../common/errors';

export interface WebhookSecurityConfig {
  clientSecret: string;
  ipAllowlist: string[];
  allowUnsignedSandboxWebhooks: boolean;
  nodeEnv: 'sandbox' | 'staging' | 'production';
}

const SIGNATURE_PATTERN = /^[0-9a-f]{128}$/;

/** HMAC-SHA512 of the RAW body (bytes exactly as received) → 128 lowercase hex. */
export function computeMonnifySignature(rawBody: Buffer | string, clientSecret: string): string {
  return createHmac('sha512', clientSecret).update(rawBody).digest('hex');
}

/**
 * Verify the `monnify-signature` header against the raw body.
 * Throws WebhookSecurityError on any failure. Constant-time comparison.
 */
export function verifyMonnifySignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  cfg: WebhookSecurityConfig,
): void {
  if (!signatureHeader) {
    // Sandbox escape hatch — only ever valid in sandbox, enforced at boot too.
    if (cfg.allowUnsignedSandboxWebhooks && cfg.nodeEnv === 'sandbox') {
      return;
    }
    throw new WebhookSecurityError('Missing monnify-signature header');
  }

  if (!SIGNATURE_PATTERN.test(signatureHeader)) {
    throw new WebhookSecurityError('Malformed monnify-signature (expected 128 lowercase hex chars)');
  }

  const expected = computeMonnifySignature(rawBody, cfg.clientSecret);
  const a = Buffer.from(signatureHeader, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new WebhookSecurityError('Invalid monnify-signature — HMAC-SHA512 mismatch');
  }
}

/** Source-IP guard. Supports X-Forwarded-For chains (leftmost = client). */
export function assertWebhookSourceAllowed(
  remoteAddress: string | undefined,
  forwardedFor: string | undefined,
  cfg: Pick<WebhookSecurityConfig, 'ipAllowlist'>,
): string {
  const chain = (forwardedFor ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const clientIp = chain.length > 0 ? chain[0] : (remoteAddress ?? '');
  const normalized = clientIp.replace(/^::ffff:/, '');

  if (!normalized || !cfg.ipAllowlist.includes(normalized)) {
    throw new WebhookSecurityError('Webhook source IP not allowlisted', {
      clientIp: normalized,
    });
  }
  return normalized;
}
