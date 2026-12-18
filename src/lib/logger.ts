/**
 * Minimal JSON-line logger (Render captures stdout/stderr).
 * Never pass tokens, keys or full message bodies as meta.
 */
type Level = 'debug' | 'info' | 'warn' | 'error';
type Meta = Record<string, unknown>;

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function minLevel(): number {
  if (process.env.NODE_ENV === 'test') return LEVEL_ORDER.error + 1; // silent in tests
  const raw = (process.env.LOG_LEVEL || 'info').toLowerCase() as Level;
  return LEVEL_ORDER[raw] ?? LEVEL_ORDER.info;
}

function write(level: Level, msg: string, meta?: Meta): void {
  if (LEVEL_ORDER[level] < minLevel()) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...meta });
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const logger = {
  debug: (msg: string, meta?: Meta) => write('debug', msg, meta),
  info: (msg: string, meta?: Meta) => write('info', msg, meta),
  warn: (msg: string, meta?: Meta) => write('warn', msg, meta),
  error: (msg: string, meta?: Meta) => write('error', msg, meta),
};
