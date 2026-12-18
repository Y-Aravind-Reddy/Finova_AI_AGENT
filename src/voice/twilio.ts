import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Twilio webhook helpers (no Twilio SDK needed).
 *
 * Signature: base64(HMAC-SHA1(authToken, fullUrl + each POST param name+value, sorted by name)),
 * sent in X-Twilio-Signature. https://www.twilio.com/docs/usage/security#validating-requests
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, unknown>): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + (params[key] == null ? '' : String(params[key])), url);
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

export function validTwilioSignature(
  authToken: string,
  signature: unknown,
  url: string,
  params: Record<string, unknown>,
): boolean {
  if (!authToken || typeof signature !== 'string' || !signature) return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ------------------------------------------------------------------ TwiML
export function xml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const LANG = 'en-IN';

export const say = (text: string) => `<Say language="${LANG}">${xml(text)}</Say>`;

/** Listen for the caller's next sentence, then POST it to `action`. */
export const gather = (action: string, prompt: string) =>
  `<Gather input="speech" action="${xml(action)}" method="POST" language="${LANG}" speechTimeout="auto" actionOnEmptyResult="true">${say(prompt)}</Gather>`;

export const dial = (number: string) => `<Dial>${xml(number)}</Dial>`;

export const hangup = () => '<Hangup/>';

export function twiml(...verbs: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${verbs.join('')}</Response>`;
}
