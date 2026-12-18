import { adminClient } from '../lib/supabase.ts';

/**
 * Jobs talk to the database ONLY through the SECURITY DEFINER functions in
 * supabase/migrations/20261218090000_jobs_and_cron.sql (granted to service_role).
 * Those functions do the claiming (FOR UPDATE SKIP LOCKED + lease), so two runs
 * of the same job never handle the same row.
 *
 * Tests pass a fake JobRpc instead of the real service-role client.
 */
export type JobRpc = <T = unknown>(fn: string, args?: Record<string, unknown>) => Promise<T>;

export class JobDbError extends Error {
  constructor(fn: string, message: string) {
    super(`${fn}: ${message}`);
    this.name = 'JobDbError';
  }
}

/** Service-role RPC caller. Throws JobDbError on a database error. */
export const serviceRpc: JobRpc = async <T>(fn: string, args: Record<string, unknown> = {}) => {
  const { data, error } = await adminClient().rpc(fn, args);
  if (error) throw new JobDbError(fn, error.message);
  return data as T;
};

/** India business day (Asia/Kolkata, UTC+5:30, no DST) as YYYY-MM-DD, shifted by `offsetDays`. */
export function istDate(offsetDays = 0, now = new Date()): string {
  const ist = new Date(now.getTime() + 5.5 * 3600_000 + offsetDays * 86_400_000);
  return ist.toISOString().slice(0, 10);
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}
