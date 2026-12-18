import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface VerifiedSupabaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
}

export interface MigrationCheckResult {
  supabaseConfigured: boolean;
  migrationFilesPresent: {
    schema001: boolean;
    additions002: boolean;
    rls003: boolean;
    wallets004: boolean;
  };
  schemaReady: boolean;
  missingItems: string[];
  message: string;
}

interface CachedVerifiedToken {
  user: VerifiedSupabaseUser;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedVerifiedToken>();
const requestTokenStorage = new AsyncLocalStorage<string>();
let cachedAnonClient: SupabaseClient | null = null;
let cachedAnonKey = '';
let cachedServiceClient: SupabaseClient | null = null;
let cachedServiceSig = '';

function stripQuotes(value?: string): string {
  const trimmed = (value || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function runWithSupabaseAccessToken<T>(accessToken: string, fn: () => T): T {
  return requestTokenStorage.run(accessToken, fn);
}

export function getCurrentSupabaseAccessToken(): string | undefined {
  return requestTokenStorage.getStore();
}

export function getSupabaseServerConfig(): {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
} {
  const url = stripQuotes(process.env.VITE_SUPABASE_URL);
  const anonKey = stripQuotes(
    process.env.VITE_SUPABASE_ANON_KEY ||
      process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
      process.env.SUPABASE_ANON_KEY,
  );
  const serviceRoleKey = stripQuotes(
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY,
  );
  return { url, anonKey, serviceRoleKey };
}

export function isSupabaseServerConfigured(): boolean {
  const { url, anonKey } = getSupabaseServerConfig();
  return Boolean(url && anonKey);
}

export function isSupabaseServiceRoleConfigured(): boolean {
  const { url, serviceRoleKey } = getSupabaseServerConfig();
  return Boolean(url && serviceRoleKey);
}

export function getSupabaseServiceClient(): SupabaseClient | null {
  const { url, serviceRoleKey } = getSupabaseServerConfig();
  if (!url || !serviceRoleKey) return null;
  const sig = `${url}::${serviceRoleKey}`;
  if (cachedServiceClient && cachedServiceSig === sig) {
    return cachedServiceClient;
  }
  cachedServiceClient = createClient(url, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
  cachedServiceSig = sig;
  return cachedServiceClient;
}

export function getSupabaseUserClient(accessToken: string): SupabaseClient {
  const { url, anonKey } = getSupabaseServerConfig();
  if (!url || !anonKey) {
    throw new Error('VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be configured.');
  }
  return createClient(url, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  });
}

export function getSupabaseAdmin(explicitAccessToken?: string): SupabaseClient {
  const token = explicitAccessToken || requestTokenStorage.getStore();
  if (token) {
    return getSupabaseUserClient(token);
  }
  const serviceClient = getSupabaseServiceClient();
  if (serviceClient) {
    return serviceClient;
  }
  const { url, anonKey } = getSupabaseServerConfig();
  if (!url || !anonKey) {
    throw new Error('VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be configured.');
  }
  const cacheSig = `${url}::${anonKey}`;
  if (cachedAnonClient && cachedAnonKey === cacheSig) {
    return cachedAnonClient;
  }
  cachedAnonClient = createClient(url, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
  cachedAnonKey = cacheSig;
  return cachedAnonClient;
}

export async function verifySupabaseToken(accessToken: string): Promise<VerifiedSupabaseUser | null> {
  if (!accessToken || !isSupabaseServerConfigured()) return null;

  const cacheKey = crypto.createHash('sha256').update(accessToken).digest('hex');
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  try {
    const client = getSupabaseUserClient(accessToken);
    const { data, error } = await client.auth.getUser(accessToken);
    if (error || !data?.user) {
      return null;
    }

    const u = data.user;
    const email = (u.email || '').trim().toLowerCase();
    if (!u.id || !email) {
      return null;
    }

    const emailVerified = Boolean(
      u.email_confirmed_at ||
        u.confirmed_at ||
        u.user_metadata?.email_verified === true ||
        u.app_metadata?.provider === 'google' ||
        (Array.isArray(u.app_metadata?.providers) && u.app_metadata.providers.includes('google')),
    );

    const displayName =
      String(
        u.user_metadata?.full_name ||
          u.user_metadata?.name ||
          u.user_metadata?.display_name ||
          email.split('@')[0] ||
          'User',
      ).trim() || 'User';

    const verified: VerifiedSupabaseUser = {
      uid: u.id,
      email,
      emailVerified,
      displayName,
    };

    tokenCache.set(cacheKey, {
      user: verified,
      expiresAt: Date.now() + 30_000,
    });
    return verified;
  } catch {
    return null;
  }
}

export async function checkSupabaseMigrations(): Promise<MigrationCheckResult> {
  const migrationsDir = path.resolve(__dirname, 'supabase', 'migrations');
  const schema001 = fs.existsSync(path.join(migrationsDir, '001_kall_schema.sql'));
  const additions002 = fs.existsSync(path.join(migrationsDir, '002_kall_additions.sql'));
  const rls003 = fs.existsSync(path.join(migrationsDir, '003_user_rls_without_secret_key.sql'));
  const wallets004 = fs.existsSync(
    path.join(migrationsDir, '004_user_wallets_and_owned_numbers.sql'),
  );
  const configured = isSupabaseServerConfigured();
  const missingItems: string[] = [];

  if (!schema001) missingItems.push('supabase/migrations/001_kall_schema.sql');
  if (!additions002) missingItems.push('supabase/migrations/002_kall_additions.sql');
  if (!wallets004) missingItems.push('supabase/migrations/004_user_wallets_and_owned_numbers.sql');

  if (!configured) {
    return {
      supabaseConfigured: false,
      migrationFilesPresent: { schema001, additions002, rls003, wallets004 },
      schemaReady: false,
      missingItems: ['VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY', ...missingItems],
      message: 'Supabase credentials (VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY) are not configured yet.',
    };
  }

  try {
    const client = getSupabaseAdmin();
    const requiredTables = [
      'workspaces',
      'workspace_members',
      'staff_invites',
      'contacts',
      'voice_scripts',
      'cloned_voices',
      'phone_numbers',
      'sms_messages',
      'call_logs',
      'voice_verification_challenges',
      'user_wallets',
      'usage_ledger',
      'user_notifications',
    ];

    const isMissingErr = (err: { code?: string; message?: string } | null) =>
      Boolean(
        err &&
          (err.code === '42P01' ||
            err.code === 'PGRST205' ||
            err.code === '42703' ||
            /could not find the table|relation .* does not exist|column .* does not exist/i.test(
              err.message || '',
            )),
      );

    await Promise.all(
      requiredTables.map(async (table) => {
        const selectCols =
          table === 'workspaces'
            ? 'id,approved'
            : table === 'cloned_voices'
              ? 'id,owner_id,verification_status,consent_accepted'
              : table === 'phone_numbers'
                ? 'id,owner_user_id'
                : table === 'user_wallets'
                  ? 'id,balance_usd,balance_cents,low_balance_threshold_cents,active_phone_number'
                  : 'id';
        const { error } = await client.from(table).select(selectCols).limit(1);
        if (isMissingErr(error)) {
          missingItems.push(`table/columns: ${table}`);
        }
      }),
    );

    const schemaReady = missingItems.length === 0;
    return {
      supabaseConfigured: true,
      migrationFilesPresent: { schema001, additions002, rls003, wallets004 },
      schemaReady,
      missingItems,
      message: schemaReady
        ? 'Supabase database migrations verified.'
        : 'Run supabase/migrations/001_kall_schema.sql, 002_kall_additions.sql, 003_user_rls_without_secret_key.sql, and 004_user_wallets_and_owned_numbers.sql in your Supabase SQL Editor first.',
    };
  } catch (err) {
    return {
      supabaseConfigured: true,
      migrationFilesPresent: { schema001, additions002, rls003, wallets004 },
      schemaReady: false,
      missingItems,
      message: err instanceof Error ? err.message : 'Unable to verify Supabase schema.',
    };
  }
}
