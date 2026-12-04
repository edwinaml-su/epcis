import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK } from 'jose';
import { hasDb } from '../helpers/db.js';
import { createClient, makeTestApp, type TestApp } from '../helpers/app.js';

const ISS = 'https://auth.test.example/auth/v1';
const AUD = 'authenticated';

describe.skipIf(!hasDb)('autenticación: API keys y JWT', () => {
  let t: TestApp;
  let privateKey: CryptoKey;
  let otherKey: CryptoKey;

  beforeAll(async () => {
    const kp = await generateKeyPair('RS256');
    privateKey = kp.privateKey;
    otherKey = (await generateKeyPair('RS256')).privateKey;
    const jwk: JWK = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    t = makeTestApp(
      { JWKS_URL: 'https://auth.test.example/jwks.json', JWT_ISSUER: ISS, JWT_AUDIENCE: AUD },
      { jwks: createLocalJWKSet({ keys: [jwk] }) },
    );
  });
  afterAll(() => t.close());

  const token = (
    claims: Record<string, unknown> = {},
    opts: { key?: CryptoKey; exp?: string; aud?: string; iss?: string; nbf?: string } = {},
  ) => {
    const jwt = new SignJWT({ scope: 'events:read', source_systems: ['HIS-JWT'], ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setSubject('user-123')
      .setIssuer(opts.iss ?? ISS)
      .setAudience(opts.aud ?? AUD)
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? '5m');
    if (opts.nbf) jwt.setNotBefore(opts.nbf);
    return jwt.sign(opts.key ?? privateKey);
  };
  const call = (headers: Record<string, string>) => t.app.request('/events', { headers });

  it('JWT válido con scope → 200', async () => {
    expect((await call({ Authorization: `Bearer ${await token()}` })).status).toBe(200);
  });

  it('scopes desde app_metadata de Supabase', async () => {
    const tk = await token({
      scope: undefined,
      app_metadata: { scopes: ['events:read'], source_systems: ['X'] },
    });
    expect((await call({ Authorization: `Bearer ${tk}` })).status).toBe(200);
  });

  it.each([
    ['audiencia incorrecta', { aud: 'otra' }],
    ['emisor incorrecto', { iss: 'https://malo.example' }],
    ['expirado', { exp: '-10m' }],
    ['aún no válido (nbf)', { nbf: '10m' }],
  ])('JWT %s → 401', async (_n, opts) => {
    expect((await call({ Authorization: `Bearer ${await token({}, opts)}` })).status).toBe(401);
  });

  it('JWT firmado con otra clave → 401', async () => {
    expect(
      (await call({ Authorization: `Bearer ${await token({}, { key: otherKey })}` })).status,
    ).toBe(401);
  });

  it('alg none y HS256 → 401', async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const payload = b64({ sub: 'x', iss: ISS, aud: AUD, exp: now + 300, scope: 'admin' });
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${payload}.`;
    expect((await call({ Authorization: `Bearer ${none}` })).status).toBe(401);
    const hs = await new SignJWT({ scope: 'admin' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('x')
      .setIssuer(ISS)
      .setAudience(AUD)
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('a'.repeat(32)));
    expect((await call({ Authorization: `Bearer ${hs}` })).status).toBe(401);
  });

  it('JWT sin el scope requerido → 403', async () => {
    expect(
      (await call({ Authorization: `Bearer ${await token({ scope: 'rca:read' })}` })).status,
    ).toBe(403);
  });

  it('API key: válida 200; revocada, expirada, inactiva o mal formada → 401', async () => {
    const ok = await createClient(['events:read']);
    expect((await call(ok.headers)).status).toBe(200);
    for (const opts of [
      { revoked: true },
      { expiresAt: new Date(Date.now() - 1000) },
      { active: false },
    ]) {
      const c = await createClient(['events:read'], opts);
      expect((await call(c.headers)).status, JSON.stringify(opts)).toBe(401);
    }
    expect((await call({ 'X-API-Key': 'epk_nope' })).status).toBe(401);
    // key bien formada con prefijo real pero secreto distinto
    const forged = ok.key.slice(0, 13) + 'A'.repeat(43);
    expect((await call({ 'X-API-Key': forged })).status).toBe(401);
  });

  it('API key y Bearer a la vez → 401', async () => {
    const ok = await createClient(['events:read']);
    expect((await call({ ...ok.headers, Authorization: `Bearer ${await token()}` })).status).toBe(
      401,
    );
  });

  it('actualiza last_used_at', async () => {
    const c = await createClient(['events:read']);
    await call(c.headers);
    await new Promise((r) => setTimeout(r, 50));
    const [row] = await t.sql<
      { last_used_at: Date | null }[]
    >`select last_used_at from epcis.api_clients where id = ${c.id}`;
    expect(row?.last_used_at).toBeInstanceOf(Date);
  });
});

describe('OpenAPI y /docs', () => {
  it('expone /openapi.json con todas las rutas y esquemas de seguridad fuera de producción', async () => {
    const { createApp } = await import('../../src/app.js');
    const { createLogger } = await import('../../src/lib/logger.js');
    const { testEnv } = await import('../helpers/env.js');
    const { createDepsFromSql } = await import('../../src/adapters/postgres/deps.js');
    const postgres = (await import('postgres')).default;
    const sql = postgres('postgresql://x:y@127.0.0.1:1/none', { max: 1 });
    const app = createApp({
      env: testEnv(),
      logger: createLogger('silent'),
      ...createDepsFromSql(sql),
    });
    const res = await app.request('/openapi.json');
    expect(res.status).toBe(200);
    const spec = (await res.json()) as {
      paths: Record<string, unknown>;
      components: { securitySchemes: Record<string, unknown> };
    };
    for (const p of [
      '/capture',
      '/capture/{captureID}',
      '/events',
      '/events/{eventID}',
      '/eventTypes',
      '/bizSteps',
      '/bizLocations',
      '/epcs/{epc}/events',
      '/epcs/{epc}/trace',
      '/queries',
      '/queries/{queryName}/events',
      '/rca',
      '/rca/{id}',
      '/rca/{id}/chain',
      '/health',
      '/health/db',
    ]) {
      expect(spec.paths, p).toHaveProperty([p]);
    }
    expect(Object.keys(spec.components.securitySchemes)).toEqual(['ApiKeyAuth', 'BearerAuth']);
    const docs = await app.request('/docs');
    expect(docs.status).toBe(200);
    expect(docs.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    await sql.end();
  });
});
