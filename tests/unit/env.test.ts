import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';

const base = {
  DATABASE_URL: 'postgresql://u:p@h:5432/db',
  API_KEY_PEPPER: 'x'.repeat(32),
};

describe('config/env', () => {
  it('aplica valores por defecto', () => {
    const env = loadEnv(base);
    expect(env.CAPTURE_MAX_BODY_BYTES).toBe(2 * 1024 * 1024);
    expect(env.CORS_ORIGINS).toEqual([]);
    expect(env.ENABLE_DOCS).toBe(false);
    expect(env.DATABASE_SSL).toBe('require');
  });

  it('falla si falta DATABASE_URL sin revelar valores', () => {
    expect(() => loadEnv({ API_KEY_PEPPER: 'secreto-'.repeat(5) })).toThrow(/DATABASE_URL/);
    try {
      loadEnv({ API_KEY_PEPPER: 'secreto-'.repeat(5) });
    } catch (e) {
      expect(String(e)).not.toContain('secreto-');
    }
  });

  it('exige pepper de 32+ caracteres', () => {
    expect(() => loadEnv({ ...base, API_KEY_PEPPER: 'corto' })).toThrow(/API_KEY_PEPPER/);
  });

  it('prohíbe TLS deshabilitado y JWKS ausente en producción', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', DATABASE_SSL: 'disable' })).toThrow(
      /DATABASE_SSL[\s\S]*JWKS_URL/,
    );
  });

  it('rechaza algoritmos none/HS*', () => {
    expect(() =>
      loadEnv({
        ...base,
        JWKS_URL: 'https://x.example/jwks.json',
        JWT_ISSUER: 'i',
        JWT_AUDIENCE: 'a',
        JWT_ALGORITHMS: 'RS256,HS256',
      }),
    ).toThrow(/JWT_ALGORITHMS/);
  });
});
