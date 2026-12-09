/**
 * PaymentRailAdapter — provider abstraction layer.
 *
 * The platform never calls Monnify/NIBSS directly outside adapters. A future
 * NPS/ISO-20022 migration swaps the adapter, not the domain. Errors thrown by
 * adapters MUST be classified:
 *   - DefinitiveFailureError → orchestrator posts compensating reversal
 *   - IndeterminateError     → orchestrator holds PENDING and schedules TSQ
 */

import type { Kobo } from '../common/money';

export interface NameEnquiryRequest {
  accountNumber: string;
  bankCode: string;
}

export interface NameEnquiryResult {
  accountName: string;
  bankCode: string;
  accountNumber: string;
  /** provider session/reference token that MUST accompany the subsequent transfer */
  sessionRef: string;
}

export interface DisbursementRequest {
  /** our unique reference — provider-side idempotency */
  reference: string;
  amountKobo: Kobo;
  destinationAccountNumber: string;
  destinationBankCode: string;
  /** must match the name returned by name enquiry */
  destinationAccountName: string;
  narration: string;
  /** token from the preceding name enquiry (NIP/Monnify requirement) */
  nameEnquirySessionRef?: string;
  /** email-OTP / Transaction Validation Callback authorization */
  authorization?: { method: 'EMAIL_OTP' | 'TVC'; token: string };
}

export interface DisbursementResult {
  providerReference: string;
  status: 'PENDING' | 'PENDING_AUTHORIZATION' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  requiresAuthorization: boolean;
  authorizationRef?: string;
  raw: unknown;
}

export interface TsqResult {
  providerReference: string;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  failureReason?: string;
  raw: unknown;
}

export interface ReservedAccountRequest {
  customerRef: string;
  accountName: string;
  bvn?: string;
  nin?: string;
  email: string;
  incomeSplitConfig?: unknown;
  limitProfileCode?: string;
}

export interface ReservedAccountResult {
  accountNumber: string;
  bankCode: string;
  bankName: string;
  accountName: string;
  providerReference: string;
  bvnOnFile: boolean;
  ninOnFile: boolean;
}

export interface BillCustomerValidation {
  customerName: string;
  address?: string;
  raw: unknown;
}

export interface BillVendResult {
  providerReference: string;
  status: 'PENDING' | 'COMPLETED' | 'FAILED';
  token?: string; // electricity token etc.
  raw: unknown;
}

export interface VerificationResult {
  matched: boolean;
  details: Record<string, string>;
}

export interface PaymentRailAdapter {
  readonly name: string;

  nameEnquiry(req: NameEnquiryRequest): Promise<NameEnquiryResult>;

  disburseSingle(req: DisbursementRequest): Promise<DisbursementResult>;
  /** Monnify batch: up to 5,000 recipients per call. */
  disburseBatch(reqs: DisbursementRequest[]): Promise<DisbursementResult[]>;

  /** Transaction Status Query — the source of truth for stuck transfers. */
  transactionStatusQuery(providerReference: string): Promise<TsqResult>;

  createReservedAccount(req: ReservedAccountRequest): Promise<ReservedAccountResult>;

  /** BVN/NIN verification — LIVE ONLY at the provider; sandbox uses mocks. */
  verifyBvnDetailsMatch(bvn: string, firstName: string, lastName: string, dob: string): Promise<VerificationResult>;
  verifyBvnAccountMatch(bvn: string, accountNumber: string, bankCode: string): Promise<VerificationResult>;
  verifyNinDetails(nin: string, firstName: string, lastName: string): Promise<VerificationResult>;

  validateBillCustomer(billerCode: string, customerIdentifier: string): Promise<BillCustomerValidation>;
  vendBill(req: {
    reference: string;
    billerCode: string;
    customerIdentifier: string;
    amountKobo: Kobo;
    productCode?: string;
  }): Promise<BillVendResult>;
  requeryBill(providerReference: string): Promise<BillVendResult>;
}

/**
 * ISO 20022 interface for the future NIBSS NPS migration: structured payment
 * purposes, invoice numbers, phone-number addressing, QR payments, Request-to-Pay.
 */
export interface NpsIso20022Adapter {
  pain001CustomerCreditTransfer(req: {
    endToEndId: string;
    purposeCode: string;        // structured purpose (ISO 20022 EXTD)
    invoiceNumber?: string;
    phoneAddressed?: { msisdn: string };  // phone-number addressing
    amountKobo: Kobo;
    creditorIban: string;
    creditorName: string;
  }): Promise<{ providerReference: string; status: string }>;

  requestToPay(req: {
    endToEndId: string;
    msisdn: string;
    amountKobo: Kobo;
    narrative: string;
  }): Promise<{ providerReference: string; status: string }>;

  qrPaymentInitiation(req: {
    endToEndId: string;
    qrPayload: string;
    amountKobo: Kobo;
  }): Promise<{ providerReference: string; status: string }>;
}
