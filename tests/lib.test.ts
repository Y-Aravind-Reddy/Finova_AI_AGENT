import type { GoogleGenAI } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendEmail } from '../src/lib/email.ts';
import { candidateModels, configForModel, generateText, isTransientGeminiError } from '../src/lib/gemini.ts';

afterEach(() => {
  for (const k of ['RESEND_API_KEY', 'NOTIFY_FROM_EMAIL', 'GEMINI_FAST_MODEL', 'GEMINI_MAIN_MODEL']) delete process.env[k];
});

describe('email', () => {
  it('returns SKIPPED without calling Resend when RESEND_API_KEY is missing', async () => {
    const fetchSpy = vi.fn();
    const result = await sendEmail({ to: 'a@b.com', subject: 's', html: '<p>x</p>' }, fetchSpy as unknown as typeof fetch);
    expect(result.status).toBe('SKIPPED');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns FAILED (never throws) when Resend errors', async () => {
    process.env.RESEND_API_KEY = 'k';
    process.env.NOTIFY_FROM_EMAIL = 'alerts@finova.test';
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({ message: 'bad from' }), { status: 422 }));
    const result = await sendEmail({ to: 'a@b.com', subject: 's', html: 'x' }, fetchStub as unknown as typeof fetch);
    expect(result).toEqual({ status: 'FAILED', error: 'Resend HTTP 422: bad from' });
  });
});

describe('gemini', () => {
  it('reads model ids from env and falls back to the other tier', () => {
    process.env.GEMINI_FAST_MODEL = 'fast-x';
    process.env.GEMINI_MAIN_MODEL = 'main-y';
    expect(candidateModels('fast')).toEqual(['fast-x', 'main-y']);
    expect(candidateModels('main')).toEqual(['main-y', 'fast-x']);
  });

  it('classifies transient vs permanent errors', () => {
    expect(isTransientGeminiError({ status: 429 })).toBe(true);
    expect(isTransientGeminiError({ status: 503 })).toBe(true);
    expect(isTransientGeminiError({ status: 400 })).toBe(false);
    expect(isTransientGeminiError({ status: 401 })).toBe(false);
  });

  it('drops temperature for Gemini 4 models', () => {
    expect(configForModel('gemini-4-hydrogen', { temperature: 0.7 })).not.toHaveProperty('temperature');
    expect(configForModel('gemini-3.5-flash-lite')).toHaveProperty('temperature', 0.2);
  });

  it('retries 503 then succeeds on the fallback model', async () => {
    process.env.GEMINI_FAST_MODEL = 'fast-x';
    process.env.GEMINI_MAIN_MODEL = 'main-y';
    const calls: string[] = [];
    const genAI = {
      models: {
        generateContent: async ({ model }: { model: string }) => {
          calls.push(model);
          if (model === 'fast-x') throw Object.assign(new Error('high demand'), { status: 503 });
          return { text: 'hello' };
        },
      },
    } as unknown as GoogleGenAI;
    const result = await generateText({ genAI, contents: 'hi', sleep: async () => {} });
    expect(result).toEqual({ text: 'hello', model: 'main-y' });
    expect(calls).toEqual(['fast-x', 'fast-x', 'main-y']);
  });

  it('does not retry a permanent error', async () => {
    let n = 0;
    const genAI = {
      models: {
        generateContent: async () => {
          n++;
          throw Object.assign(new Error('API_KEY_INVALID'), { status: 400 });
        },
      },
    } as unknown as GoogleGenAI;
    await expect(generateText({ genAI, contents: 'hi', sleep: async () => {} })).rejects.toThrow('API_KEY_INVALID');
    expect(n).toBe(1);
  });
});
