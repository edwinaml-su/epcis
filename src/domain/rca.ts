/**
 * Análisis de causa raíz "5 porqués" (reglas puras).
 *
 *  Problem ──WHY──▶ Why(1) ──WHY──▶ Why(2) … ──WHY──▶ RootCause ──CORRECTED_BY──▶ Action
 *     │                │
 *     └─EVIDENCED_BY─▶ EPCISEvent / EPC  (evidencias de trazabilidad)
 */
import { z } from '@hono/zod-openapi';
import type { ChainEntry, EdgeInput, NodeInput } from '../ports/index.js';
import { canonicalEpc } from './epcis.js';
import { epcKey, eventKey } from './graph-projection.js';

export const DEFAULT_MAX_WHYS = 10;

const text = (max: number) => z.string().trim().min(1).max(max);
const eventIds = z.array(z.string().min(1).max(512)).max(50).default([]);

export const RcaInputSchema = z
  .object({
    title: text(200).openapi({ example: 'Medicamento caducado dispensado en Sala 3' }),
    problem: z.object({
      description: text(2000),
      eventIDs: eventIds.openapi({ description: 'Eventos EPCIS que evidencian el problema' }),
      epcs: z.array(z.string().min(1).max(512)).max(50).default([]),
    }),
    whys: z
      .array(
        z.object({
          question: z.string().trim().max(500).optional(),
          answer: text(2000),
          eventIDs: eventIds,
        }),
      )
      .min(1),
    rootCause: z.object({
      description: text(2000),
      category: z.string().trim().max(100).optional(),
    }),
    actions: z
      .array(
        z.object({
          description: text(2000),
          type: z.enum(['corrective', 'preventive']).default('corrective'),
          owner: z
            .string()
            .trim()
            .max(200)
            .optional()
            .openapi({ description: 'Rol o seudónimo, nunca datos personales sensibles' }),
          dueDate: z.iso.date().optional(),
        }),
      )
      .max(20)
      .default([]),
  })
  .openapi('RcaInput');

export type RcaInput = z.infer<typeof RcaInputSchema>;

export const problemKey = (id: string) => `rca:${id}:problem`;
const whyKey = (id: string, n: number) => `rca:${id}:why:${n}`;
const rootKey = (id: string) => `rca:${id}:root`;
const actionKey = (id: string, n: number) => `rca:${id}:action:${n}`;

/** Todos los eventIDs referenciados como evidencia (para validarlos antes de crear el análisis). */
export function referencedEventIds(input: RcaInput): string[] {
  return [...new Set([...input.problem.eventIDs, ...input.whys.flatMap((w) => w.eventIDs)])];
}

/** Plan de nodos y aristas del análisis. */
export function buildRcaGraph(
  id: string,
  input: RcaInput,
  sourceSystem: string,
): { nodes: NodeInput[]; edges: EdgeInput[] } {
  const nodes: NodeInput[] = [];
  const edges: EdgeInput[] = [];
  const ss = sourceSystem;
  const pk = problemKey(id);
  nodes.push({
    label: 'Problem',
    key: pk,
    sourceSystem: ss,
    props: { rcaId: id, title: input.title, description: input.problem.description },
  });
  for (const ev of input.problem.eventIDs)
    edges.push({ srcKey: pk, dstKey: eventKey(ev), type: 'EVIDENCED_BY', sourceSystem: ss });
  for (const epc of input.problem.epcs) {
    const c = canonicalEpc(epc);
    nodes.push({ label: 'EPC', key: epcKey(c), props: { epc: c } });
    edges.push({ srcKey: pk, dstKey: epcKey(c), type: 'EVIDENCED_BY', sourceSystem: ss });
  }

  let prev = pk;
  input.whys.forEach((w, i) => {
    const k = whyKey(id, i + 1);
    nodes.push({
      label: 'Why',
      key: k,
      sourceSystem: ss,
      props: {
        rcaId: id,
        depth: i + 1,
        ...(w.question ? { question: w.question } : {}),
        answer: w.answer,
      },
    });
    edges.push({ srcKey: prev, dstKey: k, type: 'WHY', props: { depth: i + 1 }, sourceSystem: ss });
    for (const ev of w.eventIDs)
      edges.push({ srcKey: k, dstKey: eventKey(ev), type: 'EVIDENCED_BY', sourceSystem: ss });
    prev = k;
  });

  const rk = rootKey(id);
  nodes.push({
    label: 'RootCause',
    key: rk,
    sourceSystem: ss,
    props: { rcaId: id, ...input.rootCause },
  });
  edges.push({
    srcKey: prev,
    dstKey: rk,
    type: 'WHY',
    props: { depth: input.whys.length + 1 },
    sourceSystem: ss,
  });

  input.actions.forEach((a, i) => {
    const k = actionKey(id, i + 1);
    nodes.push({ label: 'Action', key: k, sourceSystem: ss, props: { rcaId: id, ...a } });
    edges.push({ srcKey: rk, dstKey: k, type: 'CORRECTED_BY', sourceSystem: ss });
  });
  return { nodes, edges };
}

/** Representación limpia de la cadena para la API. */
export function formatChain(chain: ChainEntry[]) {
  return chain.map((c) => ({
    depth: c.depth,
    kind: c.label,
    ...Object.fromEntries(Object.entries(c.props).filter(([k]) => k !== 'rcaId')),
    evidence: c.evidence,
    ...(c.actions
      ? {
          actions: c.actions.map((a) =>
            Object.fromEntries(Object.entries(a.props).filter(([k]) => k !== 'rcaId')),
          ),
        }
      : {}),
  }));
}

/**
 * Detecta un análisis RCA embebido en un evento EPCIS como extensión de usuario.
 * El documento debe declarar en @context un prefijo para RCA_NAMESPACE, p. ej.
 *   "@context": ["https://ref.gs1.org/standards/epcis/epcis-context.jsonld", {"rca": "https://…/ns/rca#"}]
 * y el evento llevar  "rca:analysis": { …RcaInput… }.
 */
export function findEmbeddedRca(
  event: Record<string, unknown>,
  context: unknown,
  namespace: string,
): unknown {
  const prefixes = new Set<string>();
  for (const c of Array.isArray(context) ? context : [context]) {
    if (c && typeof c === 'object') {
      for (const [k, v] of Object.entries(c as Record<string, unknown>))
        if (v === namespace) prefixes.add(k);
    }
  }
  for (const [k, v] of Object.entries(event)) {
    if (k === `${namespace}analysis`) return v;
    const i = k.indexOf(':');
    if (i > 0 && prefixes.has(k.slice(0, i)) && k.slice(i + 1) === 'analysis') return v;
  }
  return undefined;
}
