import type postgres from 'postgres';
import type {
  AccessScope,
  ApiClientRepository,
  AuditEntry,
  AuditLog,
  CaptureJob,
  CaptureJobRepository,
  CaptureQueue,
  QueuedCapture,
  RateLimiter,
  RcaRecord,
  RcaRepository,
  SavedQuery,
  SavedQueryRepository,
  TxRepos,
  UnitOfWork,
} from '../../ports/index.js';
import type { Scope } from '../../types.js';
import { PgEventStore, scopeClause } from './event-store.js';
import { PgGraphRepository } from './graph-repository.js';

type Sql = postgres.Sql | postgres.TransactionSql;

// --------------------------------------------------------------------------- capture_jobs

interface JobRow {
  id: string;
  status: CaptureJob['status'];
  errors: unknown[];
  source_system: string;
  client_id: string;
  event_count: number;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}
const toJob = (r: JobRow): CaptureJob => ({
  id: r.id,
  status: r.status,
  errors: r.errors,
  sourceSystem: r.source_system,
  clientId: r.client_id,
  eventCount: r.event_count,
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

export class PgCaptureJobs implements CaptureJobRepository {
  constructor(private readonly sql: Sql) {}
  async create(i: { sourceSystem: string; clientId: string; eventCount: number }) {
    const [r] = await this.sql<JobRow[]>`
      insert into epcis.capture_jobs (source_system, client_id, event_count)
      values (${i.sourceSystem}, ${i.clientId}, ${i.eventCount}) returning *`;
    return toJob(r!);
  }
  async get(id: string) {
    const rows = await this.sql<JobRow[]>`select * from epcis.capture_jobs where id = ${id}`;
    return rows[0] ? toJob(rows[0]) : null;
  }
  async markRunning(id: string) {
    const res = await this.sql`
      update epcis.capture_jobs set status = 'running', started_at = coalesce(started_at, now())
      where id = ${id} and status in ('pending', 'running')`;
    return res.count === 1;
  }
  async complete(id: string) {
    await this
      .sql`update epcis.capture_jobs set status = 'completed', finished_at = now(), payload = null where id = ${id}`;
  }
  async fail(id: string, errors: unknown[]) {
    await this.sql`
      update epcis.capture_jobs
      set status = 'failed', finished_at = now(), errors = ${this.sql.json(errors)}, payload = null
      where id = ${id}`;
  }
}

// --------------------------------------------------------------------------- pgmq

const QUEUE = 'epcis_capture';

export class PgmqCaptureQueue implements CaptureQueue {
  private cached: boolean | undefined;
  constructor(private readonly sql: postgres.Sql) {}

  async available() {
    if (this.cached !== undefined) return this.cached;
    try {
      const [r] = await this.sql<{ ok: boolean }[]>`
        select exists (select 1 from pgmq.meta where queue_name = ${QUEUE}) as ok`;
      this.cached = Boolean(r?.ok);
    } catch {
      this.cached = false; // sin extensión o sin permisos → captura en línea
    }
    return this.cached;
  }
  async enqueue(jobId: string, document: Record<string, unknown>) {
    await this.sql`select pgmq.send(${QUEUE}, ${this.sql.json({ jobId, document })})`;
  }
  async read(batch: number, vt: number): Promise<QueuedCapture[]> {
    const rows = await this.sql<
      {
        msg_id: string;
        read_ct: number;
        message: { jobId: string; document: Record<string, unknown> };
      }[]
    >`
      select msg_id, read_ct, message from pgmq.read(${QUEUE}, ${vt}, ${batch})`;
    return rows.map((r) => ({
      msgId: Number(r.msg_id),
      readCount: r.read_ct,
      jobId: r.message.jobId,
      document: r.message.document,
    }));
  }
  async ack(msgId: number) {
    await this.sql`select pgmq.delete(${QUEUE}, ${msgId}::bigint)`;
  }
  async archive(msgId: number) {
    await this.sql`select pgmq.archive(${QUEUE}, ${msgId}::bigint)`;
  }
}

// --------------------------------------------------------------------------- RCA

interface RcaRow {
  id: string;
  title: string;
  problem_node_id: string;
  problem_key: string;
  status: 'open' | 'closed';
  source_system: string;
  created_by: string;
  created_at: Date;
}
const toRca = (r: RcaRow): RcaRecord => ({
  id: r.id,
  title: r.title,
  problemNodeId: r.problem_node_id,
  problemKey: r.problem_key,
  status: r.status,
  sourceSystem: r.source_system,
  createdBy: r.created_by,
  createdAt: r.created_at,
});

export class PgRcaRepository implements RcaRepository {
  constructor(private readonly sql: Sql) {}
  async create(i: Omit<RcaRecord, 'createdAt' | 'status'>) {
    const sql = this.sql;
    await sql`
      insert into epcis.rca_analyses (id, title, problem_node_id, source_system, created_by)
      values (${i.id}, ${i.title}, ${i.problemNodeId}, ${i.sourceSystem}, ${i.createdBy})`;
    return (await this.get(i.id, { sourceSystems: null }))!;
  }
  async get(id: string, scope: AccessScope) {
    const sql = this.sql;
    const rows = await sql<RcaRow[]>`
      select r.*, n.key as problem_key from epcis.rca_analyses r
      join epcis.nodes n on n.id = r.problem_node_id
      where r.id = ${id} ${scopeClause(sql, scope, sql`r.source_system`)}`;
    return rows[0] ? toRca(rows[0]) : null;
  }
}

// --------------------------------------------------------------------------- consultas guardadas

export class PgSavedQueries implements SavedQueryRepository {
  constructor(private readonly sql: Sql) {}
  async create(q: Omit<SavedQuery, 'createdAt'>) {
    const res = await this.sql`
      insert into epcis.saved_queries (name, query, created_by)
      values (${q.name}, ${this.sql.json(q.query)}, ${q.createdBy})
      on conflict (name) do nothing`;
    return res.count === 1 ? 'created' : 'exists';
  }
  async list(owner: string | null) {
    const sql = this.sql;
    const rows = await sql<
      { name: string; query: SavedQuery['query']; created_by: string; created_at: Date }[]
    >`
      select * from epcis.saved_queries
      where ${owner === null} or created_by = ${owner ?? ''}
      order by name limit 500`;
    return rows.map((r) => ({
      name: r.name,
      query: r.query,
      createdBy: r.created_by,
      createdAt: r.created_at,
    }));
  }
  async get(name: string, owner: string | null) {
    const sql = this.sql;
    const rows = await sql<
      { name: string; query: SavedQuery['query']; created_by: string; created_at: Date }[]
    >`
      select * from epcis.saved_queries
      where name = ${name} and (${owner === null} or created_by = ${owner ?? ''})`;
    const r = rows[0];
    return r
      ? { name: r.name, query: r.query, createdBy: r.created_by, createdAt: r.created_at }
      : null;
  }
}

// --------------------------------------------------------------------------- seguridad

export class PgApiClients implements ApiClientRepository {
  constructor(private readonly sql: postgres.Sql) {}
  async findByPrefix(prefix: string) {
    const rows = await this.sql<
      {
        id: string;
        name: string;
        key_hash: string;
        scopes: Scope[];
        source_systems: string[];
        active: boolean;
        expires_at: Date | null;
        revoked_at: Date | null;
      }[]
    >`select id, name, key_hash, scopes, source_systems, active, expires_at, revoked_at
      from epcis.api_clients where key_prefix = ${prefix}`;
    const r = rows[0];
    return r
      ? {
          id: r.id,
          name: r.name,
          keyHash: r.key_hash,
          scopes: r.scopes,
          sourceSystems: r.source_systems,
          active: r.active,
          expiresAt: r.expires_at,
          revokedAt: r.revoked_at,
        }
      : null;
  }
  async touch(id: string) {
    // como mucho una escritura por minuto por cliente
    await this.sql`
      update epcis.api_clients set last_used_at = now()
      where id = ${id} and (last_used_at is null or last_used_at < now() - interval '1 minute')`;
  }
}

export class PgAuditLog implements AuditLog {
  constructor(private readonly sql: postgres.Sql) {}
  async record(e: AuditEntry) {
    const outcome =
      e.status >= 500
        ? 'server_error'
        : e.status === 401 || e.status === 403
          ? 'denied'
          : e.status >= 400
            ? 'client_error'
            : 'success';
    await this.sql`
      insert into epcis.audit_log (request_id, principal_kind, principal_id, method, path, status, ip, outcome)
      values (${e.requestId}, ${e.principal?.kind ?? null}, ${e.principal?.id ?? null}, ${e.method},
              ${e.path.slice(0, 512)}, ${e.status}, ${e.ip}, ${outcome})`;
  }
}

export class PgRateLimiter implements RateLimiter {
  constructor(private readonly sql: postgres.Sql) {}
  async hit(bucket: string, windowSeconds: number) {
    const [r] = await this.sql<{ count: number; reset: number }[]>`
      insert into epcis.rate_limits as rl (bucket, window_start, count)
      values (${bucket}, to_timestamp(floor(extract(epoch from now()) / ${windowSeconds}) * ${windowSeconds}), 1)
      on conflict (bucket, window_start) do update set count = rl.count + 1
      returning count, ceil(extract(epoch from (window_start + make_interval(secs => ${windowSeconds}) - now())))::int as reset`;
    if (Math.random() < 0.01) {
      await this.sql`delete from epcis.rate_limits where window_start < now() - interval '1 hour'`;
    }
    return { count: r!.count, resetSeconds: Math.max(1, r!.reset) };
  }
}

// --------------------------------------------------------------------------- unidad de trabajo

export function reposFor(sql: Sql): TxRepos {
  return {
    events: new PgEventStore(sql),
    graph: new PgGraphRepository(sql),
    jobs: new PgCaptureJobs(sql),
    rca: new PgRcaRepository(sql),
  };
}

export class PgUnitOfWork implements UnitOfWork {
  constructor(private readonly sql: postgres.Sql) {}
  run<T>(fn: (repos: TxRepos) => Promise<T>): Promise<T> {
    return this.sql.begin((tx) => fn(reposFor(tx)));
  }
}
