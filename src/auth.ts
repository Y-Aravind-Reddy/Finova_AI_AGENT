import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ConfigError, userClient } from './lib/supabase.ts';
import { errorMessage, logger } from './lib/logger.ts';

/**
 * Verifies the caller's Supabase JWT and loads role / tenant / status from `profiles`
 * using the caller's own token (RLS applies). Same rules as the main website's
 * authenticateServerRequest():
 *   - role and tenant come ONLY from profiles, never from the request body
 *   - profile must be Active
 *   - SUPER_ADMIN only for AUTHORIZED_SUPER_ADMIN_EMAIL (fails closed if unset)
 */

export const ROLES = ['SUPER_ADMIN', 'ADMIN', 'FINANCE_ANALYST', 'SUPPORT_EXECUTIVE', 'CUSTOMER'] as const;
export type Role = (typeof ROLES)[number];

export interface AuthContext {
  userId: string;
  email: string;
  role: Role;
  tenantId: string;
  /** Raw JWT, for building further user-scoped clients. Never log it. */
  accessToken: string;
  /** Supabase client acting as this user (RLS enforced). */
  supabase: SupabaseClient;
}

export type AuthResult =
  | { ok: true; auth: AuthContext }
  | { ok: false; status: 401 | 403 | 500 | 503; error: string; details: string };

export interface AuthDeps {
  /** Override in tests to avoid network calls. */
  createUserClient?: (accessToken: string) => SupabaseClient;
}

const MAX_TOKEN_LENGTH = 8192;

function fail(status: 401 | 403 | 500 | 503, details: string): AuthResult {
  const error =
    status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 500 ? 'Configuration Error' : 'Service Unavailable';
  return { ok: false, status, error, details };
}

/** Returns the token from "Authorization: Bearer <token>", or null. */
export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) return null;
  const token = match[1]!;
  return token.length > 0 && token.length <= MAX_TOKEN_LENGTH ? token : null;
}

function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export async function authenticate(req: Request, deps: AuthDeps = {}): Promise<AuthResult> {
  const token = extractBearerToken(req);
  if (!token) return fail(401, 'Authorization Bearer token required.');

  let supabase: SupabaseClient;
  try {
    supabase = (deps.createUserClient ?? userClient)(token);
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.error('auth misconfigured', { error: err.message });
      return fail(500, 'Authentication is not configured on the server.');
    }
    throw err;
  }

  try {
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user) return fail(401, 'Session expired or invalid.');

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('id, tenant_id, role, status, email')
      .eq('id', user.id)
      .maybeSingle();

    if (profileError || !profile) return fail(403, 'Profile not found.');
    if (profile.status !== 'Active') return fail(403, 'Account is not active.');
    if (!isRole(profile.role)) return fail(403, 'Unknown role.');

    const tenantId = typeof profile.tenant_id === 'string' ? profile.tenant_id.trim() : '';
    if (!tenantId) return fail(403, 'Profile has no tenant.');

    const email = String(profile.email || user.email || '').trim().toLowerCase();
    if (profile.role === 'SUPER_ADMIN') {
      const allowed = (process.env.AUTHORIZED_SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
      if (!allowed || email !== allowed) {
        logger.warn('rejected unverified SUPER_ADMIN', { userId: user.id });
        return fail(403, 'Unverified SUPER_ADMIN identity rejected.');
      }
    }

    return {
      ok: true,
      auth: { userId: user.id, email, role: profile.role, tenantId, accessToken: token, supabase },
    };
  } catch (err) {
    logger.error('auth lookup failed', { error: errorMessage(err).slice(0, 200) });
    return fail(503, 'Could not verify the session right now. Please retry.');
  }
}

/** Express middleware: rejects unauthenticated requests, else sets res.locals.auth. */
export function requireAuth(deps: AuthDeps = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const result = await authenticate(req, deps);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, details: result.details });
      return;
    }
    res.locals.auth = result.auth;
    next();
  };
}

/** Read the verified caller inside a handler mounted after requireAuth(). */
export function getAuth(res: Response): AuthContext {
  const auth = res.locals.auth as AuthContext | undefined;
  if (!auth) throw new Error('getAuth() called on a route without requireAuth().');
  return auth;
}
