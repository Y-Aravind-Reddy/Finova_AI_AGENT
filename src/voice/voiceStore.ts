import { anonClient } from '../lib/supabase.ts';

/**
 * Database side of a phone call (migration 20261231090000_voice_account_access).
 * Callers have no Supabase session and the service role is not allowed here (CLAUDE.md
 * rule 3), so each function takes VOICE_DB_SECRET, which Postgres compares with Vault.
 * The caller's identity always comes from the call row in the database, never from us.
 */

export type CallOutcome = 'COMPLETED' | 'TRANSFERRED' | 'TRANSFER_FAILED' | 'NO_AGENT_LINE' | 'EMERGENCY' | 'CALLER_HUNG_UP';

export interface CallEvent {
  intent?: string;
  outcome: string;
  /** Already passed through redact(). */
  question?: string;
}

export interface AccountContext {
  verified: true;
  first_name: string;
  transactions: Record<string, unknown>[];
  tickets: Record<string, unknown>[];
  kyc_documents: Record<string, unknown>[];
}

export interface VoiceStore {
  startCall(callSid: string, tenantId: string, phone: string | null): Promise<void>;
  startOtp(callSid: string): Promise<{ phone: string; code: string } | null>;
  verifyOtp(callSid: string, code: string): Promise<'VERIFIED' | 'WRONG' | 'LOCKED'>;
  /** null = this call is not verified. */
  accountContext(callSid: string): Promise<AccountContext | null>;
  logTurn(callSid: string, event: CallEvent): Promise<void>;
  finishCall(callSid: string, outcome: CallOutcome, createTicket: boolean): Promise<{ ticketId: string | null }>;
}

const DB_TIMEOUT_MS = 2_500; // Twilio waits ~15 s in total

/** null when VOICE_DB_SECRET is not set: the agent then answers policy questions only. */
export function defaultVoiceStore(): VoiceStore | null {
  const secret = (process.env.VOICE_DB_SECRET || '').trim();
  if (!secret) return null;

  const call = async (fn: string, args: Record<string, unknown>): Promise<any> => {
    const { data, error } = await anonClient()
      .rpc(fn, { p_secret: secret, ...args })
      .abortSignal(AbortSignal.timeout(DB_TIMEOUT_MS));
    if (error) throw new Error(`${fn} failed: ${error.message}`);
    return data;
  };

  return {
    async startCall(callSid, tenantId, phone) {
      await call('voice_start_call', { p_call_sid: callSid, p_tenant_id: tenantId, p_phone: phone });
    },
    async startOtp(callSid) {
      const r = await call('voice_start_otp', { p_call_sid: callSid });
      return r?.status === 'READY' ? { phone: String(r.phone), code: String(r.code) } : null;
    },
    async verifyOtp(callSid, code) {
      const r = await call('voice_verify_otp', { p_call_sid: callSid, p_code: code });
      return r?.status === 'VERIFIED' || r?.status === 'WRONG' ? r.status : 'LOCKED';
    },
    async accountContext(callSid) {
      const r = await call('voice_account_context', { p_call_sid: callSid });
      return r?.verified === true ? (r as AccountContext) : null;
    },
    async logTurn(callSid, event) {
      await call('voice_log_turn', { p_call_sid: callSid, p_event: event });
    },
    async finishCall(callSid, outcome, createTicket) {
      const r = await call('voice_finish_call', { p_call_sid: callSid, p_outcome: outcome, p_create_ticket: createTicket });
      return { ticketId: typeof r?.ticket_id === 'string' ? r.ticket_id : null };
    },
  };
}

const NUMBER_WORD = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple)';
const SPOKEN_NUMBER = new RegExp(`\\b${NUMBER_WORD}(?:[\\s,-]+${NUMBER_WORD}){2,}\\b`, 'gi');

/** Removes card numbers, PINs and codes a caller may say before the words are stored. */
export function redact(speech: string): string {
  return speech
    .replace(SPOKEN_NUMBER, '[number removed]')
    .replace(/\d(?:[\s-]*\d){2,}/g, '[number removed]')
    .slice(0, 200);
}
