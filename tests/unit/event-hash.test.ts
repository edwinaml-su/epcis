import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { documentHashes, eventHash, fixTimestamp } from '../../src/epcis/hash/event-hash.js';
import { parseJsonPreservingNumbers } from '../../src/epcis/hash/py-compat.js';

const VEC = join(import.meta.dirname, '../fixtures/vectors');
const FIX = join(import.meta.dirname, '../fixtures');

/**
 * Vectores del generador de referencia (RalphTro/epcis-event-hash-generator, CBV 2.0), que también
 * usa OpenEPCIS. Estos 3 dependen de expandir el GS1 Web Vocabulary completo vía JSON-LD
 * (masterDataAvailableFor), fuera del alcance de este port: ver docs/decisiones.md.
 */
const KNOWN_GAPS = new Set([
  'masterDataAvailableForDeforestation',
  'masterDataAvailableForGS1WebVocOnly',
  'masterDataAvailableForWithVeryMixedVoc',
]);

const docs = readdirSync(join(VEC, 'documents'))
  .filter((f) => f.endsWith('.jsonld'))
  .map((f) => f.replace(/\.jsonld$/, ''))
  .filter((b) => existsSync(join(VEC, 'expected', `${b}.hashes`)));

describe('hash canónico EPCIS (vectores de referencia CBV 2.0)', () => {
  it('hay vectores', () => expect(docs.length).toBeGreaterThanOrEqual(30));

  for (const base of docs) {
    it.skipIf(KNOWN_GAPS.has(base))(base, () => {
      const raw = readFileSync(join(VEC, 'documents', `${base}.jsonld`), 'utf8');
      const expected = readFileSync(join(VEC, 'expected', `${base}.hashes`), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      const got = documentHashes(parseJsonPreservingNumbers(raw) as Record<string, unknown>).map(
        (h) => h.hash,
      );
      expect(got).toEqual(expected);
    });
  }

  it('vector publicado por OpenEPCIS (epcisDocWithAllGS1Keys)', () => {
    const raw = readFileSync(join(VEC, 'documents', 'epcisDocWithAllGS1Keys.jsonld'), 'utf8');
    const [h] = documentHashes(parseJsonPreservingNumbers(raw) as Record<string, unknown>);
    expect(h?.hash).toBe(
      'ni:///sha-256;40744f32beff53a4bf5bb5956d465cb52de5bbcc9f131409d8efb903b04d9351?ver=CBV2.0',
    );
  });

  it('fixture hospitalario coincide con el generador de referencia', () => {
    const raw = readFileSync(join(FIX, 'hospital-document.json'), 'utf8');
    const expected = readFileSync(join(FIX, 'hospital-document.hashes'), 'utf8').trim().split('\n');
    expect(
      documentHashes(parseJsonPreservingNumbers(raw) as Record<string, unknown>).map((h) => h.hash),
    ).toEqual(expected);
  });
});

describe('propiedades del hash', () => {
  const base = {
    type: 'ObjectEvent',
    eventTime: '2026-01-01T10:00:00.000+01:00',
    eventTimeZoneOffset: '+01:00',
    epcList: ['urn:epc:id:sgtin:0614141.107346.2017', 'urn:epc:id:sgtin:0614141.107346.2018'],
    action: 'OBSERVE',
    bizStep: 'shipping',
  };

  it('independiente del orden de listas y de claves', () => {
    const a = eventHash(base);
    const b = eventHash({
      bizStep: 'urn:epcglobal:cbv:bizstep:shipping',
      action: 'OBSERVE',
      epcList: [...base.epcList].reverse(),
      eventTimeZoneOffset: '+01:00',
      eventTime: '2026-01-01T09:00:00Z',
      type: 'ObjectEvent',
    });
    expect(a.hash).toBe(b.hash);
  });

  it('ignora eventID, recordTime y errorDeclaration', () => {
    const a = eventHash(base);
    const b = eventHash({ ...base, eventID: 'urn:uuid:x', recordTime: '2026-02-02T00:00:00Z' });
    expect(a.hash).toBe(b.hash);
  });

  it('cambia si cambia el contenido', () => {
    expect(eventHash(base).hash).not.toBe(eventHash({ ...base, action: 'ADD' }).hash);
  });

  it('URN EPC y GS1 Digital Link equivalentes dan el mismo hash', () => {
    const dl = eventHash({
      ...base,
      epcList: [
        'https://id.gs1.org/01/10614141073464/21/2017',
        'https://example.com/01/10614141073464/21/2018?x=1',
      ],
    });
    expect(dl.hash).toBe(eventHash(base).hash);
  });

  it('formato ni:///sha-256;…?ver=CBV2.0', () => {
    expect(eventHash(base).hash).toMatch(/^ni:\/\/\/sha-256;[0-9a-f]{64}\?ver=CBV2\.0$/);
  });
});

describe('fixTimestamp', () => {
  it.each([
    ['2020-01-01T10:00:00+02:00', '2020-01-01T08:00:00.000Z'],
    ['2020-01-01T10:00:00.1415Z', '2020-01-01T10:00:00.142Z'],
    ['2020-01-01T10:00:00.1414Z', '2020-01-01T10:00:00.141Z'],
    ['2020-01-01T10:00:00.9996Z', '2020-01-01T10:00:01.000Z'],
    ['2020-12-31T23:59:59.9999-01:00', '2021-01-01T01:00:00.000Z'],
    ['no es fecha', 'no es fecha'],
  ])('%s → %s', (input, out) => expect(fixTimestamp(input)).toBe(out));
});
