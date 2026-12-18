export type SelectableTelephonyCarrier = 'telnyx' | 'twilio' | 'signalwire';
export type TelephonyProvider = SelectableTelephonyCarrier | 'plivo';
export type LiveSpeechEngine = 'streaming-stt-tts' | 'speech-to-speech' | 'rvc-stream';
export type VoiceProvider =
  | 'fish-audio'
  | 'cartesia'
  | 'elevenlabs'
  | 'self-hosted'
  | 'gemini-voice-design';
export type BaseVoiceName = 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';

export type BrandAccentColor =
  | 'teal'
  | 'indigo'
  | 'emerald'
  | 'blue'
  | 'violet'
  | 'rose'
  | 'amber'
  | 'slate';

export interface PublicPortalBranding {
  matched: boolean;
  slug: string;
  brandName: string;
  tagline: string;
  logoUrl: string;
  accentColor: BrandAccentColor;
  personalGreeting: string;
  baseDomain: string;
  portalUrl: string;
  resolvedBy: 'subdomain' | 'query' | 'none';
}

export interface WorkspaceConfig {
  id?: string;
  name: string;
  ownerId: string;
  ownerName: string;
  approved?: boolean;
  approvalStatus?: 'pending' | 'approved' | 'suspended';
  phoneNumber: string;
  telephonyProvider: TelephonyProvider;
  voiceProvider: VoiceProvider;
  voiceId: string;
  voiceName: string;
  voiceStylePrompt: string;
  voiceTranscript: string;
  baseVoiceName: BaseVoiceName;
  activeVoiceDocId?: string;
  monthlyBudgetCents: number;
  balanceCents?: number;
  subdomainSlug?: string;
  brandName?: string;
  brandTagline?: string;
  brandLogoUrl?: string;
  brandAccentColor?: BrandAccentColor;
  personalGreeting?: string;
  portalBaseDomain?: string;
  portalUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkspaceMember {
  id: string;
  uid: string;
  workspaceId: string;
  email: string;
  displayName: string;
  role: 'owner' | 'staff' | 'admin';
  inviteId?: string;
  active: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface StaffInvite {
  id: string;
  workspaceId: string;
  email: string;
  name: string;
  role: 'staff' | 'admin';
  token?: string;
  status: 'pending' | 'accepted' | 'revoked';
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ClonedVoice {
  id: string;
  workspaceId: string;
  ownerId?: string;
  name: string;
  voiceProvider: VoiceProvider;
  voiceId: string;
  stylePrompt: string;
  transcript: string;
  baseVoiceName: BaseVoiceName;
  verificationStatus?: 'pending_verification' | 'verified' | 'rejected';
  verificationPhrase?: string;
  speakerSimilarityScore?: number;
  consentAccepted?: boolean;
  consentRecordedAt?: string;
  hasSampleFile?: boolean;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface OwnedPhoneNumber {
  id: string;
  workspaceId: string;
  ownerUserId: string;
  phoneNumber: string;
  friendlyName: string;
  telephonyProvider: SelectableTelephonyCarrier;
  providerNumberId: string;
  monthlyCostCents: number;
  status: 'active' | 'released';
  voiceEnabled: boolean;
  smsEnabled: boolean;
  purchasedBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface UserWallet {
  id: string;
  workspaceId: string;
  userId: string;
  email: string;
  displayName: string;
  balanceUsd: number;
  balanceCents: number;
  totalToppedUpCents: number;
  totalSpentCents: number;
  lowBalanceThresholdCents: number;
  lowBalanceNotified: boolean;
  lowBalanceNotifiedAt?: string;
  topupRequested: boolean;
  topupRequestedAmountCents: number;
  topupRequestedAt?: string;
  topupRequestNote: string;
  activePhoneNumber: string;
  activeTelephonyProvider: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface UsageLedgerEntry {
  id: string;
  workspaceId: string;
  userId: string;
  eventType: 'topup' | 'call' | 'sms' | 'number_purchase' | 'voice_tts' | 'refund' | 'adjustment';
  amountCents: number;
  balanceAfterCents: number;
  provider: string;
  referenceId: string;
  description: string;
  createdAt?: string;
}

export interface UserNotification {
  id: string;
  workspaceId: string;
  userId: string;
  kind: 'low_balance' | 'zero_balance' | 'topup_completed' | 'topup_request' | 'number_purchased';
  title: string;
  message: string;
  read: boolean;
  createdAt?: string;
}

export interface BillingRateCard {
  lowBalanceThresholdCents: number;
  liveCallCentsPerMin: number;
  standardCallCentsPerMin: number;
  smsCentsPerSegment: number;
  smsCentsUsCa?: number;
  smsCentsUk?: number;
  smsCentsAu?: number;
  smsCentsIntl?: number;
  freeVoiceCloneLimit?: number;
  voiceCloneExtraCents?: number;
  markupMultiplier: number;
}

export interface WalletAlertEvent {
  kind: 'low_balance' | 'zero_balance' | 'topup_completed' | 'wallet_update';
  balanceCents: number;
  balanceUsd: number;
  lowBalanceThresholdCents: number;
  lowBalance: boolean;
  exhausted: boolean;
  message?: string;
  providerCallId?: string;
}

export interface AvailablePhoneNumber {
  phoneNumber: string;
  region: string;
  provider: SelectableTelephonyCarrier;
  monthlyCostCents: number;
  upfrontCostCents: number;
  voiceEnabled: boolean;
  smsEnabled: boolean;
}

export interface CarrierBalanceEntry {
  configured: boolean;
  balance?: string;
  currency?: string;
  availableCredit?: string;
  creditLimit?: string;
  status?: string;
  error?: string;
}

export interface CarrierBalanceSnapshot {
  carriers: Partial<Record<SelectableTelephonyCarrier, CarrierBalanceEntry>>;
  fetchedAt: string;
}

export interface Contact {
  id: string;
  workspaceId: string;
  name: string;
  phone: string;
  company: string;
  notes: string;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SmsMessage {
  id: string;
  workspaceId: string;
  fromPhone?: string;
  toPhone?: string;
  contactPhone: string;
  contactName: string;
  direction: 'inbound' | 'outbound';
  body: string;
  status: 'received' | 'queued' | 'sent' | 'delivered' | 'failed';
  provider: string;
  providerMessageId: string;
  costCents: number;
  handledByUid: string;
  handledByName: string;
  errorMessage?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SmsDraft {
  id: string;
  toPhone: string;
  contactName: string;
  fromPhone?: string;
  body: string;
  updatedAt: string;
}

export interface CallLog {
  id: string;
  workspaceId: string;
  userId?: string;
  contactPhone: string;
  contactName: string;
  direction: 'outbound' | 'inbound';
  status: 'ringing' | 'active' | 'completed' | 'failed' | 'local-preview';
  voiceMode: 'cloned-live' | 'scripted-tts';
  scriptText: string;
  durationSec: number;
  telephonyProvider: string;
  voiceProvider: string;
  providerCallId: string;
  estimatedCostCents: number;
  staffUid: string;
  staffName: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface VoiceScript {
  id: string;
  workspaceId: string;
  title: string;
  category: 'greeting' | 'appointment' | 'follow-up' | 'billing' | 'support';
  text: string;
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProviderStatus {
  telephonyConfigured: boolean;
  telnyxConfigured?: boolean;
  telnyxSmsConfigured?: boolean;
  telnyxApiKeyConfigured?: boolean;
  telnyxFromNumberConfigured?: boolean;
  telnyxConnectionIdConfigured?: boolean;
  telnyxConnectionSource?: 'secret' | 'auto' | 'missing';
  telnyxAppName?: string;
  telnyxOutboundProfileAssigned?: boolean;
  telnyxCallControlAppCount?: number;
  telnyxNumberLinked?: boolean;
  telnyxConnectionError?: string;
  twilioConfigured?: boolean;
  signalwireConfigured?: boolean;
  signalwireFromNumber?: string;
  signalwireMissingFields?: string[];
  telnyxFromNumber?: string;
  twilioFromNumber?: string;
  selectedTelephonyProvider?: SelectableTelephonyCarrier | null;
  activeTelephonyProvider: SelectableTelephonyCarrier | null;
  fromNumber: string;
  voiceCloneConfigured: boolean;
  activeVoiceProvider: VoiceProvider;
  geminiConfigured: boolean;
  deepgramConfigured?: boolean;
  speechToSpeechAvailable?: boolean;
  rvcConfigured?: boolean;
  seedVcConfigured?: boolean;
  rvcWsUrlConfigured?: boolean;
  websocketEnabled?: boolean;
  webhookUrlTelnyx: string;
  webhookUrlTwilio: string;
  webhookUrlSignalwire?: string;
  callWebhookUrlTelnyx?: string;
  callWebhookUrlTwilio?: string;
  callWebhookUrlSignalwire?: string;
  publicWebhookReachable?: boolean;
  publicWebhookMessage?: string;
  publicWebhookSplitHost?: boolean;
  publicWebhookSplitMessage?: string;
}

export interface IncomingCallEvent {
  id: string;
  providerCallId: string;
  fromPhone: string;
  toPhone: string;
  contactName?: string;
  provider: 'telnyx' | 'twilio' | 'signalwire' | 'local-preview';
  receivedAt: string;
}

export interface CallStatusEvent {
  providerCallId: string;
  status: 'ringing' | 'active' | 'completed' | 'failed';
  rawStatus?: string;
  provider?: string;
}

export type ActiveTab =
  | 'dialer'
  | 'sms'
  | 'voice'
  | 'numbers'
  | 'contacts'
  | 'branding'
  | 'staff'
  | 'stack';
