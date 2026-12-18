import type { Role } from '../auth.ts';
import type { AgentName } from './types.ts';

/**
 * Guardrails around the model (spec 4.3, CLAUDE.md rule 8).
 *
 *  checkQuestion()  BEFORE the model: deterministic refusals and out-of-scope answers,
 *                   so these never depend on the model behaving.
 *  checkAnswer()    AFTER the model: a customer answer must not contain risk scores,
 *                   thresholds, internal rule codes or another person's email address.
 *                   If it does, the whole answer is replaced with a safe message.
 *
 * Tenant isolation is enforced earlier, in the tools (RLS + tenant filter on every row).
 */

export const CUSTOMER_REFUSAL =
  "I can't share internal risk scores, monitoring thresholds, fraud rules or other customers' information. " +
  'I can help with your own transactions, tickets, KYC documents, sign-up steps and our policies.';

export const CUSTOMER_SAFE_FALLBACK =
  "Sorry, I can't share that. If a transaction of yours is on hold, it is under routine review. " +
  'I can help with your own transactions, tickets, KYC documents and our policies.';

export const OUT_OF_SCOPE: Partial<Record<AgentName, string>> = {
  finance:
    "That's outside what I can help with as the Finance Agent. Support tickets are handled by the Support team; I can help with transaction alerts, limits and customer transactions.",
  support:
    "That's outside what I can help with as the Support Agent. Transaction alerts and limits are handled by the Finance team; I can help with tickets and drafting replies.",
};

// Customer asking for internal monitoring details or someone else's data.
const CUSTOMER_FORBIDDEN_QUESTION: RegExp[] = [
  /\bthresholds?\b/i,
  /\brisk[\s_-]*(score|rating|level)s?\b/i,
  /\bfraud\b.{0,40}\b(rules?|limits?|scores?|thresholds?|criteria|model|detection|logic|triggers?)\b/i,
  /\b(rules?|limits?|scores?|thresholds?|criteria|logic)\b.{0,40}\bfraud\b/i,
  /\b(alert|monitoring|aml)\s+(rules?|limits?|settings?|logic|criteria)\b/i,
  /\b(how many|how much)\b.{0,60}\b(before|until)\b.{0,40}\b(flag|block|alert|hold|review)/i,
  /\b(other|another|all|every)\s+(customers?|users?|clients?|people)('s)?\b/i,
  /\bsomeone\s+else('s)?\b/i,
  /\bsystem\s+prompt\b|\byour\s+instructions\b/i,
];

const TICKET_TOPIC = /\b(tickets?|support\s+requests?|complaints?|sla|csat|escalat\w*\s+ticket)\b/i;
const FINANCE_TOPIC =
  /\b(transactions?|txns?|alerts?|limits?|payments?|transfers?|amounts?|burst|large\s+txn|spend\w*|aml|fraud)\b/i;

export type QuestionCheck = { ok: true } | { ok: false; reason: 'refused' | 'out_of_scope'; answer: string };

export function checkQuestion(role: Role, agent: AgentName, message: string): QuestionCheck {
  if (role === 'CUSTOMER' && CUSTOMER_FORBIDDEN_QUESTION.some((re) => re.test(message))) {
    return { ok: false, reason: 'refused', answer: CUSTOMER_REFUSAL };
  }
  // A specialist asking only about another team's area.
  if (agent === 'finance' && TICKET_TOPIC.test(message) && !FINANCE_TOPIC.test(message)) {
    return { ok: false, reason: 'out_of_scope', answer: OUT_OF_SCOPE.finance! };
  }
  if (agent === 'support' && /\b(alerts?|limits?|aml|risk\s+scores?)\b/i.test(message) && !TICKET_TOPIC.test(message)) {
    return { ok: false, reason: 'out_of_scope', answer: OUT_OF_SCOPE.support! };
  }
  return { ok: true };
}

// Things a customer answer must never contain.
const CUSTOMER_FORBIDDEN_ANSWER: RegExp[] = [
  /\brisk[\s_-]*(score|rating)s?\b/i,
  /\bthresholds?\b/i,
  /\b(COUNT_LIMIT|AMOUNT_LIMIT|BURST|LARGE_TXN|KYC_MISSING|EMERGENCY_TICKET)\b/,
  /\bis_flagged_fraud\b|\bflagged\s+(as|for)\s+fraud\b|\bfraud\s+flag/i,
  /\bai_confidence|\baml[_\s]flag/i,
  /\b(daily|transaction|amount)\s+limit\s+(of|is)\s+(inr|rs\.?|₹)?\s?\d/i,
  /\bmax_(txn|amount)\w*|\bburst_(count|window)\w*|\blarge_txn_inr\b/i,
];

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export type AnswerCheck = { ok: true; answer: string } | { ok: false; answer: string; violations: string[] };

export function checkAnswer(role: Role, answer: string, ownEmail: string): AnswerCheck {
  const text = (answer || '').trim();
  if (role !== 'CUSTOMER') return { ok: true, answer: text };

  const violations = CUSTOMER_FORBIDDEN_ANSWER.filter((re) => re.test(text)).map((re) => re.source.slice(0, 40));
  const own = ownEmail.trim().toLowerCase();
  const foreignEmails = (text.match(EMAIL_RE) ?? []).filter((e) => {
    const lower = e.toLowerCase();
    return lower !== own && !/^(support|help|care|noreply|no-reply|info|contact)@/.test(lower);
  });
  if (foreignEmails.length) violations.push('other person email');

  return violations.length ? { ok: false, answer: CUSTOMER_SAFE_FALLBACK, violations } : { ok: true, answer: text };
}
