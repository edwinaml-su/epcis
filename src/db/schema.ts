import { sql } from 'drizzle-orm';
import {
  bigserial,
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Todas las tablas viven en el schema `epcis`, que NO se expone en la Data API
 * de Supabase (PostgREST). Ver drizzle/0001_security.sql para roles, RLS y triggers.
 */
export const epcis = pgSchema('epcis');

const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** Fuente de verdad, append-only (trigger bloquea UPDATE/DELETE/TRUNCATE). */
export const epcisEvents = epcis.table(
  'epcis_events',
  {
    pk: bigserial('pk', { mode: 'number' }).primaryKey(),
    eventId: text('event_id').notNull(),
    eventHash: text('event_hash').notNull(),
    eventType: text('event_type').notNull(),
    eventTime: tstz('event_time').notNull(),
    eventTimeZoneOffset: text('event_time_zone_offset').notNull(),
    recordTime: tstz('record_time').notNull().defaultNow(),
    bizStep: text('biz_step'),
    disposition: text('disposition'),
    readPoint: text('read_point'),
    bizLocation: text('biz_location'),
    sourceSystem: text('source_system').notNull(),
    document: jsonb('document').notNull(),
    /** @context del documento de captura (para resolver prefijos de extensiones al devolver). */
    context: jsonb('context'),
    captureId: uuid('capture_id').notNull(),
  },
  (t) => [
    uniqueIndex('epcis_events_event_id_uq').on(t.eventId),
    index('epcis_events_event_time_idx').on(t.eventTime),
    index('epcis_events_record_time_idx').on(t.recordTime, t.pk),
    index('epcis_events_biz_step_idx').on(t.bizStep),
    index('epcis_events_biz_location_idx').on(t.bizLocation),
    index('epcis_events_source_system_idx').on(t.sourceSystem, t.pk),
    index('epcis_events_hash_idx').on(t.eventHash),
    index('epcis_events_document_gin').using('gin', t.document.op('jsonb_path_ops')),
  ],
);

/** Índice EPC → evento (para MATCH_epc y /epcs/{epc}/events). También append-only. */
export const eventEpcs = epcis.table(
  'event_epcs',
  {
    eventPk: bigint('event_pk', { mode: 'number' })
      .notNull()
      .references(() => epcisEvents.pk),
    epc: text('epc').notNull(),
    /** epcList, parentID, childEPCs, inputEPCList, outputEPCList, quantityList, ... */
    field: text('field').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.eventPk, t.epc, t.field] }),
    index('event_epcs_epc_idx').on(t.epc, t.eventPk),
  ],
);

export const captureJobs = epcis.table(
  'capture_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    status: text('status', { enum: ['pending', 'running', 'completed', 'failed'] })
      .notNull()
      .default('pending'),
    errors: jsonb('errors')
      .notNull()
      .default(sql`'[]'::jsonb`),
    sourceSystem: text('source_system').notNull(),
    clientId: text('client_id').notNull(),
    eventCount: integer('event_count').notNull().default(0),
    /** Documento pendiente cuando no hay pgmq; se vacía al completar. */
    payload: jsonb('payload'),
    createdAt: tstz('created_at').notNull().defaultNow(),
    startedAt: tstz('started_at'),
    finishedAt: tstz('finished_at'),
  },
  (t) => [index('capture_jobs_status_idx').on(t.status, t.createdAt)],
);

/** Grafo de propiedades: proyección regenerable desde epcis_events + RCA. */
export const nodes = epcis.table(
  'nodes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    label: text('label', {
      enum: ['EPCISEvent', 'EPC', 'Location', 'Problem', 'Why', 'RootCause', 'Action'],
    }).notNull(),
    key: text('key').notNull(),
    props: jsonb('props')
      .notNull()
      .default(sql`'{}'::jsonb`),
    sourceSystem: text('source_system'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('nodes_key_uq').on(t.key),
    index('nodes_label_idx').on(t.label),
    index('nodes_props_gin').using('gin', t.props.op('jsonb_path_ops')),
  ],
);

export const edges = epcis.table(
  'edges',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    src: uuid('src')
      .notNull()
      .references(() => nodes.id),
    dst: uuid('dst')
      .notNull()
      .references(() => nodes.id),
    type: text('type', {
      enum: [
        'OBSERVED',
        'AT_LOCATION',
        'CHILD_OF',
        'INPUT_TO',
        'OUTPUT_OF',
        'WHY',
        'EVIDENCED_BY',
        'CORRECTED_BY',
      ],
    }).notNull(),
    props: jsonb('props')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Sistema origen del evento/análisis que creó la arista (autorización a nivel de objeto). */
    sourceSystem: text('source_system'),
    createdAt: tstz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('edges_source_system_idx').on(t.sourceSystem),
    unique('edges_src_dst_type_source_uq')
      .on(t.src, t.dst, t.type, t.sourceSystem)
      .nullsNotDistinct(),
    index('edges_src_type_idx').on(t.src, t.type),
    index('edges_dst_type_idx').on(t.dst, t.type),
  ],
);

export const rcaAnalyses = epcis.table(
  'rca_analyses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: text('title').notNull(),
    problemNodeId: uuid('problem_node_id')
      .notNull()
      .references(() => nodes.id),
    status: text('status', { enum: ['open', 'closed'] })
      .notNull()
      .default('open'),
    sourceSystem: text('source_system').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: tstz('created_at').notNull().defaultNow(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [index('rca_source_system_idx').on(t.sourceSystem, t.createdAt)],
);

export const apiClients = epcis.table('api_clients', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** Parte pública de la key (epk_<prefix>_...), para buscar sin exponer el secreto. */
  keyPrefix: text('key_prefix').notNull().unique(),
  /** SHA-256(pepper || key) en hex. */
  keyHash: text('key_hash').notNull(),
  scopes: text('scopes')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  sourceSystems: text('source_systems')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  active: boolean('active').notNull().default(true),
  expiresAt: tstz('expires_at'),
  lastUsedAt: tstz('last_used_at'),
  revokedAt: tstz('revoked_at'),
  createdAt: tstz('created_at').notNull().defaultNow(),
});

/** Consultas con nombre (POST /queries). */
export const savedQueries = epcis.table('saved_queries', {
  name: text('name').primaryKey(),
  query: jsonb('query').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: tstz('created_at').notNull().defaultNow(),
});

/** Auditoría append-only. Nunca guarda el body. */
export const auditLog = epcis.table(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: tstz('at').notNull().defaultNow(),
    requestId: text('request_id').notNull(),
    principalKind: text('principal_kind'),
    principalId: text('principal_id'),
    method: text('method').notNull(),
    path: text('path').notNull(),
    status: integer('status').notNull(),
    ip: text('ip'),
    outcome: text('outcome', {
      enum: ['success', 'client_error', 'denied', 'server_error'],
    }).notNull(),
  },
  (t) => [
    index('audit_log_at_idx').on(t.at),
    index('audit_log_principal_idx').on(t.principalId, t.at),
  ],
);

/** Rate limiting persistente (ventana fija por minuto), compartido entre instancias serverless. */
export const rateLimits = epcis.table(
  'rate_limits',
  {
    bucket: text('bucket').notNull(),
    windowStart: tstz('window_start').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.bucket, t.windowStart] }),
    index('rate_limits_window_idx').on(t.windowStart),
  ],
);
