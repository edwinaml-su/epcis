import { describe, expect, it } from 'vitest';
import { checkDigit, dlNormalise } from '../../src/epcis/hash/dl-normaliser.js';
import {
  canonicalNumeric,
  pyFloatRepr,
  pyNumberStr,
  RawNumber,
} from '../../src/epcis/hash/py-compat.js';

describe('dlNormalise (EPC URI / GS1 Digital Link → canónico)', () => {
  it.each([
    ['urn:epc:id:sgtin:0614141.107346.2017', 'https://id.gs1.org/01/10614141073464/21/2017'],
    ['urn:epc:id:sscc:0614141.1234567890', 'https://id.gs1.org/00/106141412345678908'],
    ['urn:epc:id:sgln:0614141.00001.0', 'https://id.gs1.org/414/0614141000012'],
    ['urn:epc:id:sgln:0614141.00001.REC1', 'https://id.gs1.org/414/0614141000012/254/REC1'],
    [
      'urn:epc:class:lgtin:0614141.107346.LOTE-A23',
      'https://id.gs1.org/01/10614141073464/10/LOTE-A23',
    ],
    ['urn:epc:id:giai:0614141.BOMBA-07', 'https://id.gs1.org/8004/0614141BOMBA-07'],
    ['urn:epc:idpat:sgtin:0614141.107346.*', 'https://id.gs1.org/01/10614141073464'],
    [
      'https://example.com/gtin/10614141073464/ser/2017?17=261115',
      'https://id.gs1.org/01/10614141073464/21/2017',
    ],
    [
      'https://id.gs1.org/01/10614141073464/10/L1/21/S1',
      'https://id.gs1.org/01/10614141073464/21/S1',
    ],
  ])('%s', (input, out) => expect(dlNormalise(input)).toBe(out));

  it('devuelve null para valores no GS1', () => {
    expect(dlNormalise('ADD')).toBeNull();
    expect(dlNormalise('https://example.com/foo')).toBeNull();
  });

  it('dígito de control GS1', () => {
    expect(checkDigit('1061414107346')).toBe(4);
    expect(checkDigit('061414100001')).toBe(2);
  });
});

describe('compatibilidad numérica con la referencia (Python)', () => {
  it.each([
    ['1e3', '1E+3'],
    ['1.50e1', '15'],
    ['100', '100'],
    ['1.0E+2', '1.0E+2'],
    ['0.00', '0'],
    ['-0', '-0'],
    ['0.000001', '0.000001'],
    ['1e-07', '0.0000001'],
    ['12.0', '12'],
    ['+5', '5'],
    [' 7 ', '7'],
    ['0614141', '614141'],
    ['abc', 'abc'],
    ['Infinity', 'Infinity'],
  ])('canonicalNumeric(%j) = %j', (i, o) => expect(canonicalNumeric(i)).toBe(o));

  it.each([
    [1, '1.0'],
    [0.5, '0.5'],
    [1e16, '1e+16'],
    [1e15, '1000000000000000.0'],
    [0.0001, '0.0001'],
    [0.00001, '1e-05'],
    [123.456, '123.456'],
  ])('pyFloatRepr(%d) = %s', (n, s) => expect(pyFloatRepr(n)).toBe(s));

  it('enteros grandes sin pérdida de precisión', () => {
    expect(pyNumberStr(new RawNumber('123456789012345678901234567890'))).toBe(
      '123456789012345678901234567890',
    );
    expect(pyNumberStr(new RawNumber('2.50'))).toBe('2.5');
  });
});
