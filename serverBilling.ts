import {
  getSupabaseAdmin,
  getSupabaseServiceClient,
  isSupabaseServerConfigured,
} from './serverSupabase.ts';

export interface BillingRateCard {
  lowBalanceThresholdCents: number;
  liveCallCentsPerMin: number;
  standardCallCentsPerMin: number;
  smsCentsPerSegment: number;
  smsCentsUsCa: number;
  smsCentsUk: number;
  smsCentsAu: number;
  smsCentsIntl: number;
  freeVoiceCloneLimit: number;
  voiceCloneExtraCents: number;
  markupMultiplier: number;
}

export interface MappedUserWallet {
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
  activeVoiceDocId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface WalletDebitResult {
  ok: boolean;
  insufficientBalance: boolean;
  debitedCents: number;
  requiredCents: number;
  balanceCents: number;
  balanceUsd: number;
  lowBalanceThresholdCents: number;
  lowBalance: boolean;
  exhausted: boolean;
  justTriggeredLowAlert: boolean;
  error?: string;
}

function parsePositiveNum(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

export function getBillingRateCard(): BillingRateCard {
  // Real Call Server (SignalWire) base rates + carrier passthrough + modest retail markup:
  // - US/CA 10DLC SMS: ~$0.00415 base + ~$0.0035 carrier fee -> $0.012/segment (1.2¢)
  // - UK (+44) SMS: ~$0.042 carrier termination -> $0.055/segment (5.5¢)
  // - Australia (+61) SMS: ~$0.052 carrier termination -> $0.068/segment (6.8¢)
  // - Other International SMS: ~$0.065 avg termination -> $0.085/segment (8.5¢)
  // - Extra custom voice clone (beyond 5 free outside defaults): $0.004 (0.4¢)
  const smsCentsUsCa = Number(
    parsePositiveNum(
      process.env.BILLING_SMS_CENTS_US_CA || process.env.BILLING_SMS_CENTS_PER_SEGMENT,
      1.2,
      0.1,
    ).toFixed(4),
  );
  const smsCentsUk = Number(
    parsePositiveNum(process.env.BILLING_SMS_CENTS_UK, 5.5, 0.1).toFixed(4),
  );
  const smsCentsAu = Number(
    parsePositiveNum(process.env.BILLING_SMS_CENTS_AU, 6.8, 0.1).toFixed(4),
  );
  const smsCentsIntl = Number(
    parsePositiveNum(process.env.BILLING_SMS_CENTS_INTL, 8.5, 0.1).toFixed(4),
  );

  return {
    lowBalanceThresholdCents: Math.round(
      parsePositiveNum(process.env.BILLING_LOW_BALANCE_THRESHOLD_CENTS, 400, 0),
    ),
    liveCallCentsPerMin: Math.round(
      parsePositiveNum(process.env.BILLING_LIVE_CALL_CENTS_PER_MIN, 8, 1),
    ),
    standardCallCentsPerMin: Math.round(
      parsePositiveNum(process.env.BILLING_STANDARD_CALL_CENTS_PER_MIN, 4, 1),
    ),
    smsCentsPerSegment: smsCentsUsCa,
    smsCentsUsCa,
    smsCentsUk,
    smsCentsAu,
    smsCentsIntl,
    freeVoiceCloneLimit: Math.round(
      parsePositiveNum(process.env.BILLING_FREE_VOICE_CLONE_LIMIT, 5, 0),
    ),
    voiceCloneExtraCents: Number(
      parsePositiveNum(process.env.BILLING_VOICE_CLONE_EXTRA_CENTS, 0.4, 0.01).toFixed(4),
    ),
    markupMultiplier: parsePositiveNum(process.env.BILLING_MARKUP_MULTIPLIER, 1.25, 1.0),
  };
}

export function formatCentsUsd(cents: number): string {
  const safe = Math.max(0, Number(cents) || 0);
  const usd = safe / 100;
  if (safe > 0 && Math.abs(safe - Math.round(safe)) > 0.0001) {
    return `$${usd.toFixed(safe < 1 ? 3 : 3)}`;
  }
  return `$${usd.toFixed(2)}`;
}

export function getSmsRateCentsForDestination(toPhone?: string | null): {
  rateCents: number;
  regionLabel: string;
} {
  const rates = getBillingRateCard();
  const digits = (toPhone || '').replace(/\D/g, '');
  if (!digits) {
    return { rateCents: rates.smsCentsUsCa, regionLabel: 'US/CA' };
  }
  if ((digits.length === 11 && digits.startsWith('1')) || digits.length === 10) {
    return { rateCents: rates.smsCentsUsCa, regionLabel: 'US/CA' };
  }
  if (digits.startsWith('44')) {
    return { rateCents: rates.smsCentsUk, regionLabel: 'UK' };
  }
  if (digits.startsWith('61')) {
    return { rateCents: rates.smsCentsAu, regionLabel: 'AU' };
  }
  return { rateCents: rates.smsCentsIntl, regionLabel: 'Intl' };
}

export function applyRetailNumberMarkupCents(carrierBaseCostCents: number): number {
  const safeBase = Number.isFinite(carrierBaseCostCents) ? Math.max(0, carrierBaseCostCents) : 100;
  return safeBase < 100 ? 299 : 499;
}

export function computeSignalWireCarrierBaseCostCents(
  phoneNumber: string,
  numberType?: 'local' | 'tollfree',
): number {
  if (numberType === 'tollfree') {
    return 200; // $2.00 carrier base
  }
  const digits = (phoneNumber || '').replace(/\D/g, '');
  const isNorthAmerica =
    (digits.length === 11 && digits.startsWith('1')) || digits.length === 10;
  if (isNorthAmerica) {
    const npa = digits.length === 11 ? digits.slice(1, 4) : digits.slice(0, 3);
    if (['800', '888', '877', '866', '855', '844', '833'].includes(npa)) {
      return 200; // $2.00 carrier base (toll-free)
    }
    return 85; // $0.85 carrier base (US/CA local, under $1.00)
  }
  return 150; // $1.50 carrier base (international, >= $1.00)
}

export function computeSignalWireNumberPriceCents(
  phoneNumber: string,
  numberType?: 'local' | 'tollfree',
): number {
  const baseCents = computeSignalWireCarrierBaseCostCents(phoneNumber, numberType);
  return applyRetailNumberMarkupCents(baseCents);
}

export function countSmsSegments(body: string): number {
  const text = (body || '').trim();
  if (!text) return 1;
  const hasNonAscii = /[^\x20-\x7E\r\n]/.test(text);
  const singleLimit = hasNonAscii ? 70 : 160;
  const multiLimit = hasNonAscii ? 67 : 153;
  if (text.length <= singleLimit) return 1;
  return Math.ceil(text.length / multiLimit);
}

export function calculateSmsCostCents(
  body: string,
  actualCarrierPriceUsd?: number | null,
  toPhone?: string | null,
): { costCents: number; segments: number; regionLabel: string; rateCentsPerSegment: number } {
  const rates = getBillingRateCard();
  const segments = countSmsSegments(body);
  const { rateCents, regionLabel } = getSmsRateCentsForDestination(toPhone);
  const baseRetailCents = Number((segments * rateCents).toFixed(4));
  if (
    typeof actualCarrierPriceUsd === 'number' &&
    Number.isFinite(actualCarrierPriceUsd) &&
    Math.abs(actualCarrierPriceUsd) > 0
  ) {
    const carrierMarkedUpCents = Number(
      (Math.abs(actualCarrierPriceUsd) * 100 * rates.markupMultiplier).toFixed(4),
    );
    return {
      costCents: Math.max(baseRetailCents, carrierMarkedUpCents),
      segments,
      regionLabel,
      rateCentsPerSegment: rateCents,
    };
  }
  return {
    costCents: Math.max(0.4, baseRetailCents),
    segments,
    regionLabel,
    rateCentsPerSegment: rateCents,
  };
}

export function getCallRateCentsPerMin(voiceMode: string): number {
  const rates = getBillingRateCard();
  return voiceMode === 'scripted-tts'
    ? rates.standardCallCentsPerMin
    : rates.liveCallCentsPerMin;
}

export function calculateCallIncrementalCostCents(
  deltaSeconds: number,
  voiceMode: string,
  actualCarrierPriceUsd?: number | null,
): number {
  if (deltaSeconds <= 0) return 0;
  const rates = getBillingRateCard();
  if (
    typeof actualCarrierPriceUsd === 'number' &&
    Number.isFinite(actualCarrierPriceUsd) &&
    Math.abs(actualCarrierPriceUsd) > 0
  ) {
    const carrierCents = Math.abs(actualCarrierPriceUsd) * 100 * rates.markupMultiplier;
    const aiSurcharge =
      voiceMode === 'cloned-live' ? (deltaSeconds / 60) * Math.max(0, rates.liveCallCentsPerMin - rates.standardCallCentsPerMin) : 0;
    return Math.max(1, Math.ceil(carrierCents + aiSurcharge));
  }
  const perMin = getCallRateCentsPerMin(voiceMode);
  return Math.max(1, Math.ceil((deltaSeconds / 60) * perMin));
}

export function computeMaxCallSecondsForBalance(balanceCents: number, voiceMode: string): number {
  const perMin = Math.max(1, getCallRateCentsPerMin(voiceMode));
  if (balanceCents <= 0) return 0;
  return Math.floor((balanceCents / perMin) * 60);
}

export function mapWalletRow(w: Record<string, unknown>): MappedUserWallet {
  const balanceCents = Math.max(0, Math.round(Number(w.balance_cents ?? 0)));
  return {
    id: String(w.id || ''),
    workspaceId: String(w.workspace_id || ''),
    userId: String(w.user_id || ''),
    email: String(w.email || ''),
    displayName: String(w.display_name || ''),
    balanceUsd: Number(
      typeof w.balance_usd === 'number' || typeof w.balance_usd === 'string'
        ? Number(w.balance_usd).toFixed(4)
        : (balanceCents / 100).toFixed(4),
    ),
    balanceCents,
    totalToppedUpCents: Math.max(0, Math.round(Number(w.total_topped_up_cents ?? 0))),
    totalSpentCents: Math.max(0, Number(w.total_spent_cents ?? 0)),
    lowBalanceThresholdCents: Math.max(0, Math.round(Number(w.low_balance_threshold_cents ?? 400))),
    lowBalanceNotified: Boolean(w.low_balance_notified),
    lowBalanceNotifiedAt: w.low_balance_notified_at ? String(w.low_balance_notified_at) : undefined,
    topupRequested: Boolean(w.topup_requested),
    topupRequestedAmountCents: Math.max(
      0,
      Math.round(Number(w.topup_requested_amount_cents ?? 2000)),
    ),
    topupRequestedAt: w.topup_requested_at ? String(w.topup_requested_at) : undefined,
    topupRequestNote: String(w.topup_request_note || ''),
    activePhoneNumber: String(w.active_phone_number || ''),
    activeTelephonyProvider: 'signalwire',
    activeVoiceDocId: w.active_voice_doc_id ? String(w.active_voice_doc_id) : undefined,
    createdAt: w.created_at ? String(w.created_at) : undefined,
    updatedAt: w.updated_at ? String(w.updated_at) : undefined,
  };
}

export function mapLedgerRow(row: Record<string, unknown>) {
  return {
    id: String(row.id || ''),
    workspaceId: String(row.workspace_id || ''),
    userId: String(row.user_id || ''),
    eventType: String(row.event_type || 'adjustment'),
    amountCents: Number(row.amount_cents ?? 0),
    balanceAfterCents: Math.max(0, Math.round(Number(row.balance_after_cents ?? 0))),
    provider: String(row.provider || ''),
    referenceId: String(row.reference_id || ''),
    description: String(row.description || ''),
    createdAt: row.created_at ? String(row.created_at) : undefined,
  };
}

export function mapNotificationRow(row: Record<string, unknown>) {
  return {
    id: String(row.id || ''),
    workspaceId: String(row.workspace_id || ''),
    userId: String(row.user_id || ''),
    kind: String(row.kind || 'low_balance'),
    title: String(row.title || ''),
    message: String(row.message || ''),
    read: Boolean(row.read),
    createdAt: row.created_at ? String(row.created_at) : undefined,
  };
}

function getBillingDbClient(explicitAccessToken?: string) {
  if (explicitAccessToken) {
    return getSupabaseAdmin(explicitAccessToken);
  }
  return getSupabaseServiceClient() || getSupabaseAdmin();
}

export async function ensureAndLoadUserWallet(
  workspaceId: string,
  userId: string,
  explicitAccessToken?: string,
): Promise<MappedUserWallet | null> {
  if (!isSupabaseServerConfigured() || !workspaceId || !userId) return null;
  const client = getBillingDbClient(explicitAccessToken);
  const { data, error } = await client.rpc('ensure_user_wallet', {
    p_workspace_id: workspaceId,
    p_user_id: userId,
  });
  if (!error && data) {
    return mapWalletRow(data as Record<string, unknown>);
  }
  const { data: fallback } = await client
    .from('user_wallets')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('user_id', userId)
    .maybeSingle();
  return fallback ? mapWalletRow(fallback as Record<string, unknown>) : null;
}

export async function debitUserWallet(params: {
  workspaceId: string;
  userId: string;
  amountCents: number;
  eventType: 'call' | 'sms' | 'number_purchase' | 'voice_tts' | 'adjustment';
  provider?: string;
  referenceId?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  allowPartialClamp?: boolean;
  explicitAccessToken?: string;
}): Promise<WalletDebitResult> {
  const client = getBillingDbClient(params.explicitAccessToken);
  const { data, error } = await client.rpc('debit_user_wallet', {
    p_workspace_id: params.workspaceId,
    p_user_id: params.userId,
    p_amount_cents: Math.max(0, params.amountCents),
    p_event_type: params.eventType,
    p_provider: params.provider || '',
    p_reference_id: params.referenceId || '',
    p_description: params.description || '',
    p_metadata: params.metadata || {},
    p_allow_partial_clamp: Boolean(params.allowPartialClamp),
  });

  if (error || !data) {
    return {
      ok: false,
      insufficientBalance: false,
      debitedCents: 0,
      requiredCents: Math.ceil(Math.max(0, params.amountCents)),
      balanceCents: 0,
      balanceUsd: 0,
      lowBalanceThresholdCents: getBillingRateCard().lowBalanceThresholdCents,
      lowBalance: true,
      exhausted: false,
      justTriggeredLowAlert: false,
      error: error?.message || 'Unable to debit user wallet.',
    };
  }

  const res = data as Record<string, unknown>;
  const ok = Boolean(res.ok);
  const balanceCents = Math.max(0, Math.round(Number(res.balance_cents ?? 0)));
  const balanceUsd = Number(
    typeof res.balance_usd === 'number' || typeof res.balance_usd === 'string'
      ? Number(res.balance_usd).toFixed(4)
      : (balanceCents / 100).toFixed(4),
  );
  const threshold = Math.max(
    0,
    Math.round(Number(res.low_balance_threshold_cents ?? getBillingRateCard().lowBalanceThresholdCents)),
  );
  return {
    ok,
    insufficientBalance: !ok && String(res.error || '') === 'insufficient_balance',
    debitedCents: Math.max(0, Number(Number(res.debited_cents ?? 0).toFixed(4))),
    requiredCents: Math.max(0, Number(Number(res.required_cents ?? params.amountCents).toFixed(4))),
    balanceCents,
    balanceUsd,
    lowBalanceThresholdCents: threshold,
    lowBalance: Boolean(res.low_balance ?? balanceCents <= threshold),
    exhausted: Boolean(res.exhausted ?? balanceUsd <= 0),
    justTriggeredLowAlert: Boolean(res.just_triggered_low_alert),
    error: res.error ? String(res.error) : undefined,
  };
}

export async function refundUserWallet(params: {
  workspaceId: string;
  userId: string;
  amountCents: number;
  provider?: string;
  referenceId?: string;
  description?: string;
  explicitAccessToken?: string;
}): Promise<boolean> {
  const refundIntCents = Math.round(params.amountCents);
  if (refundIntCents <= 0 || !isSupabaseServerConfigured()) return false;
  try {
    const client = getBillingDbClient(params.explicitAccessToken);
    const { error } = await client.rpc('refund_user_wallet', {
      p_workspace_id: params.workspaceId,
      p_user_id: params.userId,
      p_amount_cents: refundIntCents,
      p_provider: params.provider || '',
      p_reference_id: params.referenceId || '',
      p_description: params.description || 'Automatic refund after failed request',
    });
    return !error;
  } catch {
    return false;
  }
}

export interface ResolvedOwnedNumber {
  ok: boolean;
  phoneNumber?: string;
  telephonyProvider?: 'telnyx' | 'twilio' | 'signalwire';
  error?: string;
  statusCode?: number;
}

export async function resolveUserOwnedNumber(params: {
  workspaceId: string;
  userId: string;
  requestedFromNumber?: string;
  preferredProvider?: string | null;
  explicitAccessToken?: string;
}): Promise<ResolvedOwnedNumber> {
  const client = getBillingDbClient(params.explicitAccessToken);
  const { data: rows, error } = await client
    .from('phone_numbers')
    .select('id,phone_number,telephony_provider,owner_user_id,purchased_by,status')
    .eq('workspace_id', params.workspaceId)
    .eq('status', 'active')
    .eq('telephony_provider', 'signalwire')
    .eq('owner_user_id', params.userId)
    .order('created_at', { ascending: false })
    .limit(50);

  if (error) {
    return {
      ok: false,
      statusCode: 500,
      error: `Could not verify your owned Call Server numbers: ${error.message}`,
    };
  }

  const owned = (rows || []) as Array<{
    phone_number: string;
    telephony_provider: string;
  }>;

  if (owned.length === 0) {
    return {
      ok: false,
      statusCode: 422,
      error:
        'You do not own a Call Server phone number yet. Go to Numbers & Balance and buy your own Call Server number before placing calls or sending SMS.',
    };
  }

  const normalizeDigits = (v: string) => v.replace(/\D/g, '');
  const reqRaw = (params.requestedFromNumber || '').trim();

  if (reqRaw) {
    const reqDigits = normalizeDigits(reqRaw);
    const matched = owned.find(
      (n) => n.phone_number === reqRaw || (reqDigits && normalizeDigits(n.phone_number) === reqDigits),
    );
    if (!matched) {
      return {
        ok: false,
        statusCode: 403,
        error: `You can only call or text using a Call Server phone number that you personally own (${reqRaw} is not owned by your account).`,
      };
    }
    return {
      ok: true,
      phoneNumber: matched.phone_number,
      telephonyProvider: 'signalwire',
    };
  }

  // Fallback to wallet active_phone_number if it belongs to this user
  const wallet = await ensureAndLoadUserWallet(
    params.workspaceId,
    params.userId,
    params.explicitAccessToken,
  );
  if (wallet?.activePhoneNumber) {
    const activeMatch = owned.find((n) => n.phone_number === wallet.activePhoneNumber);
    if (activeMatch) {
      return {
        ok: true,
        phoneNumber: activeMatch.phone_number,
        telephonyProvider: 'signalwire',
      };
    }
  }

  const pick = owned[0];
  return {
    ok: true,
    phoneNumber: pick.phone_number,
    telephonyProvider: 'signalwire',
  };
}

export async function findNumberOwnerByPhone(phone: string): Promise<{
  workspaceId?: string;
  ownerUserId?: string;
}> {
  if (!phone || !isSupabaseServerConfigured()) return {};
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  const candidateSet = new Set<string>([trimmed]);
  if (digits) {
    candidateSet.add(digits);
    candidateSet.add(`+${digits}`);
    if (digits.length === 10) {
      candidateSet.add(`+1${digits}`);
      candidateSet.add(`1${digits}`);
    } else if (digits.length === 11 && digits.startsWith('1')) {
      candidateSet.add(digits.slice(1));
    }
  }
  const candidates = Array.from(candidateSet).filter(Boolean);

  try {
    const client = getSupabaseServiceClient() || getSupabaseAdmin();
    const { data: numRows } = await client
      .from('phone_numbers')
      .select('workspace_id,owner_user_id,purchased_by')
      .eq('status', 'active')
      .eq('telephony_provider', 'signalwire')
      .in('phone_number', candidates)
      .limit(1);

    if (numRows?.[0]?.workspace_id) {
      const resolvedOwner = String(numRows[0].owner_user_id || numRows[0].purchased_by || '');
      if (resolvedOwner) {
        return {
          workspaceId: String(numRows[0].workspace_id),
          ownerUserId: resolvedOwner,
        };
      }
    }

    // Fallback: match active user_wallets.active_phone_number in case a line is set on the wallet
    const { data: walletRows } = await client
      .from('user_wallets')
      .select('workspace_id,user_id')
      .in('active_phone_number', candidates)
      .limit(1);

    if (walletRows?.[0]?.workspace_id && walletRows?.[0]?.user_id) {
      return {
        workspaceId: String(walletRows[0].workspace_id),
        ownerUserId: String(walletRows[0].user_id),
      };
    }
  } catch {
    // non-fatal webhook lookup
  }
  return {};
}

export async function fetchCarrierCallBillingSnapshot(params: {
  provider: 'telnyx' | 'twilio' | 'signalwire';
  providerCallId: string;
  lamlAccountsBaseUrl?: string;
  lamlAuthHeader?: string;
}): Promise<{ durationSec?: number; priceUsd?: number } | null> {
  try {
    if (
      (params.provider === 'twilio' || params.provider === 'signalwire') &&
      params.lamlAccountsBaseUrl &&
      params.lamlAuthHeader
    ) {
      const resp = await fetch(
        `${params.lamlAccountsBaseUrl}/Calls/${encodeURIComponent(params.providerCallId)}.json`,
        {
          headers: {
            Authorization: params.lamlAuthHeader,
            Accept: 'application/json',
          },
        },
      );
      if (!resp.ok) return null;
      const json = (await resp.json()) as { duration?: string | number; price?: string | number | null };
      const durationSec = json.duration !== undefined ? Number(json.duration) : undefined;
      const priceUsd =
        json.price !== undefined && json.price !== null && json.price !== ''
          ? Math.abs(Number(json.price))
          : undefined;
      return {
        durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
        priceUsd: Number.isFinite(priceUsd) ? priceUsd : undefined,
      };
    }
  } catch {
    // ignore transient lookup failures
  }
  return null;
}
