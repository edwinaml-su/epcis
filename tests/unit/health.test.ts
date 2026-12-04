import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/lib/logger.js';
import { testEnv } from '../helpers/env.js';

const make = (ping: () => Promise<boolean>) =>
  createApp({ env: testEnv(), logger: createLogger('silent'), health: { pingDb: ping } });

describe('/health', () => {
  it('responde ok sin auth, con headers de seguridad y GS1', async () => {
    const res = await make(() => Promise.resolve(true)).request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(res.headers.get('strict-transport-security')).toContain('max-age=');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('gs1-epcis-version')).toBe('2.0.0');
    expect(res.headers.get('gs1-cbv-version')).toBe('2.0.0');
    expect(res.headers.get('x-request-id')).toBeTruthy();
  });

  it('/health/db solo dice ok/fail', async () => {
    expect(await (await make(() => Promise.resolve(true)).request('/health/db')).json()).toEqual({
      status: 'ok',
    });
    const res = await make(() =>
      Promise.reject(new Error('ECONNREFUSED 10.0.0.1:5432 password=xyz')),
    ).request('/health/db');
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('{"status":"fail"}');
  });

  it('rutas desconocidas sin auth → 401 en formato RFC 7807 (no revela qué existe)', async () => {
    const res = await make(() => Promise.resolve(true)).request('/nope');
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(res.headers.get('www-authenticate')).toContain('Bearer');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe(401);
    expect(body.requestId).toBeTruthy();
  });

  it('CORS: sin allowlist no devuelve Access-Control-Allow-Origin', async () => {
    const res = await make(() => Promise.resolve(true)).request('/health', {
      headers: { Origin: 'https://evil.example' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});
