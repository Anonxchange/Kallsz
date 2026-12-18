import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  CreditCard,
  Database,
  Download,
  Phone,
  Plus,
  RefreshCw,
  Search,
  ShoppingBag,
  Trash2,
  Users,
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
  allWallets: UserWallet[];
  allWorkspaceNumbers: OwnedPhoneNumber[];
  onRefreshBalances?: () => Promise<CarrierBalanceSnapshot | null | void>;
  onRefreshWorkspace?: () => Promise<void>;
  getToken: () => Promise<string>;
  onSelectActiveNumber: (phoneNumber: string, provider?: SelectableTelephonyCarrier) => Promise<void>;
  onReleaseNumber: (numberId: string, phoneNumber: string) => Promise<void>;
  onRequestTopup: (amountCents: number, note?: string) => Promise<void>;
  onMarkNotificationsRead: (notificationIds?: string[]) => Promise<void>;
  onAdminTopup: (targetUserId: string, amountCents: number, note?: string) => Promise<void>;
  onAdminSetBalance: (
    targetUserId: string,
    balanceCents: number,
    lowBalanceThresholdCents?: number,
    note?: string,
  ) => Promise<void>;
}

interface CarrierOwnedNumber {
  phoneNumber: string;
  friendlyName: string;
  provider: SelectableTelephonyCarrier;
  providerNumberId: string;
  voiceEnabled: boolean;
  smsEnabled: boolean;
}

function formatUsd(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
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
      return 'Voice AI';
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
  providerStatus,
  ownedNumbers,
  callLogs,
  smsMessages,
  carrierBalances,
  wallet,
  usageLedger,
  notifications,
  rateCard,
  allWallets,
  allWorkspaceNumbers,
  onRefreshBalances,
  onRefreshWorkspace,
  getToken,
  onSelectActiveNumber,
  onReleaseNumber,
  onRequestTopup,
  onMarkNotificationsRead,
  onAdminTopup,
  onAdminSetBalance,
}: NumbersBalancePanelProps) {
  const carrier: SelectableTelephonyCarrier = 'signalwire';
  const [country, setCountry] = useState('US');
  const [regionFilter, setRegionFilter] = useState('');
  const [numberType, setNumberType] = useState<'local' | 'tollfree'>('local');
  const [areaCode, setAreaCode] = useState('');
  const [contains, setContains] = useState('');

  const [localBalanceData, setLocalBalanceData] = useState<CarrierBalanceSnapshot | null>(
    carrierBalances || null,
  );
  const [loadingBalance, setLoadingBalance] = useState(false);

  const [searchingNumbers, setSearchingNumbers] = useState(false);
  const [searchResults, setSearchResults] = useState<AvailablePhoneNumber[]>([]);
  const [buyingPhone, setBuyingPhone] = useState('');

  const [loadingCarrierOwned, setLoadingCarrierOwned] = useState(false);
  const [carrierOwned, setCarrierOwned] = useState<CarrierOwnedNumber[]>([]);
  const [importingPhone, setImportingPhone] = useState('');

  const [topupAmountUsd, setTopupAmountUsd] = useState('20');
  const [topupNote, setTopupNote] = useState('');
  const [submittingTopupRequest, setSubmittingTopupRequest] = useState(false);

  const [adminTopupInputs, setAdminTopupInputs] = useState<Record<string, string>>({});
  const [adminBusyUserId, setAdminBusyUserId] = useState('');
  const [editingWalletUserId, setEditingWalletUserId] = useState('');
  const [editBalanceUsd, setEditBalanceUsd] = useState('');
  const [editThresholdUsd, setEditThresholdUsd] = useState('4.00');
  const [showSqlHelper, setShowSqlHelper] = useState(false);

  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (carrierBalances) {
      setLocalBalanceData(carrierBalances);
    }
  }, [carrierBalances]);

  const balanceData = localBalanceData || carrierBalances || null;

  const fetchBalances = useCallback(async () => {
    if (!isOwner) return;
    setLoadingBalance(true);
    try {
      if (onRefreshBalances) {
        const refreshed = await onRefreshBalances();
        if (refreshed) {
          setLocalBalanceData(refreshed);
          return;
        }
      }
      const token = await getToken();
      const resp = await fetch('/api/billing/balance', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.ok) {
        setLocalBalanceData(await readJsonResponse<CarrierBalanceSnapshot>(resp));
      }
    } catch {
      // ignore transient network check error
    } finally {
      setLoadingBalance(false);
    }
  }, [isOwner, getToken, onRefreshBalances]);

  useEffect(() => {
    if (isOwner && !balanceData) {
      void fetchBalances();
    }
  }, [isOwner, balanceData, fetchBalances]);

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
  const smsRateCents = rateCard?.smsCentsPerSegment ?? 2;
  const estRemainingLiveMins = Math.floor(walletBalanceCents / Math.max(1, liveCallRateCents));
  const estRemainingSms = Math.floor(walletBalanceCents / Math.max(1, smsRateCents));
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

  const numbersByUserId = useMemo(() => {
    const map = new Map<string, OwnedPhoneNumber[]>();
    for (const num of allWorkspaceNumbers) {
      if (num.status !== 'active') continue;
      const uid = num.ownerUserId || num.purchasedBy || '';
      if (!uid) continue;
      const arr = map.get(uid) || [];
      arr.push(num);
      map.set(uid, arr);
    }
    return map;
  }, [allWorkspaceNumbers]);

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

  const handleAdminQuickTopup = async (targetWallet: UserWallet, amountCents: number) => {
    setErrorMsg('');
    setStatusMsg('');
    setAdminBusyUserId(targetWallet.userId);
    try {
      await onAdminTopup(
        targetWallet.userId,
        amountCents,
        `Admin top-up (${formatUsd(amountCents)})`,
      );
      setStatusMsg(
        `Added ${formatUsd(amountCents)} to ${targetWallet.email || targetWallet.displayName || 'user'}.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not add wallet credit.');
    } finally {
      setAdminBusyUserId('');
    }
  };

  const handleAdminCustomTopup = async (targetWallet: UserWallet) => {
    const raw = adminTopupInputs[targetWallet.userId] ?? '20';
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setErrorMsg('Enter a positive USD amount to credit.');
      return;
    }
    await handleAdminQuickTopup(targetWallet, Math.round(parsed * 100));
  };

  const handleSaveWalletEdit = async (targetWallet: UserWallet) => {
    setErrorMsg('');
    setStatusMsg('');
    const balUsd = Number(editBalanceUsd);
    const threshUsd = Number(editThresholdUsd);
    if (!Number.isFinite(balUsd) || balUsd < 0) {
      setErrorMsg('Balance must be $0.00 or greater.');
      return;
    }
    if (!Number.isFinite(threshUsd) || threshUsd < 0) {
      setErrorMsg('Low-balance alert threshold must be $0.00 or greater.');
      return;
    }
    setAdminBusyUserId(targetWallet.userId);
    try {
      await onAdminSetBalance(
        targetWallet.userId,
        Math.round(balUsd * 100),
        Math.round(threshUsd * 100),
        `Admin balance update to ${formatUsd(Math.round(balUsd * 100))}`,
      );
      setEditingWalletUserId('');
      setStatusMsg(
        `Updated ${targetWallet.email || targetWallet.displayName || 'user'} balance to ${formatUsd(Math.round(balUsd * 100))} (alert at ${formatUsd(Math.round(threshUsd * 100))}).`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not update wallet balance.');
    } finally {
      setAdminBusyUserId('');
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
      if (regionFilter.trim()) params.set('region', regionFilter.trim().toUpperCase());
      if (areaCode.trim()) params.set('areaCode', areaCode.trim());
      if (contains.trim()) params.set('contains', contains.trim());

      const resp = await fetch(`/api/numbers/search?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{
        results?: AvailablePhoneNumber[];
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not search available numbers.');
      }
      setSearchResults(data.results || []);
      if ((data.results || []).length === 0) {
        setStatusMsg('No matching numbers found. Try clearing the area code or digits filter.');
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
      if (isOwner) void fetchBalances();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Number purchase failed.');
    } finally {
      setBuyingPhone('');
    }
  };

  const handleLoadCarrierOwned = async () => {
    setErrorMsg('');
    setStatusMsg('');
    setLoadingCarrierOwned(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/numbers/owned', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{
        numbers?: CarrierOwnedNumber[];
        owned?: CarrierOwnedNumber[];
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not fetch call server numbers.');
      }
      const existingSet = new Set(
        (allWorkspaceNumbers.length > 0 ? allWorkspaceNumbers : activeOwnedNumbers).map(
          (n) => n.phoneNumber,
        ),
      );
      const unclaimed = (data.numbers || data.owned || []).filter(
        (n) => !existingSet.has(n.phoneNumber),
      );
      setCarrierOwned(unclaimed);
      if (unclaimed.length === 0) {
        setStatusMsg('All connected call server numbers are already assigned in this workspace.');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not fetch call server numbers.');
    } finally {
      setLoadingCarrierOwned(false);
    }
  };

  const handleImportCarrierNumber = async (item: CarrierOwnedNumber) => {
    if (!isOwner) return;
    setErrorMsg('');
    setStatusMsg('');
    setImportingPhone(item.phoneNumber);
    try {
      const token = await getToken();
      const resp = await fetch('/api/numbers/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          phoneNumber: item.phoneNumber,
          friendlyName: item.friendlyName || item.phoneNumber,
          provider: 'signalwire',
          providerNumberId: item.providerNumberId,
          voiceEnabled: item.voiceEnabled,
          smsEnabled: item.smsEnabled,
        }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Failed to claim number.');
      }
      await onRefreshWorkspace?.();
      setCarrierOwned((prev) => prev.filter((n) => n.phoneNumber !== item.phoneNumber));
      setStatusMsg(`Imported ${item.phoneNumber} to your personal lines.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to claim number.');
    } finally {
      setImportingPhone('');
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
                {formatUsd(walletBalanceCents)}
              </div>
              <div className="text-xs text-slate-600 mt-1 font-mono tabular-nums">
                Alert threshold: {formatUsd(lowThresholdCents)} · ~{estRemainingLiveMins} min call or ~{estRemainingSms} SMS left
              </div>
            </div>
            <div className="text-right">
              <span className="text-xs text-slate-500">My Active Caller ID</span>
              <div className="text-sm font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                {activeCallerId || 'No number bought yet'}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5 font-mono tabular-nums">
                Rates: {formatUsd(liveCallRateCents)}/min · {formatUsd(smsRateCents)}/SMS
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
          {isOwner && (
            <button
              type="button"
              disabled={loadingCarrierOwned}
              onClick={() => void handleLoadCarrierOwned()}
              className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              {loadingCarrierOwned ? 'Checking Servers...' : 'Import Carrier Number'}
            </button>
          )}
        </div>

        {carrierOwned.length > 0 && (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
            <div className="text-xs font-semibold text-slate-800">
              Unassigned Numbers Found on Connected Call Servers
            </div>
            <div className="divide-y divide-slate-200">
              {carrierOwned.map((item) => (
                <div
                  key={`${item.provider}_${item.phoneNumber}`}
                  className="py-2.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div>
                    <span className="text-sm font-mono tabular-nums font-medium text-slate-900">
                      {item.phoneNumber}
                    </span>
                    <span className="ml-2 text-xs text-slate-500">
                      · {formatCallServerLabel(item.provider)}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={importingPhone === item.phoneNumber}
                    onClick={() => void handleImportCarrierNumber(item)}
                    className="h-8 px-3 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0"
                  >
                    {importingPhone === item.phoneNumber ? 'Claiming...' : 'Assign to My Account'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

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

      {/* Section 3: Buy a Dedicated SignalWire Number (Available to Every User Using Their Prepaid Balance) */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Buy Your Own SignalWire Number</h2>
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
              <strong>Top-up required before buying:</strong> You can browse available SignalWire numbers below, but your account must be topped up before you can purchase a number.
            </span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Provider</label>
            <div className="w-full h-10 px-2.5 text-sm font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-lg flex items-center">
              SignalWire
            </div>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Country</label>
            <select
              value={country}
              onChange={(e) => setCountry(e.target.value)}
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
              value={regionFilter}
              onChange={(e) =>
                setRegionFilter(e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 2))
              }
              placeholder="All (e.g. NY, TX)"
              className="w-full h-10 px-2.5 text-sm font-mono uppercase bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Number Type</label>
            <select
              value={numberType}
              onChange={(e) => setNumberType(e.target.value as 'local' | 'tollfree')}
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
              placeholder="e.g. 415"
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

      {/* Section 5: Owner / Admin Wallet Top-Up & Direct DB Controls */}
      {isOwner && (
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
                <Users className="w-5 h-5 text-teal-700" />
                Admin: User Balances &amp; Top-Up Manager
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Top up any user&apos;s balance here or edit <span className="font-mono">public.user_wallets.balance_usd</span> directly in Supabase — changes sync live and notify the user.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowSqlHelper((prev) => !prev)}
              className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
            >
              <Database className="w-3.5 h-3.5" />
              {showSqlHelper ? 'Hide Direct DB SQL' : 'Direct DB Top-Up SQL'}
            </button>
          </div>

          {showSqlHelper && (
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2 text-xs text-slate-700">
              <p className="font-semibold text-slate-900">
                Direct Supabase Database Top-Up (Table Editor or SQL Editor)
              </p>
              <p>
                Editing <span className="font-mono">balance_usd</span> directly in the{' '}
                <span className="font-mono">public.user_wallets</span> table automatically syncs{' '}
                <span className="font-mono">balance_cents</span>, clears pending top-up alerts, logs the credit in{' '}
                <span className="font-mono">usage_ledger</span>, and sends a real-time notification to the user:
              </p>
              <pre className="p-3 rounded-lg bg-white border border-slate-200 font-mono text-[11px] overflow-x-auto text-slate-900">
{`-- Add $20.00 to a user's balance by email
UPDATE public.user_wallets
SET balance_usd = balance_usd + 20.00
WHERE email = 'user@example.com';

-- Or set an exact balance and custom $4.00 low-balance alert threshold
UPDATE public.user_wallets
SET balance_usd = 20.00, low_balance_threshold_cents = 400
WHERE email = 'user@example.com';`}
              </pre>
            </div>
          )}

          {allWallets.length === 0 ? (
            <div className="py-6 text-center text-sm text-slate-500 border border-dashed border-slate-200 rounded-xl">
              No user wallets found in this workspace yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                    <th className="py-2.5 pr-4">User</th>
                    <th className="py-2.5 pr-4">Owned Numbers</th>
                    <th className="py-2.5 pr-4 text-right">Balance</th>
                    <th className="py-2.5 pr-4 text-right">Total Spent</th>
                    <th className="py-2.5 pr-4">Status</th>
                    <th className="py-2.5 text-right">Top Up / Set Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {allWallets.map((w) => {
                    const userNums = numbersByUserId.get(w.userId) || [];
                    const busy = adminBusyUserId === w.userId;
                    const isEditing = editingWalletUserId === w.userId;
                    const rowZero = w.balanceCents <= 0;
                    const rowLow = w.balanceCents <= w.lowBalanceThresholdCents;
                    const customInputVal = adminTopupInputs[w.userId] ?? '20';

                    return (
                      <tr key={w.id}>
                        <td className="py-3 pr-4">
                          <div className="font-medium text-slate-900">
                            {w.displayName || w.email || w.userId.slice(0, 8)}
                          </div>
                          <div className="text-xs font-mono text-slate-500">{w.email || w.userId}</div>
                        </td>
                        <td className="py-3 pr-4 text-xs font-mono tabular-nums text-slate-700">
                          {userNums.length === 0 ? (
                            <span className="text-slate-400">None</span>
                          ) : (
                            <div className="space-y-0.5">
                              {userNums.slice(0, 2).map((n) => (
                                <div key={n.id}>{n.phoneNumber}</div>
                              ))}
                              {userNums.length > 2 && (
                                <div className="text-slate-400">+{userNums.length - 2} more</div>
                              )}
                            </div>
                          )}
                        </td>
                        <td
                          className={`py-3 pr-4 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                            rowZero ? 'text-red-700' : rowLow ? 'text-amber-800' : 'text-slate-900'
                          }`}
                        >
                          {formatUsd(w.balanceCents)}
                          <div className="text-[11px] font-normal text-slate-400">
                            alert @ {formatUsd(w.lowBalanceThresholdCents)}
                          </div>
                        </td>
                        <td className="py-3 pr-4 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                          {formatUsd(w.totalSpentCents)}
                        </td>
                        <td className="py-3 pr-4 text-xs whitespace-nowrap">
                          {w.topupRequested ? (
                            <div className="font-semibold text-amber-800">
                              Top-Up Requested ({formatUsd(w.topupRequestedAmountCents || 2000)})
                              {w.topupRequestNote && (
                                <div className="font-normal text-slate-500 max-w-[180px] truncate">
                                  {w.topupRequestNote}
                                </div>
                              )}
                            </div>
                          ) : rowZero ? (
                            <span className="font-semibold text-red-700">Balance Empty</span>
                          ) : rowLow ? (
                            <span className="font-semibold text-amber-700">Low Balance</span>
                          ) : (
                            <span className="text-emerald-700 font-medium">Active</span>
                          )}
                        </td>
                        <td className="py-3 text-right whitespace-nowrap">
                          {isEditing ? (
                            <div className="inline-flex items-center gap-1.5">
                              <input
                                type="number"
                                min={0}
                                step="0.01"
                                value={editBalanceUsd}
                                onChange={(e) => setEditBalanceUsd(e.target.value)}
                                placeholder="Bal $"
                                className="w-20 h-8 px-2 text-xs font-mono tabular-nums border border-slate-300 rounded-md"
                                title="Exact balance in USD"
                              />
                              <input
                                type="number"
                                min={0}
                                step="0.50"
                                value={editThresholdUsd}
                                onChange={(e) => setEditThresholdUsd(e.target.value)}
                                placeholder="Alert $"
                                className="w-16 h-8 px-2 text-xs font-mono tabular-nums border border-slate-300 rounded-md"
                                title="Low balance alert threshold in USD"
                              />
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleSaveWalletEdit(w)}
                                className="h-8 px-2.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-md"
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingWalletUserId('')}
                                className="h-8 px-2 text-xs text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-md"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleAdminQuickTopup(w, 2000)}
                                className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-semibold font-mono tabular-nums text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-md"
                              >
                                <Plus className="w-3 h-3" />
                                $20
                              </button>
                              <input
                                type="number"
                                min={1}
                                step="1"
                                value={customInputVal}
                                onChange={(e) =>
                                  setAdminTopupInputs((prev) => ({
                                    ...prev,
                                    [w.userId]: e.target.value,
                                  }))
                                }
                                className="w-16 h-8 px-2 text-xs font-mono tabular-nums border border-slate-200 rounded-md"
                                aria-label="Custom USD top-up amount"
                              />
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleAdminCustomTopup(w)}
                                className="h-8 px-2.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md"
                              >
                                Credit
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setEditingWalletUserId(w.userId);
                                  setEditBalanceUsd((w.balanceCents / 100).toFixed(2));
                                  setEditThresholdUsd((w.lowBalanceThresholdCents / 100).toFixed(2));
                                }}
                                className="h-8 px-2.5 text-xs font-medium text-slate-600 border border-slate-200 hover:bg-slate-50 rounded-md"
                              >
                                Set Exact
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Master Upstream Carrier Reserves (Admin Only) */}
          <div className="pt-4 border-t border-slate-200 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Upstream Call Server Balances (Admin Only)
                </h3>
                <p className="text-xs text-slate-500">
                  Master carrier account balances backing your users&apos; prepaid wallets.
                </p>
              </div>
              <button
                type="button"
                disabled={loadingBalance}
                onClick={() => void fetchBalances()}
                className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingBalance ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {(['signalwire'] as const).map((key) => {
                const info = balanceData?.carriers?.[key];
                const label = formatCallServerLabel(key);
                const isConfigured = Boolean(info?.configured);
                return (
                  <div
                    key={key}
                    className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/60 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-800">{label}</span>
                      <span
                        className={`text-[11px] font-medium ${
                          isConfigured && !info?.error
                            ? 'text-emerald-700'
                            : isConfigured
                              ? 'text-amber-700'
                              : 'text-slate-400'
                        }`}
                      >
                        {isConfigured && !info?.error ? 'Ready' : isConfigured ? 'Attention' : 'Standby'}
                      </span>
                    </div>
                    {!isConfigured ? (
                      <p className="text-xs text-slate-500 pt-0.5">Not configured</p>
                    ) : info?.error ? (
                      <p className="text-xs text-amber-700 pt-0.5 break-words">{info.error}</p>
                    ) : info?.balance !== undefined ? (
                      <div className="pt-0.5">
                        <div className="text-lg font-bold font-mono tabular-nums text-slate-900">
                          {info.currency === 'USD' ? '$' : `${info.currency || ''} `}
                          {Number(info.balance).toFixed(2)}
                        </div>
                        {info.availableCredit && (
                          <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                            Avail credit: ${Number(info.availableCredit).toFixed(2)}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="pt-0.5 text-xs font-medium text-emerald-700 capitalize">
                        {info?.status || 'Connected'}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
