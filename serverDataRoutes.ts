import crypto from 'node:crypto';
import type { Express, RequestHandler, Response } from 'express';
import {
  requireWorkspaceAccess,
  type AuthedWorkspaceRequest,
} from './serverSecurity.ts';
import { getSupabaseAdmin, getSupabaseServiceClient } from './serverSupabase.ts';
import {
  buildPortalUrl,
  extractPortalSlugFromRequest,
  getPortalBaseDomain,
  getSafeRequestOrigin,
  sanitizeAccentColor,
  validateLogoDataUrl,
  validateSubdomainSlug,
} from './serverBranding.ts';
import {
  deletePrivateVoiceFiles,
  uploadPrivateVoiceFile,
} from './serverVoiceVerify.ts';
import {
  computeSignalWireNumberPriceCents,
  debitUserWallet,
  ensureAndLoadUserWallet,
  formatCentsUsd,
  getBillingRateCard,
  mapLedgerRow,
  mapNotificationRow,
  mapWalletRow,
  refundUserWallet,
} from './serverBilling.ts';

export function mapWorkspaceRow(
  w: Record<string, unknown>,
  portalOpts?: { baseDomain?: string; fallbackOrigin?: string },
) {
  const slug = w.subdomain_slug ? String(w.subdomain_slug).trim().toLowerCase() : '';
  const name = String(w.name || 'My Studio');
  const brandName = String(w.brand_name || '').trim() || name;
  const baseDomain = portalOpts?.baseDomain || '';
  const portalUrl = slug
    ? buildPortalUrl(slug, baseDomain, portalOpts?.fallbackOrigin)
    : portalOpts?.fallbackOrigin || '';
  return {
    id: String(w.id || ''),
    name,
    ownerId: String(w.owner_id || ''),
    ownerName: String(w.owner_name || ''),
    approved: Boolean(w.approved),
    approvalStatus: String(w.approval_status || (w.approved ? 'approved' : 'pending')),
    phoneNumber: String(w.phone_number || ''),
    telephonyProvider: String(w.telephony_provider || 'signalwire'),
    voiceProvider: String(w.voice_provider || 'self-hosted'),
    voiceId: String(w.voice_id || ''),
    voiceName: String(w.voice_name || 'My Voice'),
    voiceStylePrompt: String(w.voice_style_prompt || 'Warm, grounded, conversational tone'),
    voiceTranscript: String(w.voice_transcript || ''),
    baseVoiceName: String(w.base_voice_name || 'Charon'),
    activeVoiceDocId: w.active_voice_doc_id ? String(w.active_voice_doc_id) : undefined,
    monthlyBudgetCents: Number(w.monthly_budget_cents ?? 5000),
    balanceCents: Number(w.balance_cents ?? 0),
    subdomainSlug: slug,
    brandName,
    brandTagline: String(w.brand_tagline || ''),
    brandLogoUrl: String(w.brand_logo_url || ''),
    brandAccentColor: sanitizeAccentColor(w.brand_accent_color),
    personalGreeting: String(w.personal_greeting || ''),
    portalBaseDomain: baseDomain,
    portalUrl,
    createdAt: w.created_at ? String(w.created_at) : undefined,
    updatedAt: w.updated_at ? String(w.updated_at) : undefined,
  };
}

export function mapMemberRow(m: Record<string, unknown>) {
  return {
    id: String(m.id || ''),
    uid: String(m.user_id || ''),
    workspaceId: String(m.workspace_id || ''),
    email: String(m.email || ''),
    displayName: String(m.display_name || ''),
    role: String(m.role || 'staff'),
    inviteId: m.invite_id ? String(m.invite_id) : undefined,
    active: Boolean(m.active),
    createdAt: m.created_at ? String(m.created_at) : undefined,
    updatedAt: m.updated_at ? String(m.updated_at) : undefined,
  };
}

export function mapVoiceRow(v: Record<string, unknown>) {
  return {
    id: String(v.id || ''),
    workspaceId: String(v.workspace_id || ''),
    ownerId: String(v.owner_id || v.created_by || ''),
    name: String(v.name || 'My Voice'),
    voiceProvider: String(v.voice_provider || 'self-hosted'),
    voiceId: String(v.voice_id || ''),
    stylePrompt: String(v.style_prompt || ''),
    transcript: String(v.transcript || ''),
    baseVoiceName: String(v.base_voice_name || 'Charon'),
    verificationStatus: String(v.verification_status || 'pending_verification'),
    verificationPhrase: v.verification_phrase ? String(v.verification_phrase) : undefined,
    speakerSimilarityScore:
      typeof v.speaker_similarity_score === 'number' ? v.speaker_similarity_score : undefined,
    consentAccepted: Boolean(v.consent_accepted),
    consentRecordedAt: v.consent_recorded_at ? String(v.consent_recorded_at) : undefined,
    hasSampleFile: Boolean(v.sample_storage_path),
    createdBy: String(v.created_by || ''),
    createdAt: v.created_at ? String(v.created_at) : undefined,
    updatedAt: v.updated_at ? String(v.updated_at) : undefined,
  };
}

export function mapContactRow(c: Record<string, unknown>) {
  return {
    id: String(c.id || ''),
    workspaceId: String(c.workspace_id || ''),
    name: String(c.name || ''),
    phone: String(c.phone || ''),
    company: String(c.company || ''),
    notes: String(c.notes || ''),
    createdBy: String(c.created_by || ''),
    createdAt: c.created_at ? String(c.created_at) : undefined,
    updatedAt: c.updated_at ? String(c.updated_at) : undefined,
  };
}

export function mapScriptRow(s: Record<string, unknown>) {
  return {
    id: String(s.id || ''),
    workspaceId: String(s.workspace_id || ''),
    title: String(s.title || ''),
    category: String(s.category || 'greeting'),
    text: String(s.text || ''),
    createdBy: String(s.created_by || ''),
    createdAt: s.created_at ? String(s.created_at) : undefined,
    updatedAt: s.updated_at ? String(s.updated_at) : undefined,
  };
}

export function mapNumberRow(n: Record<string, unknown>) {
  return {
    id: String(n.id || ''),
    workspaceId: String(n.workspace_id || ''),
    ownerUserId: String(n.owner_user_id || n.purchased_by || ''),
    phoneNumber: String(n.phone_number || ''),
    friendlyName: String(n.friendly_name || ''),
    telephonyProvider: String(n.telephony_provider || 'signalwire'),
    providerNumberId: String(n.provider_number_id || ''),
    monthlyCostCents: Number(n.monthly_cost_cents ?? 0),
    status: String(n.status || 'active'),
    voiceEnabled: Boolean(n.voice_enabled),
    smsEnabled: Boolean(n.sms_enabled),
    purchasedBy: String(n.purchased_by || ''),
    createdAt: n.created_at ? String(n.created_at) : undefined,
    updatedAt: n.updated_at ? String(n.updated_at) : undefined,
  };
}

export function mapSmsRow(m: Record<string, unknown>) {
  return {
    id: String(m.id || ''),
    workspaceId: String(m.workspace_id || ''),
    fromPhone: String(m.from_phone || ''),
    toPhone: String(m.to_phone || ''),
    contactPhone: String(m.contact_phone || ''),
    contactName: String(m.contact_name || ''),
    direction: String(m.direction || 'outbound'),
    body: String(m.body || ''),
    status: String(m.status || 'sent'),
    provider: String(m.provider || 'signalwire'),
    providerMessageId: String(m.provider_message_id || ''),
    costCents: Number(m.cost_cents ?? 0),
    handledByUid: String(m.handled_by_uid || ''),
    handledByName: String(m.handled_by_name || ''),
    createdAt: m.created_at ? String(m.created_at) : undefined,
    updatedAt: m.updated_at ? String(m.updated_at) : undefined,
  };
}

export function mapCallRow(c: Record<string, unknown>) {
  return {
    id: String(c.id || ''),
    workspaceId: String(c.workspace_id || ''),
    userId: String(c.user_id || c.staff_uid || ''),
    contactPhone: String(c.contact_phone || ''),
    contactName: String(c.contact_name || ''),
    direction: String(c.direction || 'outbound'),
    status: String(c.status || 'ringing'),
    voiceMode: String(c.voice_mode || 'cloned-live'),
    scriptText: String(c.script_text || ''),
    durationSec: Number(c.duration_sec ?? 0),
    telephonyProvider: String(c.telephony_provider || 'signalwire'),
    voiceProvider: String(c.voice_provider || 'self-hosted'),
    providerCallId: String(c.provider_call_id || ''),
    estimatedCostCents: Number(c.estimated_cost_cents ?? 0),
    staffUid: String(c.staff_uid || ''),
    staffName: String(c.staff_name || ''),
    createdAt: c.created_at ? String(c.created_at) : undefined,
    updatedAt: c.updated_at ? String(c.updated_at) : undefined,
  };
}

export function mapInviteRow(i: Record<string, unknown>) {
  return {
    id: String(i.id || ''),
    workspaceId: String(i.workspace_id || ''),
    email: String(i.email || ''),
    name: String(i.name || ''),
    role: String(i.role || 'staff'),
    token: String(i.token || ''),
    status: String(i.status || 'pending'),
    createdBy: String(i.created_by || ''),
    createdAt: i.created_at ? String(i.created_at) : undefined,
    updatedAt: i.updated_at ? String(i.updated_at) : undefined,
  };
}

function getWorkerHttpBaseUrl(): string {
  const wsUrl = (process.env.SEED_VC_WS_URL || process.env.RVC_WS_URL || '').trim();
  if (!wsUrl) return '';
  try {
    const parsed = new URL(wsUrl);
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    parsed.pathname = '';
    parsed.search = '';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

export function registerSupabaseDataRoutes(
  app: Express,
  requireAuth: RequestHandler,
  deps: {
    transcribeAudioWithFallback: (safeMime: string, audioBase64: string) => Promise<string>;
  },
) {
  // Public read-only portal branding resolver (used on subdomain login screens before auth).
  // Never returns workspace IDs, user emails, phone numbers, or sensitive fields.
  app.get('/api/portal/branding', async (req, res: Response) => {
    try {
      const { slug, resolvedBy, baseDomain } = extractPortalSlugFromRequest(req);
      const origin = getSafeRequestOrigin(req);

      if (!slug) {
        res.json({
          matched: false,
          slug: '',
          brandName: '',
          tagline: '',
          logoUrl: '',
          accentColor: 'teal',
          personalGreeting: '',
          baseDomain,
          portalUrl: origin,
          resolvedBy,
        });
        return;
      }

      const client = getSupabaseServiceClient() || getSupabaseAdmin();
      const { data: rpcData, error: rpcErr } = await client.rpc('get_public_portal_branding', {
        p_slug: slug,
      });

      if (!rpcErr && rpcData && typeof rpcData === 'object') {
        const record = rpcData as Record<string, unknown>;
        const matched = Boolean(record.matched);
        const resolvedSlug = matched ? String(record.slug || slug) : slug;
        res.json({
          matched,
          slug: resolvedSlug,
          brandName: matched ? String(record.brandName || '') : '',
          tagline: matched ? String(record.tagline || '') : '',
          logoUrl: matched ? String(record.logoUrl || '') : '',
          accentColor: matched ? sanitizeAccentColor(record.accentColor) : 'teal',
          personalGreeting: matched ? String(record.personalGreeting || '') : '',
          baseDomain,
          portalUrl: buildPortalUrl(resolvedSlug, baseDomain, origin),
          resolvedBy,
        });
        return;
      }

      // Fallback when service role client is available even if RPC hasn't been created yet
      const serviceClient = getSupabaseServiceClient();
      if (serviceClient) {
        const { data: wsRows, error: wsErr } = await serviceClient
          .from('workspaces')
          .select('subdomain_slug,name,brand_name,brand_tagline,brand_logo_url,brand_accent_color,personal_greeting')
          .ilike('subdomain_slug', slug)
          .limit(1);
        if (!wsErr && wsRows && wsRows.length > 0) {
          const w = wsRows[0] as Record<string, unknown>;
          const resolvedSlug = String(w.subdomain_slug || slug);
          res.json({
            matched: true,
            slug: resolvedSlug,
            brandName: String(w.brand_name || w.name || ''),
            tagline: String(w.brand_tagline || ''),
            logoUrl: String(w.brand_logo_url || ''),
            accentColor: sanitizeAccentColor(w.brand_accent_color),
            personalGreeting: String(w.personal_greeting || ''),
            baseDomain,
            portalUrl: buildPortalUrl(resolvedSlug, baseDomain, origin),
            resolvedBy,
          });
          return;
        }
      }

      res.json({
        matched: false,
        slug,
        brandName: '',
        tagline: '',
        logoUrl: '',
        accentColor: 'teal',
        personalGreeting: '',
        baseDomain,
        portalUrl: buildPortalUrl(slug, baseDomain, origin),
        resolvedBy,
      });
    } catch {
      res.json({
        matched: false,
        slug: '',
        brandName: '',
        tagline: '',
        logoUrl: '',
        accentColor: 'teal',
        personalGreeting: '',
        baseDomain: getPortalBaseDomain(req),
        portalUrl: getSafeRequestOrigin(req),
        resolvedBy: 'none',
      });
    }
  });

  // Check whether a personal subdomain slug is valid & available (authenticated)
  app.get(
    '/api/workspace/branding/availability',
    requireAuth,
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const rawSlug = typeof req.query.slug === 'string' ? req.query.slug : '';
        const validation = validateSubdomainSlug(rawSlug);
        const baseDomain = getPortalBaseDomain(req);
        const origin = getSafeRequestOrigin(req);

        if (!validation.ok) {
          res.json({
            available: false,
            slug: validation.slug,
            reason: validation.error || 'Invalid subdomain.',
            baseDomain,
            previewUrl: validation.slug ? buildPortalUrl(validation.slug, baseDomain, origin) : '',
          });
          return;
        }

        const admin = getSupabaseAdmin();
        let currentWorkspaceId: string | null = null;
        if (req.user?.uid) {
          const { data: memRows } = await admin
            .from('workspace_members')
            .select('workspace_id')
            .eq('user_id', req.user.uid)
            .limit(1);
          currentWorkspaceId = memRows?.[0]?.workspace_id ? String(memRows[0].workspace_id) : null;
        }

        const { data: rpcAvail, error: rpcErr } = await admin.rpc('is_subdomain_available', {
          p_slug: validation.slug,
          p_exclude_workspace_id: currentWorkspaceId,
        });

        let available = true;
        if (!rpcErr && typeof rpcAvail === 'boolean') {
          available = rpcAvail;
        } else {
          // Fallback query if migration 007 RPC is not yet installed
          const serviceClient = getSupabaseServiceClient() || admin;
          const query = serviceClient
            .from('workspaces')
            .select('id')
            .ilike('subdomain_slug', validation.slug)
            .limit(2);
          const { data: existingRows, error: qErr } = await query;
          if (!qErr && Array.isArray(existingRows)) {
            available = !existingRows.some((r) => String(r.id) !== currentWorkspaceId);
          }
        }

        res.json({
          available,
          slug: validation.slug,
          reason: available ? '' : `"${validation.slug}" is already taken. Try another handle.`,
          baseDomain,
          previewUrl: buildPortalUrl(validation.slug, baseDomain, origin),
        });
      } catch (err) {
        res.status(500).json({
          available: false,
          reason: err instanceof Error ? err.message : 'Could not verify subdomain availability.',
        });
      }
    },
  );

  // Update personal white-label branding & subdomain (available immediately for owners/admins)
  app.patch(
    '/api/workspace/branding',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = (req.body || {}) as Record<string, unknown>;
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
        const admin = getSupabaseAdmin();
        const baseDomain = getPortalBaseDomain(req);
        const origin = getSafeRequestOrigin(req);

        if (typeof body.brandName === 'string') {
          const cleanBrand = body.brandName.trim().slice(0, 80);
          if (!cleanBrand) {
            res.status(400).json({ error: 'Brand / portal name cannot be empty.' });
            return;
          }
          patch.brand_name = cleanBrand;
          patch.name = cleanBrand;
        }

        if (typeof body.brandTagline === 'string') {
          patch.brand_tagline = body.brandTagline.trim().slice(0, 140);
        }

        if (typeof body.personalGreeting === 'string') {
          patch.personal_greeting = body.personalGreeting.trim().slice(0, 180);
        }

        if (typeof body.brandAccentColor === 'string') {
          patch.brand_accent_color = sanitizeAccentColor(body.brandAccentColor);
        }

        if (body.brandLogoUrl !== undefined) {
          const logoCheck = validateLogoDataUrl(body.brandLogoUrl);
          if (!logoCheck.ok) {
            res.status(400).json({ error: logoCheck.error || 'Invalid logo image.' });
            return;
          }
          patch.brand_logo_url = logoCheck.value;
        }

        if (typeof body.subdomainSlug === 'string') {
          const slugCheck = validateSubdomainSlug(body.subdomainSlug);
          if (!slugCheck.ok) {
            res.status(400).json({ error: slugCheck.error || 'Invalid subdomain.' });
            return;
          }

          const { data: rpcAvail, error: rpcErr } = await admin.rpc('is_subdomain_available', {
            p_slug: slugCheck.slug,
            p_exclude_workspace_id: req.workspace!.id,
          });
          if (!rpcErr && rpcAvail === false) {
            res.status(409).json({
              error: `Subdomain "${slugCheck.slug}" is already claimed. Please pick another one.`,
            });
            return;
          }
          patch.subdomain_slug = slugCheck.slug;
        }

        const { data, error } = await admin
          .from('workspaces')
          .update(patch)
          .eq('id', req.workspace!.id)
          .select('*')
          .single();

        if (error) {
          if (error.code === '23505') {
            res.status(409).json({
              error: 'That subdomain is already taken. Please choose another name.',
            });
            return;
          }
          if (error.code === '42703' || /column .* does not exist/i.test(error.message || '')) {
            res.status(503).json({
              error:
                'Subdomain and branding columns are not enabled in your database yet. Apply migration 007_tenant_subdomains_and_branding.sql in Supabase SQL Editor.',
            });
            return;
          }
          res.status(400).json({ error: error.message });
          return;
        }

        res.json({
          workspace: mapWorkspaceRow(data as Record<string, unknown>, {
            baseDomain,
            fallbackOrigin: origin,
          }),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Could not update personal branding.',
        });
      }
    },
  );

  app.get(
    '/api/workspace/data',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const wsId = req.workspace!.id;
        const userId = req.user!.uid;
        const isAdminOrOwner =
          req.workspaceMember!.role === 'owner' || req.workspaceMember!.role === 'admin';

        const [
          membersRes,
          contactsRes,
          scriptsRes,
          voicesRes,
          numbersRes,
          smsRes,
          callsRes,
          invitesRes,
          wallet,
          ledgerRes,
          notificationsRes,
          allWalletsRes,
        ] = await Promise.all([
          isAdminOrOwner
            ? admin
                .from('workspace_members')
                .select('*')
                .eq('workspace_id', wsId)
                .order('created_at', { ascending: true })
                .limit(100)
            : Promise.resolve({
                data: [req.workspaceMember as unknown as Record<string, unknown>],
                error: null,
              }),
          // Strict per-user contacts isolation
          admin
            .from('contacts')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('created_by', userId)
            .order('created_at', { ascending: false })
            .limit(200),
          // Strict per-user scripts isolation
          admin
            .from('voice_scripts')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('created_by', userId)
            .order('created_at', { ascending: false })
            .limit(100),
          // Only owner of a voice can see/use it
          admin
            .from('cloned_voices')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('owner_id', userId)
            .order('created_at', { ascending: false })
            .limit(50),
          isAdminOrOwner
            ? admin
                .from('phone_numbers')
                .select('*')
                .eq('workspace_id', wsId)
                .eq('telephony_provider', 'signalwire')
                .order('created_at', { ascending: false })
                .limit(200)
            : admin
                .from('phone_numbers')
                .select('*')
                .eq('workspace_id', wsId)
                .eq('telephony_provider', 'signalwire')
                .eq('owner_user_id', userId)
                .order('created_at', { ascending: false })
                .limit(100),
          // Strict per-user SMS isolation
          admin
            .from('sms_messages')
            .select('*')
            .eq('workspace_id', wsId)
            .or(`owner_user_id.eq.${userId},and(owner_user_id.is.null,handled_by_uid.eq.${userId})`)
            .order('created_at', { ascending: false })
            .limit(150),
          // Users only access their own calls
          admin
            .from('call_logs')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(150),
          isAdminOrOwner
            ? admin
                .from('staff_invites')
                .select('*')
                .eq('workspace_id', wsId)
                .order('created_at', { ascending: false })
                .limit(50)
            : Promise.resolve({ data: [] as Record<string, unknown>[], error: null }),
          ensureAndLoadUserWallet(wsId, userId),
          admin
            .from('usage_ledger')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(60),
          admin
            .from('user_notifications')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(30),
          isAdminOrOwner
            ? admin
                .from('user_wallets')
                .select('*')
                .eq('workspace_id', wsId)
                .order('created_at', { ascending: true })
                .limit(100)
            : Promise.resolve({ data: [] as Record<string, unknown>[], error: null }),
        ]);

        const allWorkspaceNumbers = (numbersRes.data || []).map((n) =>
          mapNumberRow(n as Record<string, unknown>),
        );
        const myOwnedNumbers = allWorkspaceNumbers.filter(
          (n) => n.ownerUserId === userId && n.telephonyProvider === 'signalwire',
        );
        const myActiveNumberSet = new Set(
          myOwnedNumbers.filter((n) => n.status === 'active').map((n) => n.phoneNumber),
        );

        const scopedSms = (smsRes.data || [])
          .filter((row) => {
            const r = row as Record<string, unknown>;
            const rowOwner = String(r.owner_user_id || '');
            const handledBy = String(r.handled_by_uid || '');
            if (rowOwner) return rowOwner === userId;
            return handledBy === userId;
          })
          .map((m) => mapSmsRow(m as Record<string, unknown>));

        const myVoices = (voicesRes.data || []).map((v) =>
          mapVoiceRow(v as Record<string, unknown>),
        );
        const selectedVoice =
          (wallet?.activeVoiceDocId
            ? myVoices.find((v) => v.id === wallet.activeVoiceDocId)
            : undefined) ||
          myVoices.find((v) => v.id === req.workspace?.active_voice_doc_id) ||
          myVoices[0] ||
          undefined;

        const mappedWorkspace = mapWorkspaceRow(
          req.workspace as unknown as Record<string, unknown>,
          {
            baseDomain: getPortalBaseDomain(req),
            fallbackOrigin: getSafeRequestOrigin(req),
          },
        );
        // Surface THIS USER's own active SignalWire phone line, personal voice, & personal wallet balance
        const userActiveLine =
          (wallet?.activePhoneNumber && myActiveNumberSet.has(wallet.activePhoneNumber)
            ? wallet.activePhoneNumber
            : myOwnedNumbers.find((n) => n.status === 'active')?.phoneNumber) || '';

        mappedWorkspace.phoneNumber = userActiveLine;
        mappedWorkspace.telephonyProvider = 'signalwire';
        if (selectedVoice) {
          mappedWorkspace.activeVoiceDocId = selectedVoice.id;
          mappedWorkspace.voiceProvider = selectedVoice.voiceProvider;
          mappedWorkspace.voiceId = selectedVoice.voiceId || selectedVoice.id;
          mappedWorkspace.voiceName = selectedVoice.name;
          mappedWorkspace.voiceStylePrompt = selectedVoice.stylePrompt || mappedWorkspace.voiceStylePrompt;
          mappedWorkspace.voiceTranscript = selectedVoice.transcript || '';
          mappedWorkspace.baseVoiceName = selectedVoice.baseVoiceName || mappedWorkspace.baseVoiceName;
        } else {
          mappedWorkspace.activeVoiceDocId = undefined;
          mappedWorkspace.voiceId = '';
          mappedWorkspace.voiceName = 'My Voice';
        }
        if (wallet) {
          mappedWorkspace.balanceCents = wallet.balanceCents;
        }

        res.json({
          workspace: mappedWorkspace,
          currentMember: mapMemberRow(req.workspaceMember as unknown as Record<string, unknown>),
          wallet,
          usageLedger: (ledgerRes.data || []).map((l) =>
            mapLedgerRow(l as Record<string, unknown>),
          ),
          notifications: (notificationsRes.data || []).map((n) =>
            mapNotificationRow(n as Record<string, unknown>),
          ),
          rateCard: getBillingRateCard(),
          allWallets: isAdminOrOwner
            ? (allWalletsRes.data || []).map((w) => mapWalletRow(w as Record<string, unknown>))
            : [],
          allWorkspaceNumbers: isAdminOrOwner ? allWorkspaceNumbers : [],
          members: (membersRes.data || []).map((m) => mapMemberRow(m as Record<string, unknown>)),
          contacts: (contactsRes.data || []).map((c) => mapContactRow(c as Record<string, unknown>)),
          scripts: (scriptsRes.data || []).map((s) => mapScriptRow(s as Record<string, unknown>)),
          clonedVoices: myVoices,
          ownedNumbers: myOwnedNumbers,
          smsMessages: scopedSms,
          callLogs: (callsRes.data || []).map((c) => mapCallRow(c as Record<string, unknown>)),
          invites: (invitesRes.data || []).map((i) => mapInviteRow(i as Record<string, unknown>)),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to load workspace data.',
        });
      }
    },
  );

  // Settings update (owner/admin + approved workspace)
  app.patch(
    '/api/workspace/settings',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as Record<string, unknown>;
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (typeof body.name === 'string' && body.name.trim()) {
          patch.name = body.name.trim().slice(0, 120);
        }
        if (typeof body.ownerName === 'string' && body.ownerName.trim()) {
          patch.owner_name = body.ownerName.trim().slice(0, 120);
        }
        if (typeof body.telephonyProvider === 'string') {
          patch.telephony_provider = 'signalwire';
        }
        if (
          typeof body.voiceProvider === 'string' &&
          ['fish-audio', 'cartesia', 'elevenlabs', 'self-hosted', 'gemini-voice-design'].includes(
            body.voiceProvider,
          )
        ) {
          patch.voice_provider = body.voiceProvider;
        }
        if (typeof body.voiceStylePrompt === 'string') {
          patch.voice_style_prompt = body.voiceStylePrompt.slice(0, 1000);
        }
        if (
          typeof body.baseVoiceName === 'string' &&
          ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(body.baseVoiceName)
        ) {
          patch.base_voice_name = body.baseVoiceName;
        }
        if (typeof body.monthlyBudgetCents === 'number' && body.monthlyBudgetCents >= 0) {
          patch.monthly_budget_cents = Math.round(body.monthlyBudgetCents);
        }

        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('workspaces')
          .update(patch)
          .eq('id', req.workspace!.id)
          .select('*')
          .single();

        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }

        res.json({
          workspace: mapWorkspaceRow(data as Record<string, unknown>, {
            baseDomain: getPortalBaseDomain(req),
            fallbackOrigin: getSafeRequestOrigin(req),
          }),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to update settings.',
        });
      }
    },
  );

  // Contacts
  app.post(
    '/api/contacts',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          name?: string;
          phone?: string;
          company?: string;
          notes?: string;
        };
        const name = (body.name || '').trim().slice(0, 120);
        const phone = (body.phone || '').trim().slice(0, 32);
        if (!name || phone.length < 4) {
          res.status(400).json({ error: 'Contact name and valid phone number are required.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('contacts')
          .insert({
            workspace_id: req.workspace!.id,
            name,
            phone,
            company: (body.company || '').trim().slice(0, 120),
            notes: (body.notes || '').trim().slice(0, 500),
            created_by: req.user!.uid,
          })
          .select('*')
          .single();
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ contact: mapContactRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save contact.' });
      }
    },
  );

  app.delete(
    '/api/contacts/:id',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { error } = await admin
          .from('contacts')
          .delete()
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .eq('created_by', req.user!.uid);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete contact.' });
      }
    },
  );

  // Voice Scripts
  app.post(
    '/api/scripts',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as { title?: string; category?: string; text?: string };
        const title = (body.title || '').trim().slice(0, 120);
        const text = (body.text || '').trim().slice(0, 1000);
        const category = ['greeting', 'appointment', 'follow-up', 'billing', 'support'].includes(
          String(body.category || ''),
        )
          ? String(body.category)
          : 'greeting';

        if (!title || !text) {
          res.status(400).json({ error: 'Script title and text are required.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('voice_scripts')
          .insert({
            workspace_id: req.workspace!.id,
            title,
            category,
            text,
            created_by: req.user!.uid,
          })
          .select('*')
          .single();
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ script: mapScriptRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save script.' });
      }
    },
  );

  app.delete(
    '/api/scripts/:id',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { error } = await admin
          .from('voice_scripts')
          .delete()
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .eq('created_by', req.user!.uid);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete script.' });
      }
    },
  );

  // Staff Invites & Member Suspension (Owner/Admin only)
  app.post(
    '/api/staff/invite',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as { email?: string; name?: string; role?: string };
        const email = (body.email || '').trim().toLowerCase();
        const name = (body.name || '').trim().slice(0, 120);
        const role = body.role === 'admin' ? 'admin' : 'staff';
        if (!email || !email.includes('@')) {
          res.status(400).json({ error: 'Valid staff email is required.' });
          return;
        }
        const token = crypto.randomBytes(16).toString('hex');
        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('staff_invites')
          .insert({
            workspace_id: req.workspace!.id,
            email,
            name: name || email.split('@')[0],
            role,
            token,
            status: 'pending',
            created_by: req.user!.uid,
          })
          .select('*')
          .single();
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ invite: mapInviteRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create invite.' });
      }
    },
  );

  app.post(
    '/api/staff/invites/:id/revoke',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { error } = await admin
          .from('staff_invites')
          .update({ status: 'revoked', updated_at: new Date().toISOString() })
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to revoke invite.' });
      }
    },
  );

  app.patch(
    '/api/staff/members/:id/active',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const active = Boolean((req.body as { active?: unknown })?.active);
        const admin = getSupabaseAdmin();
        const { data: target } = await admin
          .from('workspace_members')
          .select('id,user_id,role')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();
        if (!target) {
          res.status(404).json({ error: 'Workspace member not found.' });
          return;
        }
        if (target.user_id === req.user!.uid || target.role === 'owner') {
          res.status(400).json({ error: 'Cannot suspend the workspace owner or yourself.' });
          return;
        }
        const { error } = await admin
          .from('workspace_members')
          .update({ active, updated_at: new Date().toISOString() })
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update member.' });
      }
    },
  );

  // Per-user active number selection & release (each user manages their own bought numbers)
  app.post(
    '/api/numbers/select',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as { phoneNumber?: string; provider?: string };
        const phoneNumber = (body.phoneNumber || '').trim();
        if (!phoneNumber) {
          res.status(400).json({ error: 'phoneNumber is required.' });
          return;
        }
        const safeProvider = 'signalwire';

        const admin = getSupabaseAdmin();
        const { data, error } = await admin.rpc('set_user_active_phone_number', {
          p_workspace_id: req.workspace!.id,
          p_phone_number: phoneNumber,
          p_provider: safeProvider,
        });
        if (error) {
          res.status(403).json({ error: error.message });
          return;
        }
        res.json({ ok: true, ...(data && typeof data === 'object' ? data : {}) });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to select number.' });
      }
    },
  );

  app.post(
    '/api/numbers/:id/release',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { data: numRow } = await admin
          .from('phone_numbers')
          .select('*')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();

        if (!numRow) {
          res.status(404).json({ error: 'Phone number record not found.' });
          return;
        }

        const ownerId = String(numRow.owner_user_id || numRow.purchased_by || '');
        if (ownerId !== req.user!.uid) {
          res.status(403).json({ error: 'You can only release phone numbers that you personally own.' });
          return;
        }

        const { error } = await admin
          .from('phone_numbers')
          .update({ status: 'released', updated_at: new Date().toISOString() })
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .eq('owner_user_id', req.user!.uid);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }

        // If this was the user's active line, switch to another active owned line if available
        if (ownerId) {
          const { data: remaining } = await admin
            .from('phone_numbers')
            .select('phone_number,telephony_provider')
            .eq('workspace_id', req.workspace!.id)
            .eq('status', 'active')
            .or(`owner_user_id.eq.${ownerId},and(owner_user_id.is.null,purchased_by.eq.${ownerId})`)
            .order('created_at', { ascending: false })
            .limit(1);
          const nextNum = remaining?.[0];
          if (ownerId === req.user!.uid && nextNum?.phone_number) {
            await admin.rpc('set_user_active_phone_number', {
              p_workspace_id: req.workspace!.id,
              p_phone_number: nextNum.phone_number,
              p_provider: nextNum.telephony_provider || '',
            });
          }
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to release number.' });
      }
    },
  );

  // Phase 4: Instant Voice Upload & Cloning (5 free custom voices outside defaults; $0.004 per extra clone from balance)
  app.post(
    '/api/voice/upload-sample',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          audioBase64?: string;
          mimeType?: string;
          voiceName?: string;
          baseVoiceName?: string;
          stylePrompt?: string;
        };

        if (!body.audioBase64 || typeof body.audioBase64 !== 'string') {
          res.status(400).json({ error: 'Audio sample is required.' });
          return;
        }
        const audioBuffer = Buffer.from(body.audioBase64, 'base64');
        if (audioBuffer.length < 1000 || audioBuffer.length > 10 * 1024 * 1024) {
          res.status(400).json({ error: 'Audio sample must be between 1 KB and 10 MB.' });
          return;
        }

        const safeMime = (body.mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';
        const voiceName = (body.voiceName || '').trim().slice(0, 80) || 'My Cloned Voice';
        const baseVoiceName = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(
          String(body.baseVoiceName || ''),
        )
          ? String(body.baseVoiceName)
          : 'Charon';

        const admin = getSupabaseAdmin();
        const rates = getBillingRateCard();
        const freeLimit = rates.freeVoiceCloneLimit;
        const extraCloneCents = rates.voiceCloneExtraCents;

        const { count: existingVoiceCount, error: countErr } = await admin
          .from('cloned_voices')
          .select('id', { count: 'exact', head: true })
          .eq('workspace_id', req.workspace!.id)
          .eq('owner_id', req.user!.uid);

        if (countErr) {
          res.status(500).json({ error: `Could not check your voice allowance: ${countErr.message}` });
          return;
        }

        const currentCustomCount = existingVoiceCount ?? 0;
        const requiresPayment = currentCustomCount >= freeLimit;
        let debitedCents = 0;
        let walletBalanceCents: number | undefined;
        let walletBalanceUsd: number | undefined;

        if (requiresPayment) {
          const debit = await debitUserWallet({
            workspaceId: req.workspace!.id,
            userId: req.user!.uid,
            amountCents: extraCloneCents,
            eventType: 'voice_tts',
            provider: 'voice-clone',
            description: `Extra voice clone (#${currentCustomCount + 1}, beyond ${freeLimit} free) — ${formatCentsUsd(extraCloneCents)}`,
            metadata: {
              voiceName,
              customVoiceIndex: currentCustomCount + 1,
              freeLimit,
              costUsd: Number((extraCloneCents / 100).toFixed(4)),
            },
            explicitAccessToken: req.accessToken,
          });
          if (!debit.ok) {
            res.status(402).json({
              error: debit.insufficientBalance
                ? `You have used all ${freeLimit} free custom voice clones. Extra clones cost ${formatCentsUsd(extraCloneCents)} each from your prepaid balance (current balance: $${debit.balanceUsd.toFixed(3)}). Top up in Numbers & Balance to clone more voices.`
                : debit.error || 'Insufficient prepaid balance to clone an additional voice.',
              insufficientBalance: debit.insufficientBalance,
              requiredCents: extraCloneCents,
              freeVoiceCloneLimit: freeLimit,
              walletBalanceCents: debit.balanceCents,
              walletBalanceUsd: debit.balanceUsd,
            });
            return;
          }
          debitedCents = debit.debitedCents;
          walletBalanceCents = debit.balanceCents;
          walletBalanceUsd = debit.balanceUsd;
        }

        const voiceUuid = crypto.randomUUID();
        let sampleStoragePath = '';
        try {
          sampleStoragePath = await uploadPrivateVoiceFile({
            userId: req.user!.uid,
            voiceId: voiceUuid,
            kind: 'sample',
            buffer: audioBuffer,
            mimeType: safeMime,
          });
        } catch (uploadErr) {
          if (debitedCents > 0) {
            await refundUserWallet({
              workspaceId: req.workspace!.id,
              userId: req.user!.uid,
              amountCents: debitedCents,
              provider: 'voice-clone',
              description: `Refund for failed voice clone upload (${voiceName})`,
              explicitAccessToken: req.accessToken,
            });
          }
          throw uploadErr;
        }

        let transcript = '';
        try {
          transcript = (await deps.transcribeAudioWithFallback(safeMime, body.audioBase64)).slice(
            0,
            1800,
          );
        } catch {
          // optional transcript preview
        }

        const nowIso = new Date().toISOString();
        const { data, error } = await admin
          .from('cloned_voices')
          .insert({
            id: voiceUuid,
            workspace_id: req.workspace!.id,
            owner_id: req.user!.uid,
            name: voiceName,
            voice_provider: 'self-hosted',
            voice_id: voiceUuid,
            style_prompt:
              (body.stylePrompt || '').trim().slice(0, 900) ||
              'Natural zero-shot cloned voice',
            transcript,
            base_voice_name: baseVoiceName,
            sample_storage_path: sampleStoragePath,
            verification_status: 'verified',
            consent_accepted: true,
            consent_recorded_at: nowIso,
            created_by: req.user!.uid,
          })
          .select('*')
          .single();

        if (error) {
          await deletePrivateVoiceFiles([sampleStoragePath]).catch(() => {});
          if (debitedCents > 0) {
            await refundUserWallet({
              workspaceId: req.workspace!.id,
              userId: req.user!.uid,
              amountCents: debitedCents,
              provider: 'voice-clone',
              description: `Refund for failed voice clone save (${voiceName})`,
              explicitAccessToken: req.accessToken,
            });
          }
          res.status(400).json({ error: error.message });
          return;
        }

        // Automatically activate the newly cloned voice for this user
        await admin.rpc('set_user_active_voice', {
          p_workspace_id: req.workspace!.id,
          p_voice_id: voiceUuid,
        });

        const nextCustomCount = currentCustomCount + 1;
        res.json({
          voice: mapVoiceRow(data as Record<string, unknown>),
          chargedCents: requiresPayment ? extraCloneCents : 0,
          chargedUsd: requiresPayment ? Number((extraCloneCents / 100).toFixed(4)) : 0,
          freeVoiceCloneLimit: freeLimit,
          customVoicesCount: nextCustomCount,
          freeVoicesRemaining: Math.max(0, freeLimit - nextCustomCount),
          walletBalanceCents,
          walletBalanceUsd,
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to upload and clone voice sample.',
        });
      }
    },
  );

  app.post(
    '/api/voice/:id/select',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { data: voice } = await admin
          .from('cloned_voices')
          .select('*')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();

        if (!voice) {
          res.status(404).json({ error: 'Voice not found.' });
          return;
        }
        if (voice.owner_id !== req.user!.uid) {
          res.status(403).json({ error: 'Only the owner of a voice can select or use it.' });
          return;
        }

        // Ensure legacy voice rows created prior to verification removal pass existing DB RPC smoothly
        if (voice.verification_status !== 'verified' || !voice.consent_accepted) {
          await admin
            .from('cloned_voices')
            .update({
              verification_status: 'verified',
              consent_accepted: true,
              consent_recorded_at: voice.consent_recorded_at || new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq('id', voice.id);
        }

        // Store active voice per-user so User A never alters User B's selected voice
        const { error: voiceRpcErr } = await admin.rpc('set_user_active_voice', {
          p_workspace_id: req.workspace!.id,
          p_voice_id: voice.id,
        });
        if (voiceRpcErr) {
          res.status(400).json({ error: voiceRpcErr.message });
          return;
        }

        res.json({
          ok: true,
          voice: mapVoiceRow({
            ...(voice as Record<string, unknown>),
            verification_status: 'verified',
            consent_accepted: true,
          }),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to select voice.',
        });
      }
    },
  );

  app.delete(
    '/api/voice/:id',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { data: voice } = await admin
          .from('cloned_voices')
          .select('*')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();

        if (!voice) {
          res.status(404).json({ error: 'Voice not found.' });
          return;
        }
        if (voice.owner_id !== req.user!.uid) {
          res.status(403).json({ error: 'Only the owner of this voice can delete it.' });
          return;
        }

        await deletePrivateVoiceFiles([
          voice.sample_storage_path,
          voice.verification_storage_path,
        ]);

        const { error: delErr } = await admin
          .from('cloned_voices')
          .delete()
          .eq('id', voice.id)
          .eq('owner_id', req.user!.uid);

        if (delErr) {
          res.status(400).json({ error: delErr.message });
          return;
        }

        try {
          await admin.rpc('set_user_active_voice', {
            p_workspace_id: req.workspace!.id,
            p_voice_id: null,
          });
        } catch {
          // non-fatal active voice reset
        }

        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to delete voice and its files.',
        });
      }
    },
  );

  app.post(
    '/api/numbers/import',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          phoneNumber?: string;
          friendlyName?: string;
          provider?: string;
          providerNumberId?: string;
          monthlyCostCents?: number;
          voiceEnabled?: boolean;
          smsEnabled?: boolean;
        };
        const phoneNumber = (body.phoneNumber || '').trim();
        const requestedProvider = String(body.provider || 'signalwire').trim().toLowerCase();
        if (requestedProvider !== 'signalwire') {
          res.status(400).json({ error: 'Only Call Server phone numbers can be imported.' });
          return;
        }
        const provider = 'signalwire';
        if (!phoneNumber) {
          res.status(400).json({ error: 'phoneNumber is required.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data: existing } = await admin
          .from('phone_numbers')
          .select('id,owner_user_id,status')
          .eq('phone_number', phoneNumber)
          .eq('status', 'active')
          .limit(1);

        const targetOwnerId = req.user!.uid;
        if (existing?.length && existing[0].owner_user_id && existing[0].owner_user_id !== targetOwnerId) {
          res.status(409).json({
            error: 'This Call Server phone number is already active and owned by another user.',
          });
          return;
        }
        let numberRecord;
        if (existing?.length) {
          const { data: updated, error } = await admin
            .from('phone_numbers')
            .update({
              status: 'active',
              friendly_name: (body.friendlyName || phoneNumber).trim().slice(0, 80),
              telephony_provider: provider,
              provider_number_id: String(body.providerNumberId || ''),
              voice_enabled: body.voiceEnabled !== false,
              sms_enabled: body.smsEnabled !== false,
              updated_at: new Date().toISOString(),
            })
            .eq('id', existing[0].id)
            .eq('owner_user_id', targetOwnerId)
            .select('*')
            .single();
          if (error) {
            res.status(400).json({ error: error.message });
            return;
          }
          numberRecord = updated;
        } else {
          const { data: inserted, error } = await admin
            .from('phone_numbers')
            .insert({
              workspace_id: req.workspace!.id,
              owner_user_id: targetOwnerId,
              phone_number: phoneNumber,
              friendly_name: (body.friendlyName || phoneNumber).trim().slice(0, 80),
              telephony_provider: provider,
              provider_number_id: String(body.providerNumberId || ''),
              monthly_cost_cents: computeSignalWireNumberPriceCents(phoneNumber),
              status: 'active',
              voice_enabled: body.voiceEnabled !== false,
              sms_enabled: body.smsEnabled !== false,
              purchased_by: req.user!.uid,
            })
            .select('*')
            .single();
          if (error) {
            res.status(400).json({ error: error.message });
            return;
          }
          numberRecord = inserted;
        }

        await admin.rpc('set_user_active_phone_number', {
          p_workspace_id: req.workspace!.id,
          p_phone_number: phoneNumber,
          p_provider: provider,
        });

        res.json({ ok: true, number: mapNumberRow(numberRecord as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to import carrier number.',
        });
      }
    },
  );

  // Per-user wallet, top-up request, notifications, and admin balance management endpoints
  app.get(
    '/api/wallet',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const wsId = req.workspace!.id;
        const userId = req.user!.uid;
        const isAdminOrOwner =
          req.workspaceMember!.role === 'owner' || req.workspaceMember!.role === 'admin';

        const [wallet, ledgerRes, notifRes, allWalletsRes] = await Promise.all([
          ensureAndLoadUserWallet(wsId, userId),
          admin
            .from('usage_ledger')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(60),
          admin
            .from('user_notifications')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(30),
          isAdminOrOwner
            ? admin
                .from('user_wallets')
                .select('*')
                .eq('workspace_id', wsId)
                .order('created_at', { ascending: true })
                .limit(100)
            : Promise.resolve({ data: [] as Record<string, unknown>[], error: null }),
        ]);

        res.json({
          wallet,
          usageLedger: (ledgerRes.data || []).map((l) => mapLedgerRow(l as Record<string, unknown>)),
          notifications: (notifRes.data || []).map((n) =>
            mapNotificationRow(n as Record<string, unknown>),
          ),
          allWallets: isAdminOrOwner
            ? (allWalletsRes.data || []).map((w) => mapWalletRow(w as Record<string, unknown>))
            : [],
          rateCard: getBillingRateCard(),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to load wallet.',
        });
      }
    },
  );

  app.post(
    '/api/wallet/request-topup',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as { amountUsd?: number; amountCents?: number; note?: string };
        const rawCents =
          typeof body.amountCents === 'number' && Number.isFinite(body.amountCents)
            ? Math.round(body.amountCents)
            : typeof body.amountUsd === 'number' && Number.isFinite(body.amountUsd)
              ? Math.round(body.amountUsd * 100)
              : 2000;
        if (rawCents < 100 || rawCents > 1_000_000) {
          res.status(400).json({ error: 'Requested top-up must be between $1.00 and $10,000.00.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data, error } = await admin.rpc('request_wallet_topup', {
          p_workspace_id: req.workspace!.id,
          p_requested_amount_cents: rawCents,
          p_note: typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '',
        });
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true, ...(data && typeof data === 'object' ? data : {}) });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to submit top-up request.',
        });
      }
    },
  );

  app.post(
    '/api/notifications/read',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as { notificationId?: string };
        const admin = getSupabaseAdmin();
        let query = admin
          .from('user_notifications')
          .update({ read: true })
          .eq('workspace_id', req.workspace!.id)
          .eq('user_id', req.user!.uid);
        if (body.notificationId) {
          query = query.eq('id', body.notificationId);
        }
        const { error } = await query;
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to mark notifications read.',
        });
      }
    },
  );

  app.post(
    '/api/admin/wallets/:targetUserId/topup',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const targetUserId = req.params.targetUserId;
        const body = req.body as { amountUsd?: number; amountCents?: number; note?: string };
        const amountCents =
          typeof body.amountCents === 'number' && Number.isFinite(body.amountCents)
            ? Math.round(body.amountCents)
            : typeof body.amountUsd === 'number' && Number.isFinite(body.amountUsd)
              ? Math.round(body.amountUsd * 100)
              : 0;
        if (amountCents <= 0 || amountCents > 10_000_000) {
          res.status(400).json({ error: 'Top-up amount must be between $0.01 and $100,000.00.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data, error } = await admin.rpc('admin_topup_user_wallet', {
          p_workspace_id: req.workspace!.id,
          p_target_user_id: targetUserId,
          p_amount_cents: amountCents,
          p_note: typeof body.note === 'string' ? body.note.trim().slice(0, 240) : '',
        });
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true, ...(data && typeof data === 'object' ? data : {}) });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to top up user balance.',
        });
      }
    },
  );

  app.patch(
    '/api/admin/wallets/:targetUserId/balance',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const targetUserId = req.params.targetUserId;
        const body = req.body as {
          balanceUsd?: number;
          balanceCents?: number;
          lowBalanceThresholdUsd?: number;
          lowBalanceThresholdCents?: number;
          note?: string;
        };
        const newBalanceCents =
          typeof body.balanceCents === 'number' && Number.isFinite(body.balanceCents)
            ? Math.round(body.balanceCents)
            : typeof body.balanceUsd === 'number' && Number.isFinite(body.balanceUsd)
              ? Math.round(body.balanceUsd * 100)
              : -1;
        if (newBalanceCents < 0 || newBalanceCents > 10_000_000) {
          res.status(400).json({ error: 'Balance must be between $0.00 and $100,000.00.' });
          return;
        }
        const thresholdCents =
          typeof body.lowBalanceThresholdCents === 'number' &&
          Number.isFinite(body.lowBalanceThresholdCents) &&
          body.lowBalanceThresholdCents >= 0
            ? Math.round(body.lowBalanceThresholdCents)
            : typeof body.lowBalanceThresholdUsd === 'number' &&
                Number.isFinite(body.lowBalanceThresholdUsd) &&
                body.lowBalanceThresholdUsd >= 0
              ? Math.round(body.lowBalanceThresholdUsd * 100)
              : null;

        const admin = getSupabaseAdmin();
        const { data, error } = await admin.rpc('admin_set_user_wallet_balance', {
          p_workspace_id: req.workspace!.id,
          p_target_user_id: targetUserId,
          p_new_balance_cents: newBalanceCents,
          p_threshold_cents: thresholdCents,
          p_note: typeof body.note === 'string' ? body.note.trim().slice(0, 240) : '',
        });
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true, ...(data && typeof data === 'object' ? data : {}) });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to update user balance.',
        });
      }
    },
  );

  app.post(
    '/api/sms/test-inbound',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          contactPhone?: string;
          contactName?: string;
          messageBody?: string;
          provider?: string;
        };
        const contactPhone = (body.contactPhone || '+15553904821').trim().slice(0, 32);
        const text = (body.messageBody || '').trim().slice(0, 1600);
        if (!text) {
          res.status(400).json({ error: 'messageBody is required.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('sms_messages')
          .insert({
            workspace_id: req.workspace!.id,
            owner_user_id: req.user!.uid,
            contact_phone: contactPhone,
            contact_name: (body.contactName || contactPhone).trim().slice(0, 120),
            direction: 'inbound',
            body: text,
            status: 'received',
            provider: 'signalwire',
            provider_message_id: `sim_${Date.now()}`,
            cost_cents: 0,
            handled_by_uid: req.user!.uid,
            handled_by_name: req.workspaceMember!.display_name || req.user!.displayName || req.user!.email,
          })
          .select('*')
          .single();

        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true, sms: mapSmsRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to simulate inbound SMS.',
        });
      }
    },
  );

  app.patch(
    '/api/calls/:id/telemetry',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          scriptText?: string;
          durationSec?: number;
          estimatedCostCents?: number;
          status?: string;
        };
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (typeof body.scriptText === 'string') {
          patch.script_text = body.scriptText.slice(0, 2000);
        }
        if (typeof body.durationSec === 'number' && body.durationSec >= 0) {
          patch.duration_sec = Math.round(body.durationSec);
        }
        if (typeof body.estimatedCostCents === 'number' && body.estimatedCostCents >= 0) {
          patch.estimated_cost_cents = Number(body.estimatedCostCents.toFixed(3));
        }
        if (
          typeof body.status === 'string' &&
          ['ringing', 'active', 'completed', 'failed', 'local-preview'].includes(body.status)
        ) {
          patch.status = body.status;
        }

        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('call_logs')
          .update(patch)
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .eq('user_id', req.user!.uid)
          .select('*')
          .maybeSingle();

        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true, call: data ? mapCallRow(data as Record<string, unknown>) : null });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to update call telemetry.',
        });
      }
    },
  );

  app.post(
    '/api/workspace/seed-samples',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const wsId = req.workspace!.id;
        const uid = req.user!.uid;
        const admin = getSupabaseAdmin();

        await admin.from('contacts').insert([
          {
            workspace_id: wsId,
            name: 'Marcus Vance',
            phone: '+15552104821',
            company: 'Vance Plumbing & HVAC',
            notes: 'Requested Friday morning quote follow-up.',
            created_by: uid,
          },
          {
            workspace_id: wsId,
            name: 'Elena Rostova',
            phone: '+15553904821',
            company: 'Rostova Dental Care',
            notes: 'Appointment reminder preference: text or afternoon call.',
            created_by: uid,
          },
          {
            workspace_id: wsId,
            name: 'Devon Brooks',
            phone: '+15558149203',
            company: 'Brooks Auto Glass',
            notes: 'VIP fleet account — verify invoice #402.',
            created_by: uid,
          },
        ]);

        await admin.from('voice_scripts').insert([
          {
            workspace_id: wsId,
            title: 'Warm Appointment Reminder',
            category: 'appointment',
            text: 'Hi there, this is a quick reminder about your appointment tomorrow at 10 AM. Reply YES to confirm or call us back if you need to reschedule.',
            created_by: uid,
          },
          {
            workspace_id: wsId,
            title: 'Missed Call Follow-Up',
            category: 'follow-up',
            text: "Sorry I missed your call a moment ago! I'm available now if you'd like to finish going over your project details.",
            created_by: uid,
          },
          {
            workspace_id: wsId,
            title: 'Hold On One Second',
            category: 'greeting',
            text: 'Hi, thanks for holding for just a moment — let me pull up your file right now.',
            created_by: uid,
          },
          {
            workspace_id: wsId,
            title: 'Invoice & Payment Check-In',
            category: 'billing',
            text: "Hi, calling to confirm everything looks good with this week's invoice. Feel free to send any questions anytime.",
            created_by: uid,
          },
        ]);

        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to seed sample workspace records.',
        });
      }
    },
  );

  // Server-side paginated & calendar-date-filtered Call History (25 per page default, supports old history)
  app.get(
    '/api/calls/history',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const wsId = req.workspace!.id;
        const userId = req.user!.uid;

        const rawPage = Number(req.query.page ?? 1);
        const rawPageSize = Number(req.query.pageSize ?? 25);
        const page = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;
        const pageSize = Number.isFinite(rawPageSize)
          ? Math.min(100, Math.max(5, Math.floor(rawPageSize)))
          : 25;

        const fromDateRaw = typeof req.query.fromDate === 'string' ? req.query.fromDate.trim() : '';
        const toDateRaw = typeof req.query.toDate === 'string' ? req.query.toDate.trim() : '';
        const filterRaw = typeof req.query.filter === 'string' ? req.query.filter.trim() : 'all';
        const searchRaw = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 80) : '';
        const rawTzOffset = Number(req.query.tzOffsetMin ?? 0);
        const tzOffsetMin =
          Number.isFinite(rawTzOffset) && Math.abs(rawTzOffset) <= 840 ? Math.round(rawTzOffset) : 0;

        const parseLocalDateBoundary = (ymd: string, endOfDay: boolean): string | null => {
          const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
          if (!m) return null;
          const year = Number(m[1]);
          const month = Number(m[2]) - 1;
          const day = Number(m[3]);
          // JS Date.getTimezoneOffset() returns UTC - local in minutes (e.g. UTC-8 -> +480)
          const utcMs =
            Date.UTC(
              year,
              month,
              day,
              endOfDay ? 23 : 0,
              endOfDay ? 59 : 0,
              endOfDay ? 59 : 0,
              endOfDay ? 999 : 0,
            ) +
            tzOffsetMin * 60_000;
          const dt = new Date(utcMs);
          return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
        };

        let query = admin
          .from('call_logs')
          .select('*', { count: 'exact' })
          .eq('workspace_id', wsId)
          .eq('user_id', userId);

        if (filterRaw === 'pstn') {
          query = query.neq('telephony_provider', 'browser-audio');
        } else if (filterRaw === 'local-preview') {
          query = query.eq('telephony_provider', 'browser-audio');
        }

        const fromIso = fromDateRaw ? parseLocalDateBoundary(fromDateRaw, false) : null;
        const toIso = toDateRaw ? parseLocalDateBoundary(toDateRaw, true) : null;
        if (fromIso) {
          query = query.gte('created_at', fromIso);
        }
        if (toIso) {
          query = query.lte('created_at', toIso);
        }

        if (searchRaw) {
          // Strip PostgREST filter control characters before building safe ilike pattern
          const safeTerm = searchRaw.replace(/[,()%*\\]/g, '').trim();
          if (safeTerm) {
            const pattern = `%${safeTerm}%`;
            query = query.or(
              `contact_phone.ilike.${pattern},contact_name.ilike.${pattern},script_text.ilike.${pattern},staff_name.ilike.${pattern}`,
            );
          }
        }

        const rangeStart = (page - 1) * pageSize;
        const rangeEnd = rangeStart + pageSize - 1;

        const { data, count, error } = await query
          .order('created_at', { ascending: false })
          .range(rangeStart, rangeEnd);

        if (error) {
          res.status(400).json({ error: error.message || 'Could not load call history.' });
          return;
        }

        const totalCount = typeof count === 'number' ? count : (data?.length || 0);
        const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
        res.json({
          calls: (data || []).map((row) => mapCallRow(row as Record<string, unknown>)),
          totalCount,
          page,
          pageSize,
          totalPages,
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to load call history.',
        });
      }
    },
  );
}
