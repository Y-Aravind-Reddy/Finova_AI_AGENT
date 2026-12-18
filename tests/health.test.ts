import { readFileSync } from 'node:fs';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, parseAllowedOrigins } from '../src/app.ts';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

afterEach(() => {
  delete process.env.ALLOWED_ORIGINS;
});

describe('GET /health', () => {
  it('returns 200 with status and version, without auth', async () => {
    const res = await request(createApp()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', version: pkg.version });
  });

  it('does not expose the x-powered-by header', async () => {
    const res = await request(createApp()).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('app basics', () => {
  it('returns JSON 404 for unknown routes', async () => {
    const res = await request(createApp()).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not Found' });
  });

  it('returns 400 for malformed JSON', async () => {
    const res = await request(createApp()).post('/anything').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
  });

  it('returns 413 for bodies over 1 MB', async () => {
    const big = JSON.stringify({ x: 'a'.repeat(1_100_000) });
    const res = await request(createApp()).post('/anything').set('Content-Type', 'application/json').send(big);
    expect(res.status).toBe(413);
  });
});

describe('CORS', () => {
  it('parses ALLOWED_ORIGINS (trims, drops trailing slash and blanks)', () => {
    expect(parseAllowedOrigins(' https://a.com/ ,, https://b.com ')).toEqual(['https://a.com', 'https://b.com']);
  });

  it('allows a listed origin', async () => {
    process.env.ALLOWED_ORIGINS = 'https://finova.example.com';
    const res = await request(createApp()).get('/health').set('Origin', 'https://finova.example.com');
    expect(res.headers['access-control-allow-origin']).toBe('https://finova.example.com');
  });

  it('does not allow an unlisted origin', async () => {
    process.env.ALLOWED_ORIGINS = 'https://finova.example.com';
    const res = await request(createApp()).get('/health').set('Origin', 'https://evil.example.com');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows no browser origin when ALLOWED_ORIGINS is empty', async () => {
    const res = await request(createApp()).get('/health').set('Origin', 'https://finova.example.com');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
