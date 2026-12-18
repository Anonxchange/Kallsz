import { useMemo, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  CreditCard,
  Phone,
  Search,
  ShoppingBag,
  Trash2,
} from 'lucide-react';
import type {
  AvailablePhoneNumber,
  BillingRateCard,
  CallLog,
  CarrierBalanceSnapshot,
  OwnedPhoneNumber,
  ProviderStatus,
  SelectableTelephonyCarrier,
  SmsMessage,
  UsageLedgerEntry,
  UserNotification,
  UserWallet,
  WorkspaceConfig,
} from '../types';
import { readJsonResponse } from '../utils/http';
import { formatCallServerLabel } from '../utils/serverLabels';

interface NumbersBalancePanelProps {
  isOwner: boolean;
  currentUserId: string;
  workspace: WorkspaceConfig | null;
  providerStatus: ProviderStatus | null;
  ownedNumbers: OwnedPhoneNumber[];
  callLogs: CallLog[];
  smsMessages: SmsMessage[];
  carrierBalances?: CarrierBalanceSnapshot | null;
  wallet: UserWallet | null;
  usageLedger: UsageLedgerEntry[];
  notifications: UserNotification[];
  rateCard: BillingRateCard | null;
  allWallets?: UserWallet[];
  allWorkspaceNumbers?: OwnedPhoneNumber[];
  onRefreshBalances?: () => Promise<CarrierBalanceSnapshot | null | void>;
  onRefreshWorkspace?: () => Promise<void>;
  getToken: () => Promise<string>;
  onSelectActiveNumber: (phoneNumber: string, provider?: SelectableTelephonyCarrier) => Promise<void>;
  onReleaseNumber: (numberId: string, phoneNumber: string) => Promise<void>;
  onRequestTopup: (amountCents: number, note?: string) => Promise<void>;
  onMarkNotificationsRead: (notificationIds?: string[]) => Promise<void>;
  onAdminTopup?: (targetUserId: string, amountCents: number, note?: string) => Promise<void>;
  onAdminSetBalance?: (
    targetUserId: string,
    balanceCents: number,
    lowBalanceThresholdCents?: number,
    note?: string,
  ) => Promise<void>;
}

function formatUsd(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const hasFraction = Math.abs(abs - Math.round(abs)) > 0.0001;
  return `${sign}$${(abs / 100).toFixed(hasFraction ? 3 : 2)}`;
}

function formatWalletUsd(balanceUsd: number | undefined, fallbackCents: number): string {
  const usd =
    typeof balanceUsd === 'number' && Number.isFinite(balanceUsd)
      ? balanceUsd
      : fallbackCents / 100;
  const sign = usd < 0 ? '-' : '';
  const abs = Math.abs(usd);
  const roundedCents = Math.round(abs * 100) / 100;
  const hasSubCent = Math.abs(abs - roundedCents) > 0.00005;
  return `${sign}$${abs.toFixed(hasSubCent ? 3 : 2)}`;
}

function formatTimestamp(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatLedgerType(eventType: UsageLedgerEntry['eventType']): string {
  switch (eventType) {
    case 'topup':
      return 'Top-Up';
    case 'call':
      return 'Voice Call';
    case 'sms':
      return 'SMS';
    case 'number_purchase':
      return 'Number Buy';
    case 'voice_tts':
      return 'Voice Clone / AI';
    case 'refund':
      return 'Refund';
    case 'adjustment':
      return 'DB Adjust';
    default:
      return eventType;
  }
}

export function NumbersBalancePanel({
  isOwner,
  currentUserId,
  workspace,
  ownedNumbers,
  callLogs,
  smsMessages,
  wallet,
  usageLedger,
  notifications,
  rateCard,
  onRefreshWorkspace,
  getToken,
  onSelectActiveNumber,
  onReleaseNumber,
  onRequestTopup,
  onMarkNotificationsRead,
}: NumbersBalancePanelProps) {
  const carrier: SelectableTelephonyCarrier = 'signalwire';
  const [country, setCountry] = useState('US');
  const [regionFilter, setRegionFilter] = useState('');
  const [numberType, setNumberType] = useState<'local' | 'tollfree'>('local');
  const [areaCode, setAreaCode] = useState('');
  const [contains, setContains] = useState('');

  const [searchingNumbers, setSearchingNumbers] = useState(false);
  const [searchResults, setSearchResults] = useState<AvailablePhoneNumber[]>([]);
  const [buyingPhone, setBuyingPhone] = useState('');

  const [topupAmountUsd, setTopupAmountUsd] = useState('20');
  const [topupNote, setTopupNote] = useState('');
  const [submittingTopupRequest, setSubmittingTopupRequest] = useState(false);

  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const supportsStateRegion = country === 'US' || country === 'CA';

  const activeOwnedNumbers = useMemo(
    () => ownedNumbers.filter((n) => n.status === 'active'),
    [ownedNumbers],
  );

  const unreadNotifications = useMemo(
    () => notifications.filter((n) => !n.read),
    [notifications],
  );

  const walletBalanceCents = wallet?.balanceCents ?? workspace?.balanceCents ?? 0;
  const hasToppedUp = (wallet?.totalToppedUpCents ?? 0) > 0;
  const lowThresholdCents = wallet?.lowBalanceThresholdCents ?? rateCard?.lowBalanceThresholdCents ?? 400;
  const isZeroBalance = walletBalanceCents <= 0;
  const isLowBalance = walletBalanceCents <= lowThresholdCents;
  const liveCallRateCents = rateCard?.liveCallCentsPerMin ?? 8;
  const smsRateCents = rateCard?.smsCentsUsCa ?? rateCard?.smsCentsPerSegment ?? 1.2;
  const smsUkRateCents = rateCard?.smsCentsUk ?? 5.5;
  const smsAuRateCents = rateCard?.smsCentsAu ?? 6.8;
  const smsIntlRateCents = rateCard?.smsCentsIntl ?? 8.5;
  const freeVoiceCloneLimit = rateCard?.freeVoiceCloneLimit ?? 5;
  const voiceCloneExtraCents = rateCard?.voiceCloneExtraCents ?? 0.4;
  const exactBalanceCents =
    typeof wallet?.balanceUsd === 'number' && Number.isFinite(wallet.balanceUsd)
      ? wallet.balanceUsd * 100
      : walletBalanceCents;
  const estRemainingLiveMins = Math.floor(exactBalanceCents / Math.max(0.1, liveCallRateCents));
  const estRemainingSms = Math.floor(exactBalanceCents / Math.max(0.1, smsRateCents));
  const activeCallerId = workspace?.phoneNumber || '';

  const trackedUsageCents = useMemo(() => {
    const callCents = callLogs.reduce((sum, c) => sum + (Number(c.estimatedCostCents) || 0), 0);
    const smsCents = smsMessages.reduce((sum, s) => sum + (Number(s.costCents) || 0), 0);
    const numbersMonthlyCents = activeOwnedNumbers.reduce(
      (sum, n) => sum + (Number(n.monthlyCostCents) || 0),
      0,
    );
    return { callCents, smsCents, numbersMonthlyCents };
  }, [callLogs, smsMessages, activeOwnedNumbers]);

  const handleSubmitTopupRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    const parsedUsd = Number(topupAmountUsd);
    if (!Number.isFinite(parsedUsd) || parsedUsd < 1) {
      setErrorMsg('Enter a top-up amount of at least $1.00.');
      return;
    }
    setSubmittingTopupRequest(true);
    try {
      const amountCents = Math.round(parsedUsd * 100);
      await onRequestTopup(amountCents, topupNote.trim());
      setStatusMsg(
        `Top-up request for ${formatUsd(amountCents)} submitted. Your balance will update automatically once credited.`,
      );
      setTopupNote('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not submit top-up request.');
    } finally {
      setSubmittingTopupRequest(false);
    }
  };

  const handleSearchNumbers = async () => {
    setErrorMsg('');
    setStatusMsg('');
    setSearchingNumbers(true);
    try {
      const token = await getToken();
      const params = new URLSearchParams({
        provider: carrier,
        country,
        numberType,
      });
      if (supportsStateRegion && regionFilter.trim()) {
        params.set('region', regionFilter.trim().toUpperCase());
      }
      if (areaCode.trim()) params.set('areaCode', areaCode.trim());
      if (contains.trim()) params.set('contains', contains.trim());

      const resp = await fetch(`/api/numbers/search?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{
        results?: AvailablePhoneNumber[];
        message?: string;
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not search available numbers.');
      }
      setSearchResults(data.results || []);
      if ((data.results || []).length === 0) {
        setStatusMsg(
          data.message ||
            'No matching numbers found for this country. Try clearing the area code or digits filter.',
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Number search failed.');
    } finally {
      setSearchingNumbers(false);
    }
  };

  const handlePurchase = async (item: AvailablePhoneNumber) => {
    setErrorMsg('');
    setStatusMsg('');
    if (!hasToppedUp) {
      setErrorMsg(
        `Top up required: You must top up your account before buying ${item.phoneNumber} (${formatUsd(item.monthlyCostCents)}). Use "Request a Balance Top-Up" above first.`,
      );
      return;
    }
    if (walletBalanceCents < item.monthlyCostCents) {
      setErrorMsg(
        `Insufficient balance (${formatUsd(walletBalanceCents)}) to buy ${item.phoneNumber} (${formatUsd(item.monthlyCostCents)}). Request a top-up above first.`,
      );
      return;
    }
    setBuyingPhone(item.phoneNumber);
    try {
      const token = await getToken();
      const resp = await fetch('/api/numbers/buy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          phoneNumber: item.phoneNumber,
          provider: 'signalwire',
          friendlyName: `${item.region || country} Line`,
        }),
      });
      const data = await readJsonResponse<{
        phoneNumber?: string;
        provider?: SelectableTelephonyCarrier;
        walletBalanceCents?: number;
        error?: string;
      }>(resp);
      if (!resp.ok || !data.phoneNumber) {
        throw new Error(data.error || 'Could not purchase phone number.');
      }

      await onRefreshWorkspace?.();
      setSearchResults((prev) => prev.filter((n) => n.phoneNumber !== item.phoneNumber));
      const newBal =
        typeof data.walletBalanceCents === 'number'
          ? ` Remaining balance: ${formatUsd(data.walletBalanceCents)}.`
          : '';
      setStatusMsg(
        `Purchased ${data.phoneNumber} on ${formatCallServerLabel(data.provider || item.provider)} as your dedicated number.${newBal}`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Number purchase failed.');
    } finally {
      setBuyingPhone('');
    }
  };

  return (
    <div className="space-y-6">
      {statusMsg && (
        <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-sm text-emerald-900">
          <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-emerald-700" />
          <span>{statusMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-red-50 border border-red-200 text-sm text-red-900">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-red-700" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Row 1: Personal Prepaid Wallet + Notifications */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">My Prepaid Balance &amp; Usage</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                API usage is metered in real time. Hard cap stops calling, SMS, and purchases at $0.00.
              </p>
            </div>
            <CreditCard className="w-5 h-5 text-teal-700 shrink-0" />
          </div>

          <div
            className={`p-4 rounded-xl border flex flex-wrap items-baseline justify-between gap-4 ${
              isZeroBalance
                ? 'bg-red-50/70 border-red-200'
                : isLowBalance
                  ? 'bg-amber-50/70 border-amber-200'
                  : 'bg-slate-50 border-slate-200'
            }`}
          >
            <div>
              <span className="text-xs font-medium text-slate-600">Available Credit</span>
              <div
                className={`text-3xl font-bold tracking-tight font-mono tabular-nums mt-0.5 ${
                  isZeroBalance
                    ? 'text-red-700'
                    : isLowBalance
                      ? 'text-amber-800'
                      : 'text-slate-900'
                }`}
              >
                {formatWalletUsd(wallet?.balanceUsd, walletBalanceCents)}
              </div>
              <div className="text-xs text-slate-600 mt-1 font-mono tabular-nums">
                Alert threshold: {formatUsd(lowThresholdCents)} · ~{estRemainingLiveMins} min call or ~{estRemainingSms} US/CA SMS left
              </div>
            </div>
            <div className="text-right">
              <span className="text-xs text-slate-500">My Active Caller ID</span>
              <div className="text-sm font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                {activeCallerId || 'No number bought yet'}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5 font-mono tabular-nums">
                Call {formatUsd(liveCallRateCents)}/min · SMS {formatUsd(smsRateCents)} US/CA ({formatUsd(smsUkRateCents)} UK / {formatUsd(smsAuRateCents)} AU / {formatUsd(smsIntlRateCents)} Intl)
              </div>
              <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                Voice clone: {freeVoiceCloneLimit} free, then {formatUsd(voiceCloneExtraCents)}/clone
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
            <div className="p-3 rounded-lg border border-slate-200">
              <div className="text-slate-500">Total Topped Up</div>
              <div className="font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                {formatUsd(wallet?.totalToppedUpCents ?? 0)}
              </div>
            </div>
            <div className="p-3 rounded-lg border border-slate-200">
              <div className="text-slate-500">Total API Spend</div>
              <div className="font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                {formatUsd(wallet?.totalSpentCents ?? trackedUsageCents.callCents + trackedUsageCents.smsCents)}
              </div>
            </div>
            <div className="p-3 rounded-lg border border-slate-200">
              <div className="text-slate-500">My Numbers</div>
              <div className="font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                {activeOwnedNumbers.length} ({formatUsd(trackedUsageCents.numbersMonthlyCents)}/mo)
              </div>
            </div>
            <div className="p-3 rounded-lg border border-slate-200">
              <div className="text-slate-500">Top-Up Status</div>
              <div
                className={`font-semibold mt-0.5 ${
                  wallet?.topupRequested ? 'text-amber-700' : 'text-slate-800'
                }`}
              >
                {wallet?.topupRequested
                  ? `Requested ${formatUsd(wallet.topupRequestedAmountCents || 2000)}`
                  : 'None pending'}
              </div>
            </div>
          </div>

          <form
            onSubmit={handleSubmitTopupRequest}
            className="pt-4 border-t border-slate-200 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Request a Balance Top-Up</h3>
                <p className="text-xs text-slate-500">
                  Notify the administrator when you want funds added to your prepaid balance.
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                {(['10', '20', '50', '100'] as const).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setTopupAmountUsd(preset)}
                    className={`h-7 px-2.5 text-xs font-mono tabular-nums font-medium rounded-md border transition-colors ${
                      topupAmountUsd === preset
                        ? 'bg-teal-50 border-teal-300 text-teal-800'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    ${preset}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
              <div className="sm:col-span-3">
                <label className="block text-[11px] font-medium text-slate-600 mb-1">
                  Amount (USD)
                </label>
                <input
                  type="number"
                  min={1}
                  step="1"
                  value={topupAmountUsd}
                  onChange={(e) => setTopupAmountUsd(e.target.value)}
                  className="w-full h-9 px-2.5 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                />
              </div>
              <div className="sm:col-span-6">
                <label className="block text-[11px] font-medium text-slate-600 mb-1">
                  Note (optional)
                </label>
                <input
                  type="text"
                  value={topupNote}
                  onChange={(e) => setTopupNote(e.target.value)}
                  placeholder="e.g. Paid via transfer, please add $20"
                  className="w-full h-9 px-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                />
              </div>
              <div className="sm:col-span-3 flex items-end">
                <button
                  type="submit"
                  disabled={submittingTopupRequest}
                  className="w-full h-9 px-3 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
                >
                  {submittingTopupRequest ? 'Sending...' : 'Request Top-Up'}
                </button>
              </div>
            </div>
          </form>
        </section>

        {/* Alerts & Notifications */}
        <section className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Balance Alerts</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Automatic notifications at {formatUsd(lowThresholdCents)}, $0.00, and top-ups.
              </p>
            </div>
            {unreadNotifications.length > 0 && (
              <button
                type="button"
                onClick={() => void onMarkNotificationsRead()}
                className="h-8 px-2.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
              >
                Mark all read
              </button>
            )}
          </div>

          {notifications.length === 0 ? (
            <div className="py-10 px-4 text-center border border-dashed border-slate-200 rounded-xl space-y-1.5">
              <Bell className="w-5 h-5 text-slate-400 mx-auto" />
              <p className="text-sm font-medium text-slate-700">No alerts yet</p>
              <p className="text-xs text-slate-500">
                You will be notified here and in the header whenever your balance reaches{' '}
                {formatUsd(lowThresholdCents)} or receives a top-up.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 max-h-[320px] overflow-y-auto -mx-2 px-2">
              {notifications.slice(0, 12).map((n) => (
                <div
                  key={n.id}
                  className={`py-3 space-y-1 ${n.read ? 'opacity-75' : ''}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`text-xs font-semibold ${
                        n.kind === 'zero_balance'
                          ? 'text-red-700'
                          : n.kind === 'low_balance' || n.kind === 'topup_request'
                            ? 'text-amber-800'
                            : n.kind === 'topup_completed'
                              ? 'text-emerald-700'
                              : 'text-slate-900'
                      }`}
                    >
                      {n.title}
                    </span>
                    <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                      {formatTimestamp(n.createdAt)}
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed">{n.message}</p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Section 2: User's Own Purchased Phone Numbers */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">My Dedicated Phone Numbers</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Each user owns and calls from their own purchased numbers. Inbound calls and SMS route directly to the owner.
            </p>
          </div>
        </div>

        {activeOwnedNumbers.length === 0 ? (
          <div className="py-8 text-center text-sm text-slate-500 border border-dashed border-slate-200 rounded-xl">
            You have not bought a phone number yet. Search live inventory below and purchase your own line using your prepaid balance.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-2.5 pr-4">Phone Number</th>
                  <th className="py-2.5 pr-4">Call Server</th>
                  <th className="py-2.5 pr-4">Capabilities</th>
                  <th className="py-2.5 pr-4">Monthly</th>
                  <th className="py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {activeOwnedNumbers.map((num) => {
                  const isActiveLine = workspace?.phoneNumber === num.phoneNumber;
                  const canManage = isOwner || !num.ownerUserId || num.ownerUserId === currentUserId;
                  return (
                    <tr key={num.id}>
                      <td className="py-3 pr-4">
                        <div className="font-mono tabular-nums font-medium text-slate-900">
                          {num.phoneNumber}
                        </div>
                        {num.friendlyName && (
                          <div className="text-xs text-slate-500">{num.friendlyName}</div>
                        )}
                      </td>
                      <td className="py-3 pr-4 text-slate-700">
                        {formatCallServerLabel(num.telephonyProvider)}
                      </td>
                      <td className="py-3 pr-4 text-xs text-slate-600">
                        {[num.voiceEnabled ? 'Voice' : null, num.smsEnabled ? 'SMS' : null]
                          .filter(Boolean)
                          .join(' · ')}
                      </td>
                      <td className="py-3 pr-4 font-mono tabular-nums text-slate-700">
                        {formatUsd(num.monthlyCostCents)}/mo
                      </td>
                      <td className="py-3 text-right space-x-2 whitespace-nowrap">
                        {isActiveLine ? (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 px-2.5 py-1 bg-emerald-50 border border-emerald-200 rounded-lg">
                            <Phone className="w-3 h-3" />
                            Active Line
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              void onSelectActiveNumber(num.phoneNumber, num.telephonyProvider)
                            }
                            className="h-8 px-3 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg transition-colors whitespace-nowrap"
                          >
                            Set Active Line
                          </button>
                        )}
                        {canManage && (
                          <button
                            type="button"
                            onClick={() => void onReleaseNumber(num.id, num.phoneNumber)}
                            title="Release this number"
                            className="p-1.5 text-slate-400 hover:text-red-600 rounded-md transition-colors align-middle"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Section 3: Buy a Dedicated Call Server Number (Available to Every User Using Their Prepaid Balance) */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Buy Your Own Call Server Number</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Standard local numbers: $2.99/mo · Toll-free &amp; $1+ numbers: $4.99/mo · Available balance: {formatUsd(walletBalanceCents)}.
            </p>
          </div>
          <ShoppingBag className="w-5 h-5 text-teal-700 shrink-0" />
        </div>

        {!hasToppedUp && (
          <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-amber-700" />
            <span>
              <strong>Top-up required before buying:</strong> You can browse available Call Server numbers below, but your account must be topped up before you can purchase a number.
            </span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Provider</label>
            <div className="w-full h-10 px-2.5 text-sm font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-lg flex items-center">
              Call Server
            </div>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Country</label>
            <select
              value={country}
              onChange={(e) => {
                const next = e.target.value;
                setCountry(next);
                setSearchResults([]);
                setStatusMsg('');
                setErrorMsg('');
                if (next !== 'US' && next !== 'CA') {
                  setRegionFilter('');
                }
              }}
              className="w-full h-10 px-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            >
              <option value="US">US (+1)</option>
              <option value="CA">CA (+1)</option>
              <option value="GB">UK (+44)</option>
              <option value="AU">AU (+61)</option>
            </select>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">State / Region</label>
            <input
              type="text"
              value={supportsStateRegion ? regionFilter : ''}
              disabled={!supportsStateRegion}
              onChange={(e) =>
                setRegionFilter(e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 2))
              }
              placeholder={supportsStateRegion ? 'All (e.g. NY, TX)' : 'US / CA only'}
              className="w-full h-10 px-2.5 text-sm font-mono uppercase bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700 disabled:bg-slate-50 disabled:text-slate-400"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Number Type</label>
            <select
              value={numberType}
              onChange={(e) => {
                setNumberType(e.target.value as 'local' | 'tollfree');
                setSearchResults([]);
              }}
              className="w-full h-10 px-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            >
              <option value="local">Local</option>
              <option value="tollfree">Toll-Free</option>
            </select>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Area Code</label>
            <input
              type="text"
              value={areaCode}
              onChange={(e) => setAreaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder={
                country === 'GB'
                  ? 'e.g. 20'
                  : country === 'AU'
                    ? 'e.g. 2'
                    : country === 'CA'
                      ? 'e.g. 416'
                      : 'e.g. 415'
              }
              className="w-full h-10 px-2.5 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Contains</label>
            <input
              type="text"
              value={contains}
              onChange={(e) => setContains(e.target.value.slice(0, 12))}
              placeholder="555 or WORD"
              className="w-full h-10 px-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
          </div>

          <div className="sm:col-span-12 flex justify-end">
            <button
              type="button"
              disabled={searchingNumbers}
              onClick={() => void handleSearchNumbers()}
              className="h-10 px-5 inline-flex items-center justify-center gap-1.5 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Search className="w-4 h-4" />
              {searchingNumbers ? 'Searching Live Inventory...' : 'Search Live Numbers'}
            </button>
          </div>
        </div>

        {searchResults.length > 0 && (
          <div className="overflow-x-auto border-t border-slate-100 pt-3">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-2.5 pr-4">Available Number</th>
                  <th className="py-2.5 pr-4">Region</th>
                  <th className="py-2.5 pr-4">Features</th>
                  <th className="py-2.5 pr-4">Cost</th>
                  <th className="py-2.5 text-right">Purchase</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {searchResults.map((item) => {
                  const canAfford = hasToppedUp && walletBalanceCents >= item.monthlyCostCents;
                  return (
                    <tr key={item.phoneNumber}>
                      <td className="py-3 pr-4 font-mono tabular-nums font-semibold text-slate-900">
                        {item.phoneNumber}
                      </td>
                      <td className="py-3 pr-4 text-slate-600">{item.region}</td>
                      <td className="py-3 pr-4 text-xs text-slate-600">
                        {[item.voiceEnabled ? 'Voice' : null, item.smsEnabled ? 'SMS' : null]
                          .filter(Boolean)
                          .join(' · ')}
                      </td>
                      <td className="py-3 pr-4 font-mono tabular-nums text-slate-700">
                        {formatUsd(item.monthlyCostCents)}/mo
                      </td>
                      <td className="py-3 text-right">
                        <button
                          type="button"
                          disabled={!canAfford || buyingPhone === item.phoneNumber}
                          onClick={() => void handlePurchase(item)}
                          title={
                            !hasToppedUp
                              ? 'Top up your account before buying a phone number'
                              : canAfford
                                ? `Buy ${item.phoneNumber} for ${formatUsd(item.monthlyCostCents)}`
                                : 'Top up your prepaid balance to buy this number'
                          }
                          className="h-8 px-3.5 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap shrink-0"
                        >
                          {buyingPhone === item.phoneNumber
                            ? 'Purchasing...'
                            : !hasToppedUp
                              ? 'Top Up Required'
                              : canAfford
                                ? 'Buy Number'
                                : 'Insufficient Balance'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Section 4: Usage & Balance Ledger */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Usage &amp; Transaction Ledger</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Every top-up, number purchase, SMS segment, and metered call minute deducted from your balance.
          </p>
        </div>

        {usageLedger.length === 0 ? (
          <div className="py-8 text-center text-sm text-slate-500 border border-dashed border-slate-200 rounded-xl">
            No balance transactions recorded yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-2.5 pr-4">Date</th>
                  <th className="py-2.5 pr-4">Type</th>
                  <th className="py-2.5 pr-4">Description</th>
                  <th className="py-2.5 pr-4 text-right">Amount</th>
                  <th className="py-2.5 text-right">Balance After</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {usageLedger.map((entry) => {
                  const isCredit = entry.amountCents >= 0;
                  return (
                    <tr key={entry.id}>
                      <td className="py-2.5 pr-4 text-xs font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {formatTimestamp(entry.createdAt)}
                      </td>
                      <td className="py-2.5 pr-4 text-xs font-medium text-slate-700 whitespace-nowrap">
                        {formatLedgerType(entry.eventType)}
                      </td>
                      <td className="py-2.5 pr-4 text-xs text-slate-600">{entry.description || '—'}</td>
                      <td
                        className={`py-2.5 pr-4 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                          isCredit ? 'text-emerald-700' : 'text-slate-900'
                        }`}
                      >
                        {isCredit ? `+${formatUsd(entry.amountCents)}` : formatUsd(entry.amountCents)}
                      </td>
                      <td className="py-2.5 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {formatUsd(entry.balanceAfterCents)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
