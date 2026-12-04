/**
 * Reglas puras del dominio EPCIS 2.0: tipos, normalización de vocabulario CBV,
 * extracción de identificadores y de la información indexable de cada evento.
 */
import { dlNormalise } from '../epcis/hash/dl-normaliser.js';

export const EVENT_TYPES = [
  'ObjectEvent',
  'AggregationEvent',
  'TransactionEvent',
  'TransformationEvent',
  'AssociationEvent',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export type EpcisEvent = Record<string, unknown> & { type: EventType };

export interface EpcisDocument {
  '@context'?: unknown;
  type: 'EPCISDocument';
  schemaVersion: string;
  creationDate: string;
  epcisBody: { eventList: EpcisEvent[] };
  [k: string]: unknown;
}

/** Campo del evento donde aparece un identificador (para el índice event_epcs y el grafo). */
export type EpcField =
  | 'epcList'
  | 'parentID'
  | 'childEPCs'
  | 'inputEPCList'
  | 'outputEPCList'
  | 'quantityList'
  | 'childQuantityList'
  | 'inputQuantityList'
  | 'outputQuantityList';

export interface EpcRef {
  epc: string;
  field: EpcField;
}

const CBV_PREFIXES: Record<'bizStep' | 'disposition', string[]> = {
  bizStep: [
    'https://ref.gs1.org/cbv/BizStep-',
    'urn:epcglobal:cbv:bizstep:',
    'cbv:BizStep-',
    'gs1:BizStep-',
  ],
  disposition: [
    'https://ref.gs1.org/cbv/Disp-',
    'urn:epcglobal:cbv:disp:',
    'cbv:Disp-',
    'gs1:Disp-',
  ],
};

/**
 * Normaliza bizStep/disposition a la forma corta CBV 2.0 ("shipping"), aceptando
 * URI web, URN CBV 1.x o CURIE. Valores propios (no CBV) se devuelven tal cual.
 * Es lo que hace OpenEPCIS al consultar: `EQ_bizStep=shipping` coincide con cualquier forma.
 */
export function normalizeCbv(field: 'bizStep' | 'disposition', value: string): string {
  for (const p of CBV_PREFIXES[field]) if (value.startsWith(p)) return value.slice(p.length);
  return value;
}

/** Forma canónica de un identificador GS1 (Digital Link); si no es GS1, el valor tal cual. */
export function canonicalEpc(value: string): string {
  return dlNormalise(value) ?? value;
}

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Extrae todos los identificadores (instancia y clase) de un evento, ya canonicalizados. */
export function extractEpcs(event: Record<string, unknown>): EpcRef[] {
  const out: EpcRef[] = [];
  const add = (epc: unknown, field: EpcField) => {
    if (str(epc)) out.push({ epc: canonicalEpc(epc), field });
  };
  for (const f of ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList'] as const) {
    for (const e of arr(event[f])) add(e, f);
  }
  add(event.parentID, 'parentID');
  for (const f of [
    'quantityList',
    'childQuantityList',
    'inputQuantityList',
    'outputQuantityList',
  ] as const) {
    for (const q of arr(event[f])) add((q as Record<string, unknown>)?.epcClass, f);
  }
  // sin duplicados
  const seen = new Set<string>();
  return out.filter((r) => {
    const k = `${r.field}|${r.epc}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const idOf = (v: unknown): string | null => {
  if (str(v)) return v;
  if (v && typeof v === 'object' && str((v as Record<string, unknown>).id))
    return (v as { id: string }).id;
  return null;
};

export interface IndexedEvent {
  eventId: string;
  eventHash: string;
  eventType: string;
  eventTime: Date;
  eventTimeZoneOffset: string;
  bizStep: string | null;
  disposition: string | null;
  readPoint: string | null;
  bizLocation: string | null;
  action: string | null;
  epcs: EpcRef[];
  document: Record<string, unknown>;
}

/** Información indexable de un evento (columnas de epcis_events). Pura, sin I/O. */
export function indexEvent(event: Record<string, unknown>, eventHash: string): IndexedEvent {
  const bizStep = str(event.bizStep) ? normalizeCbv('bizStep', event.bizStep) : null;
  const disposition = str(event.disposition)
    ? normalizeCbv('disposition', event.disposition)
    : null;
  const readPoint = idOf(event.readPoint);
  const bizLocation = idOf(event.bizLocation);
  return {
    eventId: str(event.eventID) ? event.eventID : eventHash,
    eventHash,
    eventType: String(event.type),
    eventTime: new Date(String(event.eventTime)),
    eventTimeZoneOffset: str(event.eventTimeZoneOffset) ? event.eventTimeZoneOffset : '+00:00',
    bizStep,
    disposition,
    readPoint: readPoint ? canonicalEpc(readPoint) : null,
    bizLocation: bizLocation ? canonicalEpc(bizLocation) : null,
    action: str(event.action) ? event.action : null,
    epcs: extractEpcs(event),
    document: event,
  };
}

/** Busca recursivamente claves prohibidas (posibles identificadores de pacientes). */
export function findForbiddenKeys(value: unknown, forbidden: string[], path = ''): string[] {
  if (!forbidden.length) return [];
  const lower = new Set(forbidden.map((k) => k.toLowerCase()));
  const hits: string[] = [];
  const walk = (v: unknown, p: string) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}/${i}`));
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        // ignora el prefijo de namespace (ext:patientId → patientId)
        const local = k.includes(':') ? k.slice(k.lastIndexOf(':') + 1) : k;
        if (lower.has(local.toLowerCase())) hits.push(`${p}/${k}`);
        walk(x, `${p}/${k}`);
      }
    }
  };
  walk(value, path);
  return hits;
}
