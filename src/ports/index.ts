/**
 * Puertos (interfaces) de la arquitectura hexagonal. Las rutas y servicios dependen solo de
 * estas interfaces; los adaptadores (adapters/postgres) las implementan. Cambiar Postgres por
 * Apache AGE o Neo4j para el grafo = escribir otro GraphRepository.
 */
import type { IndexedEvent } from '../domain/epcis.js';
import type { Principal, Scope } from '../types.js';

export type { HealthPort } from './health.js';

/** Alcance de autorización a nivel de objeto (OWASP API1). */
export interface AccessScope {
  /** null = sin restricción (admin) */
  sourceSystems: string[] | null;
}

// --------------------------------------------------------------------------- eventos

export interface StoredEvent {
  pk: number;
  eventId: string;
  eventType: string;
  eventTime: Date;
  recordTime: Date;
  sourceSystem: string;
  document: Record<string, unknown>;
  context: unknown;
}

export interface EventFilter {
  eventType?: string[];
  GE_eventTime?: Date;
  LT_eventTime?: Date;
  GE_recordTime?: Date;
  LT_recordTime?: Date;
  EQ_action?: string[];
  EQ_bizStep?: string[];
  EQ_disposition?: string[];
  EQ_readPoint?: string[];
  EQ_bizLocation?: string[];
  EQ_eventID?: string[];
  MATCH_epc?: string[];
  MATCH_anyEPC?: string[];
  MATCH_parentID?: string[];
  MATCH_inputEPC?: string[];
  MATCH_outputEPC?: string[];
  MATCH_epcClass?: string[];
  orderBy?: 'eventTime' | 'recordTime';
  orderDirection?: 'ASC' | 'DESC';
}

export interface PageCursor {
  /** valor de la columna de orden (ISO) */
  t: string;
  pk: number;
}

export interface EventPage {
  events: StoredEvent[];
  next?: PageCursor;
}

export interface NewEvent extends IndexedEvent {
  sourceSystem: string;
  captureId: string;
  context: unknown;
}

export interface EventStore {
  /** Inserta idempotentemente (por eventID). Devuelve los eventos realmente insertados. */
  insert(events: NewEvent[]): Promise<{ inserted: NewEvent[]; duplicates: string[] }>;
  get(eventId: string, scope: AccessScope): Promise<StoredEvent | null>;
  /** IDs de los eventos visibles para el alcance (para validar evidencias RCA). */
  existing(eventIds: string[], scope: AccessScope): Promise<string[]>;
  query(
    filter: EventFilter,
    scope: AccessScope,
    perPage: number,
    after?: PageCursor,
  ): Promise<EventPage>;
  distinct(field: 'eventType' | 'bizStep' | 'bizLocation', scope: AccessScope): Promise<string[]>;
}

// --------------------------------------------------------------------------- grafo

export type NodeLabel =
  'EPCISEvent' | 'EPC' | 'Location' | 'Problem' | 'Why' | 'RootCause' | 'Action';
export type EdgeType =
  | 'OBSERVED'
  | 'AT_LOCATION'
  | 'CHILD_OF'
  | 'INPUT_TO'
  | 'OUTPUT_OF'
  | 'WHY'
  | 'EVIDENCED_BY'
  | 'CORRECTED_BY';

export interface GraphNode {
  id: string;
  label: NodeLabel;
  key: string;
  props: Record<string, unknown>;
}

export interface NodeInput {
  label: NodeLabel;
  key: string;
  props?: Record<string, unknown>;
  sourceSystem?: string | null;
}

export interface EdgeInput {
  srcKey: string;
  dstKey: string;
  type: EdgeType;
  props?: Record<string, unknown>;
  sourceSystem?: string | null;
}

export interface TraceStep {
  epc: string;
  depth: number;
  /** relación por la que se llegó: CHILD_OF (agregación/asociación) o TRANSFORMATION */
  via: 'START' | 'CHILD_OF' | 'TRANSFORMATION';
  from: string | null;
  eventId: string | null;
}

export interface ChainEntry {
  depth: number;
  label: NodeLabel;
  key: string;
  props: Record<string, unknown>;
  evidence: string[];
  actions?: { key: string; props: Record<string, unknown> }[];
}

export interface GraphRepository {
  /** Crea nodos si no existen (por key) y devuelve el mapa key → id. */
  upsertNodes(nodes: NodeInput[]): Promise<Map<string, string>>;
  /** Crea aristas si no existen (src,dst,type). Las keys deben existir. */
  addEdges(edges: EdgeInput[]): Promise<number>;
  trace(
    epc: string,
    direction: 'backward' | 'forward',
    maxDepth: number,
    scope: AccessScope,
  ): Promise<TraceStep[]>;
  /** Cadena de porqués desde el nodo Problem, ordenada por profundidad. */
  whyChain(problemKey: string, maxDepth: number): Promise<ChainEntry[]>;
}

// --------------------------------------------------------------------------- captura

export type JobStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface CaptureJob {
  id: string;
  status: JobStatus;
  errors: unknown[];
  sourceSystem: string;
  clientId: string;
  eventCount: number;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface CaptureJobRepository {
  create(input: {
    sourceSystem: string;
    clientId: string;
    eventCount: number;
  }): Promise<CaptureJob>;
  get(id: string): Promise<CaptureJob | null>;
  markRunning(id: string): Promise<boolean>;
  complete(id: string): Promise<void>;
  fail(id: string, errors: unknown[]): Promise<void>;
}

export interface QueuedCapture {
  msgId: number;
  readCount: number;
  jobId: string;
  document: Record<string, unknown>;
}

export interface CaptureQueue {
  /** false si no hay cola (pgmq no disponible): el llamador procesa en línea. */
  available(): Promise<boolean>;
  enqueue(jobId: string, document: Record<string, unknown>): Promise<void>;
  read(batch: number, visibilitySeconds: number): Promise<QueuedCapture[]>;
  ack(msgId: number): Promise<void>;
  archive(msgId: number): Promise<void>;
}

// --------------------------------------------------------------------------- RCA

export interface RcaRecord {
  id: string;
  title: string;
  problemNodeId: string;
  problemKey: string;
  status: 'open' | 'closed';
  sourceSystem: string;
  createdBy: string;
  createdAt: Date;
}

export interface RcaRepository {
  create(input: Omit<RcaRecord, 'createdAt' | 'status'>): Promise<RcaRecord>;
  get(id: string, scope: AccessScope): Promise<RcaRecord | null>;
}

// --------------------------------------------------------------------------- consultas guardadas

export interface SavedQuery {
  name: string;
  query: EventFilter & Record<string, unknown>;
  createdBy: string;
  createdAt: Date;
}

export interface SavedQueryRepository {
  create(q: Omit<SavedQuery, 'createdAt'>): Promise<'created' | 'exists'>;
  list(owner: string | null): Promise<SavedQuery[]>;
  get(name: string, owner: string | null): Promise<SavedQuery | null>;
}

// --------------------------------------------------------------------------- seguridad

export interface ApiClientRecord {
  id: string;
  name: string;
  keyHash: string;
  scopes: Scope[];
  sourceSystems: string[];
  active: boolean;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

export interface ApiClientRepository {
  findByPrefix(prefix: string): Promise<ApiClientRecord | null>;
  touch(id: string): Promise<void>;
}

export interface AuditEntry {
  requestId: string;
  principal?: Pick<Principal, 'kind' | 'id'>;
  method: string;
  path: string;
  status: number;
  ip: string | null;
}

export interface AuditLog {
  record(entry: AuditEntry): Promise<void>;
}

export interface RateLimiter {
  /** Incrementa el contador del bucket en la ventana actual; devuelve el total y los segundos restantes. */
  hit(bucket: string, windowSeconds: number): Promise<{ count: number; resetSeconds: number }>;
}

// --------------------------------------------------------------------------- unidad de trabajo

export interface TxRepos {
  events: EventStore;
  graph: GraphRepository;
  jobs: CaptureJobRepository;
  rca: RcaRepository;
}

export interface UnitOfWork {
  run<T>(fn: (repos: TxRepos) => Promise<T>): Promise<T>;
}
