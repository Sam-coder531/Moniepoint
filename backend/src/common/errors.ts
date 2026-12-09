/** Domain error taxonomy — every financial failure maps to one of these. */

export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus: number = 400,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('VALIDATION_ERROR', message, 422, details);
  }
}

export class InsufficientFundsError extends AppError {
  constructor(availableKobo: bigint, requiredKobo: bigint) {
    super('INSUFFICIENT_FUNDS', 'Insufficient wallet balance', 422, {
      availableKobo: availableKobo.toString(),
      requiredKobo: requiredKobo.toString(),
    });
  }
}

export class LimitExceededError extends AppError {
  constructor(limitKind: string, message: string, details: Record<string, unknown> = {}) {
    super('LIMIT_EXCEEDED', message, 422, { limitKind, ...details });
  }
}

export class KycTierError extends AppError {
  constructor(requiredTier: string, currentTier: string, message: string) {
    super('KYC_TIER_INSUFFICIENT', message, 403, { requiredTier, currentTier });
  }
}

export class DeviceBindingError extends AppError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('DEVICE_BINDING_VIOLATION', message, 403, details);
  }
}

export class IdempotencyConflictError extends AppError {
  constructor(message = 'Idempotency key reused with different request payload') {
    super('IDEMPOTENCY_CONFLICT', message, 409);
  }
}

export class IdempotencyInProgressError extends AppError {
  constructor() {
    super('IDEMPOTENCY_IN_PROGRESS', 'An identical request is still being processed', 409);
  }
}

export class WebhookSecurityError extends AppError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super('WEBHOOK_SECURITY', message, 401, details);
  }
}

/** Definitive provider failure → the orchestrator MUST post a compensating reversal. */
export class DefinitiveFailureError extends AppError {
  constructor(message: string, public readonly providerCode?: string) {
    super('PROVIDER_DEFINITIVE_FAILURE', message, 502, { providerCode });
  }
}

/** Indeterminate provider state (timeout/D06/unknown) → hold PENDING + TSQ poll. */
export class IndeterminateError extends AppError {
  constructor(message: string, public readonly providerCode?: string) {
    super('PROVIDER_INDETERMINATE', message, 502, { providerCode });
  }
}

export class WatchlistHoldError extends AppError {
  constructor(holdUntil: string) {
    super('WATCHLIST_HOLD', 'Outbound transactions paused pending verification', 403, { holdUntil });
  }
}
