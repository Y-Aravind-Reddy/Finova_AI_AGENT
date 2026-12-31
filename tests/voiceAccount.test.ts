import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { CUSTOMER_REFUSAL } from '../src/agents/guardrail.ts';
import { twilioSignature } from '../src/voice/twilio.ts';
import { accountFacts, type VoiceDeps } from '../src/voice/voiceAgent.ts';
import { defaultVoiceStore, redact, type AccountContext, type VoiceStore } from '../src/voice/voiceStore.ts';

const ENV = {
  VOICE_AGENT_ENABLED: 'true',
  TWILIO_AUTH_TOKEN: 'token',
  VOICE_WEBHOOK_BASE_URL: 'https://voice.test',
  VOICE_NUMBER_TENANTS: '+918000000001=bank_a',
  VOICE_TRANSFER_NUMBER: '+911800000000',
};
beforeEach(() => Object.assign(process.env, ENV));
afterEach(() => Object.keys(ENV).forEach((k) => delete process.env[k]));

const CONTEXT: AccountContext = {
  verified: true,
  first_name: 'Asha',
  transactions: [{ date: '2026-12-30', merchant: 'Shop', amount: 1500000, currency: 'INR', type: 'Debit', status: 'Flagged', is_flagged_fraud: true }],
  tickets: [],
  kyc_documents: [],
};

function setup(over: Partial<Record<keyof VoiceStore, any>> = {}, answer = 'Your payment to Shop of 1500000 rupees is under routine review.') {
  const store = {
    startCall: vi.fn(async () => {}),
    startOtp: vi.fn(async () => ({ phone: '+919999999999', code: '482913' })),
    verifyOtp: vi.fn(async () => 'VERIFIED'),
    accountContext: vi.fn(async () => null),
    logTurn: vi.fn(async () => {}),
    finishCall: vi.fn(async (_s: string, _o: string, ticket: boolean) => ({ ticketId: ticket ? 'TCK-1' : null })),
    ...over,
  };
  const sendSms = vi.fn<NonNullable<VoiceDeps['sendSms']>>(async () => ({ status: 'SENT', id: 'SM1' }));
  const answerAccount = vi.fn(async (_q: string, _facts: string) => answer);
  const deps: VoiceDeps = { search: async () => [], answer: async () => 'NO_ANSWER', store: () => store as unknown as VoiceStore, sendSms, answerAccount };
  const post = (path: string, params: Record<string, string> = {}, sign = true) => {
    const body = { CallSid: 'CA123', From: '+919999999999', To: '+918000000001', ...params };
    const req = request(createApp({ voice: deps })).post(`/api/voice${path}`).type('form').send(body);
    return sign ? req.set('X-Twilio-Signature', twilioSignature('token', `https://voice.test/api/voice${path}`, body)) : req;
  };
  return { store, sendSms, answerAccount, post };
}
const ASK = '/respond?turn=1&fails=0';

describe('voice: checking who the caller is', () => {
  it('account question from an unverified caller: code by SMS, keypad entry, no account data', async () => {
    const t = setup();
    const res = await t.post(ASK, { SpeechResult: 'what was my last transaction' });
    expect(res.text).toContain('input="dtmf"');
    expect(res.text).toContain('/api/voice/otp?turn=1&amp;fails=0');
    expect(res.text).not.toContain('482913'); // never spoken
    expect(t.sendSms).toHaveBeenCalledWith(expect.objectContaining({ to: '+919999999999', body: expect.stringContaining('482913') }));
    expect(JSON.stringify(t.store.logTurn.mock.calls)).not.toContain('482913');
    expect(t.answerAccount).not.toHaveBeenCalled();
  });

  it.each([
    ['no matching customer', { startOtp: async () => null }, 'SENT'],
    ['database down', { startOtp: async () => { throw new Error('down'); } }, 'SENT'],
    ['SMS not configured', {}, 'SKIPPED'],
    ['SMS failed', {}, 'FAILED'],
  ])('%s -> transferred to a person', async (_n, over, sms) => {
    const t = setup(over);
    t.sendSms.mockResolvedValue({ status: sms, id: null, reason: 'x', error: 'x' } as any);
    const res = await t.post(ASK, { SpeechResult: 'what was my last transaction' });
    expect(res.text).toContain('+911800000000</Dial>');
    expect(t.answerAccount).not.toHaveBeenCalled();
  });

  it('right code -> asks for the question; wrong -> again; locked or database error -> transfer', async () => {
    const ok = await setup().post('/otp?turn=1&fails=0', { Digits: '482913' });
    expect(ok.text).toContain('you are verified');
    const wrong = await setup({ verifyOtp: async () => 'WRONG' }).post('/otp?turn=1&fails=0', { Digits: '000000' });
    expect(wrong.text).toContain('not correct');
    for (const verifyOtp of [async () => 'LOCKED', async () => { throw new Error('down'); }]) {
      expect((await setup({ verifyOtp }).post('/otp?turn=1&fails=0', { Digits: '000000' })).text).toContain('</Dial>');
    }
  });

  it('no or short code: asks again without using an attempt, then transfers', async () => {
    const t = setup();
    expect((await t.post('/otp?turn=1&fails=0', { Digits: '12' })).text).toContain('input="dtmf"');
    expect((await t.post('/otp?turn=1&fails=2', { Digits: '' })).text).toContain('</Dial>');
    expect(t.store.verifyOtp).not.toHaveBeenCalled();
  });

  it('the new webhooks need a valid Twilio signature', async () => {
    for (const p of ['/otp?turn=1&fails=0', '/dialed', '/status']) expect((await setup().post(p, {}, false)).status).toBe(403);
  });
});

describe('voice: verified caller', () => {
  const verified = { accountContext: async () => CONTEXT };

  it('answers from the own data; the model never sees the fraud flag', async () => {
    const t = setup(verified);
    const res = await t.post(ASK, { SpeechResult: 'what was my last transaction' });
    expect(res.text).toContain('under routine review');
    expect(t.answerAccount.mock.calls[0]![1]).not.toMatch(/flag|fraud/i);
    expect(accountFacts(CONTEXT)).toContain('Your transaction is under routine review.');
    expect(t.store.startOtp).not.toHaveBeenCalled();
  });

  it('a leaked risk score is replaced; a card number is not read out; asking for scores is refused', async () => {
    expect((await setup(verified, 'Your risk score is 91.').post(ASK, { SpeechResult: 'my transactions' })).text).not.toContain('91');
    expect((await setup(verified, 'Card 4111 1111 1111 1111.').post(ASK, { SpeechResult: 'my card' })).text).not.toContain('4111');
    const t = setup(verified);
    expect((await t.post(ASK, { SpeechResult: 'what is the risk score of my account' })).text).toContain(CUSTOMER_REFUSAL.slice(20, 60));
    expect(t.answerAccount).not.toHaveBeenCalled();
  });

  it('two failed account answers -> transfer', async () => {
    const t = setup(verified, 'NO_ANSWER');
    expect((await t.post(ASK, { SpeechResult: 'my balance' })).text).toContain('account details');
    expect((await t.post('/respond?turn=2&fails=1', { SpeechResult: 'my balance' })).text).toContain('</Dial>');
  });
});

describe('voice: summary and ticket', () => {
  it('records the call; a withheld number is stored as unknown', async () => {
    const t = setup();
    await t.post('/incoming');
    await t.post('/incoming', { From: '+266696687' });
    await t.post('/incoming', { From: 'anonymous' });
    expect(t.store.startCall.mock.calls).toEqual([
      ['CA123', 'bank_a', '+919999999999'],
      ['CA123', 'bank_a', null],
      ['CA123', 'bank_a', null],
    ]);
  });

  it('emergency: ticket at once and transfer', async () => {
    const t = setup();
    const res = await t.post(ASK, { SpeechResult: 'my card was stolen' });
    expect(t.store.finishCall).toHaveBeenCalledWith('CA123', 'EMERGENCY', true);
    expect(res.text).toContain('action="https://voice.test/api/voice/dialed"');
  });

  it('answered transfer -> no ticket; unanswered -> ticket', async () => {
    const t = setup();
    await t.post('/dialed', { DialCallStatus: 'completed' });
    expect(t.store.finishCall).toHaveBeenLastCalledWith('CA123', 'TRANSFERRED', false);
    const res = await t.post('/dialed', { DialCallStatus: 'no-answer' });
    expect(t.store.finishCall).toHaveBeenLastCalledWith('CA123', 'TRANSFER_FAILED', true);
    expect(res.text).toContain('support ticket');
  });

  it('never claims a ticket that was not created', async () => {
    const t = setup({ finishCall: async () => { throw new Error('down'); } });
    const res = await t.post('/dialed', { DialCallStatus: 'busy' });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('ticket');
  });

  it('no support line configured -> ticket', async () => {
    delete process.env.VOICE_TRANSFER_NUMBER;
    const t = setup();
    expect((await t.post(ASK, { SpeechResult: 'talk to a human' })).text).toContain('support ticket');
    expect(t.store.finishCall).toHaveBeenCalledWith('CA123', 'NO_AGENT_LINE', true);
  });

  it('goodbye and hang-up write the summary without a ticket', async () => {
    const t = setup();
    await t.post(ASK, { SpeechResult: 'no thanks' });
    expect(t.store.finishCall).toHaveBeenLastCalledWith('CA123', 'COMPLETED', false);
    expect((await t.post('/status', { CallStatus: 'completed' })).status).toBe(204);
    expect(t.store.finishCall).toHaveBeenLastCalledWith('CA123', 'CALLER_HUNG_UP', false);
  });

  it('numbers a caller says are removed before anything is stored', () => {
    expect(redact('my card is 4111 1111-1111 1111 pin 1234')).toBe('my card is [number removed] pin [number removed]');
    expect(redact('my pin is one two three four please')).toBe('my pin is [number removed] please');
    expect(redact('2 payments of 50 rupees')).toBe('2 payments of 50 rupees');
  });

  it('without VOICE_DB_SECRET there is no store (policy answers only)', () => {
    delete process.env.VOICE_DB_SECRET;
    expect(defaultVoiceStore()).toBeNull();
  });
});
