import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasDb } from '../helpers/db.js';
import {
  createClient,
  ld,
  makeTestApp,
  withUniqueIds,
  type TestApp,
  type TestClient,
} from '../helpers/app.js';

const FIX = join(import.meta.dirname, '../fixtures');
const hospital = JSON.parse(readFileSync(join(FIX, 'hospital-document.json'), 'utf8')) as Record<
  string,
  unknown
>;
const expectedHashes = readFileSync(join(FIX, 'hospital-document.hashes'), 'utf8')
  .trim()
  .split('\n');

describe.skipIf(!hasDb)('POST /capture y GET /capture/{id}', () => {
  let t: TestApp;
  let client: TestClient;
  let reader: TestClient;

  beforeAll(async () => {
    t = makeTestApp({ CAPTURE_MAX_BODY_BYTES: '65536', CAPTURE_MAX_EVENTS: '10' });
    client = await createClient(['capture:write', 'events:read']);
    // admin: los eventIDs calculados son globales y pueden existir de ejecuciones anteriores
    reader = await createClient(['events:read', 'admin']);
  });
  afterAll(() => t.close());

  const capture = (body: unknown, headers: Record<string, string> = client.headers) =>
    t.app.request('/capture', {
      method: 'POST',
      headers: { ...ld, ...headers },
      body: JSON.stringify(body),
    });

  const jobOf = async (res: Response) => {
    await t.flush();
    const loc = res.headers.get('location')!;
    const r = await t.app.request(loc, { headers: client.headers });
    return (await r.json()) as {
      captureID: string;
      running: boolean;
      success?: boolean;
      errors: unknown[];
    };
  };

  it('202 + Location, el job termina con éxito y calcula eventIDs canónicos', async () => {
    const res = await capture(hospital);
    expect(res.status).toBe(202);
    expect(res.headers.get('location')).toMatch(/^\/capture\/[0-9a-f-]{36}$/);
    expect(res.headers.get('gs1-epcis-version')).toBe('2.0.0');
    const job = await jobOf(res);
    expect(job).toMatchObject({ running: false, success: true, errors: [] });

    for (const id of expectedHashes) {
      const r = await t.app.request(`/events/${encodeURIComponent(id)}`, {
        headers: reader.headers,
      });
      expect(r.status, id).toBe(200);
      expect(r.headers.get('content-type')).toContain('application/ld+json');
      const ev = (await r.json()) as Record<string, unknown>;
      expect(ev.eventID).toBe(id);
      expect(ev.recordTime).toBeTruthy();
    }
  });

  it('idempotente por eventID: recapturar no duplica', async () => {
    const doc = withUniqueIds(hospital);
    await jobOf(await capture(doc));
    const again = await jobOf(await capture(doc));
    expect(again.success).toBe(true);
    const [row] = await t.sql<{ n: number }[]>`
      select count(*)::int as n from epcis.epcis_events
      where event_id like ${(doc as { epcisBody: { eventList: { eventID: string }[] } }).epcisBody.eventList[0]!.eventID.slice(0, -2) + '%'}`;
    expect(row!.n).toBe(6);
  });

  it('documento inválido → 400 problem+json con errores', async () => {
    const res = await capture({
      type: 'EPCISDocument',
      schemaVersion: '2.0',
      creationDate: 'x',
      epcisBody: { eventList: [{ type: 'ObjectEvent' }] },
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    const body = (await res.json()) as { errors: unknown[] };
    expect(body.errors.length).toBeGreaterThan(0);
  });

  it('JSON mal formado → 400', async () => {
    const res = await t.app.request('/capture', {
      method: 'POST',
      headers: { ...ld, ...client.headers },
      body: '{"type":',
    });
    expect(res.status).toBe(400);
  });

  it('campo de paciente → 422', async () => {
    const doc = withUniqueIds(hospital) as { epcisBody: { eventList: Record<string, unknown>[] } };
    doc.epcisBody.eventList[0]!['hosp:patientId'] = '12345';
    const res = await capture(doc);
    expect(res.status).toBe(422);
  });

  it('body > límite → 413', async () => {
    const doc = withUniqueIds(hospital) as { epcisBody: { eventList: Record<string, unknown>[] } };
    doc.epcisBody.eventList[0]!['hosp:relleno'] = 'x'.repeat(70_000);
    const res = await capture(doc);
    expect(res.status).toBe(413);
  });

  it('demasiados eventos → 413', async () => {
    const doc = withUniqueIds(hospital) as { epcisBody: { eventList: unknown[] } };
    doc.epcisBody.eventList = [...doc.epcisBody.eventList, ...doc.epcisBody.eventList];
    const res = await capture(doc);
    expect(res.status).toBe(413);
  });

  it('Content-Type no JSON → 415', async () => {
    const res = await t.app.request('/capture', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', ...client.headers },
      body: JSON.stringify(hospital),
    });
    expect(res.status).toBe(415);
  });

  it('X-Source-System no permitido → 403', async () => {
    const res = await capture(withUniqueIds(hospital), {
      ...client.headers,
      'X-Source-System': 'OTRO',
    });
    expect(res.status).toBe(403);
  });

  it('el job de otro cliente no es visible (404)', async () => {
    const res = await capture(withUniqueIds(hospital));
    await t.flush();
    const other = await createClient(['capture:write']);
    const r = await t.app.request(res.headers.get('location')!, { headers: other.headers });
    expect(r.status).toBe(404);
  });

  it('sin pgmq procesa en línea (job ya completado al responder)', async () => {
    const t2 = makeTestApp(
      {},
      {
        queue: {
          available: () => Promise.resolve(false),
          enqueue: () => Promise.reject(new Error('no')),
          read: () => Promise.resolve([]),
          ack: () => Promise.resolve(),
          archive: () => Promise.resolve(),
        },
      },
    );
    const res = await t2.app.request('/capture', {
      method: 'POST',
      headers: { ...ld, ...client.headers },
      body: JSON.stringify(withUniqueIds(hospital)),
    });
    expect(res.status).toBe(202);
    const r = await t2.app.request(res.headers.get('location')!, { headers: client.headers });
    expect(await r.json()).toMatchObject({ running: false, success: true });
    await t2.close();
  });
});
