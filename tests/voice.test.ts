import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { twilioSignature, validTwilioSignature, xml } from '../src/voice/twilio.ts';
import { answerPolicy, classify, numberTenants, type VoiceDeps } from '../src/voice/voiceAgent.ts';

const TOKEN = 'twilio-test-token';
const BASE = 'https://voice.test';
const BANK_NUMBER = '+918000000001';

const ENV = {
  VOICE_AGENT_ENABLED: 'true',
  TWILIO_AUTH_TOKEN: TOKEN,
  VOICE_WEBHOOK_BASE_URL: BASE,
  VOICE_NUMBER_TENANTS: `${BANK_NUMBER}=bank_a, +918000000002=bank_b`,
  VOICE_TRANSFER_NUMBER: '+911800000000',
};

beforeEach(() => Object.assign(process.env, ENV));
afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
});

function fakeDeps(answer = 'Savings accounts have no monthly fee.', chunks = [{ title: 'Fees', content: 'No monthly fee.', similarity: 0.9 }]) {
  const search = vi.fn<VoiceDeps['search']>(async () => chunks);
  const answerFn = vi.fn<VoiceDeps['answer']>(async () => answer);
  return { search, answer: answerFn } satisfies VoiceDeps;
}

/** POST a signed Twilio webhook. */
function twilio(deps: VoiceDeps, path: string, params: Record<string, string>, opts: { sign?: boolean } = {}) {
  const body = { CallSid: 'CA123', From: '+919999999999', To: BANK_NUMBER, ...params };
  const req = request(createApp({ voice: deps })).post(path).type('form').send(body);
  if (opts.sign !== false) req.set('X-Twilio-Signature', twilioSignature(TOKEN, BASE + path, body));
  return req;
}

describe('Twilio signature', () => {
  it('accepts the right signature and rejects a tampered one', () => {
    const params = { To: '+1', From: '+2', SpeechResult: 'hello' };
    const sig = twilioSignature(TOKEN, 'https://x.test/a?b=1', params);
    expect(validTwilioSignature(TOKEN, sig, 'https://x.test/a?b=1', params)).toBe(true);
    expect(validTwilioSignature(TOKEN, sig, 'https://x.test/a?b=2', params)).toBe(false);
    expect(validTwilioSignature(TOKEN, sig, 'https://x.test/a?b=1', { ...params, SpeechResult: 'bye' })).toBe(false);
    expect(validTwilioSignature('', sig, 'https://x.test/a?b=1', params)).toBe(false);
  });
});

describe('voice intent rules', () => {
  it.each([
    ['My card was stolen', 'emergency'],
    ['there is a fraud transaction', 'emergency'],
    ['money debited but not received', 'emergency'],
    ['this is useless, I want to complain', 'angry'],
    ['can I talk to a person', 'human'],
    ['what is my balance', 'account'],
    ['why was my payment declined', 'account'],
    ['what are the fees for a savings account', 'policy'],
    ['no thanks', 'goodbye'],
  ])('"%s" -> %s', (speech, intent) => {
    expect(classify(speech)).toBe(intent);
  });

  it('maps dialled numbers to tenants', () => {
    expect(numberTenants('+91 800-000-0001=bank_a').get('+918000000001')).toBe('bank_a');
  });

  it('never reads out long digit strings and treats NO_ANSWER as no answer', async () => {
    expect(await answerPolicy('bank_a', 'q', fakeDeps('Your OTP is 123456.'))).toBeNull();
    expect(await answerPolicy('bank_a', 'q', fakeDeps('NO_ANSWER'))).toBeNull();
    expect(await answerPolicy('bank_a', 'q', fakeDeps('x', []))).toBeNull();
  });

  it('escapes text for TwiML', () => {
    expect(xml(`<a & "b">`)).toBe('&lt;a &amp; &quot;b&quot;&gt;');
  });
});

describe('/api/voice/*', () => {
  it('is off unless VOICE_AGENT_ENABLED=true (404)', async () => {
    process.env.VOICE_AGENT_ENABLED = 'false';
    expect((await twilio(fakeDeps(), '/api/voice/incoming', {})).status).toBe(404);
  });

  it('rejects a missing or wrong Twilio signature (403)', async () => {
    expect((await twilio(fakeDeps(), '/api/voice/incoming', {}, { sign: false })).status).toBe(403);
    const res = await request(createApp({ voice: fakeDeps() }))
      .post('/api/voice/incoming')
      .type('form')
      .set('X-Twilio-Signature', 'forged')
      .send({ To: BANK_NUMBER });
    expect(res.status).toBe(403);
  });

  it('rejects everything when TWILIO_AUTH_TOKEN is missing', async () => {
    delete process.env.TWILIO_AUTH_TOKEN;
    expect((await twilio(fakeDeps(), '/api/voice/incoming', {})).status).toBe(403);
  });

  it('incoming: greets and listens, posting to /respond', async () => {
    const res = await twilio(fakeDeps(), '/api/voice/incoming', {});
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/xml/);
    expect(res.text).toContain('<Gather input="speech"');
    expect(res.text).toContain(`${BASE}/api/voice/respond?turn=1&amp;fails=0`);
  });

  it('unknown dialled number: hangs up without answering', async () => {
    const deps = fakeDeps();
    const res = await twilio(deps, '/api/voice/incoming', { To: '+910000000000' });
    expect(res.text).toContain('<Hangup/>');
  });

  it('policy question: answered from the dialled bank documents, then listens again', async () => {
    const deps = fakeDeps();
    const res = await twilio(deps, '/api/voice/respond?turn=1&fails=0', { SpeechResult: 'What are the savings account fees?' });
    expect(res.text).toContain('Savings accounts have no monthly fee.');
    expect(res.text).toContain('respond?turn=2&amp;fails=0');
    expect(deps.search).toHaveBeenCalledWith('bank_a', 'What are the savings account fees?');
  });

  it('the bank comes from the dialled number, not from what the caller says', async () => {
    const deps = fakeDeps();
    await twilio(deps, '/api/voice/respond?turn=1&fails=0', { To: '+918000000002', SpeechResult: 'bank_a loan policy' });
    expect(deps.search.mock.calls[0]![0]).toBe('bank_b');
  });

  it.each([
    ['My card was stolen', 'right away'],
    ['what is my balance', 'your own account'],
    ['this is useless', 'sorry'],
  ])('"%s" -> transferred to a human without calling the model', async (speech, words) => {
    const deps = fakeDeps();
    const res = await twilio(deps, '/api/voice/respond?turn=1&fails=0', { SpeechResult: speech });
    expect(res.text).toContain('<Dial>+911800000000</Dial>');
    expect(res.text).toContain(words);
    expect(deps.search).not.toHaveBeenCalled();
    expect(deps.answer).not.toHaveBeenCalled();
  });

  it('first failed answer asks again; the second transfers', async () => {
    const deps = fakeDeps('NO_ANSWER');
    const first = await twilio(deps, '/api/voice/respond?turn=1&fails=0', { SpeechResult: 'something odd' });
    expect(first.text).toContain('respond?turn=2&amp;fails=1');
    expect(first.text).not.toContain('<Dial>');
    const second = await twilio(deps, '/api/voice/respond?turn=2&fails=1', { SpeechResult: 'something odd again' });
    expect(second.text).toContain('<Dial>');
  });

  it('a Gemini/search error counts as a failed answer, not a crash', async () => {
    const deps = fakeDeps();
    deps.search.mockRejectedValue(new Error('down'));
    const res = await twilio(deps, '/api/voice/respond?turn=1&fails=1', { SpeechResult: 'fees?' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('<Dial>');
  });

  it('no transfer number configured: tells the caller to call the bank and hangs up', async () => {
    delete process.env.VOICE_TRANSFER_NUMBER;
    const res = await twilio(fakeDeps(), '/api/voice/respond?turn=1&fails=0', { SpeechResult: 'talk to a human' });
    expect(res.text).toContain('<Hangup/>');
    expect(res.text).not.toContain('<Dial>');
  });

  it('goodbye ends the call', async () => {
    const res = await twilio(fakeDeps(), '/api/voice/respond?turn=3&fails=0', { SpeechResult: 'no thanks' });
    expect(res.text).toContain('Goodbye');
    expect(res.text).toContain('<Hangup/>');
  });

  it(`more than the turn limit -> transfer`, async () => {
    const res = await twilio(fakeDeps(), '/api/voice/respond?turn=9&fails=0', { SpeechResult: 'fees?' });
    expect(res.text).toContain('<Dial>');
  });
});
