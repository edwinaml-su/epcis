/**
 * Bootstrap de la base (una vez por entorno, idempotente). Requiere un usuario
 * administrador (en Supabase: `postgres`) en DATABASE_URL_ADMIN.
 *
 *  1. Crea los roles epcis_app y epcis_migrator (sin superusuario, sin DDL para la app).
 *  2. Les asigna contraseña leyendo EPCIS_APP_DB_PASSWORD / EPCIS_MIGRATOR_DB_PASSWORD.
 *     Las contraseñas viajan como parámetro enlazado; nunca se imprimen ni se escriben en archivos.
 *  3. Crea el schema `epcis` propiedad de epcis_migrator.
 *  4. Habilita pgmq (si existe) y crea la cola `epcis_capture` con permisos para epcis_app.
 *
 * Uso: DATABASE_URL_ADMIN=... pnpm db:bootstrap
 */
import postgres from 'postgres';

const QUEUE = 'epcis_capture';

function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Falta la variable de entorno ${name}`);
    process.exit(1);
  }
  return v;
}

const adminUrl = process.env.DATABASE_URL_ADMIN ?? process.env.DATABASE_URL_DIRECT;
if (!adminUrl) {
  console.error('Falta DATABASE_URL_ADMIN (usuario administrador, p. ej. postgres)');
  process.exit(1);
}
const passwords = {
  epcis_app: required('EPCIS_APP_DB_PASSWORD'),
  epcis_migrator: required('EPCIS_MIGRATOR_DB_PASSWORD'),
};

const sql = postgres(adminUrl, {
  ssl: process.env.DATABASE_SSL === 'disable' ? false : 'require',
  prepare: false,
  max: 1,
  onnotice: () => undefined,
});

async function setPassword(role: 'epcis_app' | 'epcis_migrator', password: string) {
  await sql.begin(async (tx) => {
    // set_config(..., true) es local a la transacción; el DO block lee el valor y usa %L (literal escapado).
    await tx`select set_config('epcis.bootstrap_pw', ${password}, true)`;
    await tx`select set_config('epcis.bootstrap_role', ${role}, true)`;
    await tx`
      do $$
      begin
        execute format('alter role %I with login password %L',
          current_setting('epcis.bootstrap_role'), current_setting('epcis.bootstrap_pw'));
      end $$`;
  });
}

async function main() {
  await sql`
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'epcis_app') then
        create role epcis_app login noinherit nosuperuser nocreatedb nocreaterole noreplication;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'epcis_migrator') then
        create role epcis_migrator login noinherit nosuperuser nocreatedb nocreaterole noreplication;
      end if;
    end $$`;
  for (const [role, pw] of Object.entries(passwords)) {
    await setPassword(role as keyof typeof passwords, pw);
  }
  // Defensa en profundidad: límites por rol
  await sql`alter role epcis_app set statement_timeout = '15s'`;
  await sql`alter role epcis_app set idle_in_transaction_session_timeout = '30s'`;
  await sql`alter role epcis_migrator set lock_timeout = '10s'`;

  // Para poder crear el schema con dueño epcis_migrator
  await sql`grant epcis_migrator to current_user`;
  // drizzle ejecuta CREATE SCHEMA IF NOT EXISTS, que exige CREATE sobre la base
  await sql`
    do $$
    begin
      execute format('grant connect, create on database %I to epcis_migrator', current_database());
      execute format('grant connect on database %I to epcis_app', current_database());
    end $$`;
  await sql`create schema if not exists epcis authorization epcis_migrator`;
  await sql`alter schema epcis owner to epcis_migrator`;
  await sql`revoke all on schema epcis from public`;
  await sql`
    do $$
    declare r text;
    begin
      foreach r in array array['anon','authenticated','service_role'] loop
        if exists (select 1 from pg_roles where rolname = r) then
          execute format('revoke all on schema epcis from %I', r);
        end if;
      end loop;
    end $$`;

  const [{ available } = { available: false }] = await sql<{ available: boolean }[]>`
    select exists (select 1 from pg_available_extensions where name = 'pgmq') as available`;
  if (available) {
    await sql`create extension if not exists pgmq`;
    const [{ exists } = { exists: false }] = await sql<{ exists: boolean }[]>`
      select exists (select 1 from pgmq.meta where queue_name = ${QUEUE}) as exists`;
    if (!exists) await sql`select pgmq.create(${QUEUE})`;
    await sql`grant usage on schema pgmq to epcis_app`;
    await sql`grant select on pgmq.meta to epcis_app`;
    await sql`grant execute on all functions in schema pgmq to epcis_app`;
    await sql`grant select, insert, update, delete on pgmq.q_epcis_capture, pgmq.a_epcis_capture to epcis_app`;
    await sql`grant usage on all sequences in schema pgmq to epcis_app`;
    console.log('pgmq: habilitado, cola epcis_capture lista');
  } else {
    console.log('pgmq: no disponible, la API procesará capturas en línea');
  }
  console.log('bootstrap completado (roles, contraseñas, schema epcis)');
}

main()
  .catch((e: unknown) => {
    // No imprimir el error completo: podría incluir la URL de conexión.
    console.error(
      'bootstrap falló:',
      e instanceof Error ? e.message.replace(/postgres(ql)?:\/\/\S+/g, '[url]') : 'error',
    );
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));
