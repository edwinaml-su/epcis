import postgres from 'postgres';
import type { Env } from '../../config/env.js';
import type { Logger } from '../../lib/logger.js';
import type { HealthPort } from '../../ports/health.js';

export function createDeps(env: Env, _logger: Logger) {
  const sql = postgres(env.DATABASE_URL, {
    ssl: env.DATABASE_SSL === 'disable' ? false : 'require',
    prepare: false,
    max: env.DB_POOL_MAX,
    connection: { statement_timeout: env.DB_STATEMENT_TIMEOUT_MS },
  });
  const health: HealthPort = {
    async pingDb() {
      const rows = await sql`select 1 as ok`;
      return rows.length === 1;
    },
  };
  return { health, close: () => sql.end({ timeout: 5 }) };
}
