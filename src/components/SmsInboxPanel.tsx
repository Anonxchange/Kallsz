import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCheck,
  Clock,
  FileEdit,
  Inbox,
  Loader2,
  PenSquare,
  Phone,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Send,
  SendHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BillingRateCard,
  Contact,
  OwnedPhoneNumber,
  ProviderStatus,
  SelectableTelephonyCarrier,
  SmsDraft,
  SmsMessage,
  WorkspaceConfig,
} from '../types';
import { readJsonResponse } from '../utils/http';

type SmsFolder = 'inbox' | 'sent' | 'outbox' | 'drafts';

interface LocalOutboxItem {
  localId: string;
  toPhone: string;
  contactName: string;
  fromPhone: string;
  body: string;
  status: 'sending' | 'failed';
  errorMessage?: string;
  createdAt: string;
}

interface SmsInboxPanelProps {
  workspace: WorkspaceConfig | null;
  currentUserId?: string;
  providerStatus: ProviderStatus | null;
  ownedNumbers?: OwnedPhoneNumber[];
  rateCard?: BillingRateCard | null;
  contacts: Contact[];
  messages: SmsMessage[];
  prefillPhone?: string;
  prefillName?: string;
  onClearPrefill?: () => void;
  onSelectTelephonyProvider?: (provider: SelectableTelephonyCarrier) => Promise<void>;
  switchingTelephony?: boolean;
  getToken: () => Promise<string>;
  onRefreshWorkspace?: () => Promise<void>;
  onJumpToCall: (phone: string, name: string) => void;
}

function normalizePhoneInput(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  if (hasPlus) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  return `+${digits}`;
}

function countSegments(text: string): { chars: number; segments: number; isUnicode: boolean } {
  const chars = text.length;
  if (chars === 0) return { chars: 0, segments: 0, isUnicode: false };
  const isUnicode = /[^\x20-\x7E\r\n]/.test(text);
  const single = isUnicode ? 70 : 160;
  const multi = isUnicode ? 67 : 153;
  const segments = chars <= single ? 1 : Math.ceil(chars / multi);
  return { chars, segments, isUnicode };
}

function formatTimeShort(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatTimeFull(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatCents(cents: number): string {
  const abs = Math.abs(cents);
  const sign = cents < 0 ? '-' : '';
  const hasFraction = Math.abs(abs - Math.round(abs)) > 0.0001;
  return `${sign}$${(abs / 100).toFixed(hasFraction ? 3 : 2)}`;
}

function getSmsRateForPhone(
  phone: string,
  rateCard: BillingRateCard | null | undefined,
): { rateCents: number; regionLabel: string } {
  const usCa = rateCard?.smsCentsUsCa ?? rateCard?.smsCentsPerSegment ?? 1.2;
  const uk = rateCard?.smsCentsUk ?? 5.5;
  const au = rateCard?.smsCentsAu ?? 6.8;
  const intl = rateCard?.smsCentsIntl ?? 8.5;
  const cleaned = String(phone || '').replace(/[^\d+]/g, '');
  if (!cleaned) {
    return { rateCents: usCa, regionLabel: 'US/CA' };
  }
  if (cleaned.startsWith('+44') || (cleaned.startsWith('44') && cleaned.length >= 11)) {
    return { rateCents: uk, regionLabel: 'UK' };
  }
  if (cleaned.startsWith('+61') || (cleaned.startsWith('61') && cleaned.length >= 10)) {
    return { rateCents: au, regionLabel: 'AU' };
  }
  if (
    cleaned.startsWith('+1') ||
    (cleaned.startsWith('1') && cleaned.length === 11) ||
    (!cleaned.startsWith('+') && cleaned.length === 10)
  ) {
    return { rateCents: usCa, regionLabel: 'US/CA' };
  }
  return { rateCents: intl, regionLabel: 'Intl' };
}

export function SmsInboxPanel({
  workspace,
  currentUserId = '',
  ownedNumbers = [],
  rateCard = null,
  contacts,
  messages,
  prefillPhone,
  prefillName,
  onClearPrefill,
  getToken,
  onRefreshWorkspace,
  onJumpToCall,
}: SmsInboxPanelProps) {
  const [activeFolder, setActiveFolder] = useState<SmsFolder>('inbox');
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  // Selection state for desktop & mobile master-detail
  const [selectedThreadPhone, setSelectedThreadPhone] = useState<string>('');
  const [selectedSentId, setSelectedSentId] = useState<string>('');
  const [selectedOutboxId, setSelectedOutboxId] = useState<string>('');
  const [composing, setComposing] = useState<boolean>(false);

  // Compose & Draft state
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [composeToPhone, setComposeToPhone] = useState('');
  const [composeContactName, setComposeContactName] = useState('');
  const [composeFromPhone, setComposeFromPhone] = useState('');
  const [composeBody, setComposeBody] = useState('');

  // Thread inline reply state
  const [replyText, setReplyText] = useState('');

  // Async action states
  const [sending, setSending] = useState(false);
  const [draftingAi, setDraftingAi] = useState(false);
  const [retryingId, setRetryingId] = useState('');
  const [deletingId, setDeletingId] = useState('');
  const [localOutbox, setLocalOutbox] = useState<LocalOutboxItem[]>([]);
  const [statusBanner, setStatusBanner] = useState('');
  const [errorBanner, setErrorBanner] = useState('');

  // Drafts storage scoped per workspace + user
  const draftsStorageKey = useMemo(
    () => `relaytone_sms_drafts_v1:${workspace?.id || 'default'}:${currentUserId || 'anon'}`,
    [workspace?.id, currentUserId],
  );

  const [drafts, setDrafts] = useState<SmsDraft[]>([]);
  const threadEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(draftsStorageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          setDrafts(
            parsed.filter(
              (d): d is SmsDraft =>
                Boolean(d && typeof d === 'object' && typeof (d as SmsDraft).id === 'string'),
            ),
          );
          return;
        }
      }
      setDrafts([]);
    } catch {
      setDrafts([]);
    }
  }, [draftsStorageKey]);

  const persistDrafts = useCallback(
    (updater: (prev: SmsDraft[]) => SmsDraft[]) => {
      setDrafts((prev) => {
        const next = updater(prev).sort(
          (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
        );
        try {
          window.localStorage.setItem(draftsStorageKey, JSON.stringify(next));
        } catch {
          // ignore quota error
        }
        return next;
      });
    },
    [draftsStorageKey],
  );

  const activeLines = useMemo(
    () => ownedNumbers.filter((n) => n.status === 'active'),
    [ownedNumbers],
  );

  const defaultFromPhone = useMemo(() => {
    if (workspace?.phoneNumber && activeLines.some((l) => l.phoneNumber === workspace.phoneNumber)) {
      return workspace.phoneNumber;
    }
    return activeLines[0]?.phoneNumber || workspace?.phoneNumber || '';
  }, [activeLines, workspace?.phoneNumber]);

  useEffect(() => {
    if (!composeFromPhone && defaultFromPhone) {
      setComposeFromPhone(defaultFromPhone);
    }
  }, [composeFromPhone, defaultFromPhone]);

  // Contact name lookup map
  const contactByPhone = useMemo(() => {
    const map = new Map<string, Contact>();
    for (const c of contacts) {
      const norm = normalizePhoneInput(c.phone);
      if (norm) map.set(norm, c);
      if (c.phone) map.set(c.phone.trim(), c);
    }
    return map;
  }, [contacts]);

  const resolveDisplayName = useCallback(
    (phone: string, fallbackName?: string) => {
      const norm = normalizePhoneInput(phone);
      const contact = contactByPhone.get(norm) || contactByPhone.get(phone);
      if (contact?.name) return contact.name;
      if (fallbackName && fallbackName.trim() && fallbackName.trim() !== phone) {
        return fallbackName.trim();
      }
      return phone || 'Unknown Number';
    },
    [contactByPhone],
  );

  // Handle prefill from Contacts or Dialer ("Message")
  useEffect(() => {
    if (prefillPhone) {
      const norm = normalizePhoneInput(prefillPhone) || prefillPhone;
      setComposing(true);
      setActiveDraftId(null);
      setComposeToPhone(norm);
      setComposeContactName(prefillName || resolveDisplayName(norm, ''));
      setComposeBody('');
      setSelectedThreadPhone('');
      setSelectedSentId('');
      setSelectedOutboxId('');
      setErrorBanner('');
      onClearPrefill?.();
    }
  }, [prefillPhone, prefillName, onClearPrefill, resolveDisplayName]);

  // Categorize server messages into Inbox, Sent, and Outbox
  const inboundMessages = useMemo(
    () =>
      messages
        .filter((m) => m.direction === 'inbound' || m.status === 'received')
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()),
    [messages],
  );

  const sentMessages = useMemo(
    () =>
      messages
        .filter(
          (m) =>
            m.direction === 'outbound' && (m.status === 'sent' || m.status === 'delivered'),
        )
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()),
    [messages],
  );

  const serverOutboxMessages = useMemo(
    () =>
      messages
        .filter(
          (m) => m.direction === 'outbound' && (m.status === 'queued' || m.status === 'failed'),
        )
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()),
    [messages],
  );

  // Group Inbox into conversations by sender phone
  const inboxThreads = useMemo(() => {
    const map = new Map<
      string,
      {
        phone: string;
        name: string;
        latestInbound: SmsMessage;
        inboundCount: number;
        totalCount: number;
      }
    >();

    for (const m of inboundMessages) {
      const phone = normalizePhoneInput(m.fromPhone || m.contactPhone) || m.contactPhone;
      const existing = map.get(phone);
      if (!existing) {
        map.set(phone, {
          phone,
          name: resolveDisplayName(phone, m.contactName),
          latestInbound: m,
          inboundCount: 1,
          totalCount: 0,
        });
      } else {
        existing.inboundCount += 1;
      }
    }

    for (const m of messages) {
      const phone = normalizePhoneInput(m.contactPhone) || m.contactPhone;
      const entry = map.get(phone);
      if (entry) entry.totalCount += 1;
    }

    return Array.from(map.values()).sort(
      (a, b) =>
        new Date(b.latestInbound.createdAt || 0).getTime() -
        new Date(a.latestInbound.createdAt || 0).getTime(),
    );
  }, [inboundMessages, messages, resolveDisplayName]);

  // Combined outbox list (live optimistic sending + failed local + server queued/failed)
  const combinedOutboxCount = localOutbox.length + serverOutboxMessages.length;

  // Search filtering
  const q = searchQuery.trim().toLowerCase();

  const filteredInboxThreads = useMemo(() => {
    if (!q) return inboxThreads;
    return inboxThreads.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.phone.toLowerCase().includes(q) ||
        t.latestInbound.body.toLowerCase().includes(q),
    );
  }, [inboxThreads, q]);

  const filteredSent = useMemo(() => {
    if (!q) return sentMessages;
    return sentMessages.filter((m) => {
      const name = resolveDisplayName(m.contactPhone, m.contactName).toLowerCase();
      return (
        name.includes(q) ||
        m.contactPhone.toLowerCase().includes(q) ||
        m.body.toLowerCase().includes(q)
      );
    });
  }, [sentMessages, q, resolveDisplayName]);

  const filteredServerOutbox = useMemo(() => {
    if (!q) return serverOutboxMessages;
    return serverOutboxMessages.filter((m) => {
      const name = resolveDisplayName(m.contactPhone, m.contactName).toLowerCase();
      return (
        name.includes(q) ||
        m.contactPhone.toLowerCase().includes(q) ||
        m.body.toLowerCase().includes(q)
      );
    });
  }, [serverOutboxMessages, q, resolveDisplayName]);

  const filteredLocalOutbox = useMemo(() => {
    if (!q) return localOutbox;
    return localOutbox.filter(
      (m) =>
        m.contactName.toLowerCase().includes(q) ||
        m.toPhone.toLowerCase().includes(q) ||
        m.body.toLowerCase().includes(q),
    );
  }, [localOutbox, q]);

  const filteredDrafts = useMemo(() => {
    if (!q) return drafts;
    return drafts.filter(
      (d) =>
        d.contactName.toLowerCase().includes(q) ||
        d.toPhone.toLowerCase().includes(q) ||
        d.body.toLowerCase().includes(q),
    );
  }, [drafts, q]);

  // Full 2-way conversation messages for a given contact phone
  const activeConversationMessages = useMemo(() => {
    if (!selectedThreadPhone) return [];
    const targetNorm = normalizePhoneInput(selectedThreadPhone) || selectedThreadPhone;
    return messages
      .filter((m) => {
        const mNorm = normalizePhoneInput(m.contactPhone) || m.contactPhone;
        return mNorm === targetNorm;
      })
      .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
  }, [messages, selectedThreadPhone]);

  useEffect(() => {
    if (selectedThreadPhone && activeConversationMessages.length > 0) {
      threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [selectedThreadPhone, activeConversationMessages.length]);

  const selectedSentMessage = useMemo(
    () => sentMessages.find((m) => m.id === selectedSentId) || null,
    [sentMessages, selectedSentId],
  );

  const selectedOutboxServer = useMemo(
    () => serverOutboxMessages.find((m) => m.id === selectedOutboxId) || null,
    [serverOutboxMessages, selectedOutboxId],
  );

  const selectedOutboxLocal = useMemo(
    () => localOutbox.find((m) => m.localId === selectedOutboxId) || null,
    [localOutbox, selectedOutboxId],
  );

  const smsUsCaRateCents = rateCard?.smsCentsUsCa ?? rateCard?.smsCentsPerSegment ?? 1.2;
  const smsUkRateCents = rateCard?.smsCentsUk ?? 5.5;
  const smsAuRateCents = rateCard?.smsCentsAu ?? 6.8;
  const smsIntlRateCents = rateCard?.smsCentsIntl ?? 8.5;
  const composeDestinationRate = useMemo(
    () => getSmsRateForPhone(composeToPhone, rateCard),
    [composeToPhone, rateCard],
  );

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshWorkspace?.();
    } finally {
      setRefreshing(false);
    }
  };

  const openNewComposer = () => {
    setComposing(true);
    setActiveDraftId(null);
    setComposeToPhone('');
    setComposeContactName('');
    setComposeFromPhone(defaultFromPhone);
    setComposeBody('');
    setSelectedThreadPhone('');
    setSelectedSentId('');
    setSelectedOutboxId('');
    setErrorBanner('');
    setStatusBanner('');
  };

  const openDraftInComposer = (draft: SmsDraft) => {
    setComposing(true);
    setActiveDraftId(draft.id);
    setComposeToPhone(draft.toPhone);
    setComposeContactName(draft.contactName);
    setComposeFromPhone(draft.fromPhone || defaultFromPhone);
    setComposeBody(draft.body);
    setSelectedThreadPhone('');
    setSelectedSentId('');
    setSelectedOutboxId('');
    setErrorBanner('');
    setStatusBanner('');
  };

  const handleSaveDraft = (custom?: { toPhone: string; contactName: string; body: string; fromPhone?: string }) => {
    const toPhone = (custom ? custom.toPhone : composeToPhone).trim();
    const body = (custom ? custom.body : composeBody).trim();
    const contactName = (custom ? custom.contactName : composeContactName).trim();
    const fromPhone = custom?.fromPhone || composeFromPhone || defaultFromPhone;

    if (!toPhone && !body) {
      setErrorBanner('Enter a recipient or message before saving a draft.');
      return;
    }

    const id = (!custom && activeDraftId) || `draft_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const nextDraft: SmsDraft = {
      id,
      toPhone: toPhone ? normalizePhoneInput(toPhone) || toPhone : '',
      contactName: contactName || (toPhone ? resolveDisplayName(toPhone, '') : ''),
      fromPhone,
      body,
      updatedAt: new Date().toISOString(),
    };

    persistDrafts((prev) => {
      const idx = prev.findIndex((d) => d.id === id);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = nextDraft;
        return copy;
      }
      return [nextDraft, ...prev];
    });

    if (!custom) {
      setActiveDraftId(id);
    }
    setErrorBanner('');
    setStatusBanner('Saved to Drafts.');
  };

  const handleDeleteDraft = (draftId: string) => {
    persistDrafts((prev) => prev.filter((d) => d.id !== draftId));
    if (activeDraftId === draftId) {
      setActiveDraftId(null);
      setComposing(false);
    }
    setStatusBanner('Draft deleted.');
  };

  const sendSmsMessage = async (params: {
    toPhone: string;
    contactName: string;
    body: string;
    fromPhone?: string;
    draftIdToClear?: string | null;
    localOutboxIdToReplace?: string;
  }) => {
    const cleanedTo = normalizePhoneInput(params.toPhone);
    const cleanedBody = params.body.trim();
    const senderPhone = params.fromPhone || defaultFromPhone;

    if (!cleanedTo || !/^\+[1-9]\d{6,14}$/.test(cleanedTo)) {
      setErrorBanner('Enter a valid E.164 phone number (for example +14155551234, +4420..., or +612...).');
      return false;
    }
    if (!cleanedBody) {
      setErrorBanner('Write a message before sending.');
      return false;
    }
    if (!senderPhone) {
      setErrorBanner(
        'You do not own a Call Server phone number yet. Buy a number under Numbers & Balance before sending SMS.',
      );
      return false;
    }

    setErrorBanner('');
    setStatusBanner('');
    setSending(true);

    const localId = params.localOutboxIdToReplace || `outbox_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const resolvedName = params.contactName.trim() || resolveDisplayName(cleanedTo, '');

    // Add optimistic "Sending" item to Outbox immediately
    setLocalOutbox((prev) => {
      const filtered = prev.filter((item) => item.localId !== localId);
      return [
        {
          localId,
          toPhone: cleanedTo,
          contactName: resolvedName,
          fromPhone: senderPhone,
          body: cleanedBody,
          status: 'sending',
          createdAt: new Date().toISOString(),
        },
        ...filtered,
      ];
    });

    try {
      const token = await getToken();
      const resp = await fetch('/api/sms/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          toPhone: cleanedTo,
          contactName: resolvedName,
          body: cleanedBody,
          fromNumber: senderPhone,
          telephonyProvider: 'signalwire',
        }),
      });
      const data = await readJsonResponse<{
        smsId?: string;
        status?: string;
        costCents?: number;
        error?: string;
      }>(resp);

      if (!resp.ok) {
        // If server already persisted a failed row in sms_messages, remove local placeholder and refresh workspace
        if (data.smsId) {
          setLocalOutbox((prev) => prev.filter((item) => item.localId !== localId));
          await onRefreshWorkspace?.();
          setSelectedOutboxId(data.smsId);
        } else {
          setLocalOutbox((prev) =>
            prev.map((item) =>
              item.localId === localId
                ? { ...item, status: 'failed', errorMessage: data.error || 'SMS delivery failed.' }
                : item,
            ),
          );
          setSelectedOutboxId(localId);
        }
        setErrorBanner(data.error || 'Message failed to send and was placed in your Outbox.');
        return false;
      }

      // Success: remove from local Outbox, clear linked draft if any, refresh live DB rows
      setLocalOutbox((prev) => prev.filter((item) => item.localId !== localId));
      if (params.draftIdToClear) {
        persistDrafts((prev) => prev.filter((d) => d.id !== params.draftIdToClear));
      }
      await onRefreshWorkspace?.();
      setStatusBanner(`SMS sent to ${resolvedName} (${cleanedTo}).`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error while sending SMS.';
      setLocalOutbox((prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: 'failed', errorMessage: msg } : item,
        ),
      );
      setErrorBanner(msg);
      return false;
    } finally {
      setSending(false);
    }
  };

  const handleComposeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await sendSmsMessage({
      toPhone: composeToPhone,
      contactName: composeContactName,
      body: composeBody,
      fromPhone: composeFromPhone || defaultFromPhone,
      draftIdToClear: activeDraftId,
    });
    if (ok) {
      const targetPhone = normalizePhoneInput(composeToPhone) || composeToPhone;
      setComposing(false);
      setActiveDraftId(null);
      setComposeBody('');
      setActiveFolder('sent');
      setSelectedThreadPhone(targetPhone);
    }
  };

  const handleThreadReplySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedThreadPhone || !replyText.trim()) return;
    const ok = await sendSmsMessage({
      toPhone: selectedThreadPhone,
      contactName: resolveDisplayName(selectedThreadPhone, ''),
      body: replyText,
      fromPhone: defaultFromPhone,
    });
    if (ok) {
      setReplyText('');
    }
  };

  const handleAiDraftReply = async (target: 'reply' | 'compose', lastInbound?: string, name?: string) => {
    const promptBody =
      lastInbound ||
      'Follow up politely, confirm availability, and ask if they would like a quick call back.';
    setDraftingAi(true);
    setErrorBanner('');
    try {
      const token = await getToken();
      const resp = await fetch('/api/sms/draft-reply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          incomingBody: promptBody,
          contactName: name || 'the customer',
          workspaceName: workspace?.name || 'our team',
        }),
      });
      const data = await readJsonResponse<{ draft?: string; error?: string }>(resp);
      if (!resp.ok || !data.draft) {
        throw new Error(data.error || 'Could not generate AI draft.');
      }
      if (target === 'reply') {
        setReplyText(data.draft);
      } else {
        setComposeBody(data.draft);
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'AI draft failed.');
    } finally {
      setDraftingAi(false);
    }
  };

  const handleRetryServerOutbox = async (msg: SmsMessage) => {
    setRetryingId(msg.id);
    setErrorBanner('');
    setStatusBanner('');
    try {
      const token = await getToken();
      const resp = await fetch(`/api/sms/${encodeURIComponent(msg.id)}/retry`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{ ok?: boolean; error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Retry failed.');
      }
      await onRefreshWorkspace?.();
      setSelectedOutboxId('');
      setStatusBanner(`Message to ${msg.contactPhone} sent and moved to Sent.`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Could not retry SMS.');
    } finally {
      setRetryingId('');
    }
  };

  const handleDeleteServerSms = async (smsId: string) => {
    setDeletingId(smsId);
    setErrorBanner('');
    setStatusBanner('');
    try {
      const token = await getToken();
      const resp = await fetch(`/api/sms/${encodeURIComponent(smsId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not delete message.');
      }
      if (selectedOutboxId === smsId) setSelectedOutboxId('');
      if (selectedSentId === smsId) setSelectedSentId('');
      await onRefreshWorkspace?.();
      setStatusBanner('Message removed.');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setDeletingId('');
    }
  };

  const moveOutboxItemToDraft = (item: {
    toPhone: string;
    contactName: string;
    fromPhone?: string;
    body: string;
    serverId?: string;
    localId?: string;
  }) => {
    handleSaveDraft({
      toPhone: item.toPhone,
      contactName: item.contactName,
      fromPhone: item.fromPhone,
      body: item.body,
    });
    setComposing(true);
    setComposeToPhone(item.toPhone);
    setComposeContactName(item.contactName);
    setComposeFromPhone(item.fromPhone || defaultFromPhone);
    setComposeBody(item.body);
    setActiveFolder('drafts');
    if (item.localId) {
      setLocalOutbox((prev) => prev.filter((x) => x.localId !== item.localId));
    }
    if (item.serverId) {
      void handleDeleteServerSms(item.serverId);
    }
  };

  const switchFolder = (folder: SmsFolder) => {
    setActiveFolder(folder);
    setComposing(false);
    setSelectedThreadPhone('');
    setSelectedSentId('');
    setSelectedOutboxId('');
    setErrorBanner('');
  };

  const hasDetailOpen = Boolean(
    composing ||
      (activeFolder === 'inbox' && selectedThreadPhone) ||
      (activeFolder === 'sent' && selectedSentMessage) ||
      (activeFolder === 'outbox' && (selectedOutboxServer || selectedOutboxLocal)),
  );

  const composeMetrics = countSegments(composeBody);
  const replyMetrics = countSegments(replyText);

  const folders: Array<{
    id: SmsFolder;
    label: string;
    count: number;
    icon: typeof Inbox;
    highlight?: boolean;
  }> = [
    { id: 'inbox', label: 'Inbox', count: inboxThreads.length, icon: Inbox },
    { id: 'sent', label: 'Sent', count: sentMessages.length, icon: SendHorizontal },
    {
      id: 'outbox',
      label: 'Outbox',
      count: combinedOutboxCount,
      icon: Clock,
      highlight: combinedOutboxCount > 0,
    },
    { id: 'drafts', label: 'Drafts', count: drafts.length, icon: FileEdit },
  ];

  return (
    <div className="space-y-4">
      {/* Header Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-900">SMS Messages</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Active SMS line:{' '}
            <span className="font-mono text-slate-800">
              {defaultFromPhone || 'No Call Server number purchased yet'}
            </span>
            {` · US/CA ${formatCents(smsUsCaRateCents)} · UK ${formatCents(smsUkRateCents)} · AU ${formatCents(smsAuRateCents)} · Intl ${formatCents(smsIntlRateCents)} / seg`}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={openNewComposer}
            className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap"
          >
            <PenSquare className="w-3.5 h-3.5" />
            New Message
          </button>
        </div>
      </div>

      {/* Banners */}
      {statusBanner && (
        <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
          <span>{statusBanner}</span>
          <button
            type="button"
            onClick={() => setStatusBanner('')}
            className="p-0.5 text-emerald-700 hover:text-emerald-900"
            aria-label="Dismiss notice"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {errorBanner && (
        <div className="flex items-start justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-900">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <span>{errorBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorBanner('')}
            className="p-0.5 text-red-700 hover:text-red-900"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Main Production Messaging Shell */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {/* Folder Tabs + Search */}
        <div className="p-3 sm:p-4 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-3 bg-slate-50/70">
          <div className="grid grid-cols-4 sm:flex sm:items-center gap-1.5" role="tablist">
            {folders.map((f) => {
              const Icon = f.icon;
              const isActive = activeFolder === f.id && !composing;
              return (
                <button
                  key={f.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => switchFolder(f.id)}
                  className={`h-9 px-2.5 sm:px-3.5 inline-flex items-center justify-center gap-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                    isActive
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" />
                  <span>{f.label}</span>
                  <span
                    className={`px-1.5 py-0.5 text-[10px] font-mono tabular-nums rounded-md ${
                      isActive
                        ? 'bg-white/20 text-white'
                        : f.highlight
                          ? 'bg-amber-100 text-amber-800 font-semibold'
                          : 'bg-slate-100 text-slate-600'
                    }`}
                  >
                    {f.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="relative w-full md:w-64">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={`Search ${activeFolder}...`}
              className="w-full h-9 pl-8 pr-8 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                aria-label="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* 2-Column Split Workspace */}
        <div className="grid grid-cols-1 lg:grid-cols-12 min-h-[540px]">
          {/* Left Column: Folder List */}
          <div
            className={`lg:col-span-5 xl:col-span-4 border-b lg:border-b-0 lg:border-r border-slate-200 flex flex-col ${
              hasDetailOpen ? 'hidden lg:flex' : 'flex'
            }`}
          >
            <div className="flex-1 overflow-y-auto max-h-[600px] divide-y divide-slate-100">
              {/* INBOX LIST */}
              {activeFolder === 'inbox' &&
                (filteredInboxThreads.length === 0 ? (
                  <div className="p-8 text-center space-y-2">
                    <Inbox className="w-6 h-6 text-slate-300 mx-auto" />
                    <p className="text-sm font-medium text-slate-700">No inbound messages yet</p>
                    <p className="text-xs text-slate-500">
                      {defaultFromPhone
                        ? `Incoming SMS sent to ${defaultFromPhone} will appear here automatically in real time.`
                        : 'Buy a Call Server number under Numbers & Balance to start receiving inbound SMS.'}
                    </p>
                  </div>
                ) : (
                  filteredInboxThreads.map((t) => {
                    const selected = !composing && selectedThreadPhone === t.phone;
                    return (
                      <button
                        key={t.phone}
                        type="button"
                        onClick={() => {
                          setComposing(false);
                          setSelectedThreadPhone(t.phone);
                          setReplyText('');
                          setErrorBanner('');
                        }}
                        className={`w-full text-left px-4 py-3.5 transition-colors hover:bg-slate-50 ${
                          selected ? 'bg-teal-50/70 border-l-2 border-l-teal-700' : ''
                        }`}
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-900 truncate">
                            {t.name}
                          </span>
                          <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                            {formatTimeShort(t.latestInbound.createdAt)}
                          </span>
                        </div>
                        <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                          {t.phone}
                        </div>
                        <div className="flex items-center justify-between gap-2 mt-1.5">
                          <p className="text-xs text-slate-600 line-clamp-2">{t.latestInbound.body}</p>
                          <span className="text-[10px] font-mono tabular-nums px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded shrink-0">
                            {t.inboundCount}
                          </span>
                        </div>
                      </button>
                    );
                  })
                ))}

              {/* SENT LIST */}
              {activeFolder === 'sent' &&
                (filteredSent.length === 0 ? (
                  <div className="p-8 text-center space-y-2">
                    <SendHorizontal className="w-6 h-6 text-slate-300 mx-auto" />
                    <p className="text-sm font-medium text-slate-700">No sent messages yet</p>
                    <p className="text-xs text-slate-500">
                      Click New Message to send an SMS from your Call Server line.
                    </p>
                  </div>
                ) : (
                  filteredSent.map((m) => {
                    const selected = !composing && selectedSentId === m.id;
                    const displayName = resolveDisplayName(m.contactPhone, m.contactName);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          setComposing(false);
                          setSelectedSentId(m.id);
                          setSelectedThreadPhone(normalizePhoneInput(m.contactPhone) || m.contactPhone);
                          setErrorBanner('');
                        }}
                        className={`w-full text-left px-4 py-3.5 transition-colors hover:bg-slate-50 ${
                          selected ? 'bg-teal-50/70 border-l-2 border-l-teal-700' : ''
                        }`}
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-900 truncate">
                            To: {displayName}
                          </span>
                          <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                            {formatTimeShort(m.createdAt)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 mt-0.5">
                          <span className="text-[11px] font-mono tabular-nums text-slate-500 truncate">
                            {m.contactPhone}
                          </span>
                          <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-700">
                            {m.status === 'delivered' ? (
                              <CheckCheck className="w-3 h-3" />
                            ) : (
                              <Check className="w-3 h-3" />
                            )}
                            {m.status === 'delivered' ? 'Delivered' : 'Sent'}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 line-clamp-2 mt-1.5">{m.body}</p>
                      </button>
                    );
                  })
                ))}

              {/* OUTBOX LIST */}
              {activeFolder === 'outbox' &&
                (filteredLocalOutbox.length === 0 && filteredServerOutbox.length === 0 ? (
                  <div className="p-8 text-center space-y-2">
                    <Clock className="w-6 h-6 text-slate-300 mx-auto" />
                    <p className="text-sm font-medium text-slate-700">Outbox is empty</p>
                    <p className="text-xs text-slate-500">
                      Messages currently sending, queued, or failed appear here so you can retry or edit them.
                    </p>
                  </div>
                ) : (
                  <>
                    {filteredLocalOutbox.map((item) => {
                      const selected = !composing && selectedOutboxId === item.localId;
                      return (
                        <button
                          key={item.localId}
                          type="button"
                          onClick={() => {
                            setComposing(false);
                            setSelectedOutboxId(item.localId);
                            setErrorBanner('');
                          }}
                          className={`w-full text-left px-4 py-3.5 transition-colors hover:bg-slate-50 ${
                            selected ? 'bg-amber-50/70 border-l-2 border-l-amber-600' : ''
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-semibold text-slate-900 truncate">
                              {item.contactName || item.toPhone}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-semibold rounded ${
                                item.status === 'sending'
                                  ? 'bg-sky-50 text-sky-700 border border-sky-200'
                                  : 'bg-red-50 text-red-700 border border-red-200'
                              }`}
                            >
                              {item.status === 'sending' && (
                                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                              )}
                              {item.status === 'sending' ? 'Sending' : 'Failed'}
                            </span>
                          </div>
                          <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                            {item.toPhone}
                          </div>
                          <p className="text-xs text-slate-600 line-clamp-2 mt-1.5">{item.body}</p>
                        </button>
                      );
                    })}

                    {filteredServerOutbox.map((m) => {
                      const selected = !composing && selectedOutboxId === m.id;
                      const displayName = resolveDisplayName(m.contactPhone, m.contactName);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            setComposing(false);
                            setSelectedOutboxId(m.id);
                            setErrorBanner('');
                          }}
                          className={`w-full text-left px-4 py-3.5 transition-colors hover:bg-slate-50 ${
                            selected ? 'bg-amber-50/70 border-l-2 border-l-amber-600' : ''
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-semibold text-slate-900 truncate">
                              {displayName}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 text-[10px] font-semibold rounded ${
                                m.status === 'failed'
                                  ? 'bg-red-50 text-red-700 border border-red-200'
                                  : 'bg-amber-50 text-amber-800 border border-amber-200'
                              }`}
                            >
                              {m.status === 'failed' ? 'Failed' : 'Queued'}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2 mt-0.5">
                            <span className="text-[11px] font-mono tabular-nums text-slate-500">
                              {m.contactPhone}
                            </span>
                            <span className="text-[11px] font-mono tabular-nums text-slate-400">
                              {formatTimeShort(m.createdAt)}
                            </span>
                          </div>
                          <p className="text-xs text-slate-600 line-clamp-2 mt-1.5">{m.body}</p>
                        </button>
                      );
                    })}
                  </>
                ))}

              {/* DRAFTS LIST */}
              {activeFolder === 'drafts' &&
                (filteredDrafts.length === 0 ? (
                  <div className="p-8 text-center space-y-2">
                    <FileEdit className="w-6 h-6 text-slate-300 mx-auto" />
                    <p className="text-sm font-medium text-slate-700">No saved drafts</p>
                    <p className="text-xs text-slate-500">
                      Use Save Draft while composing a message to finish and send it later.
                    </p>
                  </div>
                ) : (
                  filteredDrafts.map((d) => {
                    const selected = composing && activeDraftId === d.id;
                    return (
                      <div
                        key={d.id}
                        className={`px-4 py-3.5 transition-colors hover:bg-slate-50 flex items-start justify-between gap-2 ${
                          selected ? 'bg-teal-50/70 border-l-2 border-l-teal-700' : ''
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => openDraftInComposer(d)}
                          className="flex-1 min-w-0 text-left"
                        >
                          <div className="flex items-baseline justify-between gap-2">
                            <span className="text-sm font-semibold text-slate-900 truncate">
                              {d.contactName || d.toPhone || 'No recipient yet'}
                            </span>
                            <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                              {formatTimeShort(d.updatedAt)}
                            </span>
                          </div>
                          {d.toPhone && (
                            <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                              {d.toPhone}
                            </div>
                          )}
                          <p className="text-xs text-slate-600 line-clamp-2 mt-1.5">
                            {d.body || '(Empty message)'}
                          </p>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteDraft(d.id)}
                          className="p-1.5 text-slate-400 hover:text-red-600 rounded-md hover:bg-red-50 shrink-0"
                          title="Delete draft"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })
                ))}
            </div>
          </div>

          {/* Right Column: Detail / Conversation / Composer */}
          <div
            className={`lg:col-span-7 xl:col-span-8 flex flex-col bg-slate-50/30 ${
              hasDetailOpen ? 'flex' : 'hidden lg:flex'
            }`}
          >
            {/* COMPOSE / EDIT DRAFT PANE */}
            {composing ? (
              <form onSubmit={handleComposeSubmit} className="flex-1 flex flex-col">
                <div className="px-4 sm:px-5 py-3.5 bg-white border-b border-slate-200 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setComposing(false);
                        setActiveDraftId(null);
                      }}
                      className="lg:hidden p-1.5 -ml-1.5 text-slate-600 hover:bg-slate-100 rounded-lg"
                      aria-label="Back"
                    >
                      <ArrowLeft className="w-4 h-4" />
                    </button>
                    <div>
                      <h2 className="text-sm font-semibold text-slate-900">
                        {activeDraftId ? 'Edit Draft' : 'New SMS Message'}
                      </h2>
                      <p className="text-[11px] text-slate-500">
                        Send directly via Call Server or save to Drafts.
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {activeDraftId && (
                      <button
                        type="button"
                        onClick={() => handleDeleteDraft(activeDraftId)}
                        className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded-lg"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Delete
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleSaveDraft()}
                      className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                    >
                      <Save className="w-3.5 h-3.5" />
                      Save Draft
                    </button>
                  </div>
                </div>

                <div className="p-4 sm:p-5 space-y-4 flex-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-600 mb-1">
                        From Line
                      </label>
                      {activeLines.length > 0 ? (
                        <select
                          value={composeFromPhone || defaultFromPhone}
                          onChange={(e) => setComposeFromPhone(e.target.value)}
                          className="w-full h-10 px-3 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                        >
                          {activeLines.map((line) => (
                            <option key={line.id} value={line.phoneNumber}>
                              {line.phoneNumber} {line.friendlyName ? `(${line.friendlyName})` : ''}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <div className="h-10 px-3 flex items-center text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg">
                          Buy a Call Server number under Numbers &amp; Balance first
                        </div>
                      )}
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-600 mb-1">
                        Quick Pick Contact
                      </label>
                      <select
                        value=""
                        onChange={(e) => {
                          const contact = contacts.find((c) => c.id === e.target.value);
                          if (contact) {
                            setComposeToPhone(normalizePhoneInput(contact.phone) || contact.phone);
                            setComposeContactName(contact.name);
                          }
                        }}
                        className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                      >
                        <option value="">Select saved contact (optional)...</option>
                        {contacts.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name} ({c.phone})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-600 mb-1">
                        Recipient Phone (E.164)
                      </label>
                      <input
                        type="tel"
                        required
                        value={composeToPhone}
                        onChange={(e) => {
                          const val = e.target.value;
                          setComposeToPhone(val);
                          const matched = contactByPhone.get(normalizePhoneInput(val));
                          if (matched) setComposeContactName(matched.name);
                        }}
                        placeholder="+14155551234"
                        className="w-full h-10 px-3 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 mb-1">
                        Recipient Name (optional)
                      </label>
                      <input
                        type="text"
                        value={composeContactName}
                        onChange={(e) => setComposeContactName(e.target.value)}
                        placeholder="e.g. Jordan Rivera"
                        className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="block text-xs font-medium text-slate-600">Message</label>
                      <button
                        type="button"
                        disabled={draftingAi}
                        onClick={() =>
                          void handleAiDraftReply('compose', undefined, composeContactName)
                        }
                        className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-800 disabled:opacity-50"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        {draftingAi ? 'Drafting...' : 'AI Draft'}
                      </button>
                    </div>
                    <textarea
                      rows={6}
                      maxLength={1600}
                      value={composeBody}
                      onChange={(e) => setComposeBody(e.target.value)}
                      placeholder="Write your SMS message..."
                      className="w-full p-3 text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-700 resize-y"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-500">
                      <span>
                        {composeMetrics.chars}/1600 chars · {composeMetrics.segments}{' '}
                        {composeMetrics.segments === 1 ? 'segment' : 'segments'}
                        {composeMetrics.isUnicode ? ' (Unicode)' : ''}
                      </span>
                      <span>
                        Est. cost:{' '}
                        {composeMetrics.segments > 0
                          ? `${formatCents(composeMetrics.segments * composeDestinationRate.rateCents)} (${composeDestinationRate.regionLabel})`
                          : '$0.00'}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="px-4 sm:px-5 py-3.5 bg-white border-t border-slate-200 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setComposing(false);
                      setActiveDraftId(null);
                    }}
                    className="h-9 px-3.5 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded-lg"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={sending || !composeToPhone.trim() || !composeBody.trim()}
                    className="h-9 px-4 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors"
                  >
                    {sending ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Send className="w-3.5 h-3.5" />
                    )}
                    {sending ? 'Sending...' : 'Send SMS'}
                  </button>
                </div>
              </form>
            ) : activeFolder === 'outbox' && (selectedOutboxServer || selectedOutboxLocal) ? (
              /* OUTBOX ITEM DETAIL */
              <div className="flex-1 flex flex-col">
                {(() => {
                  const isLocal = Boolean(selectedOutboxLocal);
                  const toPhone = isLocal
                    ? selectedOutboxLocal!.toPhone
                    : selectedOutboxServer!.contactPhone;
                  const contactName = isLocal
                    ? selectedOutboxLocal!.contactName
                    : resolveDisplayName(
                        selectedOutboxServer!.contactPhone,
                        selectedOutboxServer!.contactName,
                      );
                  const fromPhone = isLocal
                    ? selectedOutboxLocal!.fromPhone
                    : selectedOutboxServer!.fromPhone || defaultFromPhone;
                  const body = isLocal ? selectedOutboxLocal!.body : selectedOutboxServer!.body;
                  const status = isLocal
                    ? selectedOutboxLocal!.status
                    : selectedOutboxServer!.status;
                  const createdAt = isLocal
                    ? selectedOutboxLocal!.createdAt
                    : selectedOutboxServer!.createdAt;
                  const errDetail = isLocal
                    ? selectedOutboxLocal!.errorMessage
                    : selectedOutboxServer!.errorMessage;

                  return (
                    <>
                      <div className="px-4 sm:px-5 py-3.5 bg-white border-b border-slate-200 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <button
                            type="button"
                            onClick={() => setSelectedOutboxId('')}
                            className="lg:hidden p-1.5 -ml-1.5 text-slate-600 hover:bg-slate-100 rounded-lg"
                            aria-label="Back to Outbox"
                          >
                            <ArrowLeft className="w-4 h-4" />
                          </button>
                          <div className="min-w-0">
                            <h2 className="text-sm font-semibold text-slate-900 truncate">
                              Outbox · {contactName}
                            </h2>
                            <p className="text-xs font-mono tabular-nums text-slate-500">
                              To {toPhone} · From {fromPhone || 'Call Server Line'}
                            </p>
                          </div>
                        </div>
                        <span
                          className={`px-2 py-0.5 text-xs font-semibold rounded-md ${
                            status === 'sending'
                              ? 'bg-sky-50 text-sky-700 border border-sky-200'
                              : status === 'queued'
                                ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                : 'bg-red-50 text-red-700 border border-red-200'
                          }`}
                        >
                          {status === 'sending'
                            ? 'Sending...'
                            : status === 'queued'
                              ? 'Queued'
                              : 'Delivery Failed'}
                        </span>
                      </div>

                      <div className="p-5 space-y-4 flex-1">
                        {errDetail && (
                          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-900 flex items-start gap-2">
                            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                            <span>{errDetail}</span>
                          </div>
                        )}

                        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
                          <div className="flex items-center justify-between text-[11px] text-slate-500">
                            <span>Queued message body</span>
                            <span className="font-mono tabular-nums">
                              {formatTimeFull(createdAt)}
                            </span>
                          </div>
                          <p className="text-sm text-slate-900 whitespace-pre-wrap leading-relaxed">
                            {body}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 pt-2">
                          {status !== 'sending' && (
                            <button
                              type="button"
                              disabled={
                                sending ||
                                (selectedOutboxServer ? retryingId === selectedOutboxServer.id : false)
                              }
                              onClick={() => {
                                if (selectedOutboxServer) {
                                  void handleRetryServerOutbox(selectedOutboxServer);
                                } else if (selectedOutboxLocal) {
                                  void sendSmsMessage({
                                    toPhone: selectedOutboxLocal.toPhone,
                                    contactName: selectedOutboxLocal.contactName,
                                    body: selectedOutboxLocal.body,
                                    fromPhone: selectedOutboxLocal.fromPhone,
                                    localOutboxIdToReplace: selectedOutboxLocal.localId,
                                  });
                                }
                              }}
                              className="h-9 px-4 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg"
                            >
                              <RotateCw
                                className={`w-3.5 h-3.5 ${
                                  sending || retryingId ? 'animate-spin' : ''
                                }`}
                              />
                              Retry Send
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() =>
                              moveOutboxItemToDraft({
                                toPhone,
                                contactName,
                                fromPhone,
                                body,
                                serverId: selectedOutboxServer?.id,
                                localId: selectedOutboxLocal?.localId,
                              })
                            }
                            className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg"
                          >
                            <FileEdit className="w-3.5 h-3.5" />
                            Edit as Draft
                          </button>

                          <button
                            type="button"
                            disabled={
                              selectedOutboxServer ? deletingId === selectedOutboxServer.id : false
                            }
                            onClick={() => {
                              if (selectedOutboxServer) {
                                void handleDeleteServerSms(selectedOutboxServer.id);
                              } else if (selectedOutboxLocal) {
                                setLocalOutbox((prev) =>
                                  prev.filter((x) => x.localId !== selectedOutboxLocal.localId),
                                );
                                setSelectedOutboxId('');
                              }
                            }}
                            className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded-lg"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            Remove
                          </button>
                        </div>
                      </div>
                    </>
                  );
                })()}
              </div>
            ) : (activeFolder === 'inbox' && selectedThreadPhone) ||
              (activeFolder === 'sent' && selectedSentMessage) ? (
              /* CONVERSATION THREAD VIEW (Inbox or Sent) */
              <div className="flex-1 flex flex-col">
                {(() => {
                  const threadPhone =
                    selectedThreadPhone ||
                    normalizePhoneInput(selectedSentMessage?.contactPhone || '') ||
                    selectedSentMessage?.contactPhone ||
                    '';
                  const threadName = resolveDisplayName(
                    threadPhone,
                    selectedSentMessage?.contactName,
                  );
                  const latestInbound = [...activeConversationMessages]
                    .reverse()
                    .find((m) => m.direction === 'inbound');

                  return (
                    <>
                      <div className="px-4 sm:px-5 py-3.5 bg-white border-b border-slate-200 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedThreadPhone('');
                              setSelectedSentId('');
                            }}
                            className="lg:hidden p-1.5 -ml-1.5 text-slate-600 hover:bg-slate-100 rounded-lg"
                            aria-label="Back to list"
                          >
                            <ArrowLeft className="w-4 h-4" />
                          </button>
                          <div className="min-w-0">
                            <h2 className="text-sm font-semibold text-slate-900 truncate">
                              {threadName}
                            </h2>
                            <p className="text-xs font-mono tabular-nums text-slate-500">
                              {threadPhone}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => onJumpToCall(threadPhone, threadName)}
                            className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg transition-colors whitespace-nowrap"
                          >
                            <Phone className="w-3.5 h-3.5" />
                            Call
                          </button>
                        </div>
                      </div>

                      {/* Messages Timeline */}
                      <div className="flex-1 overflow-y-auto max-h-[430px] p-4 sm:p-5 space-y-3">
                        {activeConversationMessages.map((m) => {
                          const isOut = m.direction === 'outbound';
                          const isFailed = m.status === 'failed';
                          return (
                            <div
                              key={m.id}
                              className={`flex flex-col ${isOut ? 'items-end' : 'items-start'}`}
                            >
                              <div
                                className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap ${
                                  isOut
                                    ? isFailed
                                      ? 'bg-red-50 text-red-900 border border-red-200 rounded-br-sm'
                                      : 'bg-teal-700 text-white rounded-br-sm'
                                    : 'bg-white text-slate-900 border border-slate-200 rounded-bl-sm'
                                }`}
                              >
                                {m.body}
                              </div>
                              <div className="mt-1 flex items-center gap-2 text-[10px] font-mono tabular-nums text-slate-400 px-1">
                                <span>{formatTimeFull(m.createdAt)}</span>
                                {isOut && (
                                  <span
                                    className={
                                      isFailed
                                        ? 'text-red-600 font-semibold'
                                        : 'text-slate-500 capitalize'
                                    }
                                  >
                                    · {m.status}
                                  </span>
                                )}
                                {isOut && m.costCents > 0 && (
                                  <span>· {formatCents(m.costCents)}</span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                        <div ref={threadEndRef} />
                      </div>

                      {/* Inline Reply Box */}
                      <form
                        onSubmit={handleThreadReplySubmit}
                        className="p-3.5 sm:p-4 bg-white border-t border-slate-200 space-y-2.5"
                      >
                        <textarea
                          rows={2}
                          maxLength={1600}
                          value={replyText}
                          onChange={(e) => setReplyText(e.target.value)}
                          placeholder={`Reply to ${threadName}...`}
                          className="w-full p-2.5 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-700 resize-none"
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={draftingAi}
                              onClick={() =>
                                void handleAiDraftReply('reply', latestInbound?.body, threadName)
                              }
                              className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg disabled:opacity-50"
                            >
                              <Sparkles className="w-3.5 h-3.5" />
                              {draftingAi ? 'Drafting...' : 'AI Reply'}
                            </button>
                            <button
                              type="button"
                              disabled={!replyText.trim()}
                              onClick={() => {
                                handleSaveDraft({
                                  toPhone: threadPhone,
                                  contactName: threadName,
                                  fromPhone: defaultFromPhone,
                                  body: replyText,
                                });
                                setReplyText('');
                              }}
                              className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40 rounded-lg"
                            >
                              <Save className="w-3.5 h-3.5" />
                              Save Draft
                            </button>
                          </div>

                          <div className="flex items-center gap-3">
                            {replyMetrics.chars > 0 && (() => {
                              const destRate = getSmsRateForPhone(threadPhone, rateCard);
                              return (
                                <span className="text-[11px] font-mono tabular-nums text-slate-400 hidden sm:inline">
                                  {replyMetrics.chars}c · {replyMetrics.segments} seg ·{' '}
                                  {formatCents(replyMetrics.segments * destRate.rateCents)} ({destRate.regionLabel})
                                </span>
                              );
                            })()}
                            <button
                              type="submit"
                              disabled={sending || !replyText.trim()}
                              className="h-8 px-3.5 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg"
                            >
                              {sending ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Send className="w-3.5 h-3.5" />
                              )}
                              {sending ? 'Sending...' : 'Send'}
                            </button>
                          </div>
                        </div>
                      </form>
                    </>
                  );
                })()}
              </div>
            ) : (
              /* EMPTY DETAIL PLACEHOLDER */
              <div className="flex-1 flex flex-col items-center justify-center p-10 text-center space-y-3">
                <div className="w-11 h-11 rounded-xl bg-white border border-slate-200 flex items-center justify-center text-slate-400">
                  {activeFolder === 'inbox' ? (
                    <Inbox className="w-5 h-5" />
                  ) : activeFolder === 'sent' ? (
                    <SendHorizontal className="w-5 h-5" />
                  ) : activeFolder === 'outbox' ? (
                    <Clock className="w-5 h-5" />
                  ) : (
                    <FileEdit className="w-5 h-5" />
                  )}
                </div>
                <div className="space-y-1 max-w-xs">
                  <h3 className="text-sm font-semibold text-slate-800 capitalize">
                    {activeFolder === 'inbox'
                      ? 'Select an Inbox conversation'
                      : activeFolder === 'sent'
                        ? 'Select a Sent message'
                        : activeFolder === 'outbox'
                          ? 'Outbox queue & retries'
                          : 'Select a Draft or start a new SMS'}
                  </h3>
                  <p className="text-xs text-slate-500">
                    Choose an item on the left to inspect its thread, or compose a new SMS message.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={openNewComposer}
                  className="h-9 px-4 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg"
                >
                  <PenSquare className="w-3.5 h-3.5" />
                  New Message
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
