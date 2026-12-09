# Phase 4 — Mobile & Web UI Component Tree + Screen Maps

Stack: Mobile = React Native (Expo) · Web Admin/Merchant Portal = Next.js.
All screens consume the OpenAPI contract (`api-contract/openapi.yaml`) via the
shared DTOs (`api-contract/dto/index.ts`). Money renders via `formatNaira()`
from integer-kobo strings only.

---

## 1. Personal Banking App (React Native)

```
AppRoot
├── providers/ (AuthProvider, WalletProvider, BiometricProvider, SyncProvider)
├── OnboardingNavigator                              [5-minute flow]
│   ├── Step1_Credentials        email + phone → OTP (2 channels)
│   │   ├── OtpInput (6-digit, auto-advance, SMS/email resend timer)
│   │   └── AddressAutocomplete  real-time address validation + suggestions
│   ├── Step2_Security           username, password, transaction PIN (hashed)
│   │   └── PinSetupModal        4–6 digit PIN + confirm + biometric opt-in
│   ├── Step3_Identity           BVN/NIN verification
│   │   ├── BvnNinEntry          (never self-declared — e-verified behind the scenes)
│   │   ├── IdCaptureScreen      govt photo ID camera capture + OCR review
│   │   ├── LivenessSelfie       guided liveness capture (blink/turn prompts)
│   │   └── AgeNotice            18+ notice + BVN one-time phone-change notice
│   └── Step4_ProvisionAccount   virtual account provisioning + success
│
├── MainTabs
│   ├── HomeTab (Dashboard)
│   │   ├── BalanceCard            privacy toggle (eye icon), tier badge
│   │   │   └── TierLimitsBar      remaining daily outflow + balance headroom
│   │   ├── QuickActionsGrid       Transfer · Airtime · Bills · Savings · Cards
│   │   ├── NewDeviceBanner        (conditional) 24h ₦20,000 cap countdown
│   │   ├── WatchlistHoldBanner    (conditional) support contact CTA
│   │   ├── HoneymoonRewardCard    (first 90 days) progress + cashback
│   │   └── RecentTransactionsList itemized, tap → TransactionReceiptScreen
│   │
│   ├── TransferTab
│   │   ├── TransferFormScreen     3 steps:
│   │   │   ├── 1_Recipient        saved beneficiaries + one-tap recents
│   │   │   ├── 2_Amount           amount pad + fee preview + security-limit hint
│   │   │   └── 3_Confirm          name-enquiry result MUST match → PIN + biometric
│   │   ├── NameEnquiryCard        authoritative bank-record name (green/red match)
│   │   ├── TransferStatusScreen   PENDING → COMPLETED/REVERSED tracker + TSQ live poll
│   │   └── BeneficiariesScreen    saved list, favorites, edit/delete
│   │
│   ├── BillsTab
│   │   ├── BillCategoryGrid       Airtime · Data · Electricity · Cable · Internet
│   │   ├── SelfPurchaseFlow       3 steps (phone prefilled from profile)
│   │   ├── OthersPurchaseFlow     4 steps (number → validate-customer → amount → PIN)
│   │   ├── RecentBeneficiariesRail one-tap repeaters
│   │   └── VendResultScreen       token display (electricity) + receipt
│   │
│   ├── SavingsTab
│   │   ├── SavingsOverview        total saved, accrued interest, APY (from config)
│   │   ├── GoalListScreen         progress rings per vault
│   │   ├── CreateGoalScreen       target + date + personalized recommendation
│   │   ├── AutoSaveSetup          amount + schedule picker (cron → friendly)
│   │   └── InterestNotification   daily accrual push notification
│   │
│   └── ProfileTab
│       ├── KycStatusScreen        tier badge + upgrade CTA + required-doc checklist
│       ├── CardsScreen            card list + channel toggles + per-channel limits
│       │   ├── CardDetailScreen   freeze/block, PIN change, spend limits, delivery tracking
│       │   └── RequestCardFlow    physical (48h delivery) or agent pickup code
│       ├── SecurityScreen         devices list, active-device pin, password reset (MFA)
│       ├── RewardsHub             cashback ledger, referral progress, milestones
│       ├── DisputePortal          log dispute (120-day window guard) + status + SLA
│       └── StatementsScreen       itemized statements + PDF export
```

**UX invariants:** transfers always show the name-enquiry match before PIN;
every error surfaces the exact limit kind (daily/device/cash) with the remaining
headroom; receipts are shareable images generated from kobo integers.

## 2. Business Banking (React Native, business switcher in header)

```
BusinessRoot
├── BusinessSwitcher        personal ⇄ multiple businesses under one login
├── BusinessDashboard
│   ├── CashflowChart       inflow/outflow by day (settlement-aware)
│   ├── SettlementCard      pending instant settlements + fee breakdown
│   ├── RewardHubCard       qualifying txs, earned cashback, calculation detail
│   └── TeamActivityFeed    who initiated/approved what (audit-visible)
├── PayoutsModule
│   ├── InitiatePayout      (ACCOUNTANT/ADMIN/BUSINESS_MANAGER — permission-gated)
│   │   └── ApprovalQueueBadge   dual-approval routing for caps
│   ├── BatchPayoutScreen   up to 5,000 recipients (CSV upload + validation)
│   └── PayoutStatusList    PENDING_AUTHORIZATION OTP challenge inline
├── TeamRbacScreen          invite (5 roles) · expense caps · permission matrix view
├── ExpenseCardsScreen      team expense cards, spend limits, categories
├── StatementsScreen        reconciliation view (ACCOUNTANT+), export
├── AuditTrailScreen        read-only (AUDITOR+), immutable log viewer
└── CashierModeScreen       CASHIER-only: receive payments + inflow view (no outbound)
```

## 3. POS / Moniebook-lite (React Native on SMART_POS + phone)

```
PosRoot
├── TerminalHome            serial + status + last heartbeat + fee schedule summary
├── CheckoutFlow            card withdrawal · purchase · Pay-with-Transfer
│   ├── AmountPad
│   ├── CardProcessingScreen  (tap/insert, auth code, RRN display)
│   └── ReceiptScreen         printable/shareable, declined receipt upload CTA
├── PushCheckoutListener    receives merchantReference pushes from portal
├── MoniebookLite (offline-first)
│   ├── InventoryScreen     products, stock levels, reorder alerts (local SQLite + sync)
│   ├── PosCheckoutScreen   cart → split payment (cash/card/transfer)
│   ├── InvoicesScreen      open/paid invoices, customer attach
│   ├── CustomerCrmScreen   directory, spend history, notes
│   └── SyncStatusBar       pending offline mutations, last sync watermark
├── SelfServiceScreen       hardware/software/transaction issue + swap request (48h SLA)
└── AgentFloatScreen        float position, commission ledger, cluster hierarchy view
```

## 4. Web Admin / Merchant Portal (Next.js)

```
PortalRoot (Next.js App Router, RBAC-middleware per route)
├── (auth)/login · /2fa
├── /dashboard               org KPIs, terminal fleet health, settlement totals
├── /merchants               onboarding pipeline (CAC verification for POS agents)
├── /terminals               inventory by serial (MINI/SMART), assign, decommission
│   └── /terminals/[id]      heartbeat map, fee schedule binding, ticket history
├── /feeschedules            versioned schedule editor (percent → flat-cap split)
├── /customers               support console (masked PII, tier state, watchlist ops)
│   └── /customers/[id]      KYC timeline, tier transitions, PND controls (dual-auth)
├── /loans                   underwriting queue: eligibility scorecards, 48h SLA clocks
│   └── /loans/[id]          cashflow telemetry, decision panel, repayment sweeps
├── /disputes                dispute queue (SLA countdown), evidence viewer, refunds
├── /reconciliation          runs, discrepancies, one-click settle/reverse actions
├── /aml                     STR/CTR/ITR drafts (24h deadline board), NFIU filing
├── /audit                   append-only audit log explorer (DPO access)
└── /settings                roles, IP allowlist status, egress-IP health (D06 monitor)
```

**Admin UX invariants:** every money-moving admin action requires dual
authorization; PII columns render masked (`BVN **** 6789`) with tap-to-reveal
logged to `audit_logs`; AML board sorts by `filing_deadline_at` (24h SLA) first.
