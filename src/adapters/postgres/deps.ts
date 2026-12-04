import type { Env } from '../../config/env.js';
import type { Logger } from '../../lib/logger.js';
import type { HealthPort } from '../../ports/health.js';
import { createSql, type Sql } from '../../db/client.js';
import { PgEventStore } from './event-store.js';
import { PgGraphRepository } from './graph-repository.js';
import {
  PgApiClients,
  PgAuditLog,
  PgCaptureJobs,
  PgmqCaptureQueue,
  PgRateLimiter,
  PgSavedQueries,
  PgUnitOfWork,
} from './repositories.js';

/** Construye todos los adaptadores Postgres (puertos de la arquitectura hexagonal). */
export function createDepsFromSql(sql: Sql) {
  const health: HealthPort = {
    async pingDb() {
      const rows = await sql`select 1 as ok`;
      return rows.length === 1;
    },
  };
  return {
    health,
    uow: new PgUnitOfWork(sql),
    events: new PgEventStore(sql),
    graph: new PgGraphRepository(sql),
    jobs: new PgCaptureJobs(sql),
    queue: new PgmqCaptureQueue(sql),
    savedQueries: new PgSavedQueries(sql),
    apiClients: new PgApiClients(sql),
    auditLog: new PgAuditLog(sql),
    rateLimiter: new PgRateLimiter(sql),
  };
}

export function createDeps(env: Env, _logger: Logger) {
  const sql = createSql(env);
  return { sql, ...createDepsFromSql(sql), close: () => sql.end({ timeout: 5 }) };
}
