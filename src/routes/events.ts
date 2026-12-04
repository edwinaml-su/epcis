import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Env } from '../config/env.js';
import { EVENT_TYPES } from '../domain/epcis.js';
import { HttpProblem } from '../lib/problem.js';
import { accessScopeOf, requireScope } from '../middleware/auth.js';
import type { EventStore, SavedQuery, SavedQueryRepository } from '../ports/index.js';
import type { AppEnv } from '../types.js';
import {
  anyJson,
  decodeToken,
  errorResponses,
  formatEvent,
  LD_JSON,
  ldJson,
  mergeContexts,
  notFound,
  principalOf,
  queryDocument,
  securityRequirement,
  setNextLink,
} from './common.js';

/** Lista EPCIS: parámetro repetido o valores separados por "|". */
const list = (max = 50) =>
  z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((v) =>
      v === undefined ? undefined : (Array.isArray(v) ? v : [v]).flatMap((x) => x.split('|')),
    )
    .pipe(z.array(z.string().min(1).max(512)).max(max).optional());

const time = z.iso
  .datetime({ offset: true })
  .optional()
  .transform((v) => (v ? new Date(v) : undefined));

export const FilterSchema = z.object({
  eventType: list(5).pipe(z.array(z.enum(EVENT_TYPES)).optional()),
  GE_eventTime: time,
  LT_eventTime: time,
  GE_recordTime: time,
  LT_recordTime: time,
  EQ_action: list(3).pipe(z.array(z.enum(['ADD', 'OBSERVE', 'DELETE'])).optional()),
  EQ_bizStep: list(),
  EQ_disposition: list(),
  EQ_readPoint: list(),
  EQ_bizLocation: list(),
  EQ_eventID: list(),
  MATCH_epc: list(),
  MATCH_anyEPC: list(),
  MATCH_parentID: list(),
  MATCH_inputEPC: list(),
  MATCH_outputEPC: list(),
  MATCH_epcClass: list(),
  orderBy: z.enum(['eventTime', 'recordTime']).optional(),
  orderDirection: z.enum(['ASC', 'DESC']).optional(),
});

const PageSchema = z.object({
  perPage: z.coerce.number().int().min(1).optional(),
  nextPageToken: z.string().max(512).optional(),
});

const QueryParams = FilterSchema.extend(PageSchema.shape);

const ldResponse = (description: string) => ({
  description,
  content: { [LD_JSON]: { schema: anyJson } },
});

function perPageOf(env: Env, requested?: number) {
  if (requested !== undefined && requested > env.MAX_PER_PAGE) {
    throw new HttpProblem(413, 'perPage excede el máximo', `Máximo ${env.MAX_PER_PAGE}`);
  }
  return requested ?? env.DEFAULT_PER_PAGE;
}

export function eventRoutes(env: Env, events: EventStore, queries: SavedQueryRepository) {
  const app = new OpenAPIHono<AppEnv>();
  const read = [requireScope('events:read')];

  // ------------------------------------------------------------------ GET /events
  app.openapi(
    createRoute({
      method: 'get',
      path: '/events',
      tags: ['events'],
      summary: 'Consulta de eventos (filtros EPCIS 2.0, paginación con nextPageToken)',
      security: securityRequirement,
      middleware: read,
      request: { query: QueryParams },
      responses: {
        200: ldResponse('EPCISQueryDocument'),
        413: { description: 'perPage excesivo' },
        ...errorResponses,
      },
    }),
    async (c) => {
      const { perPage, nextPageToken, ...filter } = c.req.valid('query');
      const scope = accessScopeOf(principalOf(c));
      const page = await events.query(
        filter,
        scope,
        perPageOf(env, perPage),
        decodeToken(nextPageToken),
      );
      setNextLink(c, page.next);
      return ldJson(c, queryDocument('SimpleEventQuery', page.events));
    },
  );

  // ------------------------------------------------------------------ GET /events/{eventID}
  app.openapi(
    createRoute({
      method: 'get',
      path: '/events/{eventID}',
      tags: ['events'],
      summary: 'Un evento por eventID',
      security: securityRequirement,
      middleware: read,
      request: { params: z.object({ eventID: z.string().min(1).max(512) }) },
      responses: { 200: ldResponse('Evento'), 404: notFound, ...errorResponses },
    }),
    async (c) => {
      const scope = accessScopeOf(principalOf(c));
      const e = await events.get(c.req.valid('param').eventID, scope);
      if (!e) throw new HttpProblem(404, 'No encontrado', 'Evento inexistente');
      return ldJson(c, { '@context': mergeContexts([e]), ...formatEvent(e) });
    },
  );

  // ------------------------------------------------------------------ catálogos
  const catalog = (
    path: '/eventTypes' | '/bizSteps' | '/bizLocations',
    field: 'eventType' | 'bizStep' | 'bizLocation',
  ) =>
    app.openapi(
      createRoute({
        method: 'get',
        path,
        tags: ['events'],
        summary: `Valores distintos de ${field} visibles para el cliente`,
        security: securityRequirement,
        middleware: read,
        responses: {
          200: {
            description: 'Lista',
            content: { 'application/json': { schema: z.object({ member: z.array(z.string()) }) } },
          },
          ...errorResponses,
        },
      }),
      async (c) => {
        const scope = accessScopeOf(principalOf(c));
        const values =
          field === 'eventType' ? [...EVENT_TYPES] : await events.distinct(field, scope);
        return c.json({ member: values }, 200);
      },
    );
  catalog('/eventTypes', 'eventType');
  catalog('/bizSteps', 'bizStep');
  catalog('/bizLocations', 'bizLocation');

  // ------------------------------------------------------------------ GET /epcs/{epc}/events
  app.openapi(
    createRoute({
      method: 'get',
      path: '/epcs/{epc}/events',
      tags: ['events'],
      summary: 'Eventos que mencionan un EPC (URN o GS1 Digital Link, URL-encoded)',
      security: securityRequirement,
      middleware: read,
      request: { params: z.object({ epc: z.string().min(1).max(512) }), query: PageSchema },
      responses: { 200: ldResponse('EPCISQueryDocument'), ...errorResponses },
    }),
    async (c) => {
      const { epc } = c.req.valid('param');
      const { perPage, nextPageToken } = c.req.valid('query');
      const scope = accessScopeOf(principalOf(c));
      const page = await events.query(
        { MATCH_anyEPC: [epc], MATCH_epcClass: undefined },
        scope,
        perPageOf(env, perPage),
        decodeToken(nextPageToken),
      );
      setNextLink(c, page.next);
      return ldJson(c, queryDocument('SimpleEventQuery', page.events));
    },
  );

  // ------------------------------------------------------------------ consultas con nombre
  const write = [requireScope('queries:write')];
  const NamedQuery = z
    .object({
      name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
      query: FilterSchema.partial().passthrough(),
    })
    .openapi('NamedQuery');

  app.openapi(
    createRoute({
      method: 'post',
      path: '/queries',
      tags: ['queries'],
      summary: 'Crea una consulta con nombre',
      security: securityRequirement,
      middleware: write,
      request: {
        body: { required: true, content: { 'application/json': { schema: NamedQuery } } },
      },
      responses: {
        201: { description: 'Creada', headers: z.object({ Location: z.string() }) },
        409: { description: 'Ya existe' },
        ...errorResponses,
      },
    }),
    async (c) => {
      const p = principalOf(c);
      const body = c.req.valid('json');
      // se guarda la consulta tal como llegó (strings), se revalida al ejecutarla
      const raw = await c.req.json<{ query: SavedQuery['query'] }>();
      const res = await queries.create({
        name: body.name,
        query: raw.query,
        createdBy: p.id,
      });
      if (res === 'exists')
        throw new HttpProblem(409, 'Conflicto', 'Ya existe una consulta con ese nombre');
      c.header('Location', `/queries/${body.name}`);
      return c.body(null, 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/queries',
      tags: ['queries'],
      summary: 'Lista de consultas con nombre del cliente',
      security: securityRequirement,
      middleware: read,
      responses: {
        200: {
          description: 'Lista',
          content: { 'application/json': { schema: z.array(NamedQuery) } },
        },
        ...errorResponses,
      },
    }),
    async (c) => {
      const p = principalOf(c);
      const owner = p.scopes.includes('admin') ? null : p.id;
      const all = await queries.list(owner);
      return c.json(
        all.map((q) => ({ name: q.name, query: q.query })) as z.infer<typeof NamedQuery>[],
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/queries/{queryName}/events',
      tags: ['queries'],
      summary: 'Ejecuta una consulta con nombre',
      security: securityRequirement,
      middleware: read,
      request: {
        params: z.object({ queryName: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }),
        query: PageSchema,
      },
      responses: { 200: ldResponse('EPCISQueryDocument'), 404: notFound, ...errorResponses },
    }),
    async (c) => {
      const p = principalOf(c);
      const { queryName } = c.req.valid('param');
      const { perPage, nextPageToken } = c.req.valid('query');
      const q = await queries.get(queryName, p.scopes.includes('admin') ? null : p.id);
      if (!q) throw new HttpProblem(404, 'No encontrado', 'Consulta inexistente');
      const parsed = FilterSchema.safeParse(q.query);
      if (!parsed.success) throw new HttpProblem(400, 'Consulta guardada inválida');
      const page = await events.query(
        parsed.data,
        accessScopeOf(p),
        perPageOf(env, perPage),
        decodeToken(nextPageToken),
      );
      setNextLink(c, page.next);
      return ldJson(c, queryDocument(queryName, page.events));
    },
  );

  return app;
}
