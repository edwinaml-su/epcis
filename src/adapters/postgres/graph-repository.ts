import type postgres from 'postgres';
import type {
  AccessScope,
  ChainEntry,
  EdgeInput,
  GraphRepository,
  NodeInput,
  NodeLabel,
  TraceStep,
} from '../../ports/index.js';

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * Grafo de propiedades sobre tablas relacionales (nodes/edges) con CTE recursivas.
 * Para migrar a Apache AGE o Neo4j basta con otra implementación de GraphRepository
 * (ver README, sección "Migrar el grafo a Apache AGE").
 */
export class PgGraphRepository implements GraphRepository {
  constructor(private readonly sql: Sql) {}

  async upsertNodes(nodes: NodeInput[]) {
    const sql = this.sql;
    const map = new Map<string, string>();
    if (!nodes.length) return map;
    const unique = [...new Map(nodes.map((n) => [n.key, n])).values()];
    const payload = unique.map((n) => ({
      label: n.label,
      key: n.key,
      props: n.props ?? {},
      source_system: n.sourceSystem ?? null,
    }));
    await sql`
      insert into epcis.nodes (label, key, props, source_system)
      select v.label, v.key, v.props, v.source_system
      from jsonb_to_recordset(${sql.json(payload)})
        as v(label text, key text, props jsonb, source_system text)
      on conflict (key) do nothing`;
    const rows = await sql<{ id: string; key: string }[]>`
      select id, key from epcis.nodes where key = any(${unique.map((n) => n.key)}::text[])`;
    for (const r of rows) map.set(r.key, r.id);
    return map;
  }

  async addEdges(edges: EdgeInput[]) {
    const sql = this.sql;
    if (!edges.length) return 0;
    const payload = edges.map((e) => ({
      src: e.srcKey,
      dst: e.dstKey,
      type: e.type,
      props: e.props ?? {},
      source_system: e.sourceSystem ?? null,
    }));
    const res = await sql`
      insert into epcis.edges (src, dst, type, props, source_system)
      select s.id, d.id, v.type, v.props, v.source_system
      from jsonb_to_recordset(${sql.json(payload)})
        as v(src text, dst text, type text, props jsonb, source_system text)
      join epcis.nodes s on s.key = v.src
      join epcis.nodes d on d.key = v.dst
      on conflict (src, dst, type) do nothing`;
    return res.count;
  }

  async trace(
    epc: string,
    direction: 'backward' | 'forward',
    maxDepth: number,
    scope: AccessScope,
  ) {
    const sql = this.sql;
    const all = scope.sourceSystems === null;
    const allowed = scope.sourceSystems ?? [];
    const visible = (alias: string) =>
      alias === 'c'
        ? sql`(${all} or c.source_system = any(${allowed}::text[]))`
        : alias === 'o'
          ? sql`(${all} or o.source_system = any(${allowed}::text[]))`
          : sql`(${all} or i.source_system = any(${allowed}::text[]))`;

    // backward: hijo → contenedor (CHILD_OF) y salida → entradas de su transformación
    // forward:  contenedor → hijos y entrada → salidas
    const step =
      direction === 'backward'
        ? sql`
          select c.dst as next, 'CHILD_OF'::text as via, (c.props->>'eventId') as event_id
          from epcis.edges c where c.src = w.id and c.type = 'CHILD_OF' and ${visible('c')}
          union all
          select i.src as next, 'TRANSFORMATION'::text as via, (o.props->>'eventId') as event_id
          from epcis.edges o
          join epcis.edges i on i.dst = o.dst and i.type = 'INPUT_TO'
          where o.src = w.id and o.type = 'OUTPUT_OF' and ${visible('o')} and ${visible('i')}`
        : sql`
          select c.src as next, 'CHILD_OF'::text as via, (c.props->>'eventId') as event_id
          from epcis.edges c where c.dst = w.id and c.type = 'CHILD_OF' and ${visible('c')}
          union all
          select o.src as next, 'TRANSFORMATION'::text as via, (o.props->>'eventId') as event_id
          from epcis.edges i
          join epcis.edges o on o.dst = i.dst and o.type = 'OUTPUT_OF'
          where i.src = w.id and i.type = 'INPUT_TO' and ${visible('o')} and ${visible('i')}`;

    const rows = await sql<
      {
        key: string;
        depth: number;
        via: string;
        from_key: string | null;
        event_id: string | null;
      }[]
    >`
      with recursive walk(id, depth, via, from_id, event_id, path) as (
        select n.id, 0, 'START'::text, null::uuid, null::text, array[n.id]
        from epcis.nodes n where n.key = ${'epc:' + epc}
        union all
        select r.next, w.depth + 1, r.via, w.id, r.event_id, w.path || r.next
        from walk w
        cross join lateral (${step}) r
        where w.depth < ${maxDepth} and not r.next = any(w.path)
      )
      select n.key, w.depth, w.via, f.key as from_key, w.event_id
      from walk w
      join epcis.nodes n on n.id = w.id
      left join epcis.nodes f on f.id = w.from_id
      order by w.depth, n.key
      limit 2000`;
    const strip = (k: string) => (k.startsWith('epc:') ? k.slice(4) : k);
    const seen = new Set<string>();
    const out: TraceStep[] = [];
    for (const r of rows) {
      const id = `${r.key}|${r.from_key ?? ''}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        epc: strip(r.key),
        depth: Number(r.depth),
        via: r.via as TraceStep['via'],
        from: r.from_key ? strip(r.from_key) : null,
        eventId: r.event_id,
      });
    }
    return out;
  }

  async whyChain(problemKey: string, maxDepth: number): Promise<ChainEntry[]> {
    const sql = this.sql;
    const rows = await sql<
      {
        depth: number;
        label: NodeLabel;
        key: string;
        props: Record<string, unknown>;
        evidence: string[] | null;
        actions: { key: string; props: Record<string, unknown> }[] | null;
      }[]
    >`
      with recursive chain(id, depth, path) as (
        select n.id, 0, array[n.id] from epcis.nodes n where n.key = ${problemKey}
        union all
        select e.dst, c.depth + 1, c.path || e.dst
        from chain c join epcis.edges e on e.src = c.id and e.type = 'WHY'
        where c.depth < ${maxDepth} and not e.dst = any(c.path)
      )
      select c.depth, n.label, n.key, n.props,
        (select array_agg(ev.props->>'eventId' order by ev.props->>'eventId')
           from epcis.edges x join epcis.nodes ev on ev.id = x.dst
          where x.src = n.id and x.type = 'EVIDENCED_BY' and ev.label = 'EPCISEvent') as evidence,
        (select jsonb_agg(jsonb_build_object('key', a.key, 'props', a.props) order by a.key)
           from epcis.edges y join epcis.nodes a on a.id = y.dst
          where y.src = n.id and y.type = 'CORRECTED_BY') as actions
      from chain c join epcis.nodes n on n.id = c.id
      order by c.depth`;
    return rows.map((r) => ({
      depth: Number(r.depth),
      label: r.label,
      key: r.key,
      props: r.props,
      evidence: r.evidence ?? [],
      ...(r.actions ? { actions: r.actions } : {}),
    }));
  }
}
