import type postgres from 'postgres';
import { createApp, type AppDeps } from '../../src/app.js';
import { createDepsFromSql } from '../../src/adapters/postgres/deps.js';
import { generateApiKey, hashApiKey } from '../../src/auth/api-key.js';
import { createLogger } from '../../src/lib/logger.js';
import type { Scope } from '../../src/types.js';
import { connect, dbUrls, uid } from './db.js';
import { testEnv } from './env.js';

export const PEPPER = 'test-pepper-test-pepper-test-pepper-0001';

export interface TestApp {
  app: ReturnType<typeof createApp>;
  sql: postgres.Sql;
  flush: () => Promise<void>;
  close: () => Promise<void>;
}

/** App real contra Postgres (rol epcis_app). Las tareas en segundo plano se esperan con flush(). */
export function makeTestApp(
  envOverrides: Record<string, string> = {},
  depOverrides: Partial<AppDeps> = {},
): TestApp {
  const env = testEnv({ DATABASE_URL: dbUrls.app!, API_KEY_PEPPER: PEPPER, ...envOverrides });
  const sql = connect(dbUrls.app);
  const tasks: Promise<unknown>[] = [];
  const app = createApp({
    env,
    logger: createLogger('silent'),
    ...createDepsFromSql(sql),
    background: (t) => {
      tasks.push(t());
    },
    ...depOverrides,
  });
  return {
    app,
    sql,
    flush: async () => {
      while (tasks.length) await Promise.all(tasks.splice(0));
    },
    close: () => sql.end({ timeout: 5 }),
  };
}

export interface TestClient {
  id: string;
  key: string;
  sourceSystem: string;
  headers: Record<string, string>;
}

/** Crea un api_client con el rol migrator (la API no puede crear clientes). */
export async function createClient(
  scopes: Scope[],
  opts: {
    sourceSystems?: string[];
    expiresAt?: Date | null;
    active?: boolean;
    revoked?: boolean;
  } = {},
): Promise<TestClient> {
  const sql = connect(dbUrls.migrator);
  try {
    const { key, prefix } = generateApiKey();
    const sourceSystems = opts.sourceSystems ?? [uid('SYS')];
    const [row] = await sql<{ id: string }[]>`
      insert into epcis.api_clients (name, key_prefix, key_hash, scopes, source_systems, active, expires_at, revoked_at)
      values (${uid('client')}, ${prefix}, ${hashApiKey(key, PEPPER)}, ${scopes}::text[], ${sourceSystems}::text[],
              ${opts.active ?? true}, ${opts.expiresAt ?? null}, ${opts.revoked ? new Date() : null})
      returning id`;
    return { id: row!.id, key, sourceSystem: sourceSystems[0]!, headers: { 'X-API-Key': key } };
  } finally {
    await sql.end();
  }
}

export const ld = { 'Content-Type': 'application/ld+json' };

/** Copia del documento con eventIDs únicos (para aislar tests). */
export function withUniqueIds(
  doc: Record<string, unknown>,
  tag = uid('ev'),
): Record<string, unknown> {
  const copy = structuredClone(doc) as { epcisBody: { eventList: Record<string, unknown>[] } };
  copy.epcisBody.eventList.forEach((e, i) => (e.eventID = `urn:uuid:${tag}-${i}`));
  return copy;
}
