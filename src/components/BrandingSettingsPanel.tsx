import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Globe,
  Image as ImageIcon,
  Loader2,
  Palette,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import type { BrandAccentColor, WorkspaceConfig } from '../types';
import { readJsonResponse } from '../utils/http';
import {
  BRAND_THEME_LIST,
  getBrandInitials,
  getBrandTheme,
  isValidRasterLogoDataUrl,
  normalizeClientSubdomain,
} from '../utils/brandTheme';

interface BrandingSettingsPanelProps {
  isOwner: boolean;
  workspace: WorkspaceConfig | null;
  getToken: () => Promise<string>;
  onSaved: () => Promise<void>;
}

async function resizeImageFileToPngDataUrl(file: File): Promise<string> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Please upload a PNG, JPG, or WebP image.');
  }
  if (file.size > 4 * 1024 * 1024) {
    throw new Error('Image file must be smaller than 4 MB.');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode image file.'));
      el.src = objectUrl;
    });

    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Browser canvas unavailable.');
    }

    // Center-crop square fit with clean transparency
    const minSide = Math.min(img.width, img.height);
    const sx = Math.max(0, (img.width - minSide) / 2);
    const sy = Math.max(0, (img.height - minSide) / 2);
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);

    const dataUrl = canvas.toDataURL('image/png');
    if (!isValidRasterLogoDataUrl(dataUrl)) {
      throw new Error('Could not encode logo as PNG.');
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function BrandingSettingsPanel({
  isOwner,
  workspace,
  getToken,
  onSaved,
}: BrandingSettingsPanelProps) {
  const [brandName, setBrandName] = useState(workspace?.brandName || workspace?.name || '');
  const [subdomainSlug, setSubdomainSlug] = useState(workspace?.subdomainSlug || '');
  const [brandTagline, setBrandTagline] = useState(workspace?.brandTagline || '');
  const [personalGreeting, setPersonalGreeting] = useState(workspace?.personalGreeting || '');
  const [accentColor, setAccentColor] = useState<BrandAccentColor>(
    workspace?.brandAccentColor || 'teal',
  );
  const [logoUrl, setLogoUrl] = useState(workspace?.brandLogoUrl || '');

  const [checkingSlug, setCheckingSlug] = useState(false);
  const [slugStatus, setSlugStatus] = useState<{
    state: 'idle' | 'available' | 'unavailable';
    message: string;
    previewUrl?: string;
  }>({ state: 'idle', message: '' });

  const [saving, setSaving] = useState(false);
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setBrandName(workspace?.brandName || workspace?.name || '');
    setSubdomainSlug(workspace?.subdomainSlug || '');
    setBrandTagline(workspace?.brandTagline || '');
    setPersonalGreeting(workspace?.personalGreeting || '');
    setAccentColor(workspace?.brandAccentColor || 'teal');
    setLogoUrl(workspace?.brandLogoUrl || '');
  }, [
    workspace?.id,
    workspace?.brandName,
    workspace?.name,
    workspace?.subdomainSlug,
    workspace?.brandTagline,
    workspace?.personalGreeting,
    workspace?.brandAccentColor,
    workspace?.brandLogoUrl,
  ]);

  const normalizedSlug = useMemo(() => normalizeClientSubdomain(subdomainSlug), [subdomainSlug]);
  const baseDomain = workspace?.portalBaseDomain || '';
  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  const computedPortalUrl = useMemo(() => {
    if (!normalizedSlug) return workspace?.portalUrl || currentOrigin;
    if (baseDomain) {
      return `https://${normalizedSlug}.${baseDomain}`;
    }
    return `${currentOrigin}/?portal=${encodeURIComponent(normalizedSlug)}`;
  }, [normalizedSlug, baseDomain, workspace?.portalUrl, currentOrigin]);

  const displaySubdomainHost = useMemo(() => {
    const slug = normalizedSlug || 'your-name';
    return baseDomain ? `${slug}.${baseDomain}` : `${slug} (portal link)`;
  }, [normalizedSlug, baseDomain]);

  useEffect(() => {
    if (!isOwner) return;
    const trimmed = normalizedSlug;
    if (!trimmed) {
      setSlugStatus({ state: 'idle', message: '' });
      return;
    }
    if (trimmed.length < 3) {
      setSlugStatus({
        state: 'unavailable',
        message: 'Subdomain must be at least 3 characters.',
      });
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      setCheckingSlug(true);
      try {
        const token = await getToken();
        const resp = await fetch(
          `/api/workspace/branding/availability?slug=${encodeURIComponent(trimmed)}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        const data = await readJsonResponse<{
          available?: boolean;
          slug?: string;
          reason?: string;
          previewUrl?: string;
        }>(resp);
        if (cancelled) return;
        if (data.available) {
          setSlugStatus({
            state: 'available',
            message:
              trimmed === (workspace?.subdomainSlug || '')
                ? 'Active personal subdomain'
                : 'Available — ready to claim',
            previewUrl: data.previewUrl,
          });
        } else {
          setSlugStatus({
            state: 'unavailable',
            message: data.reason || 'Subdomain is unavailable.',
          });
        }
      } catch {
        if (!cancelled) {
          setSlugStatus({ state: 'idle', message: '' });
        }
      } finally {
        if (!cancelled) setCheckingSlug(false);
      }
    }, 350);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [normalizedSlug, isOwner, getToken, workspace?.subdomainSlug]);

  const theme = getBrandTheme(accentColor);
  const previewBrandName = brandName.trim() || 'My Voice Studio';
  const previewTagline =
    brandTagline.trim() || 'Private Voice Calling, Cloned Voices & Dedicated SMS';
  const previewGreeting =
    personalGreeting.trim() || `Sign in to access ${previewBrandName}.`;

  const handleLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg('');
    setStatusMsg('');
    setUploadingLogo(true);
    try {
      const dataUrl = await resizeImageFileToPngDataUrl(file);
      setLogoUrl(dataUrl);
      setStatusMsg('Logo ready — click Save Personal Branding to apply it across your portal.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not process logo image.');
    } finally {
      setUploadingLogo(false);
    }
  };

  const handleCopyPortalUrl = async () => {
    try {
      await navigator.clipboard.writeText(computedPortalUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      setErrorMsg('Could not copy link automatically. Please select and copy it manually.');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOwner) return;
    setErrorMsg('');
    setStatusMsg('');

    const cleanBrand = brandName.trim();
    if (!cleanBrand) {
      setErrorMsg('Please enter your personal brand or portal name.');
      return;
    }
    if (normalizedSlug && normalizedSlug.length < 3) {
      setErrorMsg('Your subdomain must be at least 3 characters.');
      return;
    }
    if (slugStatus.state === 'unavailable') {
      setErrorMsg(slugStatus.message || 'Please choose an available subdomain.');
      return;
    }

    setSaving(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/workspace/branding', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          brandName: cleanBrand,
          subdomainSlug: normalizedSlug || undefined,
          brandTagline: brandTagline.trim(),
          personalGreeting: personalGreeting.trim(),
          brandAccentColor: accentColor,
          brandLogoUrl: logoUrl,
        }),
      });
      const data = await readJsonResponse<{ workspace?: WorkspaceConfig; error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not save branding settings.');
      }

      await onSaved();
      setStatusMsg(
        'Personal branding & subdomain saved! Your portal header, browser tab, and branded login screen now reflect your identity.',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not save personal branding.');
    } finally {
      setSaving(false);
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

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Personal Subdomain & Brand Form */}
        <form
          onSubmit={handleSave}
          className="xl:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-6"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">
                My Personal Portal &amp; Subdomain
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Customize how your private calling space looks, including your dedicated subdomain address, brand name, logo, and theme color.
              </p>
            </div>
            <Palette className={`w-5 h-5 shrink-0 ${theme.iconText}`} />
          </div>

          {/* Dedicated Subdomain Address */}
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="portal-subdomain-input"
                className="text-xs font-semibold text-slate-800 flex items-center gap-1.5"
              >
                <Globe className="w-3.5 h-3.5 text-slate-500" />
                Personal Subdomain Address
              </label>
              <span className="text-[11px] font-medium text-slate-500">
                Managed SSL included
              </span>
            </div>

            <div className="flex items-stretch rounded-lg border border-slate-300 bg-white overflow-hidden focus-within:ring-2 focus-within:ring-slate-400">
              <input
                id="portal-subdomain-input"
                type="text"
                disabled={!isOwner}
                value={subdomainSlug}
                onChange={(e) => setSubdomainSlug(e.target.value.toLowerCase())}
                placeholder="alex-voice"
                maxLength={32}
                className="flex-1 min-w-0 h-10 px-3 text-sm font-mono text-slate-900 bg-transparent focus:outline-none disabled:bg-slate-50"
              />
              <span className="px-3 flex items-center text-xs font-mono text-slate-500 bg-slate-100 border-l border-slate-200 whitespace-nowrap">
                {baseDomain ? `.${baseDomain}` : '· private subdomain'}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-1.5">
                {checkingSlug ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-500" />
                    <span className="text-slate-500">Checking availability...</span>
                  </>
                ) : slugStatus.state === 'available' ? (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                    <span className="text-emerald-700 font-medium">{slugStatus.message}</span>
                  </>
                ) : slugStatus.state === 'unavailable' ? (
                  <>
                    <AlertCircle className="w-3.5 h-3.5 text-red-600" />
                    <span className="text-red-700 font-medium">{slugStatus.message}</span>
                  </>
                ) : (
                  <span className="text-slate-500">
                    3–32 lowercase letters, numbers, or hyphens.
                  </span>
                )}
              </div>
            </div>

            {computedPortalUrl && (
              <div className="pt-2 border-t border-slate-200/80 flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <span className="text-[11px] text-slate-500 block">Your Direct Portal Link</span>
                  <span className="text-xs font-mono text-slate-800 break-all">
                    {computedPortalUrl}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopyPortalUrl()}
                  className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg shrink-0"
                >
                  {copiedUrl ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Copy Link
                    </>
                  )}
                </button>
              </div>
            )}
          </div>

          {/* Brand Name & Tagline */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Portal / Brand Name
              </label>
              <input
                type="text"
                required
                disabled={!isOwner}
                maxLength={80}
                value={brandName}
                onChange={(e) => setBrandName(e.target.value)}
                placeholder="Alex Voice Studio"
                className={`w-full h-10 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 ${theme.ringFocus} disabled:bg-slate-50`}
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Shown in the sidebar, browser tab, and your private sign-in page.
              </p>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Subtitle / Tagline
              </label>
              <input
                type="text"
                disabled={!isOwner}
                maxLength={140}
                value={brandTagline}
                onChange={(e) => setBrandTagline(e.target.value)}
                placeholder="Private Voice Calling & SMS Desk"
                className={`w-full h-10 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 ${theme.ringFocus} disabled:bg-slate-50`}
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Displayed as the headline on your personal sign-in page.
              </p>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              Personal Welcome Message
            </label>
            <input
              type="text"
              disabled={!isOwner}
              maxLength={180}
              value={personalGreeting}
              onChange={(e) => setPersonalGreeting(e.target.value)}
              placeholder="Sign in to access your private lines, cloned voices, and messages."
              className={`w-full h-10 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 ${theme.ringFocus} disabled:bg-slate-50`}
            />
          </div>

          {/* Logo Upload */}
          <div className="space-y-2.5">
            <label className="block text-xs font-semibold text-slate-700">
              Brand Logo (Optional)
            </label>
            <div className="flex flex-wrap items-center gap-4">
              <div className="w-14 h-14 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-center overflow-hidden shrink-0">
                {isValidRasterLogoDataUrl(logoUrl) ? (
                  <img
                    src={logoUrl}
                    alt={`${previewBrandName} logo`}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div
                    className={`w-full h-full flex items-center justify-center font-bold text-base ${theme.badgeBg}`}
                  >
                    {getBrandInitials(previewBrandName)}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleLogoFileChange}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={!isOwner || uploadingLogo}
                  onClick={() => fileInputRef.current?.click()}
                  className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-lg"
                >
                  {uploadingLogo ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Upload className="w-3.5 h-3.5" />
                  )}
                  Upload PNG / JPG
                </button>
                {logoUrl && (
                  <button
                    type="button"
                    disabled={!isOwner}
                    onClick={() => setLogoUrl('')}
                    className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Remove Logo
                  </button>
                )}
              </div>
            </div>
            <p className="text-[11px] text-slate-500 flex items-center gap-1.5">
              <ImageIcon className="w-3.5 h-3.5 text-slate-400" />
              Automatically cropped to 128×128 PNG for crisp sidebar and browser tab icons.
            </p>
          </div>

          {/* Accent Color Picker */}
          <div className="space-y-2.5">
            <label className="block text-xs font-semibold text-slate-700">
              Portal Theme Accent
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {BRAND_THEME_LIST.map((option) => {
                const selected = option.id === accentColor;
                return (
                  <button
                    key={option.id}
                    type="button"
                    disabled={!isOwner}
                    onClick={() => setAccentColor(option.id)}
                    className={`h-10 px-3 rounded-lg border text-xs font-medium flex items-center gap-2.5 transition-all ${
                      selected
                        ? 'border-slate-900 bg-slate-50 text-slate-900 ring-1 ring-slate-900'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span
                      className="w-4 h-4 rounded-full shrink-0 border border-black/10"
                      style={{ backgroundColor: option.swatchHex }}
                    />
                    <span className="truncate">{option.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-3">
            <span className="text-xs text-slate-500">
              {isOwner
                ? 'Changes apply immediately across your portal and subdomain login page.'
                : 'Only the account owner can modify portal branding.'}
            </span>
            <button
              type="submit"
              disabled={!isOwner || saving || checkingSlug || slugStatus.state === 'unavailable'}
              className={`h-10 px-5 inline-flex items-center gap-2 text-sm font-semibold text-white rounded-lg transition-colors disabled:opacity-50 ${theme.primaryBg} ${theme.primaryHover}`}
            >
              {saving ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Sparkles className="w-4 h-4" />
              )}
              {saving ? 'Saving...' : 'Save Personal Branding'}
            </button>
          </div>
        </form>

        {/* Right: Live White-Label Login & Header Preview */}
        <div className="xl:col-span-5 space-y-4">
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Live Branded Login Preview
                </h3>
                <p className="text-xs text-slate-500">
                  What appears when opening your personal subdomain link.
                </p>
              </div>
              <span className="text-[11px] font-mono text-slate-500 bg-slate-100 px-2 py-1 rounded-md truncate max-w-[180px]">
                {displaySubdomainHost}
              </span>
            </div>

            {/* Simulated Browser Frame */}
            <div className="rounded-xl border border-slate-200 bg-slate-50 overflow-hidden">
              <div className="px-3 py-2 bg-slate-100 border-b border-slate-200 flex items-center gap-2">
                <div className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-full bg-slate-300" />
                  <span className="w-2.5 h-2.5 rounded-full bg-slate-300" />
                  <span className="w-2.5 h-2.5 rounded-full bg-slate-300" />
                </div>
                <div className="flex-1 bg-white border border-slate-200 rounded px-2.5 py-1 text-[11px] font-mono text-slate-600 truncate">
                  {computedPortalUrl}
                </div>
              </div>

              <div className="p-5 flex justify-center">
                <div className="w-full max-w-xs bg-white border border-slate-200 rounded-xl p-5 space-y-4 shadow-xs">
                  <div className="flex items-center gap-2.5">
                    {isValidRasterLogoDataUrl(logoUrl) ? (
                      <img
                        src={logoUrl}
                        alt={previewBrandName}
                        className="w-8 h-8 rounded-lg object-cover border border-slate-200 shrink-0"
                      />
                    ) : (
                      <div
                        className={`w-8 h-8 rounded-lg flex items-center justify-center text-xs font-bold shrink-0 ${theme.badgeBg}`}
                      >
                        {getBrandInitials(previewBrandName)}
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-slate-900 truncate">
                        {previewBrandName}
                      </div>
                      <div className="text-[11px] font-mono text-slate-500 truncate">
                        {displaySubdomainHost}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="text-base font-semibold text-slate-900 leading-snug">
                      {previewTagline}
                    </div>
                    <p className="text-xs text-slate-500 leading-relaxed">{previewGreeting}</p>
                  </div>

                  <div className="space-y-2">
                    <div className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2.5 flex items-center text-[11px] text-slate-400">
                      you@domain.com
                    </div>
                    <div className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2.5 flex items-center text-[11px] text-slate-400">
                      ••••••••••
                    </div>
                    <div
                      className={`h-8 rounded-lg flex items-center justify-center text-xs font-semibold text-white ${theme.primaryBg}`}
                    >
                      Sign In
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3.5 space-y-1.5 leading-relaxed">
              <div className="font-semibold text-slate-800">Private Account Isolation</div>
              <p>
                Your dedicated phone numbers, cloned voices, contacts, SMS threads, call history, and prepaid balance are completely private to your account — no other user can view or access your data.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
