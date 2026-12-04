-- 0001_security: roles de mínimo privilegio, RLS deny-by-default, append-only, pgmq.
-- Las contraseñas NUNCA están aquí: las fija scripts/db-bootstrap.ts desde el entorno.
-- Idempotente: se puede ejecutar en Supabase o en cualquier Postgres 15+.

-- 1) Roles (si el bootstrap ya los creó, no hace nada) ----------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'epcis_app') THEN
    CREATE ROLE epcis_app LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'epcis_migrator') THEN
    CREATE ROLE epcis_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'Sin privilegios para crear roles: deben existir (pnpm db:bootstrap)';
END $$;
--> statement-breakpoint

-- 2) Nadie fuera de la API toca el schema epcis --------------------------------
REVOKE ALL ON SCHEMA epcis FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA epcis FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE r text;
BEGIN
  -- Roles de Supabase expuestos vía Data API (PostgREST): sin acceso alguno.
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA epcis FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA epcis FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA epcis FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA epcis FROM %I', r);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint

-- 3) Privilegios mínimos de epcis_app (sin DDL) --------------------------------
GRANT USAGE ON SCHEMA epcis TO epcis_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON epcis.epcis_events, epcis.event_epcs TO epcis_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON epcis.nodes, epcis.edges TO epcis_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON epcis.rca_analyses, epcis.saved_queries TO epcis_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON epcis.capture_jobs TO epcis_app;
--> statement-breakpoint
GRANT SELECT ON epcis.api_clients TO epcis_app;
--> statement-breakpoint
GRANT UPDATE (last_used_at) ON epcis.api_clients TO epcis_app;
--> statement-breakpoint
GRANT INSERT ON epcis.audit_log TO epcis_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON epcis.rate_limits TO epcis_app;
--> statement-breakpoint
GRANT USAGE ON ALL SEQUENCES IN SCHEMA epcis TO epcis_app;
--> statement-breakpoint

-- 4) RLS en TODAS las tablas. Deny-by-default: sin políticas para anon/authenticated.
--    Solo epcis_app tiene políticas (las operaciones reales las limitan los GRANT).
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'epcis' AND tablename <> '__drizzle_migrations' LOOP
    EXECUTE format('ALTER TABLE epcis.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE epcis.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS epcis_app_access ON epcis.%I', t);
    EXECUTE format(
      'CREATE POLICY epcis_app_access ON epcis.%I AS PERMISSIVE FOR ALL TO epcis_app USING (true) WITH CHECK (true)',
      t
    );
  END LOOP;
END $$;
--> statement-breakpoint
-- El dueño (epcis_migrator) también queda sujeto a RLS (FORCE); le damos acceso para mantenimiento.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'epcis' AND tablename <> '__drizzle_migrations' LOOP
    EXECUTE format('DROP POLICY IF EXISTS epcis_migrator_access ON epcis.%I', t);
    EXECUTE format(
      'CREATE POLICY epcis_migrator_access ON epcis.%I AS PERMISSIVE FOR ALL TO epcis_migrator USING (true) WITH CHECK (true)',
      t
    );
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'epcis_migrator no existe todavía';
END $$;
--> statement-breakpoint

-- 5) Append-only: eventos, índice EPC y auditoría -----------------------------
CREATE OR REPLACE FUNCTION epcis.forbid_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'tabla append-only: % no permitido en %.%', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION epcis.forbid_mutation() FROM PUBLIC;
--> statement-breakpoint
DROP TRIGGER IF EXISTS epcis_events_append_only ON epcis.epcis_events;
--> statement-breakpoint
CREATE TRIGGER epcis_events_append_only BEFORE UPDATE OR DELETE ON epcis.epcis_events
  FOR EACH ROW EXECUTE FUNCTION epcis.forbid_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS epcis_events_no_truncate ON epcis.epcis_events;
--> statement-breakpoint
CREATE TRIGGER epcis_events_no_truncate BEFORE TRUNCATE ON epcis.epcis_events
  FOR EACH STATEMENT EXECUTE FUNCTION epcis.forbid_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS event_epcs_append_only ON epcis.event_epcs;
--> statement-breakpoint
CREATE TRIGGER event_epcs_append_only BEFORE UPDATE OR DELETE ON epcis.event_epcs
  FOR EACH ROW EXECUTE FUNCTION epcis.forbid_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS audit_log_append_only ON epcis.audit_log;
--> statement-breakpoint
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON epcis.audit_log
  FOR EACH ROW EXECUTE FUNCTION epcis.forbid_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS audit_log_no_truncate ON epcis.audit_log;
--> statement-breakpoint
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON epcis.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION epcis.forbid_mutation();
--> statement-breakpoint

-- 6) Restricciones de dominio --------------------------------------------------
ALTER TABLE epcis.capture_jobs DROP CONSTRAINT IF EXISTS capture_jobs_status_chk;
--> statement-breakpoint
ALTER TABLE epcis.capture_jobs ADD CONSTRAINT capture_jobs_status_chk
  CHECK (status IN ('pending', 'running', 'completed', 'failed'));
--> statement-breakpoint
ALTER TABLE epcis.nodes DROP CONSTRAINT IF EXISTS nodes_label_chk;
--> statement-breakpoint
ALTER TABLE epcis.nodes ADD CONSTRAINT nodes_label_chk
  CHECK (label IN ('EPCISEvent', 'EPC', 'Location', 'Problem', 'Why', 'RootCause', 'Action'));
--> statement-breakpoint
ALTER TABLE epcis.edges DROP CONSTRAINT IF EXISTS edges_type_chk;
--> statement-breakpoint
ALTER TABLE epcis.edges ADD CONSTRAINT edges_type_chk
  CHECK (type IN ('OBSERVED', 'AT_LOCATION', 'CHILD_OF', 'INPUT_TO', 'OUTPUT_OF', 'WHY', 'EVIDENCED_BY', 'CORRECTED_BY'));
--> statement-breakpoint
ALTER TABLE epcis.api_clients DROP CONSTRAINT IF EXISTS api_clients_scopes_chk;
--> statement-breakpoint
ALTER TABLE epcis.api_clients ADD CONSTRAINT api_clients_scopes_chk
  CHECK (scopes <@ ARRAY['capture:write', 'events:read', 'queries:write', 'rca:write', 'rca:read', 'admin']::text[]);
--> statement-breakpoint

-- 7) pgmq para captura asíncrona (opcional) -------------------------------------
-- Si la extensión no está disponible o no hay privilegios, la API procesa en línea.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pgmq') THEN
    CREATE EXTENSION IF NOT EXISTS pgmq;
  ELSE
    RAISE NOTICE 'pgmq no disponible: captura en línea';
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'Sin privilegios para crear pgmq: ejecútalo con pnpm db:bootstrap';
END $$;
