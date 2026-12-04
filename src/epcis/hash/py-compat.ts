/**
 * Emulación exacta de las conversiones numéricas que hace el generador de referencia (Python):
 *  - str(float) de Python (repr "short")
 *  - Decimal(text) → to_integral_value()/normalize() → str/format 'f'
 * Necesario para que el pre-hash coincida byte a byte con OpenEPCIS / referencia GS1.
 */

/** Número JSON con su texto original (para no perder precisión en enteros grandes). */
export class RawNumber {
  constructor(public readonly source: string) {}
}

/** JSON.parse conservando el lexema original de cada número (Node 22: reviver con context.source). */
export function parseJsonPreservingNumbers(text: string): unknown {
  return JSON.parse(text, function (_key, value: unknown, ctx?: { source?: string }) {
    if (typeof value === 'number') return new RawNumber(ctx?.source ?? String(value));
    return value;
  });
}

/** repr(float) de Python (modo 'r', dígitos mínimos de ida y vuelta). */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return 'nan';
  if (!Number.isFinite(x)) return x > 0 ? 'inf' : '-inf';
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const sign = x < 0 ? '-' : '';
  const [mant = '', expStr = '0'] = Math.abs(x).toExponential().split('e');
  const digits = mant.replace('.', '');
  const exp = Number(expStr);
  if (exp < -4 || exp >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const e = Math.abs(exp).toString().padStart(2, '0');
    return `${sign}${m}e${exp < 0 ? '-' : '+'}${e}`;
  }
  // notación fija
  const point = exp + 1;
  let s: string;
  if (point <= 0) s = '0.' + '0'.repeat(-point) + digits;
  else if (point >= digits.length) s = digits + '0'.repeat(point - digits.length) + '.0';
  else s = digits.slice(0, point) + '.' + digits.slice(point);
  return sign + s;
}

/** str(int|float) de Python para un número JSON. */
export function pyNumberStr(n: RawNumber | number): string {
  const src = n instanceof RawNumber ? n.source : String(n);
  if (/^-?\d+$/.test(src)) return BigInt(src).toString(); // int: exacto
  return pyFloatRepr(Number(src));
}

interface Dec {
  neg: boolean;
  coeff: string; // sin ceros a la izquierda ('0' para cero)
  exp: number;
}

const DEC_RE =
  /^\s*([+-])?((?:\d(?:_?\d)*)?)(?:\.((?:\d(?:_?\d)*)?))?(?:[eE]([+-]?\d(?:_?\d)*))?\s*$/;

/** Decimal(text) de Python. null si no es un número finito. */
export function parseDecimal(text: string): Dec | null {
  const m = DEC_RE.exec(text);
  if (!m) return null;
  const intPart = (m[2] ?? '').replace(/_/g, '');
  const fracPart = (m[3] ?? '').replace(/_/g, '');
  if (!intPart && !fracPart) return null;
  const digits = (intPart + fracPart).replace(/^0+(?=\d)/, '') || '0';
  const exp = (m[4] ? Number(m[4].replace(/_/g, '')) : 0) - fracPart.length;
  return { neg: m[1] === '-', coeff: digits, exp };
}

function isIntegral(d: Dec): boolean {
  if (d.exp >= 0 || d.coeff === '0') return true;
  return /^0*$/.test(d.coeff.slice(d.coeff.length + d.exp));
}

function toIntegral(d: Dec): Dec {
  if (d.exp >= 0) return d;
  const kept = d.coeff.slice(0, Math.max(0, d.coeff.length + d.exp));
  return { neg: d.neg, coeff: kept.replace(/^0+(?=\d)/, '') || '0', exp: 0 };
}

/** str(Decimal) (to-sci-string). */
function decToSciString(d: Dec): string {
  const { coeff } = d;
  const leftdigits = d.exp + coeff.length;
  const dotplace = d.exp <= 0 && leftdigits > -6 ? leftdigits : 1;
  let intpart: string;
  let fracpart: string;
  if (dotplace <= 0) {
    intpart = '0';
    fracpart = '.' + '0'.repeat(-dotplace) + coeff;
  } else if (dotplace >= coeff.length) {
    intpart = coeff + '0'.repeat(dotplace - coeff.length);
    fracpart = '';
  } else {
    intpart = coeff.slice(0, dotplace);
    fracpart = '.' + coeff.slice(dotplace);
  }
  const e =
    leftdigits === dotplace
      ? ''
      : `E${leftdigits - dotplace >= 0 ? '+' : ''}${leftdigits - dotplace}`;
  return (d.neg ? '-' : '') + intpart + fracpart + e;
}

/** format(Decimal.normalize(), 'f') para valores no enteros. */
function decNormalizedFixed(d: Dec): string {
  let coeff = d.coeff;
  let exp = d.exp;
  const stripped = coeff.replace(/0+$/, '');
  exp += coeff.length - stripped.length;
  coeff = stripped || '0';
  let s: string;
  if (exp >= 0) s = coeff + '0'.repeat(exp);
  else if (coeff.length > -exp)
    s = coeff.slice(0, coeff.length + exp) + '.' + coeff.slice(coeff.length + exp);
  else s = '0.' + '0'.repeat(-exp - coeff.length) + coeff;
  return (d.neg ? '-' : '') + s;
}

/** _try_format_numeric de la referencia: normaliza números; deja el resto intacto. */
export function canonicalNumeric(text: string): string {
  const d = parseDecimal(text);
  if (!d) return text;
  return isIntegral(d) ? decToSciString(toIntegral(d)) : decNormalizedFixed(d);
}
