import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, PUBLIC_PATHS } from '../../src/app.js';
import { createDepsFromSql } from '../../src/adapters/postgres/deps.js';
import { createLogger } from '../../src/lib/logger.js';
import { connect, dbUrls, hasDb, uid } from '../helpers/db.js';
import { testEnv } from '../helpers/env.js';
import {
  createClient,
  ld,
  makeTestApp,
  PEPPER,
  withUniqueIds,
  type TestApp,
  type TestClient,
} from '../helpers/app.js';

const hospital = JSON.parse(
  readFileSync(join(import.meta.dirname, '../fixtures/hospital-document.json'), 'utf8'),
) as Record<string, unknown>;

/** Rutas registradas en la app (método + patrón), sin middlewares ni rutas públicas. */
function protectedRoutes(app: ReturnType<typeof createApp>) {
  const seen = new Set<string>();
  return app.routes
    .filter((r) => r.method !== 'ALL' && !r.path.includes('*') && !PUBLIC_PATHS.has(r.path))
    .map((r) => ({
      method: r.method,
      path: r.path
        .replace(':captureID', '00000000-0000-0000-0000-000000000000')
        .replace(':id', '00000000-0000-0000-0000-000000000000')
        .replace(/:[A-Za-z]+/g, 'x'),
    }))
    .filter((r) => {
      const k = `${r.method} ${r.path}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

describe.skipIf(!hasDb)('seguridad', () => {
  let t: TestApp;
  let a: TestClient;
  let b: TestClient;
  let aIds: string[];

  beforeAll(async () => {
    t = makeTestApp();
    a = await createClient(['capture:write', 'events:read', 'rca:read']);
    b = await createClient(['capture:write', 'events:read', 'rca:read']);
    const doc = withUniqueIds(hospital, uid('sec')) as {
      epcisBody: { eventList: { eventID: string }[] };
    };
    aIds = doc.epcisBody.eventList.map((e) => e.eventID);
    const res = await t.app.request('/capture', {
      method: 'POST',
      headers: { ...ld, ...a.headers },
      body: JSON.stringify(doc),
    });
    expect(res.status).toBe(202);
    await t.flush();
  });
  afterAll(() => t.close());

  it('ninguna ruta (salvo /health) queda sin autenticación: todas → 401', async () => {
    const routes = protectedRoutes(t.app);
    expect(routes.length).toBeGreaterThanOrEqual(14);
    for (const r of routes) {
      const res = await t.app.request(r.path, {
        method: r.method,
        headers: r.method === 'POST' ? ld : {},
        body: r.method === 'POST' ? '{}' : undefined,
      });
      expect(res.status, `${r.method} ${r.path}`).toBe(401);
    }
  });

  it('toda ruta protegida declara un scope: cliente sin scopes → 403', async () => {
    const none = await createClient([]);
    for (const r of protectedRoutes(t.app)) {
      const res = await t.app.request(r.path, {
        method: r.method,
        headers: { ...none.headers, ...(r.method === 'POST' ? ld : {}) },
        body: r.method === 'POST' ? '{}' : undefined,
      });
      expect(res.status, `${r.method} ${r.path}`).toBe(403);
    }
  });

  it('/health y /health/db no requieren auth', async () => {
    expect((await t.app.request('/health')).status).toBe(200);
    expect((await t.app.request('/health/db')).status).toBe(200);
  });

  it('el cliente B no ve eventos del cliente A (OWASP API1)', async () => {
    const list = await t.app.request('/events?perPage=500', { headers: b.headers });
    const body = (await list.json()) as {
      epcisBody: { queryResults: { resultsBody: { eventList: { eventID: string }[] } } };
    };
    const seen = body.epcisBody.queryResults.resultsBody.eventList.map((e) => e.eventID);
    expect(seen.filter((id) => aIds.includes(id))).toEqual([]);
    expect(
      (await t.app.request(`/events/${encodeURIComponent(aIds[0]!)}`, { headers: b.headers }))
        .status,
    ).toBe(404);
    expect(
      (await t.app.request(`/events/${encodeURIComponent(aIds[0]!)}`, { headers: a.headers }))
        .status,
    ).toBe(200);
    const byEpc = await t.app.request(
      `/epcs/${encodeURIComponent('urn:epc:id:sgtin:0614141.107346.V0001')}/events`,
      { headers: b.headers },
    );
    const epcBody = (await byEpc.json()) as typeof body;
    expect(
      epcBody.epcisBody.queryResults.resultsBody.eventList
        .map((e) => e.eventID)
        .filter((id) => aIds.includes(id)),
    ).toEqual([]);
  });

  it('inyección SQL en filtros y rutas no tiene efecto', async () => {
    const payloads = [
      "' or 1=1 --",
      "x'); drop table epcis.epcis_events; --",
      '"; select pg_sleep(5); --',
      '%27%20OR%20%271%27=%271',
    ];
    for (const p of payloads) {
      for (const param of ['EQ_bizStep', 'EQ_bizLocation', 'MATCH_epc', 'EQ_eventID']) {
        const res = await t.app.request(`/events?${param}=${encodeURIComponent(p)}`, {
          headers: a.headers,
        });
        expect(res.status, `${param}=${p}`).toBe(200);
        const body = (await res.json()) as {
          epcisBody: { queryResults: { resultsBody: { eventList: unknown[] } } };
        };
        expect(body.epcisBody.queryResults.resultsBody.eventList).toEqual([]);
      }
      expect(
        (await t.app.request(`/events/${encodeURIComponent(p)}`, { headers: a.headers })).status,
      ).toBe(404);
    }
    expect(
      (
        await t.app.request('/events?eventType=' + encodeURIComponent("ObjectEvent' OR '1'='1"), {
          headers: a.headers,
        })
      ).status,
    ).toBe(400);
    const [row] = await t.sql<{ n: number }[]>`select count(*)::int as n from epcis.epcis_events`;
    expect(row!.n).toBeGreaterThan(0);
  });

  it('body gigante → 413', async () => {
    const big = makeTestApp({ CAPTURE_MAX_BODY_BYTES: '2048' });
    const res = await big.app.request('/capture', {
      method: 'POST',
      headers: { ...ld, ...a.headers },
      body: 'x'.repeat(10_000),
    });
    expect(res.status).toBe(413);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    await big.close();
  });

  it('rate limit por API key → 429 con Retry-After', async () => {
    const rl = makeTestApp({ RATE_LIMIT_PER_MINUTE: '3', RATE_LIMIT_IP_PER_MINUTE: '1000' });
    const c = await createClient(['events:read']);
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 5; i++) {
      const res = await rl.app.request('/eventTypes', { headers: c.headers });
      statuses.push(res.status);
      if (res.status === 429) retryAfter = res.headers.get('retry-after');
    }
    expect(statuses.slice(0, 3)).toEqual([200, 200, 200]);
    expect(statuses[3]).toBe(429);
    expect(Number(retryAfter)).toBeGreaterThan(0);
    await rl.close();
  });

  it('rate limit por IP (antes de autenticar) frena fuerza bruta de keys', async () => {
    const rl = makeTestApp({ RATE_LIMIT_IP_PER_MINUTE: '2', TRUST_PROXY: 'true' });
    const ip = `203.0.113.${Math.floor(Math.random() * 250)}`;
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) {
      codes.push(
        (
          await rl.app.request('/events', {
            headers: { 'X-API-Key': 'epk_AAAAAAAA_' + 'B'.repeat(43), 'X-Forwarded-For': ip },
          })
        ).status,
      );
    }
    expect(codes).toEqual([401, 401, 429, 429]);
    await rl.close();
  });

  it('auditoría: registra quién, qué endpoint, resultado e IP, sin body', async () => {
    const [row] = await connect(dbUrls.admin)`
      select principal_id, method, path, status, outcome from epcis.audit_log
      where principal_id = ${a.id} and path = '/capture' and status = 202 order by id desc limit 1`;
    expect(row).toMatchObject({
      principal_id: a.id,
      method: 'POST',
      path: '/capture',
      status: 202,
      outcome: 'success',
    });
    const cols = await connect(dbUrls.admin)<{ column_name: string }[]>`
      select column_name from information_schema.columns where table_schema = 'epcis' and table_name = 'audit_log'`;
    expect(cols.map((c) => c.column_name)).not.toContain('body');
  });

  it('en producción: sin /docs ni /openapi.json, errores sin detalles internos', async () => {
    const sql = connect(dbUrls.app);
    const env = testEnv({
      NODE_ENV: 'production',
      DATABASE_URL: dbUrls.app!,
      DATABASE_SSL: 'require',
      API_KEY_PEPPER: PEPPER,
      JWKS_URL: 'https://auth.example/jwks.json',
      JWT_ISSUER: 'https://auth.example',
      JWT_AUDIENCE: 'authenticated',
    });
    const deps = createDepsFromSql(sql);
    const app = createApp({
      env,
      logger: createLogger('silent'),
      ...deps,
      events: Object.assign(Object.create(deps.events) as typeof deps.events, {
        query: () => Promise.reject(new Error('relation "epcis.secreto" at /srv/app/x.ts:42')),
      }),
    });
    expect((await app.request('/openapi.json')).status).toBe(404);
    expect((await app.request('/docs')).status).toBe(404);
    const c = await createClient(['events:read']);
    const res = await app.request('/events', { headers: c.headers });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toMatch(/secreto|\/srv|stack|relation/);
    expect(JSON.parse(text)).toMatchObject({ status: 500, title: 'Error interno' });
    await sql.end();
  });
});

describe('logs con redacción', () => {
  it('pino redacta credenciales y campos sensibles', async () => {
    const chunks: string[] = [];
    const { default: pino } = await import('pino');
    const { REDACT_PATHS } = await import('../../src/lib/logger.js');
    const log = pino(
      { redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } },
      { write: (s: string) => chunks.push(s) },
    );
    log.info({
      req: { headers: { authorization: 'Bearer abc', 'x-api-key': 'epk_x', cookie: 'c' } },
      data: { patientId: '123' },
    });
    const out = chunks.join('');
    expect(out).not.toMatch(/Bearer abc|epk_x|"123"/);
    expect(out).toContain('[REDACTED]');
  });
});

describe('regla de lint anti-concatenación de SQL', () => {
  it('detecta SQL armado con + o template sin tag, y permite sql`...`', async () => {
    const { ESLint } = await import('eslint');
    const { writeFileSync, rmSync } = await import('node:fs');
    const root = join(import.meta.dirname, '../..');
    const probe = join(root, 'src/__lint_probe__.ts');
    const header =
      'declare const id: string;\ndeclare const sql: { unsafe: (s: string) => void; raw: (s: string) => void };\n';
    const eslint = new ESLint({ cwd: root });
    const lint = async (code: string) => {
      writeFileSync(probe, `${header}${code}\nexport {};\n`);
      try {
        const [r] = await eslint.lintFiles([probe]);
        return r!.messages.filter((m) => m.ruleId === 'no-restricted-syntax');
      } finally {
        rmSync(probe, { force: true });
      }
    };
    for (const code of [
      "export const q = 'select * from t where id = ' + id;",
      'export const q = `select * from t where id = ${id}`;',
      "sql.unsafe('select 1');",
      "sql.raw('select 1');",
    ]) {
      expect((await lint(code)).length, code).toBeGreaterThan(0);
    }
    expect(
      await lint(
        'export const tag = (s: TemplateStringsArray, ...v: unknown[]) => ({ s, v });\nexport const q = tag`select * from t where id = ${id}`;',
      ),
    ).toEqual([]);
  });
});
