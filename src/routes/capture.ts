import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from '../config/env.js';
import { HttpProblem } from '../lib/problem.js';
import { requireScope } from '../middleware/auth.js';
import type { CaptureJob, CaptureJobRepository } from '../ports/index.js';
import type { CaptureService } from '../services/capture.js';
import type { AppEnv, Principal } from '../types.js';
import { anyJson, errorResponses, notFound, principalOf, securityRequirement } from './common.js';

const CaptureJobSchema = z
  .object({
    captureID: z.string(),
    createdAt: z.string(),
    finishedAt: z.string().optional(),
    running: z.boolean(),
    success: z.boolean().optional(),
    captureErrorBehaviour: z.literal('rollback'),
    errors: z.array(z.unknown()),
  })
  .openapi('CaptureJob');

const formatJob = (j: CaptureJob) => ({
  captureID: j.id,
  createdAt: j.createdAt.toISOString(),
  ...(j.finishedAt ? { finishedAt: j.finishedAt.toISOString() } : {}),
  running: j.status === 'pending' || j.status === 'running',
  ...(j.status === 'completed'
    ? { success: true }
    : j.status === 'failed'
      ? { success: false }
      : {}),
  captureErrorBehaviour: 'rollback' as const,
  errors: j.errors,
});

/** Sistema origen de la captura: header X-Source-System (si está permitido) o el primero del cliente. */
export function resolveSourceSystem(p: Principal, header: string | undefined): string {
  const isAdmin = p.scopes.includes('admin');
  if (header) {
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(header))
      throw new HttpProblem(400, 'X-Source-System inválido');
    if (!isAdmin && !p.sourceSystems.includes(header)) {
      throw new HttpProblem(403, 'Prohibido', 'No puedes capturar para ese sistema origen');
    }
    return header;
  }
  const first = p.sourceSystems[0];
  if (!first)
    throw new HttpProblem(
      400,
      'Falta X-Source-System',
      'El cliente no tiene sistema origen por defecto',
    );
  return first;
}

export function captureRoutes(env: Env, capture: CaptureService, jobs: CaptureJobRepository) {
  const app = new OpenAPIHono<AppEnv>();

  const captureMiddleware = [
    requireScope('capture:write'),
    bodyLimit({
      maxSize: env.CAPTURE_MAX_BODY_BYTES,
      onError: () => {
        throw new HttpProblem(
          413,
          'Cuerpo demasiado grande',
          `Máximo ${env.CAPTURE_MAX_BODY_BYTES} bytes`,
        );
      },
    }),
  ];

  const post = createRoute({
    method: 'post',
    path: '/capture',
    tags: ['capture'],
    summary: 'Captura de un EPCISDocument (asíncrona)',
    description:
      'Valida contra el JSON Schema oficial de EPCIS 2.0 y responde 202 con `Location: /capture/{captureID}`. Idempotente por `eventID` (si falta, se calcula el hash canónico CBV 2.0).',
    security: securityRequirement,
    request: {
      headers: z.object({ 'x-source-system': z.string().optional() }),
      body: {
        required: true,
        content: {
          'application/ld+json': { schema: anyJson.openapi('EPCISDocument') },
          'application/json': { schema: anyJson },
        },
      },
    },
    responses: {
      202: { description: 'Aceptado', headers: z.object({ Location: z.string() }) },
      413: { description: 'Cuerpo o número de eventos excedido' },
      415: { description: 'Content-Type no soportado' },
      422: { description: 'Datos sensibles no permitidos o RCA inválido' },
      ...errorResponses,
    },
  });

  // El body se lee como texto (para el hash exacto): se documenta en OpenAPI pero no pasa
  // por el validador de zod-openapi (la validación es Ajv contra el JSON Schema oficial).
  app.openAPIRegistry.registerPath(post);
  app.post('/capture', captureMiddleware[0]!, captureMiddleware[1]!, async (c) => {
    const ct = (c.req.header('content-type') ?? '').toLowerCase();
    if (!ct.includes('application/json') && !ct.includes('application/ld+json')) {
      throw new HttpProblem(
        415,
        'Content-Type no soportado',
        'Usa application/ld+json o application/json',
      );
    }
    const p = principalOf(c);
    const sourceSystem = resolveSourceSystem(p, c.req.header('x-source-system'));
    const raw = await c.req.text();
    const prepared = capture.prepare(raw);
    const job = await capture.accept(prepared, sourceSystem, p.id);
    c.header('Location', `/capture/${job.id}`);
    return c.body(null, 202);
  });

  const get = createRoute({
    method: 'get',
    path: '/capture/{captureID}',
    tags: ['capture'],
    summary: 'Estado de un job de captura',
    security: securityRequirement,
    middleware: [requireScope('capture:write')],
    request: { params: z.object({ captureID: z.uuid() }) },
    responses: {
      200: { description: 'Job', content: { 'application/json': { schema: CaptureJobSchema } } },
      404: notFound,
      ...errorResponses,
    },
  });

  app.openapi(get, async (c) => {
    const p = principalOf(c);
    const job = await jobs.get(c.req.valid('param').captureID);
    // Solo el cliente que lo creó (o admin) lo ve; si no, 404 para no revelar existencia
    if (!job || (job.clientId !== p.id && !p.scopes.includes('admin'))) {
      throw new HttpProblem(404, 'No encontrado', 'Captura inexistente');
    }
    return c.json(formatJob(job), 200);
  });

  return app;
}
