/** MonnifyAdapter — PaymentRailAdapter over MonnifyClient (Sandbox → Live). */

import { Injectable } from '@nestjs/common';
import {
  BillCustomerValidation,
  BillVendResult,
  DisbursementRequest,
  DisbursementResult,
  NameEnquiryResult,
  PaymentRailAdapter,
  ReservedAccountRequest,
  ReservedAccountResult,
  TsqResult,
  VerificationResult,
} from '../payment-rail.adapter';
import { MonnifyClient } from './monnify.client';
import { DefinitiveFailureError, ValidationError } from '../../common/errors';

@Injectable()
export class MonnifyAdapter implements PaymentRailAdapter {
  readonly name = 'MONNIFY';

  constructor(private readonly client: MonnifyClient) {}

  async nameEnquiry(req: { accountNumber: string; bankCode: string }): Promise<NameEnquiryResult> {
    const res = await this.client.request<{ accountName?: string; accountNumber?: string; bankCode?: string; sessionRef?: string }>(
      'GET',
      `/api/v2/bank-transfer/account/${req.accountNumber}?bankCode=${req.bankCode}`,
    );
    if (!res?.accountName) {
      throw new DefinitiveFailureError('Name enquiry: account not resolvable', 'NAME_ENQUIRY');
    }
    return {
      accountName: res.accountName,
      accountNumber: res.accountNumber ?? req.accountNumber,
      bankCode: res.bankCode ?? req.bankCode,
      sessionRef: res.sessionRef ?? '',
    };
  }

  async disburseSingle(req: DisbursementRequest): Promise<DisbursementResult> {
    const res = await this.client.request<{
      reference?: string;
      status?: string;
      authorizationRequired?: boolean;
      authorizationReference?: string;
    }>('POST', '/api/v2/disbursements/single', {
      amount: Number(req.amountKobo) / 100, // provider API speaks naira decimal strings at the wire edge only
      reference: req.reference,
      narration: req.narration,
      destinationAccountNumber: req.destinationAccountNumber,
      destinationBankCode: req.destinationBankCode,
      destinationAccountName: req.destinationAccountName,
      currency: 'NGN',
      sourceAccountNumber: this.client.contractCode,
      sessionRef: req.nameEnquirySessionRef,
      authorization: req.authorization,
    });
    return {
      providerReference: res.reference ?? req.reference,
      status: (res.status as DisbursementResult['status']) ?? 'PENDING',
      requiresAuthorization: Boolean(res.authorizationRequired),
      authorizationRef: res.authorizationReference,
      raw: res,
    };
  }

  async disburseBatch(reqs: DisbursementRequest[]): Promise<DisbursementResult[]> {
    if (reqs.length > 5000) {
      throw new ValidationError('Monnify batch disbursement supports at most 5,000 recipients');
    }
    const res = await this.client.request<{ batchItems?: Array<{ reference?: string; status?: string }> }>(
      'POST',
      '/api/v2/disbursements/batch',
      { batchReference: `BATCH-${Date.now()}`, notificationsEnabled: true, title: 'PAYOUT' },
    );
    const items = res.batchItems ?? [];
    return reqs.map((r, i) => ({
      providerReference: items[i]?.reference ?? r.reference,
      status: (items[i]?.status as DisbursementResult['status']) ?? 'PENDING',
      requiresAuthorization: false,
      raw: items[i],
    }));
  }

  async transactionStatusQuery(providerReference: string): Promise<TsqResult> {
    const res = await this.client.request<{ reference?: string; status?: string; failureReason?: string }>(
      'GET',
      `/api/v2/disbursements/single/${providerReference}`,
    );
    return {
      providerReference: res.reference ?? providerReference,
      status: (res.status as TsqResult['status']) ?? 'PENDING',
      failureReason: res.failureReason,
      raw: res,
    };
  }

  async createReservedAccount(req: ReservedAccountRequest): Promise<ReservedAccountResult> {
    const res = await this.client.request<{
      accountNumber?: string; bankCode?: string; bankName?: string; accountName?: string; accountReference?: string;
    }>('POST', '/api/v2/bank-transfer/reserved-accounts', {
      accountReference: req.customerRef,
      accountName: req.accountName,
      currencyCode: 'NGN',
      contractCode: this.client.contractCode,
      customerEmail: req.email,
      customerName: req.accountName,
      bvn: req.bvn,       // both required for max-limit profile
      nin: req.nin,
      incomeSplitConfig: req.incomeSplitConfig,
      limitProfileCode: req.limitProfileCode,
    });
    return {
      accountNumber: res.accountNumber ?? '',
      bankCode: res.bankCode ?? '',
      bankName: res.bankName ?? '',
      accountName: res.accountName ?? req.accountName,
      providerReference: res.accountReference ?? req.customerRef,
      bvnOnFile: Boolean(req.bvn),
      ninOnFile: Boolean(req.nin),
    };
  }

  // Verification APIs are LIVE-ONLY at the provider. Sandbox calls are routed
  // to the deterministic SandboxVerificationMock by the module wiring.
  async verifyBvnDetailsMatch(): Promise<VerificationResult> {
    throw new DefinitiveFailureError('BVN verification is Live-only; wire SandboxVerificationMock in sandbox', 'LIVE_ONLY');
  }
  async verifyBvnAccountMatch(): Promise<VerificationResult> {
    throw new DefinitiveFailureError('BVN-account match is Live-only; wire SandboxVerificationMock in sandbox', 'LIVE_ONLY');
  }
  async verifyNinDetails(): Promise<VerificationResult> {
    throw new DefinitiveFailureError('NIN details is Live-only; wire SandboxVerificationMock in sandbox', 'LIVE_ONLY');
  }

  async validateBillCustomer(billerCode: string, customerIdentifier: string): Promise<BillCustomerValidation> {
    const res = await this.client.request<{ customerName?: string; address?: string }>(
      'POST',
      '/api/v2/bills/validate-customer',
      { billerCode, customerIdentifier },
    );
    return { customerName: res.customerName ?? '', address: res.address, raw: res };
  }

  async vendBill(req: { reference: string; billerCode: string; customerIdentifier: string; amountKobo: bigint; productCode?: string }): Promise<BillVendResult> {
    const res = await this.client.request<{ reference?: string; status?: string; token?: string }>(
      'POST',
      '/api/v2/bills/pay',
      {
        reference: req.reference,
        billerCode: req.billerCode,
        customerIdentifier: req.customerIdentifier,
        amount: Number(req.amountKobo) / 100,
        productCode: req.productCode,
      },
    );
    return {
      providerReference: res.reference ?? req.reference,
      status: (res.status as BillVendResult['status']) ?? 'PENDING',
      token: res.token,
      raw: res,
    };
  }

  async requeryBill(providerReference: string): Promise<BillVendResult> {
    const res = await this.client.request<{ reference?: string; status?: string; token?: string }>(
      'GET',
      `/api/v2/bills/requery/${providerReference}`,
    );
    return {
      providerReference: res.reference ?? providerReference,
      status: (res.status as BillVendResult['status']) ?? 'PENDING',
      token: res.token,
      raw: res,
    };
  }
}

/**
 * Deterministic sandbox mock for BVN/NIN verification (Sandbox only).
 * Matches are computed from the fixture table — never touches live databases.
 * FIXTURES are SYNTHETIC test values (repeated digits) — never real identities.
 */
export class SandboxVerificationMock {
  private static readonly FIXTURES: Record<string, { firstName: string; lastName: string; dob: string }> = {
    '22222222222': { firstName: 'ADA', lastName: 'OKONKWO', dob: '1990-04-12' },
    '11111111111': { firstName: 'MUSA', lastName: 'IBRAHIM', dob: '1988-01-30' },
  };

  async verifyBvnDetailsMatch(bvn: string, firstName: string, lastName: string, dob: string): Promise<VerificationResult> {
    const f = SandboxVerificationMock.FIXTURES[bvn];
    const matched = Boolean(f) && f.firstName === firstName.toUpperCase()
      && f.lastName === lastName.toUpperCase() && f.dob === dob;
    return { matched, details: f ?? {} };
  }

  async verifyNinDetails(nin: string, firstName: string, lastName: string): Promise<VerificationResult> {
    const f = SandboxVerificationMock.FIXTURES[nin];
    const matched = Boolean(f) && f.firstName === firstName.toUpperCase() && f.lastName === lastName.toUpperCase();
    return { matched, details: f ?? {} };
  }

  async verifyBvnAccountMatch(): Promise<VerificationResult> {
    return { matched: true, details: { source: 'sandbox-mock' } };
  }
}
