import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const csv = (def = '') =>
  z
    .string()
    .optional()
    .transform((v) =>
      (v || def)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );

const int = (def: number, min = 1, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);

const DEFAULT_FORBIDDEN_KEYS =
  'patientId,patient_id,patientName,patient,mrn,nhc,dui,ssn,nationalId,dateOfBirth,birthDate';

export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: int(3000, 1, 65535),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL es obligatoria')
      .refine((v) => /^postgres(ql)?:\/\//.test(v), 'DATABASE_URL debe ser una URL postgres://'),
    DATABASE_SSL: z.enum(['require', 'verify-full', 'disable']).default('require'),
    DB_STATEMENT_TIMEOUT_MS: int(5000, 100, 120_000),
    DB_POOL_MAX: int(5, 1, 50),

    JWKS_URL: z
      .url()
      .optional()
      .or(z.literal('').transform(() => undefined)),
    JWT_ISSUER: z.string().optional(),
    JWT_AUDIENCE: z.string().optional(),
    JWT_ALGORITHMS: csv('RS256,ES256'),

    API_KEY_PEPPER: z.string().min(32, 'API_KEY_PEPPER debe tener al menos 32 caracteres'),

    CORS_ORIGINS: csv(),
    ENABLE_DOCS: bool,
    TRUST_PROXY: bool,
    CAPTURE_MAX_BODY_BYTES: int(2 * 1024 * 1024, 1024, 50 * 1024 * 1024),
    CAPTURE_MAX_EVENTS: int(1000, 1, 100_000),
    DEFAULT_PER_PAGE: int(30, 1, 10_000),
    MAX_PER_PAGE: int(500, 1, 10_000),
    GRAPH_MAX_DEPTH: int(10, 1, 50),
    RCA_MAX_WHYS: int(10, 1, 50),
    WORKER_INTERVAL_MS: int(5000, 0, 3_600_000),
    RATE_LIMIT_PER_MINUTE: int(120, 1, 1_000_000),
    RATE_LIMIT_IP_PER_MINUTE: int(300, 1, 1_000_000),
    FORBIDDEN_EXTENSION_KEYS: csv(DEFAULT_FORBIDDEN_KEYS),
    RCA_NAMESPACE: z.url().default('https://trazabilidad.example/ns/rca#'),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production') {
      if (env.DATABASE_SSL === 'disable') {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_SSL'],
          message: 'TLS es obligatorio en producción (DATABASE_SSL no puede ser disable)',
        });
      }
      if (!env.JWKS_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWKS_URL'],
          message: 'JWKS_URL es obligatoria en producción',
        });
      }
    }
    if (env.JWKS_URL && (!env.JWT_ISSUER || !env.JWT_AUDIENCE)) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_ISSUER'],
        message: 'Con JWKS_URL debes definir JWT_ISSUER y JWT_AUDIENCE',
      });
    }
    if (env.JWT_ALGORITHMS.some((a) => a.toLowerCase() === 'none' || a.startsWith('HS'))) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_ALGORITHMS'],
        message: 'JWT_ALGORITHMS no admite none ni HS* (el JWKS es asimétrico)',
      });
    }
    if (env.DEFAULT_PER_PAGE > env.MAX_PER_PAGE) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEFAULT_PER_PAGE'],
        message: 'DEFAULT_PER_PAGE > MAX_PER_PAGE',
      });
    }
  });

export type Env = z.infer<typeof EnvSchema>;

/** Valida el entorno. Lanza un error que lista los nombres de variables inválidas (nunca sus valores). */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Configuración inválida:\n${issues}`);
  }
  return parsed.data;
}

let cached: Env | undefined;
export function getEnv(): Env {
  cached ??= loadEnv();
  return cached;
}
