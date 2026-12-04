import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Env } from '../config/env.js';
import * as schema from './schema.js';

export type Sql = postgres.Sql;
export type Db = ReturnType<typeof drizzle<typeof schema>>;

/**
 * Cliente runtime. Pensado para el pooler de Supabase (Supavisor, modo transacción):
 * prepare:false es obligatorio en ese modo. TLS obligatorio salvo DATABASE_SSL=disable (solo dev/test).
 */
export function createSql(
  env: Pick<Env, 'DATABASE_URL' | 'DATABASE_SSL' | 'DB_POOL_MAX' | 'DB_STATEMENT_TIMEOUT_MS'>,
): Sql {
  const ssl =
    env.DATABASE_SSL === 'disable'
      ? false
      : env.DATABASE_SSL === 'verify-full'
        ? { rejectUnauthorized: true }
        : 'require';
  return postgres(env.DATABASE_URL, {
    ssl,
    prepare: false,
    max: env.DB_POOL_MAX,
    idle_timeout: 20,
    connect_timeout: 10,
    // statement_timeout por conexión: nadie puede tumbar la base con una consulta
    connection: {
      statement_timeout: env.DB_STATEMENT_TIMEOUT_MS,
      application_name: 'trazabilidad-epcis',
    },
    onnotice: () => undefined,
    transform: { undefined: null },
  });
}

export function createDb(sql: Sql): Db {
  return drizzle(sql, { schema });
}
