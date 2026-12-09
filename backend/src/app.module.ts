/**
 * App module — dependency wiring. The DB client and payment adapter are
 * provider tokens so tests substitute fakes without touching production code.
 */

import { Module, Global } from '@nestjs/common';
import { Pool } from 'pg';
import { LedgerService, DB_CLIENT } from './ledger/ledger.service';
import { TransferOrchestrator, PAYMENT_ADAPTER } from './transfers/transfer-orchestrator.service';
import { TsqWorker } from './transfers/tsq.worker';
import { KycService } from './kyc/kyc.service';
import { DeviceService, DeviceBindingGuard, SensitiveActionGuard } from './devices/device.service';
import { VerificationService } from './auth/verification.service';
import { DepositGuardService } from './compliance/deposit-guard.service';
import {
  MonnifyWebhookController,
  WEBHOOK_DB,
  WEBHOOK_SECURITY_CONFIG,
  MONNIFY_WEBHOOK_QUEUE,
} from './payments/monnify/monnify.webhook.controller';
import { MonnifyWebhookWorker } from './payments/monnify/monnify.webhook.processor';
import { MonnifyAdapter } from './payments/monnify/monnify.adapter';
import { MonnifyClient } from './payments/monnify/monnify.client';
import { loadConfig } from './config/env.validation';
import type { DbClient } from './ledger/ledger.types';

const config = loadConfig();

/** Production DB client over node-pg (transaction pooling via PgBouncer). */
const dbClientProvider = {
  provide: DB_CLIENT,
  useFactory: (): DbClient => {
    const pool = new Pool({ connectionString: config.databaseUrl });
    return {
      async withTransaction<T>(fn: (tx: { query: <R>(sql: string, params?: unknown[]) => Promise<{ rows: R[]; rowCount: number }> }) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const tx = {
            async query<R>(sql: string, params?: unknown[]) {
              const res = await client.query(sql, params);
              return { rows: res.rows as R[], rowCount: res.rowCount ?? 0 };
            },
          };
          const result = await fn(tx);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
    };
  },
};

const monnifyClientProvider = {
  provide: MonnifyClient,
  useFactory: () =>
    new MonnifyClient({
      baseUrl: config.monnify.baseUrl,
      apiKey: config.monnify.apiKey,
      clientSecret: config.monnify.clientSecret,
      contractCode: config.monnify.contractCode,
    }),
};

const paymentAdapterProvider = {
  provide: PAYMENT_ADAPTER,
  useFactory: (client: MonnifyClient) => new MonnifyAdapter(client),
  inject: [MonnifyClient],
};

@Global()
@Module({
  controllers: [MonnifyWebhookController],
  providers: [
    dbClientProvider,
    monnifyClientProvider,
    paymentAdapterProvider,
    LedgerService,
    TransferOrchestrator,
    TsqWorker,
    KycService,
    VerificationService,
    DeviceService,
    DeviceBindingGuard,
    SensitiveActionGuard,
    DepositGuardService,
    MonnifyWebhookWorker,
    // webhook plumbing
    { provide: WEBHOOK_DB, useExisting: DB_CLIENT },
    {
      provide: WEBHOOK_SECURITY_CONFIG,
      useValue: {
        clientSecret: config.monnify.clientSecret,
        ipAllowlist: config.webhookIpAllowlist,
        allowUnsignedSandboxWebhooks: config.monnify.allowUnsignedSandboxWebhooks,
        nodeEnv: config.nodeEnv,
      },
    },
    // queues are wired with ioredis + BullMQ in deployment; provided here as tokens
    { provide: MONNIFY_WEBHOOK_QUEUE, useValue: null },
    {
      provide: 'TSQ_SCHEDULER',
      useValue: {
        schedule: async () => undefined, // wired to BullMQ `tsq-poll` queue at runtime
      },
    },
  ],
  exports: [
    LedgerService,
    TransferOrchestrator,
    KycService,
    DeviceService,
    DepositGuardService,
    PAYMENT_ADAPTER,
    DB_CLIENT,
  ],
})
export class AppModule {}
