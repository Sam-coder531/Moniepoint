/**
 * Environment configuration + STARTUP GUARDS.
 *
 * CRITICAL (CBN/Monnify webhook security):
 *   ALLOW_UNSIGNED_SANDBOX_WEBHOOKS=true is permitted ONLY in sandbox.
 *   In production/live the process REFUSES TO BOOT if it is enabled, because
 *   Monnify Sandbox does not send `monnify-signature` while Live always does —
 *   running unsigned mode live would accept spoofed webhooks.
 */

export type NodeEnv = 'sandbox' | 'staging' | 'production';

export interface AppConfig {
  nodeEnv: NodeEnv;
  port: number;
  databaseUrl: string;
  redisUrl: string;
  monnify: {
    baseUrl: string;
    apiKey: string;
    clientSecret: string;
    contractCode: string;
    allowUnsignedSandboxWebhooks: boolean;
  };
  webhookIpAllowlist: string[];
  piiEncryptionKey: string;
  hashPepper: string;
  egressStaticIp?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(`[config] ${message}`);
    this.name = 'ConfigError';
  }
}

const bool = (v: string | undefined, dflt = false): boolean =>
  v === undefined ? dflt : v === 'true' || v === '1';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = (env.NODE_ENV ?? 'sandbox') as NodeEnv;
  if (!['sandbox', 'staging', 'production'].includes(nodeEnv)) {
    throw new ConfigError(`NODE_ENV must be sandbox|staging|production, got '${nodeEnv}'`);
  }

  const allowUnsigned = bool(env.ALLOW_UNSIGNED_SANDBOX_WEBHOOKS, false);

  // ── THE guard: never accept unsigned webhooks outside sandbox ──────────────
  if (allowUnsigned && nodeEnv !== 'sandbox') {
    throw new ConfigError(
      'ALLOWIGNED-SANDBOX-WEBHOOKS: ALLOW_UNSIGNED_SANDBOX_WEBHOOKS=true is forbidden ' +
        `when NODE_ENV=${nodeEnv}. Monnify Live always signs webhooks with monnify-signature; ` +
        'disabling verification in live/staging would accept forged disbursement-confirmation ' +
        'webhooks. Refusing to start.',
    );
  }

  const webhookIpAllowlist = (env.WEBHOOK_IP_ALLOWLIST ?? '35.242.133.146')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (nodeEnv === 'production' && webhookIpAllowlist.length === 0) {
    throw new ConfigError('WEBHOOK_IP_ALLOWLIST must not be empty in production');
  }

  const cfg: AppConfig = {
    nodeEnv,
    port: Number(env.PORT ?? 3000),
    databaseUrl: env.DATABASE_URL ?? '',
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
    monnify: {
      baseUrl: env.MONNIFY_BASE_URL ?? 'https://sandbox.monnify.com',
      apiKey: env.MONNIFY_API_KEY ?? '',
      clientSecret: env.MONNIFY_CLIENT_SECRET ?? '',
      contractCode: env.MONNIFY_CONTRACT_CODE ?? '',
      allowUnsignedSandboxWebhooks: allowUnsigned,
    },
    webhookIpAllowlist,
    piiEncryptionKey: env.PII_ENCRYPTION_KEY ?? '',
    hashPepper: env.HASH_PEPPER ?? '',
    egressStaticIp: env.EGRESS_STATIC_IP,
  };

  if (!cfg.databaseUrl) throw new ConfigError('DATABASE_URL is required');
  return cfg;
}
