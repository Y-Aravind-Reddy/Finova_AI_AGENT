import {
  GoogleGenAI,
  ThinkingLevel,
  type GenerateContentConfig,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from '@google/genai';
import { ConfigError } from './supabase.ts';
import { errorMessage, logger } from './logger.ts';

/**
 * Gemini access for agents and jobs.
 *  - Model ids come from env (GEMINI_FAST_MODEL / GEMINI_MAIN_MODEL); defaults
 *    match the main website's aiGateway.ts.
 *  - Transient errors (429 / 5xx / timeouts) are retried, then the other model is tried.
 *  - Every request has a 30 s timeout.
 */

export const DEFAULT_FAST_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_MAIN_MODEL = 'gemini-4-hydrogen';
export const EMBEDDING_MODEL_ID = 'gemini-embedding-2';
export const EMBEDDING_DIMENSION = 768;
export const GEMINI_TIMEOUT_MS = 30_000;

export type ModelTier = 'fast' | 'main';

export function modelFor(tier: ModelTier): string {
  const fromEnv = tier === 'fast' ? process.env.GEMINI_FAST_MODEL : process.env.GEMINI_MAIN_MODEL;
  return (fromEnv || '').trim() || (tier === 'fast' ? DEFAULT_FAST_MODEL : DEFAULT_MAIN_MODEL);
}

/** Primary model for the tier, then the other tier's model as fallback (deduplicated). */
export function candidateModels(tier: ModelTier): string[] {
  const other: ModelTier = tier === 'fast' ? 'main' : 'fast';
  return Array.from(new Set([modelFor(tier), modelFor(other)]));
}

let client: GoogleGenAI | null = null;

export function geminiClient(): GoogleGenAI {
  if (client) return client;
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new ConfigError('GEMINI_API_KEY is not configured.');
  client = new GoogleGenAI({ apiKey, httpOptions: { timeout: GEMINI_TIMEOUT_MS } });
  return client;
}

export function isTransientGeminiError(err: unknown): boolean {
  const e = err as { status?: number; code?: number; message?: string };
  const status = Number(e?.status || e?.code || 0);
  const msg = String(e?.message || '').toLowerCase();

  // Auth / bad request / unknown model: retrying will not help.
  if ([400, 401, 403, 404].includes(status)) return false;
  if (msg.includes('api_key_invalid') || msg.includes('permission_denied') || msg.includes('invalid argument')) {
    return false;
  }
  return (
    [429, 500, 502, 503, 504].includes(status) ||
    /high demand|unavailable|resource_exhausted|deadline|timeout|timed out|abort|fetch failed|econnreset/.test(msg)
  );
}

/** Gemini 4 models reject temperature; they use thinkingLevel instead. */
export function configForModel(model: string, config: GenerateContentConfig = {}): GenerateContentConfig {
  if (model.startsWith('gemini-4-')) {
    const { temperature: _t, topP: _p, topK: _k, ...rest } = config;
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }, ...rest };
  }
  return { temperature: 0.2, ...config };
}

export interface GenerateOptions extends Omit<GenerateContentParameters, 'model'> {
  tier?: ModelTier;
  /** Attempts per model for transient errors (default 2). */
  attemptsPerModel?: number;
  /** Injected in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected in tests. */
  genAI?: GoogleGenAI;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * generateContent with retry + model fallback. Returns the raw response so agents
 * can read function calls (step 5). Throws the last error if every model fails.
 */
export async function generateWithFallback(
  opts: GenerateOptions,
): Promise<{ response: GenerateContentResponse; model: string }> {
  const { tier = 'fast', attemptsPerModel = 2, sleep = defaultSleep, genAI, ...params } = opts;
  const ai = genAI ?? geminiClient();
  let lastErr: unknown = new Error('No Gemini model configured.');

  for (const model of candidateModels(tier)) {
    for (let attempt = 1; attempt <= attemptsPerModel; attempt++) {
      try {
        const response = await ai.models.generateContent({
          ...params,
          model,
          config: configForModel(model, params.config),
        });
        return { response, model };
      } catch (err) {
        lastErr = err;
        logger.warn('gemini call failed', { model, attempt, error: errorMessage(err).slice(0, 200) });
        if (!isTransientGeminiError(err)) throw err;
        if (attempt < attemptsPerModel) {
          await sleep(400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 150));
        }
      }
    }
  }
  throw lastErr;
}

/** Convenience: plain text answer. Throws if the model returns nothing. */
export async function generateText(opts: GenerateOptions): Promise<{ text: string; model: string }> {
  const { response, model } = await generateWithFallback(opts);
  const text = (response.text || '').trim();
  if (!text) {
    const reason = response.candidates?.[0]?.finishReason || 'EMPTY_RESPONSE';
    throw new Error(`Gemini returned an empty response (${reason}).`);
  }
  return { text, model };
}

/** 768-dim embedding for match_ai_chunks (policy search). */
export async function embedText768(text: string, genAI?: GoogleGenAI): Promise<number[]> {
  const ai = genAI ?? geminiClient();
  const result = await ai.models.embedContent({
    model: EMBEDDING_MODEL_ID,
    contents: [text],
    config: { outputDimensionality: EMBEDDING_DIMENSION },
  });
  const values = result.embeddings?.[0]?.values ?? [];
  if (values.length !== EMBEDDING_DIMENSION) {
    throw new Error(`Embedding size mismatch: expected ${EMBEDDING_DIMENSION}, got ${values.length}.`);
  }
  return values;
}
