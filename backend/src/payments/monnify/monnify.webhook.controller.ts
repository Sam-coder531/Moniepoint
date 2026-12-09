/**
 * MonnifyWebhookController — the webhook ingress.
 *
 * Order of operations (strict):
 *   1. Source-IP allowlist guard.
 *   2. HMAC-SHA512 verification of `monnify-signature` over the RAW compact
 *      JSON body (constant-time compare). Sandbox unsigned mode allowed only
 *      when ALLOW_UNSIGNED_SANDBOX_WEBHOOKS && NODE_ENV==='sandbox'.
 *   3. Persist to webhook_events inbox (provider_event_id UNIQUE → dedupe).
 *   4. Enqueue to BullMQ `webhook-events` (worker processes idempotently,
 *      ≤12 retries).
 *   5. Respond 200 immediately after enqueue — NEVER after processing.
 *
 * Raw-body capture: the app module must mount express.json with a `verify`
 * hook that stashes req.rawBody (Buffer) — see rawBodyMiddleware below.
 */

import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
  Req,
  Res,
  Inject,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Queue } from 'bullmq';
import {
  assertWebhookSourceAllowed,
  verifyMonnifySignature,
  WebhookSecurityConfig,
} from './monnify.webhook-security';
import { WebhookSecurityError } from '../../common/errors';
import type { Tx } from '../../ledger/ledger.types';

export const WEBHOOK_QUEUE = 'webhook-events';
export const WEBHOOK_SECURITY_CONFIG = 'WEBHOOK_SECURITY_CONFIG';
export const WEBHOOK_DB = 'WEBHOOK_DB';
export const MONNIFY_WEBHOOK_QUEUE = 'MONNIFY_WEBHOOK_QUEUE';

interface WebhookDb {
  withTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

@Controller('webhooks/monnify')
export class MonnifyWebhookController {
  constructor(
    @Inject(WEBHOOK_SECURITY_CONFIG) private readonly secCfg: WebhookSecurityConfig,
    @Inject(WEBHOOK_DB) private readonly db: WebhookDb,
    @Inject(MONNIFY_WEBHOOK_QUEUE) private readonly queue: Queue,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async receive(
    @Req() req: Request & { rawBody?: Buffer },
    @Res() res: Response,
    @Ip() ip: string,
    @Headers('x-forwarded-for') forwardedFor?: string,
    @Headers('monnify-signature') signature?: string,
    @Headers('monnify-event-type') eventType?: string,
  ): Promise<void> {
    // 1. IP guard — before any parsing side effects.
    assertWebhookSourceAllowed(ip, forwardedFor, this.secCfg);

    // 2. Signature over RAW bytes. If body parsing replaced rawBody, fail closed.
    const raw = req.rawBody;
    if (!raw || raw.length === 0) {
      throw new WebhookSecurityError('Missing raw body — cannot verify signature');
    }
    verifyMonnifySignature(raw, signature, this.secCfg);

    const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    const providerEventId = String(parsed.eventId ?? parsed.eventReference ?? parsed.transactionReference ?? '');
    if (!providerEventId) {
      throw new WebhookSecurityError('Webhook payload missing event identity');
    }

    // 3. Inbox + dedupe (second delivery of the same event → DUPLICATE, 200).
    const inbox = await this.db.withTransaction(async (tx) => {
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO webhook_events (provider, provider_event_id, event_type, signature_valid, raw_body)
         VALUES ('MONNIFY', $1, $2, $3, $4)
         ON CONFLICT (provider, provider_event_id) DO NOTHING
         RETURNING id`,
        [providerEventId, eventType ?? String(parsed.eventType ?? 'UNKNOWN'), signature !== undefined, JSON.stringify(parsed)],
      );
      if (inserted.rows.length === 0) {
        await tx.query(
          `UPDATE webhook_events SET process_status = 'DUPLICATE'
            WHERE provider = 'MONNIFY' AND provider_event_id = $1 AND process_status = 'RECEIVED'`,
          [providerEventId],
        );
        return { id: null as string | null, duplicate: true };
      }
      return { id: inserted.rows[0].id, duplicate: false };
    });

    // 4. Enqueue for async, idempotent processing (≤12 retries in the worker).
    if (!inbox.duplicate && inbox.id) {
      await this.queue.add(
        'monnify-event',
        { webhookEventId: inbox.id, providerEventId },
        {
          attempts: 12,
          backoff: { type: 'exponential', delay: 2_000 },
          removeOnComplete: 1000,
          removeOnFail: 5000,
        },
      );
    }

    // 5. 200 immediately — provider retry budget must not be consumed by us.
    res.status(HttpStatus.OK).json({ status: 'received' });
  }
}

/**
 * express.json `verify` hook factory — stashes the exact raw bytes.
 * Wire it in main.ts: app.use(express.json({ verify: rawBodyMiddleware }))
 */
export function rawBodyMiddleware(
  _req: Request,
  res: Response,
  buf: Buffer,
  _encoding: string,
): void {
  (res as unknown as { rawBody?: Buffer }).rawBody = buf;
  (_req as unknown as { rawBody?: Buffer }).rawBody = buf;
}
