import pino, { type Logger } from 'pino';

/**
 * Rutas que se redactan SIEMPRE: credenciales y cualquier campo que pueda
 * contener datos de pacientes. Nunca se loguea el body completo.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers["x-api-key"]',
  'headers.cookie',
  'authorization',
  'apiKey',
  'password',
  'token',
  'body',
  '*.patientId',
  '*.patient_id',
  '*.patientName',
  '*.mrn',
  '*.nhc',
  '*.dui',
  '*.ssn',
  '*.nationalId',
  '*.dateOfBirth',
  '*.birthDate',
];

export function createLogger(level: string, extraRedact: string[] = []): Logger {
  return pino({
    level,
    base: { service: 'trazabilidad-epcis' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [...REDACT_PATHS, ...extraRedact.map((k) => `*.${k}`)],
      censor: '[REDACTED]',
    },
    formatters: { level: (label) => ({ level: label }) },
  });
}

export type { Logger };
