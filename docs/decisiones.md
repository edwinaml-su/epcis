# Registro de decisiones

Formato: fecha · decisión · motivo. Cuando el estándar EPCIS 2.0 es ambiguo se sigue lo que hace OpenEPCIS.

## Fase 1 — tooling

- **2026-12-04 · ESLint + Prettier (no Biome).** ESLint permite reglas `no-restricted-syntax` para
  detectar SQL concatenado (requisito de seguridad). Biome no tiene un equivalente estable sin plugins.
- **2026-12-04 · TypeScript 6.0.** `typescript-eslint` 8.x aún no soporta TypeScript 7 (peer `<6.1`).
- **2026-12-04 · Zod 4.** Es la versión que usa `@hono/zod-openapi` 1.x.
- **2026-12-04 · Adaptador Vercel en `api/index.ts` con `hono/vercel` + rewrite a `/api`.**
  Vercel también ofrece detección "zero-config" de Hono, pero busca `src/server.ts`/`src/index.ts`
  y aquí `src/server.ts` es el adaptador Node (arranca un servidor). Para evitar ambigüedad se fija
  `"framework": null` y una función explícita. No pude consultar la documentación vigente de Vercel
  desde el entorno de desarrollo (sin acceso web): **verificar en el primer preview**.
- **2026-12-04 · Hooks con lefthook** (binario único, sin depender de husky/npm scripts) ejecutando
  `gitleaks git --staged` y un escáner propio (`scripts/scan-staged-secrets.mjs`) como segunda barrera.

## Fase 2 — base de datos

- **Bootstrap separado de las migraciones.** `epcis_migrator` no puede crearse a sí mismo, así que
  `pnpm db:bootstrap` (una vez por entorno, con el usuario administrador `postgres` en
  `DATABASE_URL_ADMIN`) crea roles, fija contraseñas desde el entorno (parámetro enlazado + `format('%L')`,
  nunca en archivos), crea el schema `epcis` con dueño `epcis_migrator` y habilita pgmq + la cola.
  Las migraciones de Drizzle (`pnpm db:migrate` = `drizzle-kit migrate`) corren como `epcis_migrator`.
  `0001_security.sql` repite la creación de roles/pgmq de forma idempotente y tolerante a falta de privilegios.
- **Tabla auxiliar `event_epcs`** (append-only) para `MATCH_epc` y `/epcs/{epc}/events`: el GIN sobre
  `document` no cubre bien búsquedas por EPC en listas de distintos campos.
- **`event_hash` además de `event_id`.** Se guarda siempre el hash canónico, aunque el cliente envíe
  su propio `eventID`, para detectar duplicados con distinto identificador.
- **RLS `FORCE` + políticas solo para `epcis_app`/`epcis_migrator`.** Como la API no es dueña de las
  tablas, RLS aplica también a ella; las operaciones reales las limitan los `GRANT`.
  `anon`/`authenticated` no tienen políticas ni privilegios (deny-by-default).
- **Rate limit persistente en `rate_limits`** (ventana fija de 1 min) porque en serverless la memoria
  no se comparte entre instancias.
- **`drizzle-kit migrate` oculta el mensaje de error** (solo devuelve exit code 1). Para diagnosticar,
  revisar el log de Postgres o ejecutar el SQL de la migración con `psql`.

## Fase 3 — captura y hash

- **Hash canónico = port del generador de referencia de GS1** (R. Tröger / S. Schmittner,
  github.com/RalphTro/epcis-event-hash-generator, Apache-2.0). OpenEPCIS publica el mismo hash para
  `epcisDocWithAllGS1Keys` (`ni:///sha-256;40744f32…?ver=CBV2.0`), lo que confirma la paridad. No se
  pudo ejecutar el generador Java de OpenEPCIS (Maven Central y ghcr.io bloqueados en el entorno), así
  que se verificó contra los 33 vectores CBV 2.0 de la referencia: **30/30 aplicables pasan**; 3 vectores
  `masterDataAvailableFor*` requieren expandir el GS1 Web Vocabulary completo vía JSON-LD y se omiten
  (limitación conocida, afecta solo a extensiones con términos del GS1 Web Vocabulary sin prefijo).
  El fixture hospitalario también coincide byte a byte con la referencia (`tests/fixtures/hospital-document.hashes`).
- **Se emula la aritmética de Python** (`str(float)`, `Decimal`) y se parsea el JSON conservando el
  lexema de cada número (`JSON.parse` con `context.source`, Node 22) para no perder precisión.
- **Versión CBV 2.0** (`?ver=CBV2.0`), que es la predeterminada en OpenEPCIS.
- **El JSON Schema oficial es draft-07**, no 2020-12: se valida con la clase Ajv draft-07 +
  `ajv-formats`. El prompt pedía draft 2020-12; se respeta el draft del esquema oficial.
- **`eventID` es único globalmente.** Si dos sistemas capturan el mismo evento (mismo hash), el
  segundo es un duplicado idempotente y el evento conserva el `source_system` del primero.
- **Validación síncrona, persistencia asíncrona.** `POST /capture` valida (esquema, límites, claves
  prohibidas, RCA embebido) y calcula los hashes antes de responder 202; el job se procesa con pgmq
  (o en línea si no hay pgmq). `captureErrorBehaviour` = `rollback`: un documento se persiste completo o nada.
- **Procesamiento en Vercel:** tras el 202 se drena la cola con `waitUntil`; el adaptador Node además
  drena cada `WORKER_INTERVAL_MS`. Mensajes fallidos se reintentan hasta 3 veces y luego se archivan.
- **bizStep/disposition se guardan en forma corta CBV** (`shipping`) y los filtros `EQ_bizStep`
  aceptan forma corta, URN o URI web (como OpenEPCIS). EPCs y ubicaciones se indexan en forma
  canónica GS1 Digital Link, así `MATCH_epc` funciona con URN o DL indistintamente.

## Fase 4 — consultas y grafo

- **Parámetros de lista**: se aceptan repetidos (`?eventType=A&eventType=B`) o separados por `|`
  (`?eventType=A|B`), como en la vinculación REST de EPCIS 2.0.
- **Paginación por cursor** (`nextPageToken` opaco con `(eventTime|recordTime, pk)`) y cabecera
  `Link: <…>; rel="next"`. `perPage` mayor que `MAX_PER_PAGE` → 413 (como OpenEPCIS).
- **Consultas con nombre**: visibles solo para el cliente que las creó (o admin); se guardan tal como
  llegan y se revalidan al ejecutarse.
- **Aristas únicas por sistema origen** (migración 0003): el mismo vínculo registrado por dos sistemas
  se guarda dos veces, para que la autorización por objeto también aplique al grafo.
  `ON CONFLICT DO NOTHING` sin columnas para que el código sea compatible con ambos índices.

## Fase 5 — RCA y recorridos

- **Modelo de la cadena**: `Problem ─WHY→ Why(1) ─WHY→ … ─WHY→ RootCause ─CORRECTED_BY→ Action`;
  evidencias con `EVIDENCED_BY` hacia nodos `EPCISEvent` (o `EPC`). `GET /rca/{id}/chain` recorre
  las aristas `WHY` con una CTE recursiva y devuelve profundidad 0 (problema) … N+1 (causa raíz).
- **N máximo de porqués configurable** (`RCA_MAX_WHYS`, por defecto 10; la metodología usa 5).
- **Las evidencias deben existir y ser visibles** para el cliente (422 si no): impide usar eventos
  de otro sistema origen como evidencia.
- **RCA embebido en un evento EPCIS**: extensión `<prefijo>:analysis` cuyo prefijo apunta a
  `RCA_NAMESPACE` en el `@context` del documento (o la IRI completa como clave). Se valida al
  capturar (400 si es inválido) y se crea en la misma transacción que el evento, que se añade
  automáticamente como evidencia del problema.
- **Semántica de `/epcs/{epc}/trace`**: `backward` = de dónde viene (contenedor vía `CHILD_OF` y
  entradas de la transformación que lo produjo); `forward` = a dónde fue (contenido y salidas de
  transformaciones donde fue entrada). Profundidad por defecto 5, máximo `GRAPH_MAX_DEPTH`, tope de
  2000 filas y `statement_timeout`.

## Fase 6 — autenticación, límites y documentación

- **API key**: `epk_<prefijo de 8>_<secreto de 43 base64url>`; se busca por prefijo y se compara
  SHA-256(pepper:key) en tiempo constante (también contra un hash de relleno si el prefijo no existe).
- **JWT**: `jose` + JWKS remoto (`JWKS_URL`), valida `iss`, `aud`, `exp`, `nbf`, algoritmos
  asimétricos permitidos (`JWT_ALGORITHMS`, sin `none` ni `HS*`). Scopes desde `scope`/`scopes` o
  `app_metadata.scopes` (Supabase Auth); sistemas origen desde `source_systems` o `app_metadata.source_systems`.
- **Rate limit en Postgres** (ventana fija de 60 s) por IP (antes de autenticar, frena fuerza bruta)
  y por principal. Si la base no responde, _fail-open_ con log de advertencia.
- **IP del cliente**: `X-Forwarded-For` solo si `TRUST_PROXY=true` (Vercel); en Docker, la del socket.
- **Rutas desconocidas sin autenticación → 401** (no se revela qué rutas existen).
- **OpenAPI 3.1** en `/openapi.json` y Scalar en `/docs`; deshabilitados en producción salvo
  `ENABLE_DOCS=true`. `/docs` tiene una CSP propia (permite el CDN de Scalar); el resto, `default-src 'none'`.

## Fase 8 — portabilidad

- **Dockerfile multi-stage** (`deps → build → prod-deps → runtime`, más `tools` para migraciones);
  runtime `node:22-slim`, usuario `node`, archivos de la app propiedad de root (no modificables),
  healthcheck con `fetch`. Recomendado fijar la imagen base por digest.
- **docker-compose** con `ghcr.io/pgmq/pg18-pgmq:v1.10.0` (imagen oficial de pgmq, la que indica
  su README), servicio `migrate` de un solo uso y API con `read_only`, `cap_drop: ALL` y
  `no-new-privileges`. No pude construir las imágenes en el entorno de desarrollo (sin daemon de
  Docker): la primera ejecución de CI (Trivy) las valida.
- **Worker en Node**: `server.ts` drena la cola cada `WORKER_INTERVAL_MS`; en Vercel se drena con
  `waitUntil` tras cada captura (no hay procesos persistentes).

## Fase 9 — CI/CD

- **`deploy.yml` se dispara con `workflow_run` de CI en verde**: así el despliegue usa siempre la
  versión del workflow que está en `main` (un PR no puede alterar cómo se despliega ni leer secretos
  de producción). Los previews solo se construyen para PRs del mismo repositorio.
- **Dos aprobaciones en producción**: `migrate` y `deploy-prod` usan el environment `production`
  (único lugar con secretos de producción), así que GitHub pide revisar ambos. Es intencional:
  primero se aprueba la migración y, al terminar, el despliegue.
- **`DATABASE_URL_PREVIEW`** (secreto del environment `preview`) es la URL _directa_ del rol
  `epcis_migrator` de un proyecto Supabase de **staging**: se usa para migrar staging antes del preview.
  La URL runtime del preview (`DATABASE_URL`) se configura en Vercel para el entorno _Preview_.
- **gitleaks en CI** se instala desde la release oficial verificando SHA-256 (la action oficial exige
  licencia para organizaciones).
- **osv-scanner** falla ante cualquier vulnerabilidad conocida (no filtra por severidad); se puede
  ignorar una puntual con `osv-scanner.toml`. `pnpm audit` y Trivy fallan con altas/críticas.
- **SBOM** CycloneDX con `anchore/sbom-action` (syft) en cada build de producción, como artifact.
- Vercel CLI fijada (`vercel@68.6.0`); `supabase/setup-cli` con `version: latest` (la action sí
  está fijada por SHA) — conviene fijar la versión de la CLI tras la primera ejecución verde.
