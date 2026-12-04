#!/usr/bin/env bash
# Prepara la base local (supabase start o docker compose) para los tests de integración.
# Usa contraseñas SOLO locales; nunca apuntes esto a una base remota.
set -euo pipefail

HOST="${TEST_DB_HOST:-127.0.0.1}"
PORT="${TEST_DB_PORT:-54322}"
ADMIN_USER="${TEST_DB_ADMIN_USER:-postgres}"
ADMIN_PASS="${TEST_DB_ADMIN_PASSWORD:-postgres}"

case "$HOST" in
  127.0.0.1|localhost|db|postgres) ;;
  *) echo "Rechazado: test-db-setup solo opera contra bases locales" >&2; exit 1 ;;
esac

export DATABASE_SSL=disable
export EPCIS_APP_DB_PASSWORD="${EPCIS_APP_DB_PASSWORD:-local_only_app}"
export EPCIS_MIGRATOR_DB_PASSWORD="${EPCIS_MIGRATOR_DB_PASSWORD:-local_only_migrator}"

DATABASE_URL_ADMIN="postgresql://${ADMIN_USER}:${ADMIN_PASS}@${HOST}:${PORT}/postgres" pnpm -s db:bootstrap
DATABASE_URL_DIRECT="postgresql://epcis_migrator:${EPCIS_MIGRATOR_DB_PASSWORD}@${HOST}:${PORT}/postgres" pnpm -s db:migrate

# Simula los roles de Supabase si no existen (Postgres "pelado" en docker compose)
PGPASSWORD="$ADMIN_PASS" psql -h "$HOST" -p "$PORT" -U "$ADMIN_USER" -d postgres -qtAc \
  "do \$\$ begin
     if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
     if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
   end \$\$;" >/dev/null

if [ -n "${GITHUB_ENV:-}" ]; then
  {
    echo "TEST_DATABASE_URL=postgresql://epcis_app:${EPCIS_APP_DB_PASSWORD}@${HOST}:${PORT}/postgres"
    echo "TEST_DATABASE_URL_MIGRATOR=postgresql://epcis_migrator:${EPCIS_MIGRATOR_DB_PASSWORD}@${HOST}:${PORT}/postgres"
    echo "TEST_DATABASE_URL_ADMIN=postgresql://${ADMIN_USER}:${ADMIN_PASS}@${HOST}:${PORT}/postgres"
  } >> "$GITHUB_ENV"
fi
echo "Base local lista (bootstrap + migraciones)"
