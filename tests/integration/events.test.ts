import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasDb, uid } from '../helpers/db.js';
import {
  createClient,
  ld,
  makeTestApp,
  withUniqueIds,
  type TestApp,
  type TestClient,
} from '../helpers/app.js';

const hospital = JSON.parse(
  readFileSync(join(import.meta.dirname, '../fixtures/hospital-document.json'), 'utf8'),
) as Record<string, unknown>;

type QueryDoc = {
  type: string;
  '@context': unknown[];
  epcisBody: {
    queryResults: { queryName: string; resultsBody: { eventList: Record<string, unknown>[] } };
  };
};

describe.skipIf(!hasDb)('consultas EPCIS 2.0', () => {
  let t: TestApp;
  let w: TestClient;
  let r: TestClient;
  let ids: string[];

  beforeAll(async () => {
    t = makeTestApp({ MAX_PER_PAGE: '50' });
    w = await createClient(['capture:write']);
    r = await createClient(['events:read', 'queries:write'], { sourceSystems: [w.sourceSystem] });
    const doc = withUniqueIds(hospital, uid('q')) as {
      epcisBody: { eventList: { eventID: string }[] };
    };
    ids = doc.epcisBody.eventList.map((e) => e.eventID);
    const res = await t.app.request('/capture', {
      method: 'POST',
      headers: { ...ld, ...w.headers },
      body: JSON.stringify(doc),
    });
    expect(res.status).toBe(202);
    await t.flush();
  });
  afterAll(() => t.close());

  const get = async (path: string, client = r) => {
    const res = await t.app.request(path, { headers: client.headers });
    return { res, body: (await res.json()) as QueryDoc & Record<string, unknown> };
  };
  const eventIds = (d: QueryDoc) =>
    d.epcisBody.queryResults.resultsBody.eventList.map((e) => String(e.eventID));

  it('GET /events devuelve EPCISQueryDocument JSON-LD con @context de extensiones', async () => {
    const { res, body } = await get('/events?perPage=50');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/ld+json');
    expect(body.type).toBe('EPCISQueryDocument');
    expect(eventIds(body)).toEqual(expect.arrayContaining(ids));
    expect(body['@context']).toContainEqual({ hosp: 'https://trazabilidad.example/ns/hospital/' });
  });

  it('filtra por eventType', async () => {
    const { body } = await get('/events?eventType=TransformationEvent');
    expect(eventIds(body)).toEqual([ids[3]]);
  });

  it('EQ_bizStep acepta forma corta, URN o URI web', async () => {
    for (const v of [
      'packing',
      'urn:epcglobal:cbv:bizstep:packing',
      'https://ref.gs1.org/cbv/BizStep-packing',
    ]) {
      const { body } = await get(`/events?EQ_bizStep=${encodeURIComponent(v)}`);
      expect(eventIds(body), v).toEqual([ids[1]]);
    }
  });

  it('EQ_disposition y GE/LT_eventTime', async () => {
    const { body } = await get('/events?EQ_disposition=dispensed');
    expect(eventIds(body)).toEqual([ids[5]]);
    const range = await get(
      `/events?GE_eventTime=${encodeURIComponent('2026-11-30T10:00:00-06:00')}&LT_eventTime=${encodeURIComponent('2026-11-30T11:30:00-06:00')}`,
    );
    expect(eventIds(range.body)).toEqual([ids[2], ids[3]]);
  });

  it('EQ_bizLocation con SGLN o Digital Link equivalente', async () => {
    const a = await get(
      `/events?EQ_bizLocation=${encodeURIComponent('urn:epc:id:sgln:0614141.00001.0')}`,
    );
    const b = await get(
      `/events?EQ_bizLocation=${encodeURIComponent('https://id.gs1.org/414/0614141000012')}`,
    );
    expect(eventIds(a.body)).toEqual([ids[0], ids[1]]);
    expect(eventIds(b.body)).toEqual(eventIds(a.body));
  });

  it('MATCH_epc (URN o DL) y valores múltiples con |', async () => {
    const urn = 'urn:epc:id:sgtin:0614141.107346.V0002';
    const dl = 'https://id.gs1.org/01/10614141073464/21/V0002';
    expect(eventIds((await get(`/events?MATCH_epc=${encodeURIComponent(urn)}`)).body)).toEqual([
      ids[0],
      ids[1],
    ]);
    expect(eventIds((await get(`/events?MATCH_epc=${encodeURIComponent(dl)}`)).body)).toEqual([
      ids[0],
      ids[1],
    ]);
    const multi = await get(
      `/events?eventType=${encodeURIComponent('AggregationEvent|AssociationEvent')}`,
    );
    expect(eventIds(multi.body)).toEqual([ids[1], ids[4]]);
  });

  it('paginación con perPage y nextPageToken (Link rel=next)', async () => {
    const seen: string[] = [];
    let url: string | null = '/events?perPage=2';
    let pages = 0;
    while (url && pages < 10) {
      const { res, body } = await get(url);
      seen.push(...eventIds(body));
      const link = res.headers.get('link');
      url = link ? /<([^>]+)>/.exec(link)![1]! : null;
      pages++;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(ids);
  });

  it('perPage por encima del máximo → 413; token manipulado → 400', async () => {
    expect((await get('/events?perPage=51')).res.status).toBe(413);
    expect((await get('/events?nextPageToken=no-es-un-token')).res.status).toBe(400);
  });

  it('GET /events/{eventID} y 404', async () => {
    const { res, body } = await get(`/events/${encodeURIComponent(ids[3]!)}`);
    expect(res.status).toBe(200);
    expect(body.type).toBe('TransformationEvent');
    expect((await get('/events/urn:uuid:no-existe')).res.status).toBe(404);
  });

  it('/eventTypes, /bizSteps, /bizLocations', async () => {
    expect((await get('/eventTypes')).body.member).toContain('AssociationEvent');
    expect((await get('/bizSteps')).body.member).toEqual(
      expect.arrayContaining([
        'commissioning',
        'packing',
        'receiving',
        'assembling',
        'installing',
        'dispensing',
      ]),
    );
    expect((await get('/bizLocations')).body.member).toEqual(
      expect.arrayContaining([
        'https://id.gs1.org/414/0614141000012',
        'https://id.gs1.org/414/0614141000036',
      ]),
    );
  });

  it('GET /epcs/{epc}/events incluye agregación y transformación', async () => {
    const { body } = await get(
      `/epcs/${encodeURIComponent('urn:epc:id:sgtin:0614141.107346.V0001')}/events`,
    );
    expect(eventIds(body)).toEqual([ids[0], ids[1], ids[3]]);
  });

  it('consultas con nombre: POST /queries, GET /queries, GET /queries/{name}/events', async () => {
    const name = uid('preparaciones');
    const create = await t.app.request('/queries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...r.headers },
      body: JSON.stringify({
        name,
        query: {
          eventType: ['TransformationEvent'],
          EQ_bizLocation: ['urn:epc:id:sgln:0614141.00003.0'],
        },
      }),
    });
    expect(create.status).toBe(201);
    expect(create.headers.get('location')).toBe(`/queries/${name}`);
    const dup = await t.app.request('/queries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...r.headers },
      body: JSON.stringify({ name, query: {} }),
    });
    expect(dup.status).toBe(409);
    const list = await t.app.request('/queries', { headers: r.headers });
    expect(((await list.json()) as { name: string }[]).map((q) => q.name)).toContain(name);
    const run = await get(`/queries/${name}/events`);
    expect(run.body.epcisBody.queryResults.queryName).toBe(name);
    expect(eventIds(run.body)).toEqual([ids[3]]);
  });

  it('proyección al grafo: OBSERVED, AT_LOCATION, CHILD_OF, INPUT_TO, OUTPUT_OF', async () => {
    const rows = await t.sql<{ type: string; n: number }[]>`
      select e.type, count(*)::int as n from epcis.edges e
      join epcis.nodes s on s.id = e.src join epcis.nodes d on d.id = e.dst
      where e.source_system = ${w.sourceSystem}
      group by e.type order by e.type`;
    const by = Object.fromEntries(rows.map((x) => [x.type, x.n]));
    expect(by.CHILD_OF).toBe(4); // 3 viales → SSCC, mezcla → bomba
    expect(by.INPUT_TO).toBe(2); // vial + solución salina
    expect(by.OUTPUT_OF).toBe(1);
    expect(by.AT_LOCATION).toBe(12);
    expect(by.OBSERVED).toBeGreaterThanOrEqual(13);
  });
});
