import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type postgres from 'postgres';
import { connect, dbUrls, hasDb, uid } from '../helpers/db.js';

describe.skipIf(!hasDb)('DB: roles, RLS y append-only', () => {
  let app: postgres.Sql;
  let migrator: postgres.Sql;
  let admin: postgres.Sql;

  beforeAll(() => {
    app = connect(dbUrls.app);
    migrator = connect(dbUrls.migrator);
    admin = connect(dbUrls.admin);
  });
  afterAll(async () => {
    await Promise.all([app.end(), migrator.end(), admin.end()]);
  });

  const insertEvent = (sql: postgres.Sql, id = uid('ni:///sha-256;test')) =>
    sql`insert into epcis.epcis_events
      (event_id, event_hash, event_type, event_time, event_time_zone_offset, source_system, document, capture_id)
      values (${id}, ${id}, 'ObjectEvent', now(), '+00:00', 'TEST', ${sql.json({ type: 'ObjectEvent' })}, gen_random_uuid())
      returning pk`;

  it('epcis_app inserta y lee eventos', async () => {
    const [row] = await insertEvent(app);
    const found = await app`select pk from epcis.epcis_events where pk = ${row!.pk}`;
    expect(found).toHaveLength(1);
  });

  it('epcis_app no puede UPDATE ni DELETE en epcis_events', async () => {
    const [row] = await insertEvent(app);
    await expect(
      app`update epcis.epcis_events set biz_step = 'x' where pk = ${row!.pk}`,
    ).rejects.toThrow(/permission denied/);
    await expect(app`delete from epcis.epcis_events where pk = ${row!.pk}`).rejects.toThrow(
      /permission denied/,
    );
  });

  it('el trigger append-only bloquea UPDATE/DELETE incluso al dueño', async () => {
    const [row] = await insertEvent(migrator);
    await expect(
      migrator`update epcis.epcis_events set biz_step = 'x' where pk = ${row!.pk}`,
    ).rejects.toThrow(/append-only/);
    await expect(migrator`delete from epcis.epcis_events where pk = ${row!.pk}`).rejects.toThrow(
      /append-only/,
    );
    await expect(migrator`truncate epcis.epcis_events cascade`).rejects.toThrow(/append-only/);
  });

  it('audit_log es append-only y epcis_app no puede leerlo', async () => {
    await app`insert into epcis.audit_log (request_id, method, path, status, outcome) values ('r1','GET','/x',200,'success')`;
    await expect(app`select * from epcis.audit_log`).rejects.toThrow(/permission denied/);
    await expect(migrator`delete from epcis.audit_log`).rejects.toThrow(/append-only/);
  });

  it('epcis_app no puede hacer DDL ni crear api_clients', async () => {
    await expect(app`create table epcis.hack (id int)`).rejects.toThrow(/permission denied/);
    await expect(app`drop table epcis.nodes`).rejects.toThrow(/must be owner|permission denied/);
    await expect(
      app`insert into epcis.api_clients (name, key_prefix, key_hash) values ('x', ${uid()}, 'h')`,
    ).rejects.toThrow(/permission denied/);
    await expect(app`update epcis.api_clients set scopes = '{admin}'`).rejects.toThrow(
      /permission denied/,
    );
  });

  it('RLS habilitado y forzado en todas las tablas', async () => {
    const rows = await admin<
      { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'epcis' and c.relkind = 'r' and c.relname <> '__drizzle_migrations'`;
    expect(rows.length).toBeGreaterThanOrEqual(10);
    for (const r of rows) {
      expect(r.relrowsecurity, r.relname).toBe(true);
      expect(r.relforcerowsecurity, r.relname).toBe(true);
    }
  });

  it('anon y authenticated (Supabase Data API) no pueden leer nada', async () => {
    const tables = [
      'epcis_events',
      'event_epcs',
      'nodes',
      'edges',
      'api_clients',
      'rca_analyses',
      'audit_log',
      'capture_jobs',
      'saved_queries',
      'rate_limits',
    ];
    for (const role of ['anon', 'authenticated']) {
      for (const t of tables) {
        await expect(
          admin.begin(async (tx) => {
            await tx`select set_config('role', ${role}, true)`;
            return tx`select 1 from ${tx('epcis')}.${tx(t)} limit 1`;
          }),
          `${role} → ${t}`,
        ).rejects.toThrow(/permission denied/);
      }
    }
  });

  it('el schema epcis no tiene privilegios para PUBLIC/anon/authenticated', async () => {
    const rows = await admin<{ role: string; usage: boolean }[]>`
      select r as role, has_schema_privilege(r, 'epcis', 'USAGE') as usage
      from unnest(array['anon','authenticated']) r
      where exists (select 1 from pg_roles where rolname = r)`;
    for (const r of rows) expect(r.usage, r.role).toBe(false);
  });
});
