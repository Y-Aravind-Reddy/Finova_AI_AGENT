import { createClient, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Two kinds of Supabase client:
 *
 *  - userClient(token): anon key + the caller's JWT, so RLS applies.
 *    Use this for EVERY user-facing route (/api/agents/*).
 *
 *  - adminClient(): service role key, bypasses RLS.
 *    ONLY for src/jobs/* (pg_cron, protected by x-cron-secret).
 *    tests/serviceRoleIsolation.test.ts fails the build if anything else imports it.
 */

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const NO_SESSION = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };

export function supabaseUrl(): string {
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
  if (!url) throw new ConfigError('SUPABASE_URL is not configured.');
  return url;
}

function anonKey(): string {
  const key = (process.env.SUPABASE_ANON_KEY || '').trim();
  if (!key) throw new ConfigError('SUPABASE_ANON_KEY is not configured.');
  return key;
}

/** Supabase client acting as the signed-in user (RLS enforced). */
export function userClient(accessToken: string): SupabaseClient {
  if (!accessToken) throw new Error('userClient requires the caller access token.');
  return createClient(supabaseUrl(), anonKey(), {
    auth: NO_SESSION,
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
}

let anon: SupabaseClient | null = null;

/**
 * Anonymous client (anon key, no user). Only for callers who cannot sign in
 * (the phone voice agent); RLS + grants allow it nothing but public functions.
 */
export function anonClient(): SupabaseClient {
  if (anon) return anon;
  anon = createClient(supabaseUrl(), anonKey(), { auth: NO_SESSION });
  return anon;
}

let admin: SupabaseClient | null = null;

/** Service-role client. Background jobs (src/jobs/*) ONLY — never in a user request handler. */
export function adminClient(): SupabaseClient {
  if (admin) return admin;
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!key) throw new ConfigError('SUPABASE_SERVICE_ROLE_KEY is not configured.');
  admin = createClient(supabaseUrl(), key, { auth: NO_SESSION });
  return admin;
}
