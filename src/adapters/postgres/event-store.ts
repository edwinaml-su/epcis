import type postgres from 'postgres';
import { canonicalEpc, normalizeCbv } from '../../domain/epcis.js';
import type {
  AccessScope,
  EventFilter,
  EventPage,
  EventStore,
  NewEvent,
  PageCursor,
  StoredEvent,
} from '../../ports/index.js';

type Sql = postgres.Sql | postgres.TransactionSql;

interface EventRow {
  pk: string | number;
  event_id: string;
  event_type: string;
  event_time: Date;
  record_time: Date;
  source_system: string;
  document: Record<string, unknown>;
  context: unknown;
}

const toStored = (r: EventRow): StoredEvent => ({
  pk: Number(r.pk),
  eventId: r.event_id,
  eventType: r.event_type,
  eventTime: r.event_time,
  recordTime: r.record_time,
  sourceSystem: r.source_system,
  document: r.document,
  context: r.context,
});

/** Fragmento SQL que restringe al alcance del cliente (autorización a nivel de objeto). */
export function scopeClause(
  sql: Sql,
  scope: AccessScope,
  column?: postgres.PendingQuery<postgres.Row[]>,
) {
  if (scope.sourceSystems === null) return sql``;
  return sql`and ${column ?? sql`e.source_system`} = any(${scope.sourceSystems}::text[])`;
}

const INSTANCE_FIELDS: Record<string, string[]> = {
  MATCH_epc: ['epcList', 'childEPCs'],
  MATCH_parentID: ['parentID'],
  MATCH_inputEPC: ['inputEPCList'],
  MATCH_outputEPC: ['outputEPCList'],
  MATCH_anyEPC: ['epcList', 'childEPCs', 'parentID', 'inputEPCList', 'outputEPCList'],
  MATCH_epcClass: ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList'],
};

export class PgEventStore implements EventStore {
  constructor(private readonly sql: Sql) {}

  async insert(events: NewEvent[]) {
    const sql = this.sql;
    if (!events.length) return { inserted: [], duplicates: [] };
    const rows = events.map((e) => ({
      event_id: e.eventId,
      event_hash: e.eventHash,
      event_type: e.eventType,
      event_time: e.eventTime,
      event_time_zone_offset: e.eventTimeZoneOffset,
      biz_step: e.bizStep,
      disposition: e.disposition,
      read_point: e.readPoint,
      biz_location: e.bizLocation,
      source_system: e.sourceSystem,
      document: sql.json(e.document as postgres.JSONValue),
      context: e.context === undefined ? null : sql.json(e.context as postgres.JSONValue),
      capture_id: e.captureId,
    }));
    const insertedRows = await sql<{ pk: string; event_id: string }[]>`
      insert into epcis.epcis_events ${sql(rows)}
      on conflict (event_id) do nothing
      returning pk, event_id`;
    const pkById = new Map(insertedRows.map((r) => [r.event_id, Number(r.pk)]));
    const inserted = events.filter((e) => pkById.has(e.eventId));
    const duplicates = events.filter((e) => !pkById.has(e.eventId)).map((e) => e.eventId);
    const epcRows = inserted.flatMap((e) =>
      e.epcs.map((x) => ({ event_pk: pkById.get(e.eventId)!, epc: x.epc, field: x.field })),
    );
    if (epcRows.length) {
      await sql`insert into epcis.event_epcs ${sql(epcRows)} on conflict do nothing`;
    }
    return { inserted, duplicates };
  }

  async get(eventId: string, scope: AccessScope) {
    const sql = this.sql;
    const rows = await sql<EventRow[]>`
      select e.pk, e.event_id, e.event_type, e.event_time, e.record_time, e.source_system, e.document, e.context
      from epcis.epcis_events e
      where e.event_id = ${eventId} ${scopeClause(sql, scope)}`;
    return rows[0] ? toStored(rows[0]) : null;
  }

  async existing(eventIds: string[], scope: AccessScope) {
    if (!eventIds.length) return [];
    const sql = this.sql;
    const rows = await sql<{ event_id: string }[]>`
      select e.event_id from epcis.epcis_events e
      where e.event_id = any(${eventIds}::text[]) ${scopeClause(sql, scope)}`;
    return rows.map((r) => r.event_id);
  }

  async query(
    f: EventFilter,
    scope: AccessScope,
    perPage: number,
    after?: PageCursor,
  ): Promise<EventPage> {
    const sql = this.sql;
    const byRecord = f.orderBy === 'recordTime';
    const desc = f.orderDirection === 'DESC';
    const orderCol = byRecord ? sql`e.record_time` : sql`e.event_time`;
    const conds: postgres.PendingQuery<postgres.Row[]>[] = [];
    const add = (frag: postgres.PendingQuery<postgres.Row[]>) => conds.push(frag);

    if (f.eventType?.length) add(sql`and e.event_type = any(${f.eventType}::text[])`);
    if (f.GE_eventTime) add(sql`and e.event_time >= ${f.GE_eventTime}`);
    if (f.LT_eventTime) add(sql`and e.event_time < ${f.LT_eventTime}`);
    if (f.GE_recordTime) add(sql`and e.record_time >= ${f.GE_recordTime}`);
    if (f.LT_recordTime) add(sql`and e.record_time < ${f.LT_recordTime}`);
    if (f.EQ_bizStep?.length) {
      add(
        sql`and e.biz_step = any(${f.EQ_bizStep.map((v) => normalizeCbv('bizStep', v))}::text[])`,
      );
    }
    if (f.EQ_disposition?.length) {
      add(
        sql`and e.disposition = any(${f.EQ_disposition.map((v) => normalizeCbv('disposition', v))}::text[])`,
      );
    }
    if (f.EQ_readPoint?.length)
      add(sql`and e.read_point = any(${f.EQ_readPoint.map(canonicalEpc)}::text[])`);
    if (f.EQ_bizLocation?.length) {
      add(sql`and e.biz_location = any(${f.EQ_bizLocation.map(canonicalEpc)}::text[])`);
    }
    if (f.EQ_eventID?.length) add(sql`and e.event_id = any(${f.EQ_eventID}::text[])`);
    if (f.EQ_action?.length) add(sql`and e.document->>'action' = any(${f.EQ_action}::text[])`);
    for (const [param, fields] of Object.entries(INSTANCE_FIELDS)) {
      const values = f[param as keyof EventFilter] as string[] | undefined;
      if (values?.length) {
        add(sql`and exists (
          select 1 from epcis.event_epcs x
          where x.event_pk = e.pk and x.field = any(${fields}::text[])
            and x.epc = any(${values.map(canonicalEpc)}::text[]))`);
      }
    }
    if (after) {
      const t = new Date(after.t);
      add(
        desc
          ? sql`and (${orderCol}, e.pk) < (${t}, ${after.pk})`
          : sql`and (${orderCol}, e.pk) > (${t}, ${after.pk})`,
      );
    }
    const where = conds.reduce(
      (acc, c) => sql`${acc} ${c}`,
      sql`where true ${scopeClause(sql, scope)}`,
    );
    const rows = await sql<EventRow[]>`
      select e.pk, e.event_id, e.event_type, e.event_time, e.record_time, e.source_system, e.document, e.context
      from epcis.epcis_events e
      ${where}
      order by ${orderCol} ${desc ? sql`desc` : sql`asc`}, e.pk ${desc ? sql`desc` : sql`asc`}
      limit ${perPage + 1}`;
    const events = rows.slice(0, perPage).map(toStored);
    const last = events[events.length - 1];
    const next =
      rows.length > perPage && last
        ? { t: (byRecord ? last.recordTime : last.eventTime).toISOString(), pk: last.pk }
        : undefined;
    return { events, next };
  }

  async distinct(field: 'eventType' | 'bizStep' | 'bizLocation', scope: AccessScope) {
    const sql = this.sql;
    const col = {
      eventType: sql`e.event_type`,
      bizStep: sql`e.biz_step`,
      bizLocation: sql`e.biz_location`,
    }[field];
    const rows = await sql<{ v: string }[]>`
      select distinct ${col} as v from epcis.epcis_events e
      where ${col} is not null ${scopeClause(sql, scope)}
      order by 1 limit 1000`;
    return rows.map((r) => r.v);
  }
}
