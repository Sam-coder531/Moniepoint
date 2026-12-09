/**
 * Shared API DTOs — one source of truth for mobile, web, and backend.
 * All monetary fields are INTEGER KOBO (bigint serialized as string in JSON —
 * JSON has no int64; clients MUST NOT parse these into floats).
 */

// ── Common ──────────────────────────────────────────────────────────────────
/** Kobo amount serialized as a decimal string ("150000" = ₦1,500.00). */
export type KoboString = string;

export type IsoDateTime = string;

export interface ApiResponse<T> {
  status: 'success' | 'error';
  data?: T;
  error?: { code: string; message: string; details?: Record<string, string> };
  requestId: string;
}

export interface Paginated<T> {
  items: T[];
  nextCursor: string | null;
  total?: number;
}

// ── Identity ────────────────────────────────────────────────────────────────
export interface RegisterRequest {
  email: string;
  phoneE164: string;
  firstName: string;
  lastName: string;
  password: string;
}

export interface VerifyOtpRequest {
  channel: 'SMS' | 'EMAIL';
  purpose: 'REGISTER' | 'LOGIN' | 'DEVICE_PAIR' | 'PIN_RESET' | 'PASSWORD_RESET' | 'TX_AUTH';
  code: string;
}

export interface SetCredentialsRequest {
  username: string;
  password: string;
  transactionPin: string;
}

export interface LoginRequest {
  identifier: string; // email | username | phone
  password: string;
  deviceFingerprint: string;
}

export interface LoginResponse {
  accessToken: string;
  refreshToken: string;
  user: UserProfile;
  deviceBinding: { deviceId: string; newDeviceCapUntil: IsoDateTime | null };
}

export interface UserProfile {
  id: string;
  email: string;
  phoneE164: string;
  firstName: string;
  lastName: string;
  kycTier: 'TIER_0' | 'TIER_1' | 'TIER_2' | 'TIER_3';
  kycStatus: string;
  referralCode: string;
}

// ── KYC ─────────────────────────────────────────────────────────────────────
export interface KycUpgradeRequest {
  targetTier: 'TIER_1' | 'TIER_2' | 'TIER_3';
  bvn?: string;
  nin?: string;
  dateOfBirth: string;
  address?: AddressInput;
  governmentIdType?: 'NIN_SLIP' | 'INTL_PASSPORT' | 'DRIVERS_LICENCE' | 'PVC';
  governmentIdNumber?: string;
  governmentIdExpiry?: string;
  selfieDocumentKey?: string;
  proofOfAddressDocumentKey?: string;
  proofOfAddressDated?: string;
}

export interface AddressInput {
  line1: string;
  line2?: string;
  city: string;
  state: string;
  lga: string;
}

export interface KycStatusResponse {
  tier: 'TIER_0' | 'TIER_1' | 'TIER_2' | 'TIER_3';
  status: string;
  limits: {
    dailyOutflowLimitKobo: KoboString;
    maxBalanceKobo: KoboString; // "0" = unlimited
    dailyOutflowUsedKobo: KoboString;
    balanceKobo: KoboString;
    remainingDailyKobo: KoboString;
    remainingBalanceHeadroomKobo: KoboString | null;
  };
  requiredForNextTier: string[];
  watchlistHoldUntil: IsoDateTime | null;
}

// ── Wallet & transfers ──────────────────────────────────────────────────────
export interface WalletResponse {
  id: string;
  availableBalanceKobo: KoboString;
  ledgerBalanceKobo: KoboString;
  currency: 'NGN';
  status: 'ACTIVE' | 'PND' | 'FROZEN' | 'CLOSED';
  virtualAccount?: {
    accountNumber: string;
    bankName: string;
    accountName: string;
  };
}

export interface NameEnquiryRequestDto {
  accountNumber: string;
  bankCode: string;
}

export interface NameEnquiryResponse {
  accountName: string;
  bankCode: string;
  accountNumber: string;
  sessionRef: string;
}

export interface TransferRequest {
  /** Idempotency-Key header (UUID) is MANDATORY — retried requests replay. */
  walletId: string;
  amountKobo: KoboString;
  feeKobo?: KoboString;
  destinationAccountNumber: string;
  destinationBankCode: string;
  destinationAccountName: string; // must equal name-enquiry result
  narration: string;
  beneficiaryId?: string;
  saveAsBeneficiary?: boolean;
  cashChannel?: 'ATM' | 'POS_CASHOUT' | 'OTC_CHEQUE';
}

export interface TransferResponse {
  transferId: string;
  reference: string;
  status: 'PENDING' | 'PENDING_AUTHORIZATION' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'REVERSED' | 'ON_HOLD';
  requiresAuthorization?: boolean;
  authorizationRef?: string;
  receipt?: TransactionReceipt;
}

export interface TransactionReceipt {
  reference: string;
  amountKobo: KoboString;
  feeKobo: KoboString;
  totalKobo: KoboString;
  recipientName: string;
  recipientAccount: string;
  recipientBank: string;
  status: string;
  completedAt: IsoDateTime | null;
  narration: string;
}

export interface TransactionItem {
  id: string;
  reference: string;
  kind: string;
  direction: 'DEBIT' | 'CREDIT';
  amountKobo: KoboString;
  narration: string;
  status: string;
  counterparty?: string;
  createdAt: IsoDateTime;
}

// ── Bills ───────────────────────────────────────────────────────────────────
export interface BillVendRequest {
  billerCode: string;
  productCode?: string;
  customerIdentifier: string;
  amountKobo: KoboString;
  /** Pre-vend validation token from validate-customer (4th step for "others"). */
  validationToken?: string;
}

export interface BillCustomerValidationResponse {
  customerName: string;
  address?: string;
  validationToken: string;
}

// ── Savings ─────────────────────────────────────────────────────────────────
export interface SavingsGoalRequest {
  name: string;
  productCode: 'FLEX' | 'GOAL_30' | 'GOAL_90' | 'BUSINESS';
  targetAmountKobo: KoboString;
  goalDate?: string;
  autoSaveAmountKobo?: KoboString;
  autoSaveCron?: string;
}

export interface SavingsGoalResponse {
  id: string;
  name: string;
  productCode: string;
  targetAmountKobo: KoboString;
  savedAmountKobo: KoboString;
  interestEarnedKobo: KoboString;
  apyBasisPoints: number;
  status: string;
  progressBps: number;
}

// ── Cards ───────────────────────────────────────────────────────────────────
export interface CardResponse {
  id: string;
  cardType: 'PHYSICAL' | 'VIRTUAL' | 'EXPENSE';
  maskedPan: string; // "5399 ** ** 1234"
  status: string;
  channels: { allowWeb: boolean; allowPos: boolean; allowAtm: boolean };
  limits: {
    dailySpendLimitKobo: KoboString;
    webSpendLimitKobo: KoboString;
    posSpendLimitKobo: KoboString;
    atmSpendLimitKobo: KoboString;
  };
  delivery?: { method: 'HOME_DELIVERY' | 'AGENT_PICKUP'; pickupCode?: string; etaHours: number };
}

export interface CardChannelUpdateRequest {
  allowWeb?: boolean;
  allowPos?: boolean;
  allowAtm?: boolean;
  dailySpendLimitKobo?: KoboString;
}

// ── Business & RBAC ─────────────────────────────────────────────────────────
export type BusinessRole = 'ADMIN' | 'BUSINESS_MANAGER' | 'ACCOUNTANT' | 'AUDITOR' | 'CASHIER';

export interface BusinessMemberRequest {
  email: string;
  role: BusinessRole;
  expenseCapKobo?: KoboString;
}

export interface BusinessMemberResponse {
  id: string;
  userId: string;
  email: string;
  role: BusinessRole;
  permissions: string[];
  expenseCapKobo: KoboString | null;
  status: string;
}

// ── POS ─────────────────────────────────────────────────────────────────────
export interface PosPushCheckoutRequest {
  terminalSerial: string;
  merchantReference: string; // client-generated, idempotent
  amountKobo: KoboString;
  type: 'CARD_WITHDRAWAL' | 'CARD_PURCHASE' | 'PAY_WITH_TRANSFER';
  customerPhoneE164?: string;
}

export interface PosTerminalResponse {
  id: string;
  serialNumber: string;
  model: 'MINI_POS' | 'SMART_POS';
  status: string;
  businessName: string;
  feeSchedule: {
    percentFeeBps: number;
    thresholdKobo: KoboString;
    flatFeeAboveKobo: KoboString;
  };
  lastHeartbeatAt: IsoDateTime | null;
}

// ── Loans ───────────────────────────────────────────────────────────────────
export interface LoanOfferResponse {
  id: string;
  maxAmountKobo: KoboString;
  interestRateBps: number;
  tenorDays: number;
  eligibilityScore: number;
  expiresAt: IsoDateTime;
  scoringFactors: Array<{ factor: string; impactBps: number; note: string }>;
}

export interface LoanApplicationRequest {
  loanOfferId: string;
  amountKobo: KoboString;
  tenorDays: number;
  purpose: string;
}

// ── Disputes ────────────────────────────────────────────────────────────────
export interface DisputeRequest {
  type: 'FAILED_WITHDRAWAL' | 'DUPLICATE_DEBIT' | 'FRAUDULENT_TX' | 'POS_DECLINED' | 'BILL_VEND_FAILURE' | 'WRONG_RECIPIENT_RECALL';
  relatedReference?: string;
  amountKobo: KoboString;
  description: string;
  evidenceDocumentKeys?: string[];
}

export interface DisputeResponse {
  id: string;
  disputeNumber: string;
  type: string;
  status: string;
  slaDueAt: IsoDateTime;
  resolutionNote?: string;
}
