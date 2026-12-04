import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalEpc } from '../../src/domain/epcis.js';
import { hasDb, uid } from '../helpers/db.js';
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
const rcaExample = JSON.parse(readFileSync(join(FIX, 'rca-example.json'), 'utf8')) as {
  problem: { eventIDs: string[] };
  whys: { eventIDs: string[] }[];
};

type Chain = {
  depth: number;
  kind: string;
  evidence: string[];
  answer?: string;
  actions?: unknown[];
}[];

describe.skipIf(!hasDb)('RCA 5 porqués y recorrido del grafo', () => {
  let t: TestApp;
  let c: TestClient;
  let ids: string[];
  // EPCs únicos por ejecución para que el recorrido no mezcle datos de otras pruebas
  const tag = uid('R')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(-10);
  const mezcla = `urn:epc:id:sgtin:0614141.307346.${tag}MZ`;
  const sscc = `urn:epc:id:sscc:0614141.${String(Date.now()).slice(-10)}`;

  beforeAll(async () => {
    t = makeTestApp();
    c = await createClient(['capture:write', 'events:read', 'rca:write', 'rca:read']);
    const text = JSON.stringify(hospital)
      .replaceAll('urn:epc:id:sgtin:0614141.107346.V000', `urn:epc:id:sgtin:0614141.107346.${tag}V`)
      .replaceAll('urn:epc:id:sgtin:0614141.307346.MEZCLA-0001', mezcla)
      .replaceAll('urn:epc:id:sscc:0614141.1234567890', sscc);
    const doc = withUniqueIds(JSON.parse(text) as Record<string, unknown>, uid('rca')) as {
      epcisBody: { eventList: { eventID: string }[] };
    };
    ids = doc.epcisBody.eventList.map((e) => e.eventID);
    const res = await t.app.request('/capture', {
      method: 'POST',
      headers: { ...ld, ...c.headers },
      body: JSON.stringify(doc),
    });
    expect(res.status).toBe(202);
    await t.flush();
  });
  afterAll(() => t.close());

  const post = (body: unknown, client = c) =>
    t.app.request('/rca', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...client.headers },
      body: JSON.stringify(body),
    });

  const example = () => {
    const ex = structuredClone(rcaExample);
    ex.problem.eventIDs = [ids[5]!]; // dispensación
    ex.whys[0]!.eventIDs = [ids[3]!]; // preparación (transformación)
    ex.whys[3]!.eventIDs = [ids[0]!, ids[2]!]; // alta del lote y recepción
    return ex;
  };

  it('POST /rca crea el análisis y GET /rca/{id}/chain devuelve la cadena ordenada', async () => {
    const res = await post(example());
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(res.headers.get('location')).toBe(`/rca/${id}`);

    const chainRes = await t.app.request(`/rca/${id}/chain`, { headers: c.headers });
    expect(chainRes.status).toBe(200);
    const { chain } = (await chainRes.json()) as { chain: Chain };
    expect(chain.map((x) => [x.depth, x.kind])).toEqual([
      [0, 'Problem'],
      [1, 'Why'],
      [2, 'Why'],
      [3, 'Why'],
      [4, 'Why'],
      [5, 'Why'],
      [6, 'RootCause'],
    ]);
    expect(chain[0]!.evidence).toEqual([ids[5]]);
    expect(chain[1]!.evidence).toEqual([ids[3]]);
    expect(chain[4]!.evidence).toEqual([ids[0], ids[2]].sort());
    expect(chain[6]!.actions).toHaveLength(2);

    const full = await t.app.request(`/rca/${id}`, { headers: c.headers });
    const body = (await full.json()) as {
      title: string;
      whys: unknown[];
      rootCause: { description: string };
      sourceSystem: string;
    };
    expect(body.title).toBe('Mezcla IV preparada con un vial caducado');
    expect(body.whys).toHaveLength(5);
    expect(body.rootCause.description).toMatch(/caducidad/);
    expect(body.sourceSystem).toBe(c.sourceSystem);
  });

  it('evidencia inexistente → 422; datos de paciente → 422; demasiados porqués → 422', async () => {
    const ex = example();
    ex.whys[1]!.eventIDs = ['urn:uuid:no-existe'];
    expect((await post(ex)).status).toBe(422);
    expect(
      (await post({ ...example(), problem: { ...example().problem, patientId: 'x' } })).status,
    ).toBe(422);
    const many = example() as { whys: unknown[] };
    many.whys = Array.from({ length: 11 }, (_, i) => ({ answer: `A${i}` }));
    expect((await post(many)).status).toBe(422);
  });

  it('otro cliente no puede usar como evidencia ni leer el análisis (404)', async () => {
    const res = await post(example());
    const { id } = (await res.json()) as { id: string };
    const other = await createClient(['rca:write', 'rca:read']);
    expect((await t.app.request(`/rca/${id}`, { headers: other.headers })).status).toBe(404);
    expect((await post(example(), other)).status).toBe(422);
  });

  it('RCA embebido en un evento EPCIS como extensión con namespace propio', async () => {
    const ns = 'https://trazabilidad.example/ns/rca#';
    const doc = withUniqueIds({
      ...hospital,
      '@context': ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld', { rca: ns }],
      epcisBody: {
        eventList: [
          {
            type: 'ObjectEvent',
            eventTime: '2026-11-30T13:00:00.000-06:00',
            eventTimeZoneOffset: '-06:00',
            epcList: [mezcla],
            action: 'OBSERVE',
            bizStep: 'inspecting',
            disposition: 'non_conformant',
            'rca:analysis': {
              title: 'Hallazgo en inspección',
              problem: { description: 'Etiqueta de mezcla sin caducidad' },
              whys: [{ answer: 'La impresora no tenía plantilla actualizada' }],
              rootCause: { description: 'Gestión de plantillas manual' },
            },
          },
        ],
      },
    }) as { epcisBody: { eventList: { eventID: string }[] } };
    const res = await t.app.request('/capture', {
      method: 'POST',
      headers: { ...ld, ...c.headers },
      body: JSON.stringify(doc),
    });
    expect(res.status).toBe(202);
    await t.flush();
    const job = (await (
      await t.app.request(res.headers.get('location')!, { headers: c.headers })
    ).json()) as { success: boolean };
    expect(job.success).toBe(true);
    const [row] = await t.sql<{ id: string }[]>`
      select r.id from epcis.rca_analyses r where r.title = 'Hallazgo en inspección' and r.source_system = ${c.sourceSystem}`;
    const chain = (await (
      await t.app.request(`/rca/${row!.id}/chain`, { headers: c.headers })
    ).json()) as { chain: Chain };
    expect(chain.chain[0]!.evidence).toEqual([doc.epcisBody.eventList[0]!.eventID]);
  });

  it('RCA embebido inválido → 400 en la captura', async () => {
    const doc = withUniqueIds({
      ...hospital,
      '@context': [
        'https://ref.gs1.org/standards/epcis/epcis-context.jsonld',
        { rca: 'https://trazabilidad.example/ns/rca#' },
      ],
      epcisBody: {
        eventList: [
          {
            type: 'ObjectEvent',
            eventTime: '2026-11-30T13:00:00Z',
            eventTimeZoneOffset: '+00:00',
            epcList: [],
            action: 'OBSERVE',
            'rca:analysis': { title: 'x' },
          },
        ],
      },
    });
    const res = await t.app.request('/capture', {
      method: 'POST',
      headers: { ...ld, ...c.headers },
      body: JSON.stringify(doc),
    });
    expect(res.status).toBe(400);
  });

  it('trace backward desde la mezcla: bomba (asociación), vial y solución (transformación), SSCC', async () => {
    const res = await t.app.request(
      `/epcs/${encodeURIComponent(mezcla)}/trace?direction=backward&depth=5`,
      { headers: c.headers },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { nodes: { epc: string; depth: number; via: string }[] };
    const at = (d: number) =>
      body.nodes
        .filter((n) => n.depth === d)
        .map((n) => `${n.via}:${n.epc}`)
        .sort();
    expect(at(1)).toEqual(
      [
        'CHILD_OF:https://id.gs1.org/8004/0614141BOMBA-07',
        'TRANSFORMATION:https://id.gs1.org/01/20614141073461/10/SSF-0425',
        `TRANSFORMATION:https://id.gs1.org/01/10614141073464/21/${tag}V1`,
      ].sort(),
    );
    expect(at(2)).toEqual([`CHILD_OF:${canonicalEpc(sscc)}`]);
  });

  it('trace forward desde el SSCC llega a los viales y a la mezcla', async () => {
    const res = await t.app.request(
      `/epcs/${encodeURIComponent(sscc)}/trace?direction=forward&depth=4`,
      { headers: c.headers },
    );
    const body = (await res.json()) as { nodes: { epc: string; depth: number }[] };
    const epcs = body.nodes.map((n) => n.epc);
    expect(epcs).toEqual(
      expect.arrayContaining([
        `https://id.gs1.org/01/10614141073464/21/${tag}V1`,
        `https://id.gs1.org/01/30614141073468/21/${tag}MZ`,
      ]),
    );
    expect(body.nodes.find((n) => n.epc.endsWith(`${tag}MZ`))?.depth).toBe(2);
  });

  it('profundidad > GRAPH_MAX_DEPTH → 400; otro sistema no ve el recorrido', async () => {
    expect(
      (
        await t.app.request(`/epcs/${encodeURIComponent(mezcla)}/trace?depth=99`, {
          headers: c.headers,
        })
      ).status,
    ).toBe(400);
    const other = await createClient(['events:read']);
    const res = await t.app.request(`/epcs/${encodeURIComponent(mezcla)}/trace`, {
      headers: other.headers,
    });
    const body = (await res.json()) as { nodes: { depth: number }[] };
    expect(body.nodes.filter((n) => n.depth > 0)).toEqual([]);
  });
});
