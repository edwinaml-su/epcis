import { z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { PageCursor, StoredEvent } from '../ports/index.js';
import { HttpProblem } from '../lib/problem.js';
import type { AppEnv, Principal } from '../types.js';

export const EPCIS_CONTEXT = 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld';
export const LD_JSON = 'application/ld+json';

export const ProblemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
    instance: z.string().optional(),
    requestId: z.string().optional(),
    errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  })
  .openapi('Problem');

const problem = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: ProblemSchema } },
});

/** Respuestas de error comunes a todas las rutas protegidas. */
export const errorResponses = {
  400: problem('Solicitud inválida'),
  401: problem('No autenticado'),
  403: problem('Scope insuficiente'),
  429: problem('Demasiadas solicitudes'),
} as const;

export const notFound = problem('No encontrado');
export const anyJson = z.record(z.string(), z.unknown());

export const securityRequirement: Record<string, string[]>[] = [
  { ApiKeyAuth: [] },
  { BearerAuth: [] },
];

export function principalOf(c: Context<AppEnv>): Principal {
  const p = c.get('principal');
  if (!p) throw new HttpProblem(401, 'No autenticado');
  return p;
}

/** Evento tal como se devuelve: documento original + eventID + recordTime. */
export function formatEvent(e: StoredEvent): Record<string, unknown> {
  return { ...e.document, eventID: e.eventId, recordTime: e.recordTime.toISOString() };
}

/** Une los @context de los eventos devueltos (prefijos de extensiones) con el contexto EPCIS. */
export function mergeContexts(events: StoredEvent[]): unknown[] {
  const out: unknown[] = [EPCIS_CONTEXT];
  const seen = new Set<string>([JSON.stringify(EPCIS_CONTEXT)]);
  for (const e of events) {
    const ctx = Array.isArray(e.context) ? e.context : e.context ? [e.context] : [];
    for (const c of ctx) {
      if (typeof c === 'string' && c.includes('epcis-context')) continue;
      const k = JSON.stringify(c);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(c);
      }
    }
  }
  return out;
}

export function queryDocument(queryName: string, events: StoredEvent[]) {
  return {
    '@context': mergeContexts(events),
    type: 'EPCISQueryDocument',
    schemaVersion: '2.0',
    creationDate: new Date().toISOString(),
    epcisBody: {
      queryResults: {
        queryName,
        resultsBody: { eventList: events.map(formatEvent) },
      },
    },
  };
}

/**
 * Respuesta JSON-LD. Se tipa como `never` porque zod-openapi solo infiere respuestas `c.json()`
 * y aquí necesitamos Content-Type application/ld+json.
 */
export function ldJson(c: Context, body: unknown, status: 200 | 201 | 202 = 200): never {
  return c.body(JSON.stringify(body), status, { 'Content-Type': LD_JSON }) as never;
}

// --------------------------------------------------------------------------- paginación

export function encodeToken(cur: PageCursor): string {
  return Buffer.from(JSON.stringify(cur), 'utf8').toString('base64url');
}

const CursorSchema = z.object({ t: z.iso.datetime(), pk: z.number().int().nonnegative() });

export function decodeToken(token: string | undefined): PageCursor | undefined {
  if (!token) return undefined;
  try {
    return CursorSchema.parse(JSON.parse(Buffer.from(token, 'base64url').toString('utf8')));
  } catch {
    throw new HttpProblem(400, 'nextPageToken inválido');
  }
}

/** Cabecera Link (RFC 8288) con la siguiente página, como en EPCIS 2.0 REST. */
export function setNextLink(c: Context, next: PageCursor | undefined) {
  if (!next) return;
  const url = new URL(c.req.url);
  url.searchParams.set('nextPageToken', encodeToken(next));
  c.header('Link', `<${url.pathname}${url.search}>; rel="next"`);
}
