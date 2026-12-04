/**
 * Validación de documentos EPCIS 2.0 contra el JSON Schema oficial de GS1.
 * El esquema oficial es draft-07 (ver schemas/README.md), por eso se usa la clase Ajv por defecto.
 */
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import addFormatsModule from 'ajv-formats';
import epcisSchema from '../../schemas/EPCIS-JSON-Schema.json' with { type: 'json' };
import { findForbiddenKeys } from '../domain/epcis.js';

// ajv-formats es CJS: según el bundler el default puede venir anidado
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ??
  addFormatsModule) as (ajv: Ajv) => Ajv;

let validator: ValidateFunction | undefined;
function getValidator(): ValidateFunction {
  if (!validator) {
    const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: false });
    addFormats(ajv);
    validator = ajv.compile(epcisSchema as object);
  }
  return validator;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ValidationOptions {
  maxEvents: number;
  forbiddenKeys: string[];
}

const MAX_ISSUES = 20;

function summarize(errors: ErrorObject[] | null | undefined): ValidationIssue[] {
  if (!errors) return [];
  // Los errores "must match then schema" de los if/then del esquema no aportan: se omiten.
  return errors
    .filter((e) => e.keyword !== 'if')
    .slice(0, MAX_ISSUES)
    .map((e) => ({ path: e.instancePath || '/', message: e.message ?? 'inválido' }));
}

export type ValidationResult =
  | { ok: true; eventCount: number }
  | { ok: false; kind: 'schema' | 'too_many_events' | 'forbidden_keys'; issues: ValidationIssue[] };

/** Valida un EPCISDocument de captura. No lanza: devuelve el resultado. */
export function validateCaptureDocument(doc: unknown, opts: ValidationOptions): ValidationResult {
  if (!doc || typeof doc !== 'object' || (doc as { type?: unknown }).type !== 'EPCISDocument') {
    return {
      ok: false,
      kind: 'schema',
      issues: [{ path: '/type', message: 'debe ser "EPCISDocument"' }],
    };
  }
  const events = (doc as { epcisBody?: { eventList?: unknown } }).epcisBody?.eventList;
  const count = Array.isArray(events) ? events.length : 0;
  if (count > opts.maxEvents) {
    return {
      ok: false,
      kind: 'too_many_events',
      issues: [
        { path: '/epcisBody/eventList', message: `máximo ${opts.maxEvents} eventos por documento` },
      ],
    };
  }
  if (count === 0) {
    return {
      ok: false,
      kind: 'schema',
      issues: [{ path: '/epcisBody/eventList', message: 'sin eventos' }],
    };
  }
  const validate = getValidator();
  if (!validate(doc)) return { ok: false, kind: 'schema', issues: summarize(validate.errors) };

  const forbidden = findForbiddenKeys(
    (doc as { epcisBody: unknown }).epcisBody,
    opts.forbiddenKeys,
    '/epcisBody',
  );
  if (forbidden.length) {
    return {
      ok: false,
      kind: 'forbidden_keys',
      issues: forbidden.slice(0, MAX_ISSUES).map((p) => ({
        path: p,
        message: 'campo no permitido: posible dato de paciente (usa un seudónimo)',
      })),
    };
  }
  return { ok: true, eventCount: count };
}
