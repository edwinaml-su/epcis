import type { Env } from '../../config/env.js';
import type { Logger } from '../../lib/logger.js';
import type { HealthPort } from '../../ports/health.js';
import { createDb, createSql } from '../../db/client.js';

/** Construye los adaptadores Postgres (puertos de la arquitectura hexagonal). */
export function createDeps(env: Env, _logger: Logger) {
  const sql = createSql(env);
  const db = createDb(sql);
  const health: HealthPort = {
    async pingDb() {
      const rows = await sql`select 1 as ok`;
      return rows.length === 1;
    },
  };
  return { sql, db, health, close: () => sql.end({ timeout: 5 }) };
}
