import { generateText, type ModelTier } from '../lib/gemini.ts';

/**
 * The small slice of Gemini the jobs need: system instruction + prompt -> text.
 * The AI only writes prose from numbers/facts the job passes in (CLAUDE.md rule 9).
 * Tests inject a fake.
 */
export type TextGen = (req: { system: string; prompt: string; tier?: ModelTier }) => Promise<{ text: string; model: string }>;

export const geminiText: TextGen = ({ system, prompt, tier = 'fast' }) =>
  generateText({
    tier,
    contents: prompt,
    config: { systemInstruction: system, maxOutputTokens: 1024 },
  });

/** Collapse whitespace and cut to `max` characters on a word boundary. */
export function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max / 2))}…`;
}
