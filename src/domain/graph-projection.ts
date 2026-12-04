/**
 * Proyección de eventos EPCIS al grafo de propiedades (pura, sin I/O).
 * Es regenerable: se puede reconstruir el grafo completo releyendo epcis_events.
 *
 *  EPCISEvent ──OBSERVED──▶ EPC              (todo EPC/clase mencionado por el evento)
 *  EPCISEvent ──AT_LOCATION──▶ Location      (readPoint / bizLocation)
 *  EPC(hijo) ──CHILD_OF──▶ EPC(padre)        (AggregationEvent / AssociationEvent, action ≠ DELETE)
 *  EPC(entrada) ──INPUT_TO──▶ EPCISEvent     (TransformationEvent)
 *  EPC(salida) ──OUTPUT_OF──▶ EPCISEvent     (TransformationEvent)
 */
import type { EdgeInput, NodeInput } from '../ports/index.js';
import type { IndexedEvent } from './epcis.js';

export const eventKey = (eventId: string) => `event:${eventId}`;
export const epcKey = (epc: string) => `epc:${epc}`;
export const locationKey = (id: string) => `loc:${id}`;

export interface GraphPlan {
  nodes: NodeInput[];
  edges: EdgeInput[];
}

export function projectEvent(e: IndexedEvent, sourceSystem: string): GraphPlan {
  const ek = eventKey(e.eventId);
  const nodes: NodeInput[] = [
    {
      label: 'EPCISEvent',
      key: ek,
      sourceSystem,
      props: {
        eventId: e.eventId,
        eventType: e.eventType,
        eventTime: e.eventTime.toISOString(),
        bizStep: e.bizStep,
        disposition: e.disposition,
        action: e.action,
      },
    },
  ];
  const edges: EdgeInput[] = [];
  const meta = { eventId: e.eventId, action: e.action };

  for (const ref of e.epcs) {
    nodes.push({ label: 'EPC', key: epcKey(ref.epc), props: { epc: ref.epc } });
    edges.push({
      srcKey: ek,
      dstKey: epcKey(ref.epc),
      type: 'OBSERVED',
      props: { field: ref.field, ...meta },
      sourceSystem,
    });
  }
  for (const [role, id] of [
    ['readPoint', e.readPoint],
    ['bizLocation', e.bizLocation],
  ] as const) {
    if (!id) continue;
    nodes.push({ label: 'Location', key: locationKey(id), props: { id } });
    edges.push({
      srcKey: ek,
      dstKey: locationKey(id),
      type: 'AT_LOCATION',
      props: { role },
      sourceSystem,
    });
  }

  const isHierarchy = e.eventType === 'AggregationEvent' || e.eventType === 'AssociationEvent';
  const parent = e.epcs.find((r) => r.field === 'parentID');
  if (isHierarchy && parent && e.action !== 'DELETE') {
    for (const child of e.epcs.filter(
      (r) => r.field === 'childEPCs' || r.field === 'childQuantityList',
    )) {
      edges.push({
        srcKey: epcKey(child.epc),
        dstKey: epcKey(parent.epc),
        type: 'CHILD_OF',
        props: meta,
        sourceSystem,
      });
    }
  }

  if (e.eventType === 'TransformationEvent') {
    for (const r of e.epcs) {
      if (r.field === 'inputEPCList' || r.field === 'inputQuantityList') {
        edges.push({
          srcKey: epcKey(r.epc),
          dstKey: ek,
          type: 'INPUT_TO',
          props: meta,
          sourceSystem,
        });
      }
      if (r.field === 'outputEPCList' || r.field === 'outputQuantityList') {
        edges.push({
          srcKey: epcKey(r.epc),
          dstKey: ek,
          type: 'OUTPUT_OF',
          props: meta,
          sourceSystem,
        });
      }
    }
  }
  return { nodes, edges };
}
