import { describe, expect, it } from 'vitest';
import {
  extractEpcs,
  findForbiddenKeys,
  indexEvent,
  normalizeCbv,
} from '../../src/domain/epcis.js';
import { projectEvent } from '../../src/domain/graph-projection.js';
import {
  buildRcaGraph,
  findEmbeddedRca,
  formatChain,
  RcaInputSchema,
} from '../../src/domain/rca.js';

describe('dominio EPCIS', () => {
  it('normalizeCbv acepta URI web, URN y CURIE', () => {
    for (const v of [
      'shipping',
      'urn:epcglobal:cbv:bizstep:shipping',
      'https://ref.gs1.org/cbv/BizStep-shipping',
      'cbv:BizStep-shipping',
    ]) {
      expect(normalizeCbv('bizStep', v)).toBe('shipping');
    }
    expect(normalizeCbv('disposition', 'urn:epcglobal:cbv:disp:expired')).toBe('expired');
    expect(normalizeCbv('bizStep', 'https://hospital.example/pasos/doble-chequeo')).toBe(
      'https://hospital.example/pasos/doble-chequeo',
    );
  });

  it('extractEpcs canonicaliza y clasifica por campo', () => {
    const refs = extractEpcs({
      parentID: 'urn:epc:id:sscc:0614141.1234567890',
      childEPCs: ['urn:epc:id:sgtin:0614141.107346.V1'],
      inputQuantityList: [{ epcClass: 'urn:epc:class:lgtin:0614141.207346.L1', quantity: 1 }],
    });
    expect(refs).toEqual([
      { epc: 'https://id.gs1.org/01/10614141073464/21/V1', field: 'childEPCs' },
      { epc: 'https://id.gs1.org/00/106141412345678908', field: 'parentID' },
      { epc: 'https://id.gs1.org/01/20614141073461/10/L1', field: 'inputQuantityList' },
    ]);
  });

  it('indexEvent usa el eventID si viene, o el hash', () => {
    const e = {
      type: 'ObjectEvent',
      eventTime: '2026-01-01T00:00:00Z',
      eventTimeZoneOffset: '+00:00',
      bizStep: 'urn:epcglobal:cbv:bizstep:receiving',
    };
    expect(indexEvent(e, 'ni:///h').eventId).toBe('ni:///h');
    expect(indexEvent({ ...e, eventID: 'urn:uuid:1' }, 'ni:///h').eventId).toBe('urn:uuid:1');
    expect(indexEvent(e, 'h').bizStep).toBe('receiving');
  });

  it('findForbiddenKeys detecta claves con o sin prefijo, sin importar mayúsculas', () => {
    expect(
      findForbiddenKeys({ a: [{ 'ext:PatientId': 1 }], b: { mrn: 'x' } }, ['patientId', 'mrn']),
    ).toEqual(['/a/0/ext:PatientId', '/b/mrn']);
    expect(findForbiddenKeys({ ok: 1 }, ['patientId'])).toEqual([]);
  });
});

describe('proyección al grafo', () => {
  const base = {
    eventTime: new Date(),
    eventTimeZoneOffset: '+00:00',
    bizStep: null,
    disposition: null,
    readPoint: null,
    document: {},
    eventHash: 'h',
  };
  it('AggregationEvent ADD crea CHILD_OF; DELETE no', () => {
    const ev = {
      ...base,
      eventId: 'e1',
      eventType: 'AggregationEvent',
      action: 'ADD',
      bizLocation: 'loc1',
      epcs: [
        { epc: 'P', field: 'parentID' as const },
        { epc: 'C', field: 'childEPCs' as const },
      ],
    };
    const p = projectEvent(ev, 'S');
    expect(p.edges.filter((e) => e.type === 'CHILD_OF')).toEqual([
      {
        srcKey: 'epc:C',
        dstKey: 'epc:P',
        type: 'CHILD_OF',
        props: { eventId: 'e1', action: 'ADD' },
        sourceSystem: 'S',
      },
    ]);
    expect(p.edges.some((e) => e.type === 'AT_LOCATION')).toBe(true);
    expect(
      projectEvent({ ...ev, action: 'DELETE' }, 'S').edges.some((e) => e.type === 'CHILD_OF'),
    ).toBe(false);
  });

  it('TransformationEvent crea INPUT_TO y OUTPUT_OF', () => {
    const p = projectEvent(
      {
        ...base,
        eventId: 't',
        eventType: 'TransformationEvent',
        action: null,
        bizLocation: null,
        epcs: [
          { epc: 'I', field: 'inputEPCList' },
          { epc: 'O', field: 'outputEPCList' },
        ],
      },
      'S',
    );
    expect(p.edges.map((e) => `${e.srcKey}-${e.type}-${e.dstKey}`)).toEqual(
      expect.arrayContaining(['epc:I-INPUT_TO-event:t', 'epc:O-OUTPUT_OF-event:t']),
    );
  });
});

describe('RCA 5 porqués', () => {
  const input = RcaInputSchema.parse({
    title: 'T',
    problem: { description: 'P', eventIDs: ['ev1'] },
    whys: [{ answer: 'A1', eventIDs: ['ev2'] }, { answer: 'A2' }],
    rootCause: { description: 'R' },
    actions: [{ description: 'X' }],
  });

  it('construye la cadena Problem → Why → Why → RootCause → Action', () => {
    const g = buildRcaGraph('id', input, 'S');
    const chain = g.edges.filter((e) => e.type === 'WHY').map((e) => `${e.srcKey}>${e.dstKey}`);
    expect(chain).toEqual([
      'rca:id:problem>rca:id:why:1',
      'rca:id:why:1>rca:id:why:2',
      'rca:id:why:2>rca:id:root',
    ]);
    expect(g.edges.filter((e) => e.type === 'EVIDENCED_BY').map((e) => e.dstKey)).toEqual([
      'event:ev1',
      'event:ev2',
    ]);
    expect(g.edges.find((e) => e.type === 'CORRECTED_BY')).toMatchObject({
      srcKey: 'rca:id:root',
      dstKey: 'rca:id:action:1',
    });
    expect(g.nodes.find((n) => n.label === 'Action')?.props).toMatchObject({ type: 'corrective' });
  });

  it('formatChain oculta campos internos', () => {
    expect(
      formatChain([
        {
          depth: 0,
          label: 'Problem',
          key: 'k',
          props: { rcaId: 'x', description: 'P' },
          evidence: ['e'],
        },
      ]),
    ).toEqual([{ depth: 0, kind: 'Problem', description: 'P', evidence: ['e'] }]);
  });

  it('exige al menos un porqué', () => {
    expect(RcaInputSchema.safeParse({ ...input, whys: [] }).success).toBe(false);
  });

  it('detecta RCA embebido por prefijo de @context o IRI completo', () => {
    const ns = 'https://h.example/ns/rca#';
    expect(findEmbeddedRca({ 'rca:analysis': 1 }, ['x', { rca: ns }], ns)).toBe(1);
    expect(findEmbeddedRca({ [`${ns}analysis`]: 2 }, [], ns)).toBe(2);
    expect(
      findEmbeddedRca({ 'otro:analysis': 3 }, [{ otro: 'https://otro/' }], ns),
    ).toBeUndefined();
  });
});
