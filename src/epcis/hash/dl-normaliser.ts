/**
 * Normalizador GS1 Digital Link: convierte EPC URI / EPC Class URI / EPC Pattern URI / GS1 DL URI
 * a la forma canónica restringida `https://id.gs1.org/...` (nivel de identificación más fino,
 * sin CPV ni query string). Port fiel de `dl_normaliser.py` del generador de referencia de hash
 * EPCIS (R. Tröger, S. Schmittner; Apache-2.0), que también es la referencia de OpenEPCIS.
 */
import { DL } from './dl-regex.js';

/** Dígito de control GS1 (GTIN, GLN, SSCC, GSIN, GSRN...). GenSpecs §7.9.1. */
export function checkDigit(keyWithoutCheckDigit: string): number {
  const rev = [...keyWithoutCheckDigit].reverse().join('');
  let sum = 0;
  for (let i = rev.length - 1; i >= 0; i--) {
    const d = Number(rev[i]);
    if (d === 0) continue;
    sum += i % 2 !== 0 ? d : d * 3;
  }
  return Math.ceil(sum / 10) * 10 - sum;
}

const pct = (s: string) => s; // el EPC URI ya viene percent-encoded (igual que la referencia)

const DL_SHORT_NAMES: [string, string][] = [
  ['/gtin/', '/01/'],
  ['/itip/', '/8006/'],
  ['/cpid/', '/8010/'],
  ['/gln/', '/414/'],
  ['/party/', '/417/'],
  ['/gsrnp/', '/8017/'],
  ['/gsrn/', '/8018/'],
  ['/gcn/', '/255/'],
  ['/sscc/', '/00/'],
  ['/gdti/', '/253/'],
  ['/ginc/', '/401/'],
  ['/gsin/', '/402/'],
  ['/grai/', '/8003/'],
  ['/giai/', '/8004/'],
  ['/cpv/', '/22/'],
  ['/lot/', '/10/'],
  ['/ser/', '/21/'],
];

const PRIMARY_KEYS = [
  '/00/',
  '/01/',
  '/253/',
  '/255/',
  '/401/',
  '/402/',
  '/414/',
  '/417/',
  '/8003/',
  '/8004/',
  '/8006/',
  '/8010/',
  '/8017/',
  '/8018/',
];

const FINAL_FORMS: (keyof typeof DL)[] = [
  'f00',
  'f01ser',
  'f01lot',
  'f01',
  'f01tpx',
  'f253',
  'f255',
  'f401',
  'f402',
  'f414',
  'f414ext',
  'f417',
  'f8003',
  'f8004',
  'f8006ser',
  'f8006lot',
  'f8006',
  'f8010ser',
  'f8010',
  'f8017',
  'f8018',
];

const replaceAll = (s: string, a: string, b: string) => s.split(a).join(b);

/** Devuelve la URI canónica o null si el valor no es un identificador GS1 normalizable. */
export function dlNormalise(input: string): string | null {
  let uri = input;
  const partition = uri.indexOf('.');
  if (partition < 0) return null;

  if (DL.sgtin.test(uri)) {
    const cp = uri.slice(17, partition);
    const itemref = uri.slice(partition + 1, partition + 1 + (13 - cp.length));
    const gtin = itemref.slice(0, 1) + cp + itemref.slice(1);
    return `https://id.gs1.org/01/${gtin}${checkDigit(gtin)}/21/${pct(uri.slice(32))}`;
  }
  if (DL.sscc.test(uri)) {
    const cp = uri.slice(16, partition);
    const serialref = uri.slice(partition + 2);
    const sscc = uri.slice(partition + 1, partition + 2) + cp + serialref;
    return `https://id.gs1.org/00/${sscc}${checkDigit(sscc)}`;
  }
  if (DL.sgln.test(uri)) {
    const cp = uri.slice(16, partition);
    const locref = uri.slice(partition + 1, partition + 1 + (12 - cp.length));
    const gln = cp + locref;
    const ext = uri.slice(30);
    return ext === '0'
      ? `https://id.gs1.org/414/${gln}${checkDigit(gln)}`
      : `https://id.gs1.org/414/${gln}${checkDigit(gln)}/254/${pct(ext)}`;
  }
  if (DL.grai.test(uri)) {
    const cp = uri.slice(16, partition);
    const assetref = uri.slice(partition + 1, partition + 1 + (12 - cp.length));
    const grai = '0' + cp + assetref;
    return `https://id.gs1.org/8003/${grai}${checkDigit(grai)}${pct(uri.slice(30))}`;
  }
  if (DL.giai.test(uri)) {
    return `https://id.gs1.org/8004/${uri.slice(16, partition)}${pct(uri.slice(partition + 1))}`;
  }
  if (DL.gsrn.test(uri)) {
    const g = uri.slice(16, partition) + uri.slice(partition + 1);
    return `https://id.gs1.org/8018/${g}${checkDigit(g)}`;
  }
  if (DL.gsrnp.test(uri)) {
    const g = uri.slice(17, partition) + uri.slice(partition + 1);
    return `https://id.gs1.org/8017/${g}${checkDigit(g)}`;
  }
  if (DL.gdti.test(uri)) {
    const cp = uri.slice(16, partition);
    const doctype = uri.slice(partition + 1, partition + 1 + (12 - cp.length));
    const g = cp + doctype;
    return `https://id.gs1.org/253/${g}${checkDigit(g)}${pct(uri.slice(30))}`;
  }
  if (DL.cpi.test(uri)) {
    const cp = uri.slice(15, partition);
    const sep = uri.lastIndexOf('.');
    const cpref = uri.slice(partition + 1, sep);
    return `https://id.gs1.org/8010/${pct(cp + cpref)}/8011/${uri.slice(sep + 1)}`;
  }
  if (DL.sgcn.test(uri)) {
    const cp = uri.slice(16, partition);
    const couponref = uri.slice(partition + 1, partition + 1 + (12 - cp.length));
    const g = cp + couponref;
    return `https://id.gs1.org/255/${g}${checkDigit(g)}${uri.slice(30)}`;
  }
  if (DL.ginc.test(uri)) {
    return `https://id.gs1.org/401/${uri.slice(16, partition)}${pct(uri.slice(partition + 1))}`;
  }
  if (DL.gsin.test(uri)) {
    const g = uri.slice(16, partition) + uri.slice(partition + 1);
    return `https://id.gs1.org/402/${g}${checkDigit(g)}`;
  }
  if (DL.itip.test(uri)) {
    const cp = uri.slice(16, partition);
    const itemref = uri.slice(partition + 1, partition + 1 + (13 - cp.length));
    const gtin = itemref.slice(0, 1) + cp + itemref.slice(1);
    return `https://id.gs1.org/8006/${gtin}${checkDigit(gtin)}${uri.slice(31, 33)}${uri.slice(34, 36)}/21/${pct(uri.slice(37))}`;
  }
  if (DL.upui.test(uri)) {
    const cp = uri.slice(16, partition);
    const itemref = uri.slice(partition + 1, partition + 1 + (13 - cp.length));
    const gtin = itemref.slice(0, 1) + cp + itemref.slice(1);
    return `https://id.gs1.org/01/${gtin}${checkDigit(gtin)}/235/${pct(uri.slice(31))}`;
  }
  if (DL.pgln.test(uri)) {
    const cp = uri.slice(16, partition);
    const g = cp + uri.slice(partition + 1, partition + 1 + (12 - cp.length));
    return `https://id.gs1.org/417/${g}${checkDigit(g)}`;
  }
  if (DL.lgtin.test(uri)) {
    const cp = uri.slice(20, partition);
    const itemref = uri.slice(partition + 1, partition + 1 + (13 - cp.length));
    const gtin = itemref.slice(0, 1) + cp + itemref.slice(1);
    return `https://id.gs1.org/01/${gtin}${checkDigit(gtin)}/10/${pct(uri.slice(35))}`;
  }
  if (DL.patSgtin.test(uri)) {
    const cp = uri.slice(20, partition);
    const itemref = uri.slice(partition + 1, partition + 1 + (13 - cp.length));
    const gtin = itemref.slice(0, 1) + cp + itemref.slice(1);
    return `https://id.gs1.org/01/${gtin}${checkDigit(gtin)}`;
  }
  if (DL.patGrai.test(uri)) {
    const cp = uri.slice(19, partition);
    const g = '0' + cp + uri.slice(partition + 1, partition + 1 + (12 - cp.length));
    return `https://id.gs1.org/8003/${g}${checkDigit(g)}`;
  }
  if (DL.patGdti.test(uri)) {
    const cp = uri.slice(19, partition);
    const g = cp + uri.slice(partition + 1, partition + 1 + (12 - cp.length));
    return `https://id.gs1.org/253/${g}${checkDigit(g)}`;
  }
  if (DL.patSgcn.test(uri)) {
    const cp = uri.slice(19, partition);
    const g = cp + uri.slice(partition + 1, partition + 1 + (12 - cp.length));
    return `https://id.gs1.org/255/${g}${checkDigit(g)}`;
  }
  if (DL.patCpi.test(uri)) {
    const cp = uri.slice(18, partition);
    const sep = uri.lastIndexOf('.');
    return `https://id.gs1.org/8010/${pct(cp + uri.slice(partition + 1, sep))}`;
  }
  if (DL.patItip.test(uri)) {
    const cp = uri.slice(19, partition);
    const itemref = uri.slice(partition + 1, partition + 1 + (13 - cp.length));
    const gtin = itemref.slice(0, 1) + cp + itemref.slice(1);
    return `https://id.gs1.org/8006/${gtin}${checkDigit(gtin)}${uri.slice(34, 36)}${uri.slice(37, 39)}`;
  }
  if (DL.patUpui.test(uri)) {
    const cp = uri.slice(19, partition);
    const itemref = uri.slice(partition + 1, partition + 1 + (13 - cp.length));
    const gtin = itemref.slice(0, 1) + cp + itemref.slice(1);
    return `https://id.gs1.org/01/${gtin}${checkDigit(gtin)}`;
  }

  // GS1 Digital Link URI
  if (!DL.dlGeneric.test(uri)) return null;
  if (uri.includes('?')) uri = uri.slice(0, uri.indexOf('?'));
  for (const [a, b] of DL_SHORT_NAMES) uri = replaceAll(uri, a, b);

  if (!DL.dlCanonical.test(uri)) {
    for (const k of PRIMARY_KEYS) {
      const i = uri.indexOf(k);
      if (i !== -1) {
        uri = 'https://id.gs1.org' + uri.slice(i);
        break;
      }
    }
  }

  if (!DL.gtin14.test(uri)) {
    if (DL.gtin13.test(uri)) uri = replaceAll(uri, '/01/', '/01/0');
    else if (DL.gtin12.test(uri)) uri = replaceAll(uri, '/01/', '/01/00');
    else if (DL.gtin8.test(uri)) uri = replaceAll(uri, '/01/', '/01/000000');
  }

  const x = uri.slice(uri.indexOf('/22/') + 4);
  if (DL.cpv8006a.test(uri) || DL.cpv01a.test(uri)) {
    uri = uri.slice(0, uri.indexOf('/22/')) + x.slice(x.indexOf('/'), -1);
  }
  if (DL.cpv8006b.test(uri) || DL.cpv01b.test(uri)) {
    uri = uri.slice(0, uri.indexOf('/22/')) + x.slice(x.indexOf('/'));
  }
  if (DL.lot8006.test(uri) || DL.lot01.test(uri)) {
    const y = uri.slice(uri.indexOf('/10/') + 4);
    uri = uri.slice(0, uri.indexOf('/10/')) + y.slice(y.indexOf('/'));
  }

  return FINAL_FORMS.some((k) => DL[k].test(uri)) ? uri : null;
}
