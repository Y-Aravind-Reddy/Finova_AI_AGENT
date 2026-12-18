import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * CLAUDE.md rule 3: the service role key is used ONLY in src/jobs/*.
 * Fails if any other source file uses adminClient() or reads the key directly.
 */
const SRC = fileURLToPath(new URL('../src', import.meta.url));
const ALLOWED_DEFINITION = ['lib', 'supabase.ts'].join(sep);

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
}

describe('service role isolation', () => {
  it('only src/jobs/* (and its definition in lib/supabase.ts) use the service role', () => {
    const offenders = tsFiles(SRC)
      .map((file) => relative(SRC, file))
      .filter((rel) => rel !== ALLOWED_DEFINITION && !rel.startsWith(`jobs${sep}`))
      .filter((rel) => /\badminClient\b|SUPABASE_SERVICE_ROLE_KEY/.test(readFileSync(join(SRC, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
