/**
 * main.ts — bootstrap. Wires the raw-body capture required for webhook
 * signature verification over the exact received bytes.
 */

import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { json, urlencoded } from 'express';
import { AppModule } from './app.module';
import { loadConfig } from './config/env.validation';
import { rawBodyMiddleware } from './payments/monnify/monnify.webhook.controller';

async function bootstrap(): Promise<void> {
  // Config load FIRST — throws (and refuses to boot) on the live/unsigned guard.
  const config = loadConfig();

  const app = await NestFactory.create(AppModule, { bodyParser: false });

  // Raw body capture for /webhooks/monnify — signature covers exact bytes.
  app.use(json({ verify: rawBodyMiddleware, limit: '1mb' }));
  app.use(urlencoded({ extended: true }));

  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
}

void bootstrap();
