import { errorMessage, logger } from '../lib/logger.ts';
import { clip, geminiText, type TextGen } from './ai.ts';
import { serviceRpc, type JobRpc } from './db.ts';

/**
 * Onboarding reminders (spec 4.2). Called by pg_cron every hour.
 *
 *  - Who is due is decided in SQL (onboarding_reminder_candidates): not completed,
 *    started more than onboarding_reminder_hours ago, reminders_sent < max,
 *    last reminder more than 24 h ago.
 *  - The Customer Agent writes a friendly reminder listing the missing steps
 *    (falls back to a fixed text if Gemini is unavailable).
 *  - record_onboarding_reminder() re-checks the same conditions atomically, so a
 *    second run never sends a second reminder.
 *  - notify_stalled_onboarding(): reminders used up and still not finished
 *    -> one NORMAL notification to the SUPPORT_EXECUTIVE role.
 */

export interface OnboardingCandidate {
  user_id: string;
  tenant_id: string;
  name: string;
  missing_steps: string[];
  reminders_sent: number;
}

export const STEP_LABELS: Record<string, string> = {
  profile: 'Complete your profile details',
  kyc_upload: 'Upload your KYC documents',
  ocr_verified: 'Get your KYC documents verified',
  first_login_done: 'Sign in to your account for the first time',
};

export const REMINDER_TITLE = 'Finish setting up your account';

export function stepLabel(step: string): string {
  return STEP_LABELS[step] ?? step.replace(/_/g, ' ');
}

export function fallbackReminder(c: OnboardingCandidate): string {
  const steps = c.missing_steps.map(stepLabel).join('; ');
  return `Hi ${firstName(c.name)}, you are almost done setting up your Finova account. Still to do: ${steps}. It only takes a few minutes.`;
}

function firstName(name: string): string {
  return (name || '').trim().split(/\s+/)[0] || 'there';
}

export const CUSTOMER_AGENT_SYSTEM = [
  'You are the Customer Agent of Finova, a banking app. Write a short, friendly reminder to a customer',
  'who has not finished signing up. Mention each missing step from the list, in simple words.',
  'Maximum 3 sentences, plain text, no markdown, no emojis, no links, no promises about money, limits or approval times.',
  'Do not mention anything except the customer first name and the missing steps given to you.',
].join(' ');

/**
 * The reminder goes to a customer (in-app + email), so the AI text must stay inside its brief:
 * plain sentences about the missing steps. Anything else -> the fixed template is used instead.
 * Returns the reason it was rejected, or null when it is fine.
 */
export function reminderProblem(text: string): string | null {
  const t = text.trim();
  if (t.length < 20) return 'too short';
  if (t.length > 600) return 'too long';
  if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(com|in|net|org|io|co)\b/i.test(t)) return 'contains a link';
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(t)) return 'contains an email address';
  if (/\d/.test(t)) return 'contains numbers'; // no amounts, limits, deadlines or phone numbers
  if (/[<>#*`|_\[\]{}]/.test(t)) return 'contains markup';
  if (/\b(limit|threshold|risk|score|fraud|approv\w*|guarantee\w*|loan|interest|password|otp|pin)\b/i.test(t)) {
    return 'mentions a forbidden topic';
  }
  return null;
}

export interface OnboardingDeps {
  rpc?: JobRpc;
  ai?: TextGen;
}

export async function onboardingReminders(
  deps: OnboardingDeps = {},
): Promise<{ candidates: number; reminded: number; supportNotified: number }> {
  const rpc = deps.rpc ?? serviceRpc;
  const ai = deps.ai ?? geminiText;

  const candidates = (await rpc<OnboardingCandidate[]>('onboarding_reminder_candidates', { p_limit: 50 })) ?? [];
  let reminded = 0;

  for (const c of candidates) {
    if (!c.missing_steps?.length) continue;

    let body = fallbackReminder(c);
    try {
      const { text } = await ai({
        system: CUSTOMER_AGENT_SYSTEM,
        prompt: `Customer first name: ${firstName(c.name)}\nMissing steps:\n${c.missing_steps.map((s) => `- ${stepLabel(s)}`).join('\n')}`,
        tier: 'fast',
      });
      const problem = reminderProblem(text);
      if (problem) logger.warn('onboarding reminder AI text rejected; using template', { problem });
      else body = clip(text, 600);
    } catch (err) {
      logger.warn('onboarding reminder text fell back to template', { error: errorMessage(err).slice(0, 200) });
    }

    try {
      const id = await rpc<string | null>('record_onboarding_reminder', {
        p_user_id: c.user_id,
        p_title: REMINDER_TITLE,
        p_body: body,
      });
      if (id) reminded++;
    } catch (err) {
      logger.error('could not record onboarding reminder', { userId: c.user_id, error: errorMessage(err).slice(0, 200) });
    }
  }

  const stalled = (await rpc<{ support_notified?: number }>('notify_stalled_onboarding', { p_limit: 100 })) ?? {};
  const supportNotified = Number(stalled.support_notified) || 0;

  if (candidates.length > 0 || supportNotified > 0) {
    logger.info('onboarding reminders done', { candidates: candidates.length, reminded, supportNotified });
  }
  return { candidates: candidates.length, reminded, supportNotified };
}
