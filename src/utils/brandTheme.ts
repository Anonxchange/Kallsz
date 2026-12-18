import type { BrandAccentColor } from '../types';

export interface BrandThemeConfig {
  id: BrandAccentColor;
  label: string;
  swatchHex: string;
  primaryBg: string;
  primaryHover: string;
  softBg: string;
  softText: string;
  softHover: string;
  borderSoft: string;
  iconText: string;
  ringFocus: string;
  badgeBg: string;
}

export const BRAND_THEMES: Record<BrandAccentColor, BrandThemeConfig> = {
  teal: {
    id: 'teal',
    label: 'Teal',
    swatchHex: '#0f766e',
    primaryBg: 'bg-teal-700',
    primaryHover: 'hover:bg-teal-800',
    softBg: 'bg-teal-50',
    softText: 'text-teal-800',
    softHover: 'hover:bg-teal-100',
    borderSoft: 'border-teal-200',
    iconText: 'text-teal-700',
    ringFocus: 'focus:ring-teal-600',
    badgeBg: 'bg-teal-700 text-white',
  },
  indigo: {
    id: 'indigo',
    label: 'Indigo',
    swatchHex: '#4338ca',
    primaryBg: 'bg-indigo-700',
    primaryHover: 'hover:bg-indigo-800',
    softBg: 'bg-indigo-50',
    softText: 'text-indigo-800',
    softHover: 'hover:bg-indigo-100',
    borderSoft: 'border-indigo-200',
    iconText: 'text-indigo-700',
    ringFocus: 'focus:ring-indigo-600',
    badgeBg: 'bg-indigo-700 text-white',
  },
  blue: {
    id: 'blue',
    label: 'Royal Blue',
    swatchHex: '#1d4ed8',
    primaryBg: 'bg-blue-700',
    primaryHover: 'hover:bg-blue-800',
    softBg: 'bg-blue-50',
    softText: 'text-blue-800',
    softHover: 'hover:bg-blue-100',
    borderSoft: 'border-blue-200',
    iconText: 'text-blue-700',
    ringFocus: 'focus:ring-blue-600',
    badgeBg: 'bg-blue-700 text-white',
  },
  emerald: {
    id: 'emerald',
    label: 'Emerald',
    swatchHex: '#047857',
    primaryBg: 'bg-emerald-700',
    primaryHover: 'hover:bg-emerald-800',
    softBg: 'bg-emerald-50',
    softText: 'text-emerald-800',
    softHover: 'hover:bg-emerald-100',
    borderSoft: 'border-emerald-200',
    iconText: 'text-emerald-700',
    ringFocus: 'focus:ring-emerald-600',
    badgeBg: 'bg-emerald-700 text-white',
  },
  violet: {
    id: 'violet',
    label: 'Violet',
    swatchHex: '#6d28d9',
    primaryBg: 'bg-violet-700',
    primaryHover: 'hover:bg-violet-800',
    softBg: 'bg-violet-50',
    softText: 'text-violet-800',
    softHover: 'hover:bg-violet-100',
    borderSoft: 'border-violet-200',
    iconText: 'text-violet-700',
    ringFocus: 'focus:ring-violet-600',
    badgeBg: 'bg-violet-700 text-white',
  },
  rose: {
    id: 'rose',
    label: 'Rose',
    swatchHex: '#be123c',
    primaryBg: 'bg-rose-700',
    primaryHover: 'hover:bg-rose-800',
    softBg: 'bg-rose-50',
    softText: 'text-rose-800',
    softHover: 'hover:bg-rose-100',
    borderSoft: 'border-rose-200',
    iconText: 'text-rose-700',
    ringFocus: 'focus:ring-rose-600',
    badgeBg: 'bg-rose-700 text-white',
  },
  amber: {
    id: 'amber',
    label: 'Amber',
    swatchHex: '#b45309',
    primaryBg: 'bg-amber-700',
    primaryHover: 'hover:bg-amber-800',
    softBg: 'bg-amber-50',
    softText: 'text-amber-900',
    softHover: 'hover:bg-amber-100',
    borderSoft: 'border-amber-200',
    iconText: 'text-amber-700',
    ringFocus: 'focus:ring-amber-600',
    badgeBg: 'bg-amber-700 text-white',
  },
  slate: {
    id: 'slate',
    label: 'Graphite',
    swatchHex: '#0f172a',
    primaryBg: 'bg-slate-900',
    primaryHover: 'hover:bg-slate-800',
    softBg: 'bg-slate-100',
    softText: 'text-slate-900',
    softHover: 'hover:bg-slate-200',
    borderSoft: 'border-slate-300',
    iconText: 'text-slate-800',
    ringFocus: 'focus:ring-slate-700',
    badgeBg: 'bg-slate-900 text-white',
  },
};

export const BRAND_THEME_LIST: BrandThemeConfig[] = Object.values(BRAND_THEMES);

export function getBrandTheme(color?: string | null): BrandThemeConfig {
  if (color && color in BRAND_THEMES) {
    return BRAND_THEMES[color as BrandAccentColor];
  }
  return BRAND_THEMES.teal;
}

export function getBrandInitials(name?: string | null): string {
  const clean = (name || '').trim();
  if (!clean) return 'VP';
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length === 1) {
    return words[0].slice(0, 2).toUpperCase();
  }
  return `${words[0][0] || ''}${words[1][0] || ''}`.toUpperCase();
}

export function normalizeClientSubdomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export function isValidRasterLogoDataUrl(url?: string | null): boolean {
  if (!url) return false;
  return /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(url.trim());
}

/**
 * Updates browser tab title and favicon so each user sees their own brand in the browser chrome.
 */
export function applyDocumentBranding(
  brandName?: string | null,
  logoUrl?: string | null,
  accentColor?: BrandAccentColor | string | null,
): void {
  if (typeof document === 'undefined') return;
  const cleanBrand = (brandName || '').trim();
  document.title = cleanBrand
    ? `${cleanBrand} — Private Voice & SMS Portal`
    : 'Voice & SMS Studio — Private Calling Portal';

  let faviconHref = '';
  if (isValidRasterLogoDataUrl(logoUrl)) {
    faviconHref = logoUrl!.trim();
  } else {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const theme = getBrandTheme(accentColor);
        ctx.fillStyle = theme.swatchHex;
        ctx.beginPath();
        ctx.roundRect(0, 0, 64, 64, 14);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 28px "Plus Jakarta Sans", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(getBrandInitials(cleanBrand || 'VP'), 32, 34);
        faviconHref = canvas.toDataURL('image/png');
      }
    } catch {
      // Ignore canvas failure in restricted contexts
    }
  }

  if (faviconHref) {
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      document.head.appendChild(link);
    }
    link.type = 'image/png';
    link.href = faviconHref;
  }
}
