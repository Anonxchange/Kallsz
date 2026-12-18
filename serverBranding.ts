import type { Request } from 'express';

export type BrandAccentColor =
  | 'teal'
  | 'indigo'
  | 'emerald'
  | 'blue'
  | 'violet'
  | 'rose'
  | 'amber'
  | 'slate';

export const ALLOWED_BRAND_ACCENT_COLORS: readonly BrandAccentColor[] = [
  'teal',
  'indigo',
  'emerald',
  'blue',
  'violet',
  'rose',
  'amber',
  'slate',
] as const;

export const RESERVED_SUBDOMAINS = new Set<string>([
  'www',
  'app',
  'api',
  'admin',
  'administrator',
  'mail',
  'email',
  'smtp',
  'imap',
  'pop',
  'ftp',
  'ws',
  'wss',
  'static',
  'cdn',
  'assets',
  'media',
  'files',
  'auth',
  'oauth',
  'sso',
  'login',
  'signin',
  'signup',
  'register',
  'account',
  'accounts',
  'billing',
  'payments',
  'support',
  'help',
  'status',
  'docs',
  'blog',
  'dev',
  'test',
  'staging',
  'stage',
  'prod',
  'production',
  'preview',
  'demo',
  'root',
  'system',
  'internal',
  'kall',
  'relaytone',
  'signalwire',
  'twilio',
  'telnyx',
  'webhook',
  'webhooks',
  'portal',
  'dashboard',
  'console',
  'voice',
  'call',
  'calls',
  'sms',
  'ns1',
  'ns2',
  'mx',
  'localhost',
]);

const SUBDOMAIN_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
const MAX_LOGO_BYTES = 256 * 1024; // 256 KB raster limit

export function normalizeSubdomainSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export function validateSubdomainSlug(raw: unknown): {
  ok: boolean;
  slug: string;
  error?: string;
} {
  const slug = normalizeSubdomainSlug(raw);
  if (!slug) {
    return { ok: false, slug: '', error: 'Subdomain cannot be empty.' };
  }
  if (slug.length < 3 || slug.length > 32) {
    return {
      ok: false,
      slug,
      error: 'Subdomain must be between 3 and 32 characters.',
    };
  }
  if (!SUBDOMAIN_REGEX.test(slug)) {
    return {
      ok: false,
      slug,
      error: 'Use only lowercase letters, numbers, and hyphens (no leading or trailing hyphen).',
    };
  }
  if (RESERVED_SUBDOMAINS.has(slug)) {
    return {
      ok: false,
      slug,
      error: `"${slug}" is a reserved system address. Please choose another name.`,
    };
  }
  return { ok: true, slug };
}

export function sanitizeAccentColor(raw: unknown): BrandAccentColor {
  if (
    typeof raw === 'string' &&
    (ALLOWED_BRAND_ACCENT_COLORS as readonly string[]).includes(raw.trim().toLowerCase())
  ) {
    return raw.trim().toLowerCase() as BrandAccentColor;
  }
  return 'teal';
}

/**
 * Validates raster logo data URLs (PNG/JPEG/WebP only; blocks SVG/HTML/javascript to prevent XSS).
 */
export function validateLogoDataUrl(raw: unknown): {
  ok: boolean;
  value: string;
  error?: string;
} {
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, value: '', error: 'Logo must be a valid image.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }

  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      value: '',
      error: 'Only PNG, JPEG, or WebP logo uploads are supported.',
    };
  }

  const mime = match[1].toLowerCase();
  const base64Body = match[2].replace(/\s+/g, '');
  let buf: Buffer;
  try {
    buf = Buffer.from(base64Body, 'base64');
  } catch {
    return { ok: false, value: '', error: 'Invalid base64 image data.' };
  }

  if (buf.length < 16 || buf.length > MAX_LOGO_BYTES) {
    return {
      ok: false,
      value: '',
      error: 'Logo image must be under 256 KB.',
    };
  }

  // Magic-byte verification to ensure payload genuinely matches declared raster format
  const isPng =
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47;
  const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp =
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP';

  if (
    (mime === 'image/png' && !isPng) ||
    (mime === 'image/jpeg' && !isJpeg) ||
    (mime === 'image/webp' && !isWebp)
  ) {
    return {
      ok: false,
      value: '',
      error: 'Uploaded file does not match its declared PNG/JPEG/WebP format.',
    };
  }

  return {
    ok: true,
    value: `data:${mime};base64,${buf.toString('base64')}`,
  };
}

function stripPortAndNormalizeHost(hostHeader: string): string {
  const first = hostHeader.split(',')[0]?.trim().toLowerCase() || '';
  return first.replace(/:\d+$/, '').replace(/\.$/, '');
}

function isIpOrSingleLabelHost(host: string): boolean {
  if (!host || !host.includes('.')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(':')) return true;
  return false;
}

function isPlatformPreviewHost(host: string): boolean {
  return (
    host.endsWith('.run.app') ||
    host.endsWith('.vercel.app') ||
    host.endsWith('.netlify.app') ||
    host.endsWith('.onrender.com') ||
    host.endsWith('.railway.app') ||
    host.endsWith('.web.app') ||
    host.endsWith('.firebaseapp.com') ||
    host === 'localhost' ||
    host.endsWith('.localhost')
  );
}

/**
 * Returns the configured wildcard base domain (e.g. "yourbrand.com") if set,
 * or derives a safe base domain from APP_URL / Host when running on a custom root domain.
 */
export function getPortalBaseDomain(req?: Request): string {
  const explicit = (
    process.env.PORTAL_BASE_DOMAIN ||
    process.env.APP_BASE_DOMAIN ||
    ''
  )
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^[*]\./, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
  if (explicit && explicit.includes('.')) {
    return explicit;
  }

  const rawHost = String(
    req?.headers['x-forwarded-host'] || req?.headers.host || '',
  );
  const host = stripPortAndNormalizeHost(rawHost);
  if (host && !isIpOrSingleLabelHost(host) && !isPlatformPreviewHost(host)) {
    const parts = host.split('.');
    if (parts.length >= 2) {
      // Strip leading www. if present
      if (parts[0] === 'www' && parts.length >= 3) {
        return parts.slice(1).join('.');
      }
      return parts.slice(-2).join('.');
    }
  }
  return '';
}

/**
 * Extracts a tenant subdomain slug from Host / X-Forwarded-Host or ?portal=<slug>.
 * Supports real wildcard subdomains (alex.yourbrand.com) and preview query fallback (?portal=alex).
 */
export function extractPortalSlugFromRequest(req: Request): {
  slug: string;
  resolvedBy: 'subdomain' | 'query' | 'none';
  baseDomain: string;
} {
  const baseDomain = getPortalBaseDomain(req);

  // 1. Check real subdomain from Host / X-Forwarded-Host
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  const host = stripPortAndNormalizeHost(rawHost);

  if (host && baseDomain && host !== baseDomain && host.endsWith(`.${baseDomain}`)) {
    const candidate = host.slice(0, -(baseDomain.length + 1));
    if (candidate && !candidate.includes('.')) {
      const check = validateSubdomainSlug(candidate);
      if (check.ok) {
        return { slug: check.slug, resolvedBy: 'subdomain', baseDomain };
      }
    }
  }

  // Also support <slug>.localhost for local development
  if (host.endsWith('.localhost')) {
    const candidate = host.slice(0, -'.localhost'.length);
    if (candidate && !candidate.includes('.')) {
      const check = validateSubdomainSlug(candidate);
      if (check.ok) {
        return { slug: check.slug, resolvedBy: 'subdomain', baseDomain: 'localhost' };
      }
    }
  }

  // 2. Fallback to ?portal=<slug> for preview/shared URLs without wildcard DNS yet
  const queryPortal =
    typeof req.query?.portal === 'string'
      ? req.query.portal
      : typeof req.headers['x-portal-slug'] === 'string'
        ? req.headers['x-portal-slug']
        : '';
  if (queryPortal) {
    const check = validateSubdomainSlug(queryPortal);
    if (check.ok) {
      return { slug: check.slug, resolvedBy: 'query', baseDomain };
    }
  }

  return { slug: '', resolvedBy: 'none', baseDomain };
}

export function getSafeRequestOrigin(req?: {
  headers?: Record<string, unknown>;
  protocol?: string;
}): string {
  const protoRaw = String(req?.headers?.['x-forwarded-proto'] || req?.protocol || 'https')
    .split(',')[0]
    ?.trim()
    .toLowerCase();
  const proto = protoRaw === 'http' ? 'http' : 'https';
  const hostRaw = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '')
    .split(',')[0]
    ?.trim();
  if (!hostRaw || !/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(hostRaw)) {
    return '';
  }
  return `${proto}://${hostRaw}`;
}

export function buildPortalUrl(
  slug: string,
  baseDomain: string,
  fallbackOrigin?: string,
): string {
  const cleanSlug = normalizeSubdomainSlug(slug);
  const safeFallback =
    fallbackOrigin && /^https?:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(fallbackOrigin.replace(/\/+$/, ''))
      ? fallbackOrigin.replace(/\/+$/, '')
      : '';
  if (!cleanSlug) return safeFallback;
  if (baseDomain && baseDomain !== 'localhost' && /^[a-z0-9.-]+$/.test(baseDomain)) {
    return `https://${cleanSlug}.${baseDomain}`;
  }
  if (safeFallback) {
    return `${safeFallback}/?portal=${encodeURIComponent(cleanSlug)}`;
  }
  return `https://${cleanSlug}.yourdomain.com`;
}
