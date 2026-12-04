/**
 * Hash canónico de eventos EPCIS 2.0 (CBV 2.0 §8.9, "event hash"), formato
 * `ni:///sha-256;<hex>?ver=CBV2.0`.
 *
 * Port del generador de referencia (github.com/RalphTro/epcis-event-hash-generator, Apache-2.0),
 * que produce los mismos hashes que el generador de OpenEPCIS (verificado con sus vectores de
 * prueba en tests/unit/event-hash.test.ts). Se replica también su modelo intermedio (el árbol
 * "XML-like") porque el orden y la forma de concatenación dependen de él.
 */
import { createHash } from 'node:crypto';
import vocab from './cbv-vocab.json' with { type: 'json' };
import { dlNormalise } from './dl-normaliser.js';
import { RawNumber, canonicalNumeric, pyNumberStr } from './py-compat.js';

// ---------------------------------------------------------------------------
// Modelo intermedio
// ---------------------------------------------------------------------------

export interface TNode {
  name: string;
  text: string;
  children: Item[];
}
/** Par (type, valor) de bizTransactionList / sourceList / destinationList. */
export interface Pair {
  pair: TNode[];
}
export type Item = TNode | Pair;

const isPair = (i: Item): i is Pair => 'pair' in i;
const node = (name: string, text = '', children: Item[] = []): TNode => ({ name, text, children });

type Order = [string, Order | null][];
type PairOrder = { pairOrder: true };
type ChildOrder = Order | PairOrder;

const QTY: Order = [
  [
    'quantityElement',
    [
      ['epcClass', null],
      ['quantity', null],
      ['uom', null],
    ],
  ],
];
const PAIR: PairOrder = { pairOrder: true };

/** Orden canónico de propiedades (CBV 2.0). */
export const PROP_ORDER: [string, ChildOrder | null][] = [
  ['eventTime', null],
  ['eventTimeZoneOffset', null],
  ['epcList', [['epc', null]]],
  ['parentID', null],
  ['inputEPCList', [['epc', null]]],
  ['childEPCs', [['epc', null]]],
  ['quantityList', QTY],
  ['childQuantityList', QTY],
  ['inputQuantityList', QTY],
  ['outputEPCList', [['epc', null]]],
  ['outputQuantityList', QTY],
  ['action', null],
  ['transformationID', null],
  ['bizStep', null],
  ['disposition', null],
  [
    'persistentDisposition',
    [
      ['set', null],
      ['unset', null],
    ],
  ],
  ['readPoint', [['id', null]]],
  ['bizLocation', [['id', null]]],
  ['bizTransactionList', PAIR],
  ['sourceList', PAIR],
  ['destinationList', PAIR],
  [
    'sensorElementList',
    [
      [
        'sensorElement',
        [
          [
            'sensorMetadata',
            [
              ['time', null],
              ['startTime', null],
              ['endTime', null],
              ['deviceID', null],
              ['deviceMetadata', null],
              ['rawData', null],
              ['dataProcessingMethod', null],
              ['bizRules', null],
            ],
          ],
          [
            'sensorReport',
            [
              ['type', null],
              ['exception', null],
              ['deviceID', null],
              ['deviceMetadata', null],
              ['rawData', null],
              ['dataProcessingMethod', null],
              ['time', null],
              ['microorganism', null],
              ['chemicalSubstance', null],
              ['value', null],
              ['component', null],
              ['stringValue', null],
              ['booleanValue', null],
              ['hexBinaryValue', null],
              ['uriValue', null],
              ['minValue', null],
              ['maxValue', null],
              ['meanValue', null],
              ['sDev', null],
              ['percRank', null],
              ['percValue', null],
              ['uom', null],
              ['coordinateReferenceSystem', null],
            ],
          ],
        ],
      ],
    ],
  ],
];

// ---------------------------------------------------------------------------
// Comparación estilo tupla de Python
// ---------------------------------------------------------------------------

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function cmpItem(a: Item, b: Item): number {
  if (isPair(a) || isPair(b)) return 0;
  return cmpStr(a.name, b.name) || cmpStr(a.text, b.text) || cmpList(a.children, b.children);
}
function cmpList(a: Item[], b: Item[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = cmpItem(a[i]!, b[i]!);
    if (c) return c;
  }
  return a.length - b.length;
}

// ---------------------------------------------------------------------------
// JSON(-LD) → árbol
// ---------------------------------------------------------------------------

const WELL_KNOWN_NS: Record<string, string> = {
  gs1: 'https://ref.gs1.org/voc/',
  cbv: 'https://ref.gs1.org/cbv/',
  epcis: 'https://ref.gs1.org/epcis/',
  cbvmda: 'urn:epcglobal:cbv:mda',
};

type Namespaces = Map<string, string>;

function collectNamespaces(context: unknown): Namespaces {
  const ns: Namespaces = new Map();
  for (const [p, u] of Object.entries(WELL_KNOWN_NS)) ns.set(p, `{${u}}`);
  if (Array.isArray(context)) {
    for (const c of context) {
      if (typeof c === 'string') ns.set(c, `{${c}}`);
      else if (c && typeof c === 'object') {
        for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
          if (typeof v === 'string') ns.set(k, `{${v}}`);
        }
      }
    }
  }
  ns.set('gs1', '{https://ref.gs1.org/voc/}');
  return ns;
}

function namespaceReplace(text: string, ns: Namespaces, isValue = false): string {
  const i = text.indexOf(':');
  if (i < 0) return text;
  const prefix = text.slice(0, i);
  const rest = text.slice(i + 1);
  const n = ns.get(prefix);
  if (n === undefined) return text;
  if (isValue) {
    const plain = n.replace(/[{}]/g, '');
    return plain.startsWith('https://ref.gs1.org') || plain.startsWith('https://gs1.org')
      ? plain + rest
      : text;
  }
  return n + rest;
}

const IGNORED_KEYS = new Set(['#text', 'rdfs:comment', 'comment']);
const UNSORTED_KEYS = ['bizTransaction', 'source', 'destination'];

function jsonToTree(value: unknown, ns: Namespaces): TNode {
  if (Array.isArray(value)) {
    const n = node('');
    for (const v of value) n.children.push(jsonToTree(v, ns));
    return n;
  }
  if (value && typeof value === 'object' && !(value instanceof RawNumber)) {
    const obj = value as Record<string, unknown>;
    let n = node('');
    if ('type' in obj) n = node(scalarStr(obj.type, ns, false));
    if ('#text' in obj) n = node(n.name, scalarStr(obj['#text'], ns, false), n.children);
    for (const [rawKey, v] of Object.entries(obj)) {
      if (IGNORED_KEYS.has(rawKey)) continue;
      if (rawKey.startsWith('@xmlns')) {
        ns.set(rawKey.slice(7), `{${String(v)}}`);
        n = node(namespaceReplace(n.name, ns), n.text, n.children);
        continue;
      }
      const child = jsonToTree(v, ns);
      const key = namespaceReplace(rawKey, ns);
      if (Array.isArray(v)) {
        for (const el of child.children as TNode[])
          n.children.push(node(key, el.text, el.children));
      } else {
        n.children.push(node(key, child.text, child.children));
      }
    }
    if (!UNSORTED_KEYS.some((k) => k in obj)) n.children.sort(cmpItem);
    return n;
  }
  return node('', scalarStr(value, ns, true));
}

function scalarStr(v: unknown, ns: Namespaces, isValue: boolean): string {
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v === null || v === undefined) return 'None';
  if (v instanceof RawNumber || typeof v === 'number') return pyNumberStr(v);
  if (typeof v === 'string') return isValue ? namespaceReplace(v, ns, true) : v;
  return JSON.stringify(v);
}

const PAIR_LISTS = new Set(['sourceList', 'destinationList', 'bizTransactionList']);

/** Corrige la diferencia de modelo JSON vs XML (json_xml_model_mismatch_correction). */
function deepStructureCorrection(n: TNode): TNode {
  const lvl1 = n.children as TNode[];
  const lists = new Map<string, TNode[]>();
  for (const el of [...lvl1]) {
    if (!isPair(el) && el.name.endsWith('List')) {
      if (!lists.has(el.name)) lists.set(el.name, []);
      lists.get(el.name)!.push(node(el.name.slice(0, -4), el.text, el.children));
      lvl1.splice(lvl1.indexOf(el), 1);
    }
  }
  for (const [listName, elements] of lists) {
    if (PAIR_LISTS.has(listName)) {
      lvl1.push(
        node(
          listName,
          '',
          elements.map((e) => ({ pair: (e.children as TNode[]).slice(0, 2) })),
        ),
      );
    } else {
      lvl1.push(node(listName, '', elements));
    }
  }
  const childEpcs: TNode[] = [];
  for (const el of lvl1.filter((e) => e.name === 'childEPCs')) {
    childEpcs.push(node('epc', el.text));
    lvl1.splice(lvl1.indexOf(el), 1);
  }
  if (childEpcs.length) lvl1.push(node('childEPCs', '', childEpcs));

  const corrected: Item[] = lvl1.map((el) =>
    PAIR_LISTS.has(el.name) ? el : deepStructureCorrection(el),
  );
  return correctMismatch(node(n.name, n.text, corrected));
}

function correctMismatch(n: TNode): TNode {
  if (n.name === 'inputEPC' || n.name === 'outputEPC') return node('epc', n.text, n.children);
  if (
    n.name === 'inputQuantity' ||
    n.name === 'outputQuantity' ||
    n.name === 'childQuantity' ||
    (n.name === 'quantity' && n.children.length > 0)
  ) {
    return node('quantityElement', n.text, n.children);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Expansión de valores "bare string" del vocabulario CBV (equivale a la expansión JSON-LD)
// ---------------------------------------------------------------------------

const V = vocab as Record<string, Record<string, string>>;

function expandVocab(value: unknown, table: Record<string, string> | undefined, out: Set<string>) {
  if (typeof value !== 'string') return;
  let iri: string | undefined = table?.[value];
  if (!iri && /^(cbv|gs1):/.test(value))
    iri = (value.startsWith('cbv:') ? WELL_KNOWN_NS.cbv : WELL_KNOWN_NS.gs1) + value.slice(4);
  if (!iri && /^https?:\/\//.test(value)) iri = value;
  if (
    iri &&
    /^(https:\/\/ref\.gs1\.org\/cbv|https:\/\/gs1\.org\/voc|https:\/\/ref\.gs1\.org\/voc)/.test(iri)
  )
    out.add(iri);
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);

function collectExpandedVocab(event: Record<string, unknown>, out: Set<string>) {
  expandVocab(event.bizStep, V.bizStep, out);
  expandVocab(event.disposition, V.disposition, out);
  const pd = event.persistentDisposition as Record<string, unknown> | undefined;
  for (const v of [...asArray(pd?.set), ...asArray(pd?.unset)])
    expandVocab(v, V.persistentDisposition, out);
  for (const k of ['sourceList', 'destinationList']) {
    for (const s of asArray(event[k]))
      expandVocab((s as Record<string, unknown>)?.type, V.sourceDestinationType, out);
  }
  for (const b of asArray(event.bizTransactionList)) {
    expandVocab((b as Record<string, unknown>)?.type, V.bizTransactionType, out);
  }
  for (const se of asArray(event.sensorElementList)) {
    for (const r of asArray((se as Record<string, unknown>)?.sensorReport)) {
      const rep = r as Record<string, unknown>;
      expandVocab(rep?.type, V.measurementType, out);
      expandVocab(rep?.exception, V.sensorAlertType, out);
      expandVocab(rep?.component, V.component, out);
    }
  }
  const ed = event.errorDeclaration as Record<string, unknown> | undefined;
  expandVocab(ed?.reason, V.errorReason, out);
}

function replaceBareStrings(v: unknown, expanded: string[]): unknown {
  if (typeof v === 'string') {
    const matches = expanded.filter((x) => x.endsWith('-' + v) || x.endsWith('/' + v));
    return matches.length === 1 ? matches[0] : v;
  }
  if (Array.isArray(v)) return v.map((x) => replaceBareStrings(x, expanded));
  if (v && typeof v === 'object' && !(v instanceof RawNumber)) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = replaceBareStrings(x, expanded);
    return o;
  }
  return v;
}

// ---------------------------------------------------------------------------
// Pre-hash
// ---------------------------------------------------------------------------

/** Fecha ISO-8601 → UTC con milisegundos (redondeo HALF-UP a 3 dígitos), terminando en Z. */
export function fixTimestamp(ts: string): string {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$/.exec(
      ts.trim(),
    );
  if (!m) return ts;
  const [, y, mo, d, h, mi, s = '0', frac = '', tz = 'Z'] = m;
  const micro = Number((frac + '000000').slice(0, 6));
  let millis = Math.floor(micro / 1000) + (micro % 1000 >= 500 ? 1 : 0);
  let offsetMin = 0;
  if (tz !== 'Z' && tz !== 'z') {
    const sign = tz.startsWith('-') ? -1 : 1;
    const digits = tz.slice(1).replace(':', '');
    offsetMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || '0'));
  }
  const base =
    Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) -
    offsetMin * 60_000;
  if (Number.isNaN(base)) return ts;
  const t = new Date(base + millis);
  millis = t.getUTCMilliseconds();
  const iso = t.toISOString(); // YYYY-MM-DDTHH:MM:SS.mmmZ
  return iso.slice(0, 20) + String(millis).padStart(3, '0') + 'Z';
}

const WEB_VOC: [string, string][] = [
  ['urn:epcglobal:cbv:bizstep:', 'https://ref.gs1.org/cbv/BizStep-'],
  ['urn:epcglobal:cbv:disp:', 'https://ref.gs1.org/cbv/Disp-'],
  ['urn:epcglobal:cbv:btt:', 'https://ref.gs1.org/cbv/BTT-'],
  ['urn:epcglobal:cbv:sdt:', 'https://ref.gs1.org/cbv/SDT-'],
  ['urn:epcglobal:cbv:er:', 'https://ref.gs1.org/cbv/ER-'],
];

export function canonizeValue(text: string): string {
  let t = text;
  for (const [a, b] of WEB_VOC) t = t.split(a).join(b);
  t = canonicalNumeric(t);
  return dlNormalise(t) ?? t;
}

/** str.strip() de Python: espacios Unicode más los separadores U+001C–U+001F y U+0085. */
const isPyWs = (ch: string) =>
  /\s/.test(ch) || ch === '\u0085' || (ch >= '\u001c' && ch <= '\u001f');
function pyStrip(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && isPyWs(s[a]!)) a++;
  while (b > a && isPyWs(s[b - 1]!)) b--;
  return s.slice(a, b);
}
const isUserExt = (i: Item) => !isPair(i) && i.name.includes('{') && i.name.includes('/}');

function genericListToPrehash(children: Item[]): string {
  const values: string[] = [];
  for (const child of children) {
    if (isPair(child)) {
      values.push(genericListToPrehash(child.pair));
      continue;
    }
    let text = pyStrip(child.text);
    if (text) text = '=' + canonizeValue(text);
    let entry = child.name + text;
    const grand = genericListToPrehash(child.children);
    if (grand) entry += grand;
    values.push(entry);
  }
  if (children.length > 1 && shouldSort(children)) values.sort(cmpStr);
  return values.join('');
}

function shouldSort(children: Item[]): boolean {
  return !children.some((c) => !isPair(c) && UNSORTED_KEYS.includes(c.name));
}

function childToPrehash(child: TNode, subOrder: ChildOrder | null): string {
  let text = '';
  let grand = '';
  if (subOrder) {
    if (child.children.length && child.children.every(isPair)) {
      grand = genericListToPrehash(child.children);
      child.children.length = 0;
    } else if (!('pairOrder' in subOrder)) {
      grand = recurseInOrder(child.children, subOrder);
    }
  }
  if (child.text) {
    text = pyStrip(child.text);
    const lower = child.name.toLowerCase();
    text =
      lower.includes('time') && !lower.includes('offset')
        ? fixTimestamp(text)
        : canonizeValue(text);
    if (text) text = '=' + text;
  }
  if (text || grand) {
    // CBV 2.0: sin el contenedor "sensorElementList"
    const name = child.name === 'sensorElementList' ? '' : child.name;
    return name + text + grand;
  }
  return '';
}

function recurseInOrder(list: Item[], order: [string, ChildOrder | null][]): string {
  let pre = '';
  for (const [name, sub] of order) {
    const same = list.filter((x): x is TNode => !isPair(x) && x.name === name);
    const values: string[] = [];
    for (const child of same) {
      const p = childToPrehash(child, sub);
      if (p) values.push(p);
      if (child.children.length === 0) list.splice(list.indexOf(child), 1);
    }
    values.sort(cmpStr);
    if (values.join('')) pre = pre + values.join('');
  }
  return pre;
}

function fieldExtensions(
  children: Item[],
  order: [string, ChildOrder | null][],
  includeDirect = true,
): string {
  const parts: string[] = [];
  for (const [name, sub] of order) {
    if (!sub || 'pairOrder' in sub) continue;
    for (const child of children.filter((c): c is TNode => !isPair(c) && c.name === name)) {
      const inner = fieldExtensions(child.children, sub, true);
      if (inner) parts.push((name === 'sensorElementList' ? '' : name) + inner);
    }
  }
  if (includeDirect) {
    const direct = children.filter(isUserExt);
    if (direct.length) parts.push(genericListToPrehash(direct));
  }
  return parts.join('');
}

const NOT_HASHED = new Set([
  'recordTime',
  'eventID',
  'type',
  'errorDeclaration',
  'certificationInfo',
]);

function eventPrehash(ev: TNode): string {
  const standard = recurseInOrder(ev.children, PROP_ORDER);
  const ilmd = ev.children.filter((c): c is TNode => !isPair(c) && c.name === 'ilmd');
  for (const n of ilmd) ev.children.splice(ev.children.indexOf(n), 1);
  const ilmdStr = ilmd.length ? genericListToPrehash(ilmd) : '';

  const fieldParts: string[] = [];
  for (const [name, sub] of PROP_ORDER) {
    if (!sub || 'pairOrder' in sub) continue;
    for (const child of ev.children.filter((c): c is TNode => !isPair(c) && c.name === name)) {
      const inner = fieldExtensions(child.children, sub);
      if (inner) {
        fieldParts.push((name === 'sensorElementList' ? '' : name) + inner);
        ev.children.splice(ev.children.indexOf(child), 1);
      }
    }
  }
  const rest = ev.children.filter((c) => isPair(c) || !NOT_HASHED.has(c.name));
  const eventExt = rest.length ? genericListToPrehash(rest) : '';
  const trailing = [ilmdStr, fieldParts.join(''), eventExt].filter(Boolean).join('');
  return `eventType=${ev.name}${standard}${trailing}`;
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

export interface HashResult {
  prehash: string;
  hash: string;
}

/**
 * Calcula el hash canónico de un evento. `context` es el `@context` del documento EPCIS
 * (para resolver prefijos de extensiones). Admite números como RawNumber para precisión exacta.
 */
export function eventHash(
  event: Record<string, unknown>,
  context?: unknown,
  documentVocab?: Set<string>,
): HashResult {
  const expanded = new Set<string>(documentVocab);
  collectExpandedVocab(event, expanded);
  const ev = replaceBareStrings(event, [...expanded]) as Record<string, unknown>;
  const withoutContext = { ...ev };
  delete withoutContext['@context'];
  const ns = collectNamespaces(context);
  const tree = deepStructureCorrection(jsonToTree(withoutContext, ns));
  const prehash = eventPrehash(tree);
  const hex = createHash('sha256').update(prehash, 'utf8').digest('hex');
  return { prehash, hash: `ni:///sha-256;${hex}?ver=CBV2.0` };
}

/** Lista de eventos de un EPCISDocument / EPCISQueryDocument (como la referencia). */
export function eventsOf(doc: Record<string, unknown>): Record<string, unknown>[] {
  const body = (doc.epcisBody ?? {}) as Record<string, unknown>;
  if (Array.isArray(body.eventList)) return body.eventList as Record<string, unknown>[];
  const qr = body.queryResults as { resultsBody?: { eventList?: unknown[] } } | undefined;
  if (qr?.resultsBody?.eventList) return qr.resultsBody.eventList as Record<string, unknown>[];
  if (body.event && typeof body.event === 'object') return [body.event as Record<string, unknown>];
  return [];
}

/** Hashes de todos los eventos de un documento. */
export function documentHashes(doc: Record<string, unknown>): HashResult[] {
  const raw = doc['@context'];
  const context = Array.isArray(raw)
    ? (raw as unknown[]).filter((c) => !(c && typeof c === 'object' && Object.keys(c).length === 0))
    : raw;
  const events = eventsOf(doc);
  // La referencia expande el documento completo: los valores CBV de un evento afectan a los demás.
  const vocabSet = new Set<string>();
  for (const e of events) collectExpandedVocab(e, vocabSet);
  return events.map((e) => eventHash(e, context, vocabSet));
}
