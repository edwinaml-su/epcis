import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../types.js';
import type { HealthPort } from '../ports/health.js';

const Status = z.object({ status: z.enum(['ok', 'fail']) }).openapi('HealthStatus');

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['health'],
  summary: 'Liveness (sin autenticación)',
  responses: { 200: { description: 'OK', content: { 'application/json': { schema: Status } } } },
});

const dbRoute = createRoute({
  method: 'get',
  path: '/health/db',
  tags: ['health'],
  summary: 'Conectividad con la base (solo ok/fail)',
  responses: {
    200: { description: 'OK', content: { 'application/json': { schema: Status } } },
    503: { description: 'Base no disponible', content: { 'application/json': { schema: Status } } },
  },
});

export function healthRoutes(health?: HealthPort) {
  const app = new OpenAPIHono<AppEnv>();
  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));
  app.openapi(dbRoute, async (c) => {
    let ok: boolean;
    try {
      ok = health ? await health.pingDb() : false;
    } catch {
      ok = false;
    }
    return ok ? c.json({ status: 'ok' as const }, 200) : c.json({ status: 'fail' as const }, 503);
  });
  return app;
}
