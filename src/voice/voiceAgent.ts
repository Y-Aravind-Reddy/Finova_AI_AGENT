import { generateText, embedText768 } from '../lib/gemini.ts';
import { anonClient } from '../lib/supabase.ts';

/**
 * Voice agent (spec 4.4), POLICY ANSWERS ONLY.
 *
 * Callers are not signed in, so there is no account access at all. The agent:
 *  - answers policy questions from documents an admin marked voice_public
 *    (voice_search_public_policy, anon key, one tenant),
 *  - transfers to a human for: account questions, emergencies, angry callers,
 *    and after 2 failed answers.
 * Which bank a call belongs to comes from the dialled number (VOICE_NUMBER_TENANTS),
 * never from anything the caller says.
 */

export type Intent = 'emergency' | 'angry' | 'human' | 'account' | 'goodbye' | 'policy';

// Same emergency words as the support-ticket trigger (step 3), plus spoken variants.
const EMERGENCY =
  /\b(fraud\w*|unauthori[sz]ed|stolen|lost (my )?card|card (is |was )?lost|blocked|hacked|money (was |got )?debited|not received|scam\w*|someone (took|stole))\b/i;
const ANGRY =
  /\b(angry|furious|useless|ridiculous|pathetic|worst|disgusting|nonsense|stupid|idiot|damn|shit|fuck\w*|bloody|fed up|sick of|complain\w*|cheat\w*)\b/i;
const HUMAN = /\b(human|person|agent|representative|executive|operator|someone real|talk to (a |an )?(person|human|someone))\b/i;
const ACCOUNT =
  /\b(my (account|balance|transaction|transactions|payment|payments|transfer|card|loan|kyc|ticket|statement|money|refund)|balance|statement|last transaction|why (was|is) (my )?(payment|transfer|transaction)|refund|otp|pin|password|cvv)\b/i;
const GOODBYE = /^\s*(no|nope|nothing|that'?s (all|it)|bye|goodbye|thank(s| you)( so much)?|no thanks?)\W*$/i;

/** Rule-based intent (exact, testable); the model is only used to word policy answers. */
export function classify(speech: string): Intent {
  if (EMERGENCY.test(speech)) return 'emergency';
  if (ANGRY.test(speech)) return 'angry';
  if (HUMAN.test(speech)) return 'human';
  if (ACCOUNT.test(speech)) return 'account';
  if (GOODBYE.test(speech)) return 'goodbye';
  return 'policy';
}

/** "+918000000001=bank_a, +918000000002=bank_b" -> Map(number -> tenant). */
export function numberTenants(raw = process.env.VOICE_NUMBER_TENANTS || ''): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of raw.split(',')) {
    const [num, tenant] = pair.split('=').map((s) => s?.trim());
    if (num && tenant) map.set(normalizeNumber(num), tenant);
  }
  return map;
}

export function normalizeNumber(n: string): string {
  return n.replace(/[^\d+]/g, '');
}

export interface PolicyChunk {
  title: string;
  content: string;
  similarity: number;
}

export interface VoiceDeps {
  search: (tenantId: string, question: string) => Promise<PolicyChunk[]>;
  answer: (question: string, chunks: PolicyChunk[]) => Promise<string>;
}

export const VOICE_SYSTEM = [
  'You are the phone assistant of a bank on Finova. Your words are read aloud to a caller.',
  'Answer ONLY from the POLICY EXTRACTS. If they do not answer the question, reply exactly: NO_ANSWER',
  'At most 3 short sentences, plain spoken English, no lists, no markdown, no URLs, no numbers you did not find in the extracts.',
  'You cannot see any account. Never ask for or repeat card numbers, PINs, OTPs or passwords.',
].join(' ');

export const NO_ANSWER = 'NO_ANSWER';

export const defaultVoiceDeps: VoiceDeps = {
  async search(tenantId, question) {
    const embedding = await embedText768(question);
    const { data, error } = await anonClient().rpc('voice_search_public_policy', {
      p_tenant_id: tenantId,
      p_query_embedding: JSON.stringify(embedding),
      p_match_count: 4,
    });
    if (error) throw new Error(`voice policy search failed: ${error.message}`);
    return ((data as PolicyChunk[] | null) ?? []).map((c) => ({
      title: String(c.title ?? ''),
      content: String(c.content ?? ''),
      similarity: Number(c.similarity) || 0,
    }));
  },
  async answer(question, chunks) {
    const extracts = chunks.map((c, i) => `[${i + 1}] ${c.title}: ${c.content}`).join('\n\n');
    const { text } = await generateText({
      tier: 'fast',
      contents: `POLICY EXTRACTS:\n${extracts}\n\nCALLER QUESTION: ${question}`,
      config: { systemInstruction: VOICE_SYSTEM, maxOutputTokens: 300 },
    });
    return text;
  },
};

/** Spoken answer, or null when the documents do not answer it. */
export async function answerPolicy(tenantId: string, question: string, deps: VoiceDeps): Promise<string | null> {
  const chunks = await deps.search(tenantId, question);
  if (chunks.length === 0) return null;
  const raw = await deps.answer(question, chunks);
  if (/NO[_\s]?ANSWER/i.test(raw)) return null; // checked before cleanup strips the underscore
  const text = raw.replace(/[*#_`>\[\]]/g, '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  // Never read out anything that looks like a card number / OTP.
  if (/\b\d{6,}\b/.test(text)) return null;
  return text.length > 600 ? `${text.slice(0, 600).replace(/\s+\S*$/, '')}.` : text;
}
