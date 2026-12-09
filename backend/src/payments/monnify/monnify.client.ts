/**
 * MonnifyClient — thin HTTP client with PREEMPTIVE bearer-token refresh.
 *
 * Auth: POST /api/v1/auth/login (Basic api-key:client-secret) → accessToken,
 * expiresIn (seconds). We refresh 60s BEFORE expiry so in-flight disbursements
 * never race a token expiry (a 401 mid-batch would strand half a payroll).
 */

import { DefinitiveFailureError, IndeterminateError } from '../../common/errors';

interface TokenState {
  accessToken: string;
  expiresAtMs: number;
}

export interface MonnifyClientOptions {
  baseUrl: string;
  apiKey: string;
  clientSecret: string;
  contractCode: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const REFRESH_SKEW_MS = 60_000;

export class MonnifyClient {
  private token: TokenState | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: MonnifyClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  get contractCode(): string {
    return this.opts.contractCode;
  }

  /** Bearer token, refreshed preemptively; concurrent callers share one refresh. */
  async getAccessToken(): Promise<string> {
    if (this.token && this.now() < this.token.expiresAtMs - REFRESH_SKEW_MS) {
      return this.token.accessToken;
    }
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.refreshToken().finally(() => {
        this.refreshInFlight = null;
      });
    }
    await this.refreshInFlight;
    return this.token!.accessToken;
  }

  private async refreshToken(): Promise<void> {
    const basic = Buffer.from(`${this.opts.apiKey}:${this.opts.clientSecret}`).toString('base64');
    const res = await this.fetchImpl(`${this.opts.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}` },
    });
    if (!res.ok) {
      throw new IndeterminateError(`Monnify auth failed (${res.status})`, 'AUTH');
    }
    const body = (await res.json()) as {
      responseBody?: { accessToken?: string; expiresIn?: number };
    };
    const accessToken = body.responseBody?.accessToken;
    const expiresIn = body.responseBody?.expiresIn ?? 300;
    if (!accessToken) throw new IndeterminateError('Monnify auth: no accessToken', 'AUTH');
    this.token = {
      accessToken,
      expiresAtMs: this.now() + expiresIn * 1000,
    };
  }

  /**
   * JSON request with automatic ONE retry after re-auth on 401.
   * Error classification:
   *   - responseCode "00" style success → return responseBody
   *   - D06 (IP not whitelisted)        → IndeterminateError + flag (ops alert)
   *   - definite 4xx business rejection → DefinitiveFailureError
   *   - 5xx / network / timeout         → IndeterminateError
   */
  async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    retried = false,
  ): Promise<T> {
    const token = await this.getAccessToken();
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.opts.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new IndeterminateError(`Monnify network error: ${(err as Error).message}`, 'NETWORK');
    }

    if (res.status === 401 && !retried) {
      this.token = null;
      return this.request<T>(method, path, body, true);
    }

    const json = (await res.json().catch(() => ({}))) as {
      responseCode?: string;
      responseMessage?: string;
      responseBody?: T;
    };

    if (res.ok && (json.responseCode === undefined || json.responseCode === '00')) {
      return json.responseBody as T;
    }

    const code = json.responseCode ?? String(res.status);
    const msg = json.responseMessage ?? `HTTP ${res.status}`;

    if (code === 'D06' || /not whitelisted/i.test(msg)) {
      // Static egress IP drift — the money may or may not have moved: TSQ must decide.
      throw new IndeterminateError(`Monnify D06 (egress IP not whitelisted): ${msg}`, 'D06');
    }
    if (res.status >= 500 || res.status === 429) {
      throw new IndeterminateError(`Monnify transient (${code}): ${msg}`, code);
    }
    throw new DefinitiveFailureError(`Monnify rejected (${code}): ${msg}`, code);
  }
}
