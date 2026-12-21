import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobRpc } from '../src/jobs/db.ts';
import { buildSms, sendRedSms, SMS_MAX_CHARS, type ClaimedSms } from '../src/jobs/sendRedSms.ts';
import { sendSms, smsConfig, type SmsMessage, type SmsResult } from '../src/lib/sms.ts';

const SID = 'AC' + '0123456789abcdef'.repeat(2);
const ENV = ['SMS_ENABLED', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_SMS_FROM', 'TWILIO_PHONE_NUMBER', 'PUBLIC_APP_URL'];

function configure() {
  process.env.SMS_ENABLED = 'true';
  process.env.TWILIO_ACCOUNT_SID = SID;
  process.env.TWILIO_AUTH_TOKEN = 'token-123';
  process.env.TWILIO_SMS_FROM = '+15005550006';
}

const jsonResponse = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  for (const k of ENV) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) delete process.env[k];
});

// ------------------------------------------------------------------ Twilio sender
describe('sendSms (Twilio)', () => {
  it('SKIPPED without calling Twilio when SMS_ENABLED is not true or keys are missing', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await sendSms({ to: '+919876543210', body: 'x' }, fetchImpl)).toMatchObject({ status: 'SKIPPED' });

    configure();
    process.env.SMS_ENABLED = 'false';
    expect(await sendSms({ to: '+919876543210', body: 'x' }, fetchImpl)).toMatchObject({ status: 'SKIPPED' });

    process.env.SMS_ENABLED = 'true';
    process.env.TWILIO_ACCOUNT_SID = 'not-a-sid';
    expect(smsConfig()).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('TWILIO_SMS_FROM falls back to TWILIO_PHONE_NUMBER', () => {
    configure();
    delete process.env.TWILIO_SMS_FROM;
    process.env.TWILIO_PHONE_NUMBER = '+15005550001';
    expect(smsConfig()?.from).toBe('+15005550001');
  });

  it('posts a form to the Messages API with basic auth -> SENT with the SID', async () => {
    configure();
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse(201, { sid: 'SM123' }));
    const res = await sendSms({ to: '+919876543210', body: 'Finova URGENT: test' }, fetchImpl);
    expect(res).toEqual({ status: 'SENT', id: 'SM123' });

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`);
    expect((init!.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from(`${SID}:token-123`).toString('base64')}`,
    );
    const form = new URLSearchParams(init!.body as string);
    expect(Object.fromEntries(form)).toEqual({ To: '+919876543210', From: '+15005550006', Body: 'Finova URGENT: test' });
  });

  it('400 (bad number) -> SKIPPED, no retry; 401, 429, 5xx and network errors -> FAILED (retried)', async () => {
    configure();
    const msg: SmsMessage = { to: '+919876543210', body: 'x' };
    const reply = (status: number) => vi.fn<typeof fetch>(async () => jsonResponse(status, { code: 21211, message: 'Invalid To' }));

    expect(await sendSms(msg, reply(400))).toMatchObject({ status: 'SKIPPED', reason: expect.stringContaining('21211') });
    for (const status of [401, 429, 500, 503]) {
      expect(await sendSms(msg, reply(status))).toMatchObject({ status: 'FAILED' });
    }
    const offline = vi.fn<typeof fetch>(async () => {
      throw new Error('ECONNRESET');
    });
    expect(await sendSms(msg, offline)).toEqual({ status: 'FAILED', error: 'ECONNRESET' });
  });

  it('a number that is not E.164 is SKIPPED without calling Twilio', async () => {
    configure();
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await sendSms({ to: '98765', body: 'x' }, fetchImpl)).toMatchObject({ status: 'SKIPPED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ message text
describe('buildSms', () => {
  it('urgent prefix, title and the app link, within one SMS', () => {
    process.env.PUBLIC_APP_URL = 'https://finova.example.com/';
    const text = buildSms({ title: 'Emergency ticket TCK-42', link: '/support/tickets' });
    expect(text).toBe('Finova URGENT: Emergency ticket TCK-42. Open: https://finova.example.com/support/tickets');
    expect(text.length).toBeLessThanOrEqual(SMS_MAX_CHARS);
  });

  it('no PUBLIC_APP_URL or an external link -> no URL', () => {
    expect(buildSms({ title: 'Large transaction', link: '/admin/fraud-aml' })).toBe(
      'Finova URGENT: Large transaction. Open the Finova app.',
    );
    process.env.PUBLIC_APP_URL = 'https://finova.example.com';
    expect(buildSms({ title: 'Large transaction', link: 'https://evil.example' })).toBe(
      'Finova URGENT: Large transaction. Open the Finova app.',
    );
  });

  it('long titles are shortened; non-GSM characters and line breaks are removed; never over 160', () => {
    process.env.PUBLIC_APP_URL = 'https://finova.example.com';
    const text = buildSms({ title: `Burst “of” transactions — ₹ ${'x'.repeat(300)}\nline 2`, link: '/admin/fraud-aml' });
    expect(text.length).toBeLessThanOrEqual(SMS_MAX_CHARS);
    expect(text).toMatch(/^Finova URGENT: Burst "of" transactions - /);
    expect(text).toContain('...');
    expect(text).toMatch(/^[\x20-\x7E]+$/);

    process.env.PUBLIC_APP_URL = `https://finova.example.com/${'a'.repeat(200)}`;
    const noRoom = buildSms({ title: 'Large transaction', link: '/x' });
    expect(noRoom).toBe('Finova URGENT: Large transaction. Open the Finova app.');
  });

  it('empty title -> a generic one', () => {
    expect(buildSms({ title: '  ', link: null })).toBe('Finova URGENT: RED alert needs action. Open the Finova app.');
  });
});

// ------------------------------------------------------------------ job
function fakeRpc(claimed: ClaimedSms[]) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const rpc: JobRpc = async <T>(fn: string, args: Record<string, unknown> = {}) => {
    calls.push({ fn, args });
    if (fn === 'claim_sms_deliveries') return claimed as T;
    if (fn === 'complete_sms_delivery') return true as T;
    throw new Error(`unexpected rpc ${fn}`);
  };
  return { rpc, completes: () => calls.filter((c) => c.fn === 'complete_sms_delivery').map((c) => c.args), calls };
}

const delivery = (over: Partial<ClaimedSms> = {}): ClaimedSms => ({
  id: 'd1',
  notification_id: 'n1',
  tenant_id: 't1',
  phone: '+919876543210',
  attempt: 1,
  title: 'Emergency ticket TCK-1',
  link: '/support/tickets',
  ...over,
});

describe('sendRedSms job', () => {
  it('disabled -> claims nothing (no database call)', async () => {
    const { rpc, calls } = fakeRpc([delivery()]);
    const send = vi.fn<(m: SmsMessage) => Promise<SmsResult>>();
    expect(await sendRedSms({ rpc, send, enabled: () => false })).toEqual({
      enabled: false,
      claimed: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
    });
    expect(calls).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('claims with the batch size and max attempts, sends each, stores the result', async () => {
    const { rpc, calls, completes } = fakeRpc([
      delivery({ id: 'ok' }),
      delivery({ id: 'down', phone: '+919811111111' }),
      delivery({ id: 'nophone', phone: null }),
      delivery({ id: 'bad', phone: '+919822222222' }),
    ]);
    const send = vi.fn<(m: SmsMessage) => Promise<SmsResult>>(async (m) => {
      if (m.to === '+919811111111') return { status: 'FAILED', error: 'Twilio HTTP 503' };
      if (m.to === '+919822222222') return { status: 'SKIPPED', reason: 'Twilio HTTP 400 (21211)' };
      return { status: 'SENT', id: 'SM1' };
    });

    const summary = await sendRedSms({ rpc, send, enabled: () => true });
    expect(summary).toEqual({ enabled: true, claimed: 4, sent: 1, failed: 1, skipped: 2 });
    expect(calls[0]).toEqual({ fn: 'claim_sms_deliveries', args: { p_limit: 50, p_max_attempts: 3 } });
    expect(send).toHaveBeenCalledTimes(3); // never for the delivery without a phone

    const byId = Object.fromEntries(completes().map((c) => [c.p_id, c]));
    expect(byId.ok).toEqual({ p_id: 'ok', p_status: 'SENT', p_provider_id: 'SM1', p_error: null });
    expect(byId.down).toEqual({ p_id: 'down', p_status: 'FAILED', p_provider_id: null, p_error: 'Twilio HTTP 503' });
    expect(byId.nophone).toMatchObject({ p_status: 'SKIPPED', p_error: 'No valid phone number.' });
    expect(byId.bad).toMatchObject({ p_status: 'SKIPPED', p_error: 'Twilio HTTP 400 (21211)' });
  });

  it('the SMS text has no body, names or amounts: only the title and link', async () => {
    const { rpc } = fakeRpc([delivery({ title: 'Large transaction' })]);
    const send = vi.fn<(m: SmsMessage) => Promise<SmsResult>>(async () => ({ status: 'SENT', id: null }));
    await sendRedSms({ rpc, send, enabled: () => true });
    expect(send.mock.calls[0]![0].body).toBe('Finova URGENT: Large transaction. Open the Finova app.');
  });

  it('a throwing sender is stored as FAILED; a failing status write does not stop the batch', async () => {
    const calls: string[] = [];
    const rpc: JobRpc = async <T>(fn: string, args: Record<string, unknown> = {}) => {
      if (fn === 'claim_sms_deliveries') return [delivery({ id: 'a' }), delivery({ id: 'b' })] as T;
      calls.push(String(args.p_id));
      if (args.p_id === 'a') throw new Error('db down');
      return true as T;
    };
    const send = vi.fn<(m: SmsMessage) => Promise<SmsResult>>(async () => {
      throw new Error('boom');
    });
    const summary = await sendRedSms({ rpc, send, enabled: () => true });
    expect(summary).toMatchObject({ claimed: 2, failed: 2 });
    expect(calls.sort()).toEqual(['a', 'b']);
  });
});
