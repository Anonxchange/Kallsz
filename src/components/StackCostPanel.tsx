import { useMemo, useState } from 'react';
import { DollarSign } from 'lucide-react';
import type { BillingRateCard, CallLog, ProviderStatus, SmsMessage } from '../types';
import { formatCallServerLabel, formatVoiceEngineLabel } from '../utils/serverLabels';

interface StackCostPanelProps {
  providerStatus: ProviderStatus | null;
  callLogs: CallLog[];
  smsMessages: SmsMessage[];
  rateCard?: BillingRateCard | null;
  onSelectTelephonyProvider?: (provider: 'telnyx' | 'twilio' | 'signalwire') => Promise<void>;
  switchingTelephony?: boolean;
  onAutoSetupTelnyx?: () => Promise<{
    ok: boolean;
    error?: string;
    connectionId?: string;
    numberLinked?: boolean;
  }>;
  onAttachTelnyxOutboundProfile?: (profileId?: string) => Promise<{
    ok: boolean;
    error?: string;
    outboundProfileId?: string;
  }>;
  onVerifySignalWire?: () => Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }>;
  onVerifyRvc?: () => Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }>;
  onVerifyDeepgram?: () => Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }>;
  settingUpTelnyx?: boolean;
}

export function StackCostPanel({
  providerStatus,
  callLogs,
  smsMessages,
  rateCard,
  onSelectTelephonyProvider,
  switchingTelephony,
  onAutoSetupTelnyx,
  onAttachTelnyxOutboundProfile,
  onVerifySignalWire,
  onVerifyRvc,
  onVerifyDeepgram,
  settingUpTelnyx,
}: StackCostPanelProps) {
  const [monthlyMinutes, setMonthlyMinutes] = useState(1500);
  const [monthlySms, setMonthlySms] = useState(2000);
  const [telnyxSetupMsg, setTelnyxSetupMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [signalwireVerifyMsg, setSignalwireVerifyMsg] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [verifyingSignalwire, setVerifyingSignalwire] = useState(false);
  const [rvcVerifyMsg, setRvcVerifyMsg] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [verifyingRvc, setVerifyingRvc] = useState(false);
  const [deepgramVerifyMsg, setDeepgramVerifyMsg] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [verifyingDeepgram, setVerifyingDeepgram] = useState(false);
  const [telnyxProfileIdInput, setTelnyxProfileIdInput] = useState('');

  const actualSpendDollars = useMemo(() => {
    const callCents = callLogs.reduce((acc, c) => acc + (c.estimatedCostCents || 0), 0);
    const smsCents = smsMessages.reduce((acc, m) => acc + (m.costCents || 0), 0);
    return (callCents + smsCents) / 100;
  }, [callLogs, smsMessages]);

  const liveCallUsd = (rateCard?.liveCallCentsPerMin ?? 8) / 100;
  const scriptedCallUsd = (rateCard?.standardCallCentsPerMin ?? 4) / 100;
  const smsUsCaUsd = (rateCard?.smsCentsUsCa ?? rateCard?.smsCentsPerSegment ?? 1.2) / 100;
  const smsUkUsd = (rateCard?.smsCentsUk ?? 5.5) / 100;
  const smsAuUsd = (rateCard?.smsCentsAu ?? 6.8) / 100;
  const smsIntlUsd = (rateCard?.smsCentsIntl ?? 8.5) / 100;
  const freeVoiceCloneLimit = rateCard?.freeVoiceCloneLimit ?? 5;
  const voiceCloneExtraUsd = (rateCard?.voiceCloneExtraCents ?? 0.4) / 100;

  const stackComparisons = useMemo(() => {
    return [
      {
        name: 'United States & Canada (+1)',
        fit: 'Local 10DLC SMS + Live Cloned Voice (includes carrier passthrough)',
        callRate: `$${liveCallUsd.toFixed(2)} / min`,
        voiceRate: `$${scriptedCallUsd.toFixed(2)} / min scripted`,
        smsRate: `$${smsUsCaUsd.toFixed(3)} / seg`,
        didCost: '$2.99 / mo',
        monthlyTotal: 2.99 + monthlyMinutes * liveCallUsd + monthlySms * smsUsCaUsd,
      },
      {
        name: 'US / Canada Toll-Free (+1 8xx)',
        fit: 'High-deliverability nationwide Toll-Free line',
        callRate: `$${liveCallUsd.toFixed(2)} / min`,
        voiceRate: `$${scriptedCallUsd.toFixed(2)} / min scripted`,
        smsRate: `$${smsUsCaUsd.toFixed(3)} / seg`,
        didCost: '$4.99 / mo',
        monthlyTotal: 4.99 + monthlyMinutes * liveCallUsd + monthlySms * smsUsCaUsd,
      },
      {
        name: 'United Kingdom (+44)',
        fit: 'UK local voice + carrier-rated UK mobile SMS',
        callRate: `$${liveCallUsd.toFixed(2)} / min`,
        voiceRate: `$${scriptedCallUsd.toFixed(2)} / min scripted`,
        smsRate: `$${smsUkUsd.toFixed(3)} / seg`,
        didCost: '$4.99 / mo',
        monthlyTotal: 4.99 + monthlyMinutes * liveCallUsd + monthlySms * smsUkUsd,
      },
      {
        name: 'Australia (+61)',
        fit: 'AU local voice + carrier-rated AU mobile SMS',
        callRate: `$${liveCallUsd.toFixed(2)} / min`,
        voiceRate: `$${scriptedCallUsd.toFixed(2)} / min scripted`,
        smsRate: `$${smsAuUsd.toFixed(3)} / seg`,
        didCost: '$4.99 / mo',
        monthlyTotal: 4.99 + monthlyMinutes * liveCallUsd + monthlySms * smsAuUsd,
      },
      {
        name: 'International Destinations (Global)',
        fit: 'Cross-border voice & international carrier SMS routes',
        callRate: `$${liveCallUsd.toFixed(2)} / min`,
        voiceRate: `$${scriptedCallUsd.toFixed(2)} / min scripted`,
        smsRate: `$${smsIntlUsd.toFixed(3)} / seg`,
        didCost: '$4.99 / mo',
        monthlyTotal: 4.99 + monthlyMinutes * liveCallUsd + monthlySms * smsIntlUsd,
      },
    ];
  }, [
    liveCallUsd,
    scriptedCallUsd,
    smsUsCaUsd,
    smsUkUsd,
    smsAuUsd,
    smsIntlUsd,
    monthlyMinutes,
    monthlySms,
  ]);

  return (
    <div className="space-y-6">
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Tracked Workspace Spend</p>
          <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 mt-1">
            ${actualSpendDollars.toFixed(4)}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            {callLogs.length} calls · {smsMessages.length} SMS logged
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-slate-500">Routing Server</p>
            <span className="px-2 py-0.5 text-[11px] font-medium rounded-md bg-slate-100 text-slate-800">
              Call Server
            </span>
          </div>
          <p className="text-lg font-semibold text-slate-900">
            {providerStatus?.signalwireConfigured
              ? 'Call Server (Connected)'
              : 'Call Server (setup required)'}
          </p>
          <p className="text-xs text-slate-500 leading-relaxed">
            Call Server:{' '}
            {providerStatus?.signalwireConfigured
              ? 'Ready · Dedicated number required per account (buy under Numbers & Balance)'
              : 'Not set'}
          </p>
          {providerStatus?.telnyxSmsConfigured && !providerStatus?.telnyxConnectionIdConfigured && onAutoSetupTelnyx && (
            <div className="pt-1 space-y-1.5">
              <button
                type="button"
                disabled={Boolean(settingUpTelnyx)}
                onClick={async () => {
                  setTelnyxSetupMsg(null);
                  const res = await onAutoSetupTelnyx();
                  setTelnyxSetupMsg(
                    res.ok
                      ? {
                          tone: 'ok',
                          text: res.connectionId
                            ? `Voice App ready (ID: ${res.connectionId})`
                            : 'Call Server 1 Voice App linked.',
                        }
                      : { tone: 'err', text: res.error || 'Auto-setup failed.' },
                  );
                }}
                className="px-2.5 py-1 text-[11px] font-medium bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-50 rounded-md transition-colors"
              >
                {settingUpTelnyx ? 'Linking Voice App...' : 'Auto-Create & Link Voice App'}
              </button>
              {telnyxSetupMsg && (
                <p
                  className={`text-[11px] ${
                    telnyxSetupMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                  }`}
                >
                  {telnyxSetupMsg.text}
                </p>
              )}
            </div>
          )}
          {providerStatus?.telnyxConfigured &&
            providerStatus?.telnyxOutboundProfileAssigned === false &&
            onAttachTelnyxOutboundProfile && (
              <div className="pt-1 space-y-1.5">
                <p className="text-[11px] text-amber-800">
                  Needs Outbound Voice Profile attached to Call Server 1 Voice App:
                </p>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={telnyxProfileIdInput}
                    onChange={(e) => setTelnyxProfileIdInput(e.target.value)}
                    placeholder="Outbound Profile ID (optional)"
                    className="flex-1 min-w-0 h-7 px-2 text-[11px] font-mono bg-slate-50 border border-slate-300 rounded text-slate-900 focus:outline-none focus:ring-1 focus:ring-teal-700"
                  />
                  <button
                    type="button"
                    disabled={Boolean(settingUpTelnyx)}
                    onClick={async () => {
                      setTelnyxSetupMsg(null);
                      const res = await onAttachTelnyxOutboundProfile(telnyxProfileIdInput);
                      if (res.ok) {
                        setTelnyxProfileIdInput('');
                        setTelnyxSetupMsg({
                          tone: 'ok',
                          text: `Outbound Voice Profile attached (${res.outboundProfileId || 'ready'}).`,
                        });
                      } else {
                        setTelnyxSetupMsg({
                          tone: 'err',
                          text: res.error || 'Could not attach Outbound Profile.',
                        });
                      }
                    }}
                    className="h-7 px-2.5 text-[11px] font-medium bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-50 rounded transition-colors whitespace-nowrap shrink-0"
                  >
                    {settingUpTelnyx ? 'Attaching...' : 'Attach Profile'}
                  </button>
                </div>
                {telnyxSetupMsg && (
                  <p
                    className={`text-[11px] ${
                      telnyxSetupMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                    }`}
                  >
                    {telnyxSetupMsg.text}
                  </p>
                )}
              </div>
            )}
          {providerStatus?.signalwireConfigured && onVerifySignalWire && (
            <div className="pt-1 space-y-1.5">
              <button
                type="button"
                disabled={verifyingSignalwire}
                onClick={async () => {
                  setVerifyingSignalwire(true);
                  setSignalwireVerifyMsg(null);
                  try {
                    const res = await onVerifySignalWire();
                    setSignalwireVerifyMsg(
                      res.ok
                        ? {
                            tone: 'ok',
                            text: res.message || 'Call Server credentials verified.',
                          }
                        : {
                            tone: 'err',
                            text: res.error || 'Call Server authentication failed.',
                          },
                    );
                  } finally {
                    setVerifyingSignalwire(false);
                  }
                }}
                className="px-2.5 py-1 text-[11px] font-medium bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50 rounded-md transition-colors"
              >
                {verifyingSignalwire ? 'Verifying Call Server...' : 'Verify Call Server'}
              </button>
              {signalwireVerifyMsg && (
                <p
                  className={`text-[11px] leading-relaxed ${
                    signalwireVerifyMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                  }`}
                >
                  {signalwireVerifyMsg.text}
                </p>
              )}
            </div>
          )}
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
          <div>
            <p className="text-xs font-medium text-slate-500">Cloned Voice Engine</p>
            <p className="text-lg font-semibold text-slate-900 mt-1">
              {formatVoiceEngineLabel(providerStatus?.activeVoiceProvider || 'gemini-voice-design')}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {providerStatus?.voiceCloneConfigured
                ? 'Custom voice cloning active'
                : 'Standard Voice Engine active until a HD/Ultra key is added'}
            </p>
          </div>
          <div className="pt-2 border-t border-slate-100 space-y-2">
            <div className="space-y-1.5">
              <p className="text-xs text-slate-600">
                Streaming STT:{' '}
                <span className="font-medium text-slate-900">
                  {providerStatus?.deepgramConfigured ? 'Ready (~150ms)' : 'Not set'}
                </span>
              </p>
              {providerStatus?.deepgramConfigured && onVerifyDeepgram && (
                <div className="space-y-1">
                  <button
                    type="button"
                    disabled={verifyingDeepgram}
                    onClick={async () => {
                      setVerifyingDeepgram(true);
                      setDeepgramVerifyMsg(null);
                      try {
                        const res = await onVerifyDeepgram();
                        setDeepgramVerifyMsg(
                          res.ok
                            ? {
                                tone: 'ok',
                                text: res.message || 'Streaming STT node ready.',
                              }
                            : { tone: 'err', text: res.error || 'Streaming STT check failed.' },
                        );
                      } finally {
                        setVerifyingDeepgram(false);
                      }
                    }}
                    className="px-2.5 py-1 text-[11px] font-medium bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-50 rounded-md transition-colors"
                  >
                    {verifyingDeepgram ? 'Testing STT...' : 'Verify Streaming STT'}
                  </button>
                  {deepgramVerifyMsg && (
                    <p
                      className={`text-[11px] leading-relaxed ${
                        deepgramVerifyMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                      }`}
                    >
                      {deepgramVerifyMsg.text}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <p className="text-xs text-slate-600">
                Seed-VC / RVC Stream:{' '}
                <span className="font-medium text-slate-900">
                  {providerStatus?.seedVcConfigured || providerStatus?.rvcConfigured ? 'Ready' : 'Not set'}
                </span>
              </p>
              {(providerStatus?.seedVcConfigured || providerStatus?.rvcConfigured) && onVerifyRvc && (
                <div className="space-y-1">
                  <button
                    type="button"
                    disabled={verifyingRvc}
                    onClick={async () => {
                      setVerifyingRvc(true);
                      setRvcVerifyMsg(null);
                      try {
                        const res = await onVerifyRvc();
                        setRvcVerifyMsg(
                          res.ok
                            ? { tone: 'ok', text: res.message || 'Voice worker WebSocket connected.' }
                            : { tone: 'err', text: res.error || 'Voice worker connection failed.' },
                        );
                      } finally {
                        setVerifyingRvc(false);
                      }
                    }}
                    className="px-2.5 py-1 text-[11px] font-medium bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50 rounded-md transition-colors"
                  >
                    {verifyingRvc ? 'Testing Voice Worker...' : 'Verify Voice Worker'}
                  </button>
                  {rvcVerifyMsg && (
                    <p
                      className={`text-[11px] leading-relaxed ${
                        rvcVerifyMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                      }`}
                    >
                      {rvcVerifyMsg.text}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
              <DollarSign className="w-4 h-4 text-teal-700" />
              Call Server Rate Card &amp; Monthly Estimator
            </h2>
            <p className="text-sm text-slate-500">
              Live wallet rates including Call Server carrier fees and platform margin. Custom voice cloning includes{' '}
              <span className="font-medium text-slate-800">{freeVoiceCloneLimit} free voices</span>{' '}
              outside default presets, then{' '}
              <span className="font-mono font-medium text-slate-800">${voiceCloneExtraUsd.toFixed(3)}/clone</span>.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 p-4 rounded-xl bg-slate-50 border border-slate-200">
          <div>
            <div className="flex justify-between text-sm mb-2">
              <span className="font-medium text-slate-700">Monthly Call Minutes</span>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {monthlyMinutes.toLocaleString()} min
              </span>
            </div>
            <input
              type="range"
              min={100}
              max={10000}
              step={100}
              value={monthlyMinutes}
              onChange={(e) => setMonthlyMinutes(Number(e.target.value))}
              className="w-full accent-teal-700"
            />
          </div>

          <div>
            <div className="flex justify-between text-sm mb-2">
              <span className="font-medium text-slate-700">Monthly SMS Segments</span>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {monthlySms.toLocaleString()} seg
              </span>
            </div>
            <input
              type="range"
              min={100}
              max={20000}
              step={100}
              value={monthlySms}
              onChange={(e) => setMonthlySms(Number(e.target.value))}
              className="w-full accent-teal-700"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="py-2.5 pr-4">Region / Route</th>
                <th className="py-2.5 px-4">Live Voice</th>
                <th className="py-2.5 px-4">SMS Segment</th>
                <th className="py-2.5 px-4">Number Rental</th>
                <th className="py-2.5 pl-4 text-right">Est. Monthly Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {stackComparisons.map((row, idx) => (
                <tr key={row.name} className={idx === 0 ? 'bg-teal-50/50' : ''}>
                  <td className="py-3 pr-4">
                    <div className="font-medium text-slate-900">{row.name}</div>
                    <div className="text-xs text-slate-500">{row.fit}</div>
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    <div>{row.callRate}</div>
                    <div className="text-[11px] text-slate-500">{row.voiceRate}</div>
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {row.smsRate}
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {row.didCost}
                  </td>
                  <td className="py-3 pl-4 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                    ${row.monthlyTotal.toFixed(2)} / mo
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
