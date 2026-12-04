# Seguridad: diseño, runbook y checklist OWASP

> Objetivo: que desplegar sea seguro por defecto. Si una verificación de seguridad falla, el
> pipeline no despliega.

## 1. Base de datos

| Control                                                                                                                                                                                                                            | Dónde                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Tablas en schema `epcis`, **no** expuesto por la Data API (PostgREST). `supabase/config.toml` solo expone `public` y `graphql_public`; en el proyecto remoto, revisa _Settings → API → Exposed schemas_ y **no** agregues `epcis`. | `drizzle/0000_init.sql`, `supabase/config.toml`                  |
| `revoke all` a `PUBLIC`, `anon`, `authenticated` y `service_role` sobre el schema, tablas, secuencias y funciones.                                                                                                                 | `drizzle/0001_security.sql`                                      |
| RLS **habilitado y forzado** en todas las tablas; políticas solo para `epcis_app` y `epcis_migrator`.                                                                                                                              | `drizzle/0001_security.sql`                                      |
| `epcis_app`: `SELECT, INSERT` en eventos y grafo; sin `UPDATE/DELETE` en `epcis_events`; sin DDL; solo `INSERT` en `audit_log`; solo `UPDATE(last_used_at)` en `api_clients`.                                                      | `drizzle/0001_security.sql`                                      |
| `epcis_migrator`: dueño del schema, ejecuta migraciones. Contraseñas fijadas desde el entorno por `pnpm db:bootstrap` (parámetro enlazado + `format('%L')`), nunca en archivos.                                                    | `scripts/db-bootstrap.ts`                                        |
| Append-only por trigger (`UPDATE`, `DELETE`, `TRUNCATE` → error) en `epcis_events`, `event_epcs` y `audit_log`, incluso para el dueño.                                                                                             | `drizzle/0001_security.sql`                                      |
| TLS obligatorio (`DATABASE_SSL=require`; `verify-full` si el entorno tiene la CA). `disable` está prohibido en producción (falla al arrancar).                                                                                     | `src/config/env.ts`, `src/db/client.ts`                          |
| `statement_timeout` por conexión (5 s por defecto) y por rol (15 s), `idle_in_transaction_session_timeout`.                                                                                                                        | `src/db/client.ts`, `scripts/db-bootstrap.ts`                    |
| Consultas siempre parametrizadas (tagged templates de postgres.js / Drizzle). ESLint prohíbe `sql.unsafe`, `sql.raw`, concatenar SQL y SQL en templates sin tag.                                                                   | `eslint.config.js`, test en `tests/integration/security.test.ts` |
| Migraciones **expand/contract**: solo se agregan columnas/índices compatibles; los borrados van en una migración posterior, cuando ningún despliegue activo los usa.                                                               | `drizzle/`                                                       |

## 2. Autenticación y autorización

- **API keys** `epk_<prefijo>_<secreto>`: hash `SHA-256(pepper:key)` (pepper en `API_KEY_PEPPER`,
  fuera de la base), comparación en tiempo constante, `expires_at`, `last_used_at`, revocación
  inmediata (`pnpm keys:revoke`) y rotación (`pnpm keys:rotate`).
- **JWT** (Supabase Auth u otro OIDC): `jose` + JWKS; se validan `iss`, `aud`, `exp`, `nbf` y el
  algoritmo (lista blanca asimétrica; `none` y `HS*` rechazados también por configuración).
- **Scopes**: `capture:write`, `events:read`, `queries:write`, `rca:write`, `rca:read`, `admin`.
  Cada ruta declara el suyo; un test recorre todas las rutas registradas y exige 401 sin
  credenciales y 403 con un cliente sin scopes.
- **Autorización por objeto (API1)**: un cliente solo ve/escribe eventos, aristas del grafo, RCA y
  jobs de sus `source_systems` (o los suyos propios); `admin` ve todo. Recursos ajenos → 404.

## 3. Superficie HTTP

- `hono/secure-headers`: HSTS 2 años con preload, `nosniff`, `Referrer-Policy: no-referrer`,
  `X-Frame-Options: DENY`, CSP `default-src 'none'` (y una CSP específica para `/docs`).
- CORS con allowlist explícita (`CORS_ORIGINS`), vacía por defecto.
- Límites: body de `/capture` (`CAPTURE_MAX_BODY_BYTES`, 2 MB), eventos por documento
  (`CAPTURE_MAX_EVENTS`), `perPage` (`MAX_PER_PAGE`), profundidad del grafo (`GRAPH_MAX_DEPTH`),
  porqués por análisis (`RCA_MAX_WHYS`), 2000 filas por recorrido.
- Rate limiting **persistente en Postgres** por IP (antes de autenticar) y por cliente; `429` con
  `Retry-After`. Sin IP fiable no se agrupa a todos en un bucket común.
- Errores RFC 7807 con `requestId`; en producción sin stack traces, SQL ni rutas internas.
- `/docs` y `/openapi.json` apagados en producción salvo `ENABLE_DOCS=true`.
- `/health/db` solo responde `{"status":"ok"|"fail"}`.

## 4. Datos sensibles

- Claves prohibidas en extensiones (`FORBIDDEN_EXTENSION_KEYS`, configurable): `patientId`,
  `mrn`, `nhc`, `dui`, `dateOfBirth`… → 422, con o sin prefijo de namespace.
- Para vincular un paciente usa un seudónimo (p. ej. `hosp:pacienteSeudonimo`), nunca el dato.
- Logs JSON (pino) con redacción de `authorization`, `x-api-key`, cookies, `body` y la lista de
  claves sensibles. Nunca se registra el body.
- `audit_log` guarda quién (`client_id` o `sub`), endpoint (patrón de ruta), cuándo, IP,
  `request_id` y resultado; no guarda el body.

## 5. Cadena de suministro y CI

- gitleaks en pre-commit (lefthook) y en CI; escáner propio de patrones (`postgres://…:pass@`,
  `eyJ…`, `sbp_…`, `epk_…`, claves privadas) como segunda barrera.
- `pnpm audit --audit-level=high`, osv-scanner, CodeQL (push, PR y semanal), Trivy sobre la imagen.
- Actions fijadas por SHA, `permissions: {}` a nivel de workflow y mínimos por job.
- SBOM CycloneDX en cada build de producción (artifact).
- `pnpm install --frozen-lockfile` siempre; Dependabot para npm y Actions.

## 6. Despliegue seguro

- Rama `main` protegida: PR obligatorio, 1 aprobación, checks requeridos (lint, tests, gitleaks,
  audit, CodeQL), sin force-push ni borrado.
- Environment `production` con revisor requerido; `DATABASE_URL_DIRECT` y los secretos de
  producción **solo** existen ahí.
- Previews con Vercel Deployment Protection (Vercel Authentication) y **nunca** con credenciales de
  producción (`DATABASE_URL_PREVIEW` de un proyecto Supabase de staging, o sin base).
- Tras el deploy: smoke tests (`/health`, `/health/db`, `GET /eventTypes` con una key de solo
  lectura). Si fallan, el workflow ejecuta `vercel rollback` y marca el job como fallido.

## 7. Runbook

### 7.1 Rotar secretos

| Secreto                                 | Pasos                                                                                                                                                                                                                                                                                           |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Vercel token** (`VERCEL_TOKEN`)       | Vercel → Account Settings → Tokens → crear uno nuevo con alcance mínimo y expiración → `gh secret set VERCEL_TOKEN --env production` (y en el repo si lo usan los previews) → revocar el anterior en Vercel.                                                                                    |
| **Contraseña de `epcis_app`**           | Generar (`openssl rand -base64 32`) → exportar `EPCIS_APP_DB_PASSWORD` y `DATABASE_URL_ADMIN` → `pnpm db:bootstrap` → actualizar `DATABASE_URL` en Vercel (`vercel env rm/add DATABASE_URL production`) → redeploy. Las conexiones viejas fallan al reconectar: hazlo en una ventana tranquila. |
| **Contraseña de `epcis_migrator`**      | Igual que la anterior con `EPCIS_MIGRATOR_DB_PASSWORD`, luego `gh secret set DATABASE_URL_DIRECT --env production`.                                                                                                                                                                             |
| **Contraseña de `postgres` (Supabase)** | Supabase → Project Settings → Database → Reset password. Actualizar `SUPABASE_DB_PASSWORD` donde se use (solo bootstrap).                                                                                                                                                                       |
| **`API_KEY_PEPPER`**                    | Invalida **todas** las API keys. 1) Avisar a los sistemas origen. 2) Cambiar el pepper en Vercel. 3) `pnpm keys:rotate --name <cliente>` para cada cliente (con el pepper nuevo en el entorno) y entregar las keys nuevas. 4) Redeploy.                                                         |
| **API key de un cliente**               | `pnpm keys:rotate --name <cliente>` (la anterior deja de funcionar al instante). Comprometida: `pnpm keys:revoke --name <cliente>` primero.                                                                                                                                                     |
| **Key de smoke test**                   | `pnpm keys:rotate --name smoke-test` → `gh secret set SMOKE_API_KEY --env production`.                                                                                                                                                                                                          |

### 7.2 Rollback de código

1. Vercel: `vercel rollback <url-del-deploy-anterior> --token "$VERCEL_TOKEN"` (o desde el
   dashboard, _Instant Rollback_). El workflow lo hace solo si fallan los smoke tests.
2. Como las migraciones son expand/contract, el código anterior sigue funcionando con el esquema
   nuevo. **No** reviertas migraciones a mano.
3. Abre un PR que revierta el commit (`git revert`) para que `main` refleje lo desplegado.

### 7.3 Restaurar la base

- Activa **backups diarios y PITR** en Supabase (_Database → Backups_; PITR requiere plan Pro o
  superior + add-on). Con PITR se puede restaurar a un instante concreto.
- Activa **Network Restrictions** (_Database → Network_) para que solo IPs conocidas accedan a la
  base directa, y **SSL enforcement**.
- Procedimiento: restaurar en un proyecto nuevo (o PITR in-place en ventana de mantenimiento) →
  `pnpm db:bootstrap` (fija contraseñas) → `pnpm db:migrate` → apuntar `DATABASE_URL`/`DATABASE_URL_DIRECT`
  al proyecto restaurado → smoke tests.
- El grafo (`nodes`, `edges`) es una proyección: si se corrompe, se puede regenerar desde
  `epcis_events` (que es append-only).

## 8. Checklist OWASP API Security Top 10 (2023)

| #     | Riesgo                                          | Cómo se cubre                                                                                                                                                          | Test                                                                   |
| ----- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| API1  | Broken Object Level Authorization               | Filtro por `source_system` en eventos, grafo y RCA; jobs y consultas por cliente; recursos ajenos → 404                                                                | `security.test.ts` (cliente A/B), `rca.test.ts`, `capture.test.ts`     |
| API2  | Broken Authentication                           | API keys con hash + pepper y comparación constante; expiración y revocación; JWT con `iss/aud/exp/nbf` y algoritmos asimétricos; rate limit por IP antes de autenticar | `auth.test.ts`, `security.test.ts`                                     |
| API3  | Broken Object Property Level Authorization      | Respuestas construidas explícitamente (`formatEvent`, `formatChain`); `api_clients` nunca se expone; la app no puede modificar scopes                                  | `db-access.test.ts`                                                    |
| API4  | Unrestricted Resource Consumption               | Límite de body, eventos, `perPage`, profundidad, filas de recorrido, `statement_timeout`, rate limit persistente                                                       | `capture.test.ts`, `events.test.ts`, `rca.test.ts`, `security.test.ts` |
| API5  | Broken Function Level Authorization             | Scope declarado por ruta; test que recorre todas las rutas (401 sin auth, 403 sin scope)                                                                               | `security.test.ts`                                                     |
| API6  | Unrestricted Access to Sensitive Business Flows | Captura limitada por cliente y sistema origen; rate limit; auditoría                                                                                                   | `security.test.ts`                                                     |
| API7  | Server Side Request Forgery                     | La API no hace peticiones a URLs del usuario. El único fetch saliente es el JWKS configurado por el operador                                                           | — (por diseño)                                                         |
| API8  | Security Misconfiguration                       | Secure headers, CORS allowlist, docs apagados en producción, env validado al arrancar (TLS obligatorio, JWKS en producción), errores sin detalles                      | `health.test.ts`, `env.test.ts`, `security.test.ts`                    |
| API9  | Improper Inventory Management                   | OpenAPI generado del código; previews protegidas y aisladas de producción; Dependabot                                                                                  | `auth.test.ts` (OpenAPI completo)                                      |
| API10 | Unsafe Consumption of APIs                      | Todo documento entrante se valida contra el JSON Schema oficial y se rechazan claves sensibles                                                                         | `capture.test.ts`                                                      |
