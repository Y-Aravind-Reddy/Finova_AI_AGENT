import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Tiny in-memory stand-in for the parts of supabase-js the agents use:
 * from().select().eq/neq/in/gte().order().limit().maybeSingle()/single(), insert(), update(), rpc().
 * Filters really apply to the rows, and every query is logged so tests can assert
 * that a tool filtered by tenant / user.
 */
type Row = Record<string, unknown>;
type Filter = { op: 'eq' | 'neq' | 'in' | 'gte' | 'lte' | 'lt' | 'ilike'; col: string; val: unknown };

export interface QueryLog {
  table: string;
  action: 'select' | 'insert' | 'update';
  filters: Filter[];
  payload?: unknown;
}

export function fakeSupabase(
  tables: Record<string, Row[]> = {},
  rpcs: Record<string, (args: Record<string, unknown>) => unknown> = {},
) {
  const log: QueryLog[] = [];
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  let nextId = 1;

  function builder(table: string) {
    const entry: QueryLog = { table, action: 'select', filters: [] };
    log.push(entry);
    let orderCol: string | null = null;
    let ascending = true;
    let max = Infinity;
    let single: 'single' | 'maybe' | null = null;
    let inserted: Row[] | null = null;
    let head = false;

    const run = () => {
      if (entry.action === 'insert') {
        const list = inserted ?? [];
        return single ? { data: list[0] ?? null, error: null } : { data: list, error: null };
      }
      let rows = (tables[table] ?? []).filter((r) =>
        entry.filters.every((f) => {
          const v = r[f.col];
          if (f.op === 'eq') return v === f.val;
          if (f.op === 'neq') return v !== f.val;
          if (f.op === 'in') return (f.val as unknown[]).includes(v);
          if (f.op === 'ilike') return String(v).toLowerCase().includes(String(f.val).replaceAll('%', '').toLowerCase());
          if (v === null || v === undefined) return false; // SQL: NULL never matches a comparison
          if (f.op === 'lte') return String(v) <= String(f.val);
          if (f.op === 'lt') return String(v) < String(f.val);
          return String(v) >= String(f.val);
        }),
      );
      if (entry.action === 'update') {
        rows.forEach((r) => Object.assign(r, entry.payload));
        return { data: null, error: null };
      }
      if (head) return { data: null, count: rows.length, error: null };
      if (orderCol) {
        const c = orderCol;
        rows = [...rows].sort((a, b) => (String(a[c]) < String(b[c]) ? -1 : 1) * (ascending ? 1 : -1));
      }
      rows = rows.slice(0, max);
      if (single === 'maybe') return { data: rows[0] ?? null, error: null };
      if (single === 'single') return rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: 'no rows' } };
      return { data: rows, error: null };
    };

    const q: any = {
      select: (_cols?: string, opts?: { head?: boolean }) => ((head = opts?.head === true), q),
      eq: (col: string, val: unknown) => (entry.filters.push({ op: 'eq', col, val }), q),
      neq: (col: string, val: unknown) => (entry.filters.push({ op: 'neq', col, val }), q),
      in: (col: string, val: unknown[]) => (entry.filters.push({ op: 'in', col, val }), q),
      gte: (col: string, val: unknown) => (entry.filters.push({ op: 'gte', col, val }), q),
      lte: (col: string, val: unknown) => (entry.filters.push({ op: 'lte', col, val }), q),
      lt: (col: string, val: unknown) => (entry.filters.push({ op: 'lt', col, val }), q),
      ilike: (col: string, val: unknown) => (entry.filters.push({ op: 'ilike', col, val }), q),
      order: (col: string, opts?: { ascending?: boolean }) => ((orderCol = col), (ascending = opts?.ascending ?? true), q),
      limit: (n: number) => ((max = n), q),
      maybeSingle: () => ((single = 'maybe'), q),
      single: () => ((single = 'single'), q),
      insert: (payload: Row | Row[]) => {
        entry.action = 'insert';
        entry.payload = payload;
        inserted = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ id: `id-${nextId++}`, ...r }));
        (tables[table] ??= []).push(...inserted);
        return q;
      },
      update: (payload: Row) => ((entry.action = 'update'), (entry.payload = payload), q),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
    };
    return q;
  }

  const client = {
    from: (table: string) => builder(table),
    rpc: async (fn: string, args: Record<string, unknown> = {}) => {
      rpcCalls.push({ fn, args });
      const h = rpcs[fn];
      if (!h) return { data: null, error: { message: `function ${fn} not found` } };
      try {
        return { data: await h(args), error: null };
      } catch (err) {
        return { data: null, error: { message: (err as Error).message } };
      }
    },
  };

  return { client: client as unknown as SupabaseClient, log, rpcCalls, tables };
}
