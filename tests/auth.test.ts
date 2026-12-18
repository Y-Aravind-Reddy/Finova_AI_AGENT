import express from 'express';
import request from 'supertest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAuth, requireAuth, type AuthDeps } from '../src/auth.ts';

const USER_ID = '00000000-0000-0000-0000-00000000000d';

interface FakeProfile {
  id: string;
  tenant_id: string | null;
  role: string;
  status: string;
  email: string;
}

/** Minimal stand-in for the Supabase client: auth.getUser + profiles lookup. */
function fakeClient(opts: { user?: { id: string; email: string } | null; profile?: FakeProfile | null }): SupabaseClient {
  return {
    auth: {
      getUser: async () =>
        opts.user ? { data: { user: opts.user }, error: null } : { data: { user: null }, error: { message: 'bad jwt' } },
    },
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: opts.profile ?? null, error: null }) }),
      }),
    }),
  } as unknown as SupabaseClient;
}

function profile(overrides: Partial<FakeProfile> = {}): FakeProfile {
  return { id: USER_ID, tenant_id: 'tenant_a', role: 'CUSTOMER', status: 'Active', email: 'c@a.com', ...overrides };
}

/** Test app: one protected route echoing the verified identity. */
function appWith(deps: AuthDeps) {
  const app = express();
  app.use(express.json());
  app.post('/protected', requireAuth(deps), (_req, res) => {
    const { userId, role, tenantId } = getAuth(res);
    res.json({ userId, role, tenantId });
  });
  return app;
}

afterEach(() => {
  delete process.env.AUTHORIZED_SUPER_ADMIN_EMAIL;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
});

describe('requireAuth — missing or malformed token', () => {
  const createUserClient = vi.fn();
  const app = appWith({ createUserClient });

  it('rejects a request with no Authorization header (401)', async () => {
    const res = await request(app).post('/protected').send({});
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Unauthorized');
  });

  it('rejects a non-Bearer scheme (401)', async () => {
    const res = await request(app).post('/protected').set('Authorization', 'Basic abc');
    expect(res.status).toBe(401);
  });

  it('rejects an empty Bearer token (401)', async () => {
    const res = await request(app).post('/protected').set('Authorization', 'Bearer ');
    expect(res.status).toBe(401);
  });

  it('never contacts Supabase when the token is missing', () => {
    expect(createUserClient).not.toHaveBeenCalled();
  });
});

describe('requireAuth — verified identity', () => {
  it('rejects an invalid / expired token (401)', async () => {
    const app = appWith({ createUserClient: () => fakeClient({ user: null }) });
    const res = await request(app).post('/protected').set('Authorization', 'Bearer bad');
    expect(res.status).toBe(401);
  });

  it('takes role and tenant from profiles, ignoring the request body', async () => {
    const app = appWith({
      createUserClient: () => fakeClient({ user: { id: USER_ID, email: 'c@a.com' }, profile: profile() }),
    });
    const res = await request(app)
      .post('/protected')
      .set('Authorization', 'Bearer good')
      .send({ role: 'SUPER_ADMIN', tenant_id: 'tenant_b' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: USER_ID, role: 'CUSTOMER', tenantId: 'tenant_a' });
  });

  it('rejects a user without a profile (403)', async () => {
    const app = appWith({ createUserClient: () => fakeClient({ user: { id: USER_ID, email: 'c@a.com' }, profile: null }) });
    const res = await request(app).post('/protected').set('Authorization', 'Bearer good');
    expect(res.status).toBe(403);
  });

  it('rejects an inactive profile (403)', async () => {
    const app = appWith({
      createUserClient: () => fakeClient({ user: { id: USER_ID, email: 'c@a.com' }, profile: profile({ status: 'Suspended' }) }),
    });
    const res = await request(app).post('/protected').set('Authorization', 'Bearer good');
    expect(res.status).toBe(403);
  });

  it('rejects an unknown role (403)', async () => {
    const app = appWith({
      createUserClient: () => fakeClient({ user: { id: USER_ID, email: 'c@a.com' }, profile: profile({ role: 'ROOT' }) }),
    });
    const res = await request(app).post('/protected').set('Authorization', 'Bearer good');
    expect(res.status).toBe(403);
  });

  it('rejects SUPER_ADMIN whose email is not the authorised one (403)', async () => {
    process.env.AUTHORIZED_SUPER_ADMIN_EMAIL = 'owner@finova.test';
    const app = appWith({
      createUserClient: () =>
        fakeClient({ user: { id: USER_ID, email: 'x@a.com' }, profile: profile({ role: 'SUPER_ADMIN', email: 'x@a.com' }) }),
    });
    const res = await request(app).post('/protected').set('Authorization', 'Bearer good');
    expect(res.status).toBe(403);
  });

  it('rejects every SUPER_ADMIN when AUTHORIZED_SUPER_ADMIN_EMAIL is unset (fail closed)', async () => {
    const app = appWith({
      createUserClient: () =>
        fakeClient({
          user: { id: USER_ID, email: 'owner@finova.test' },
          profile: profile({ role: 'SUPER_ADMIN', email: 'owner@finova.test' }),
        }),
    });
    const res = await request(app).post('/protected').set('Authorization', 'Bearer good');
    expect(res.status).toBe(403);
  });

  it('accepts the authorised SUPER_ADMIN (case-insensitive email)', async () => {
    process.env.AUTHORIZED_SUPER_ADMIN_EMAIL = 'Owner@Finova.test';
    const app = appWith({
      createUserClient: () =>
        fakeClient({
          user: { id: USER_ID, email: 'owner@finova.test' },
          profile: profile({ role: 'SUPER_ADMIN', email: 'owner@finova.test', tenant_id: 'platform_root' }),
        }),
    });
    const res = await request(app).post('/protected').set('Authorization', 'Bearer good');
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('SUPER_ADMIN');
  });

  it('returns 500 (not a crash) when Supabase env vars are missing', async () => {
    const app = appWith({}); // real userClient, no SUPABASE_URL / SUPABASE_ANON_KEY
    const res = await request(app).post('/protected').set('Authorization', 'Bearer good');
    expect(res.status).toBe(500);
  });
});
