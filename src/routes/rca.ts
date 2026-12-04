import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Env } from '../config/env.js';
import { canonicalEpc, findForbiddenKeys } from '../domain/epcis.js';
import { RcaInputSchema } from '../domain/rca.js';
import { HttpProblem } from '../lib/problem.js';
import { accessScopeOf, requireScope } from '../middleware/auth.js';
import type { GraphRepository } from '../ports/index.js';
import type { RcaService } from '../services/rca.js';
import type { AppEnv } from '../types.js';
import { resolveSourceSystem } from './capture.js';
import { errorResponses, notFound, principalOf, securityRequirement } from './common.js';

const ChainItem = z
  .object({ depth: z.number().int(), kind: z.string(), evidence: z.array(z.string()) })
  .passthrough()
  .openapi('RcaChainItem');

const RcaOut = z
  .object({
    id: z.uuid(),
    title: z.string(),
    status: z.enum(['open', 'closed']),
    sourceSystem: z.string(),
    createdBy: z.string(),
    createdAt: z.string(),
    problem: z.record(z.string(), z.unknown()).optional(),
    whys: z.array(ChainItem),
    rootCause: z.record(z.string(), z.unknown()).optional(),
  })
  .openapi('RcaAnalysis');

const TraceOut = z
  .object({
    epc: z.string(),
    direction: z.enum(['backward', 'forward']),
    depth: z.number().int(),
    nodes: z.array(
      z.object({
        epc: z.string(),
        depth: z.number().int(),
        via: z.string(),
        from: z.string().nullable(),
        eventId: z.string().nullable(),
      }),
    ),
  })
  .openapi('Trace');

export function rcaRoutes(env: Env, rca: RcaService, graph: GraphRepository) {
  const app = new OpenAPIHono<AppEnv>();
  const IdParam = z.object({ id: z.uuid() });

  app.openapi(
    createRoute({
      method: 'post',
      path: '/rca',
      tags: ['rca'],
      summary: 'Crea un análisis de 5 porqués (problema → porqués → causa raíz → acciones)',
      description:
        'Cada porqué puede citar eventIDs como evidencia (arista EVIDENCED_BY). También se puede capturar embebido en un evento EPCIS como extensión `rca:analysis` (ver docs).',
      security: securityRequirement,
      middleware: [requireScope('rca:write')],
      request: {
        headers: z.object({ 'x-source-system': z.string().optional() }),
        body: { required: true, content: { 'application/json': { schema: RcaInputSchema } } },
      },
      responses: {
        201: {
          description: 'Creado',
          headers: z.object({ Location: z.string() }),
          content: { 'application/json': { schema: z.object({ id: z.uuid() }) } },
        },
        422: { description: 'Evidencias inexistentes, datos sensibles o demasiados porqués' },
        ...errorResponses,
      },
    }),
    async (c) => {
      const p = principalOf(c);
      const input = c.req.valid('json');
      const forbidden = findForbiddenKeys(await c.req.json(), env.FORBIDDEN_EXTENSION_KEYS);
      if (forbidden.length)
        throw new HttpProblem(422, 'Datos sensibles no permitidos', forbidden.join(', '));
      const sourceSystem = resolveSourceSystem(p, c.req.header('x-source-system'));
      const rec = await rca.create(input, sourceSystem, p.id, accessScopeOf(p));
      c.header('Location', `/rca/${rec.id}`);
      return c.json({ id: rec.id }, 201);
    },
  );

  const load = async (id: string, c: Parameters<typeof principalOf>[0]) => {
    const res = await rca.get(id, accessScopeOf(principalOf(c)));
    if (!res) throw new HttpProblem(404, 'No encontrado', 'Análisis inexistente');
    return res;
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/rca/{id}',
      tags: ['rca'],
      summary: 'Análisis completo',
      security: securityRequirement,
      middleware: [requireScope('rca:read')],
      request: { params: IdParam },
      responses: {
        200: { description: 'Análisis', content: { 'application/json': { schema: RcaOut } } },
        404: notFound,
        ...errorResponses,
      },
    }),
    async (c) => {
      const { rec, chain } = await load(c.req.valid('param').id, c);
      const problem = chain.find((x) => x.kind === 'Problem');
      const root = chain.find((x) => x.kind === 'RootCause');
      return c.json(
        {
          id: rec.id,
          title: rec.title,
          status: rec.status,
          sourceSystem: rec.sourceSystem,
          createdBy: rec.createdBy,
          createdAt: rec.createdAt.toISOString(),
          problem,
          whys: chain.filter((x) => x.kind === 'Why'),
          rootCause: root,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/rca/{id}/chain',
      tags: ['rca'],
      summary: 'Cadena ordenada por profundidad (Problem → Why… → RootCause, con acciones)',
      security: securityRequirement,
      middleware: [requireScope('rca:read')],
      request: { params: IdParam },
      responses: {
        200: {
          description: 'Cadena',
          content: {
            'application/json': { schema: z.object({ id: z.uuid(), chain: z.array(ChainItem) }) },
          },
        },
        404: notFound,
        ...errorResponses,
      },
    }),
    async (c) => {
      const id = c.req.valid('param').id;
      const { chain } = await load(id, c);
      return c.json({ id, chain }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/epcs/{epc}/trace',
      tags: ['trace'],
      summary: 'Recorrido por agregaciones y transformaciones',
      description:
        '`backward`: de dónde viene (contenedores y entradas de transformaciones). `forward`: a dónde fue (contenido y salidas). Profundidad máxima configurable (GRAPH_MAX_DEPTH).',
      security: securityRequirement,
      middleware: [requireScope('events:read')],
      request: {
        params: z.object({ epc: z.string().min(1).max(512) }),
        query: z.object({
          direction: z.enum(['backward', 'forward']).default('backward'),
          depth: z.coerce.number().int().min(1).optional(),
        }),
      },
      responses: {
        200: { description: 'Recorrido', content: { 'application/json': { schema: TraceOut } } },
        ...errorResponses,
      },
    }),
    async (c) => {
      const { epc } = c.req.valid('param');
      const { direction, depth } = c.req.valid('query');
      if (depth !== undefined && depth > env.GRAPH_MAX_DEPTH) {
        throw new HttpProblem(400, 'Profundidad excesiva', `Máximo ${env.GRAPH_MAX_DEPTH}`);
      }
      const d = depth ?? Math.min(5, env.GRAPH_MAX_DEPTH);
      const canon = canonicalEpc(epc);
      const nodes = await graph.trace(canon, direction, d, accessScopeOf(principalOf(c)));
      return c.json({ epc: canon, direction, depth: d, nodes }, 200);
    },
  );

  return app;
}
