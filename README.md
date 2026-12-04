# Trazabilidad EPCIS 2.0 + 5 porqués

API de trazabilidad hospitalaria que simula un repositorio **OpenEPCIS 2.0** (GS1 EPCIS 2.0 /
CBV 2.0) y registra análisis de causa raíz de **5 porqués** en un **grafo sobre PostgreSQL**.
Cualquier sistema (HIS, farmacia, almacén, bombas de infusión…) puede enviar eventos EPCIS y
consultar la trazabilidad de un producto, y ligar sus análisis de causa raíz a esos eventos como evidencia.

- Despliegue principal: **Vercel + Supabase**. Portable: **Docker + cualquier Postgres 15+**.
- Seguridad por defecto: ver [`SECURITY.md`](SECURITY.md) y [`docs/seguridad.md`](docs/seguridad.md).
- Decisiones de diseño y ambigüedades del estándar: [`docs/decisiones.md`](docs/decisiones.md).

## Arquitectura

Hexagonal: las rutas y los servicios dependen de **puertos** (interfaces); Postgres es un adaptador.

```
src/
  app.ts                 composición de Hono (middlewares, rutas); no conoce el runtime
  server.ts              adaptador Node/Docker (+ worker de la cola de captura)
  bootstrap.ts           construye la app real desde el entorno
  config/env.ts          validación del entorno con Zod (falla al arrancar)
  domain/                reglas puras: EPCIS, proyección al grafo, RCA (5 porqués)
  ports/                 interfaces: EventStore, GraphRepository, CaptureQueue, UnitOfWork…
  adapters/postgres/     implementaciones (postgres.js + tagged templates, CTE recursivas)
  services/              casos de uso: captura y RCA
  routes/                capture, events/queries/epcs, rca/trace, health
  epcis/                 validación Ajv (JSON Schema oficial) y hash canónico de eventID
  middleware/            autenticación, scopes, rate limit, auditoría
  db/schema.ts           esquema Drizzle (schema `epcis`)
api/index.ts             adaptador Vercel (hono/vercel + waitUntil)
drizzle/                 migraciones SQL (expand/contract)
schemas/                 JSON Schema EPCIS 2.0 y contexto JSON-LD oficiales de GS1
tests/                   unitarios + integración contra Postgres real
```

```mermaid
flowchart LR
  S[Sistemas origen<br/>HIS · farmacia · almacén] -- "POST /capture (EPCISDocument)" --> A[API Hono]
  A -- valida JSON Schema + hash eventID --> Q[(pgmq<br/>epcis_capture)]
  Q --> W[CaptureService]
  W --> E[(epcis_events<br/>append-only)]
  W --> G[(nodes / edges<br/>grafo)]
  R[Analistas de calidad] -- "POST /rca" --> A
  A --> G
  C[Consumidores] -- "GET /events · /epcs/{epc}/trace · /rca/{id}/chain" --> A
```

### Modelo de datos (schema `epcis`)

| Tabla                                       | Uso                                                                                                                         |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `epcis_events`                              | **Fuente de verdad, append-only** (trigger bloquea UPDATE/DELETE/TRUNCATE). Documento original intacto en `document jsonb`. |
| `event_epcs`                                | Índice EPC → evento (forma canónica GS1 Digital Link) para `MATCH_epc` y `/epcs/{epc}/events`.                              |
| `capture_jobs`                              | Estado de cada captura (`pending → running → completed/failed`).                                                            |
| `nodes`, `edges`                            | Grafo de propiedades. Regenerable desde `epcis_events` + RCA.                                                               |
| `rca_analyses`                              | Cabecera de cada análisis de 5 porqués.                                                                                     |
| `api_clients`                               | API keys (hash con pepper), scopes y sistemas origen permitidos.                                                            |
| `saved_queries`, `audit_log`, `rate_limits` | Consultas con nombre, auditoría append-only y rate limit persistente.                                                       |

Grafo:

```
EPCISEvent ─OBSERVED→ EPC          EPCISEvent ─AT_LOCATION→ Location
EPC(hijo) ─CHILD_OF→ EPC(padre)    (AggregationEvent / AssociationEvent)
EPC ─INPUT_TO→ EPCISEvent ←OUTPUT_OF─ EPC   (TransformationEvent)

Problem ─WHY→ Why(1) ─WHY→ … ─WHY→ RootCause ─CORRECTED_BY→ Action
   └──────── EVIDENCED_BY ──────→ EPCISEvent / EPC
```

## Endpoints

| Método   | Ruta                                                    | Scope                           | Descripción                                                                                                                                                                                                                                                                                             |
| -------- | ------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST     | `/capture`                                              | `capture:write`                 | Recibe un `EPCISDocument` (JSON-LD). `202` + `Location: /capture/{id}`. Idempotente por `eventID`.                                                                                                                                                                                                      |
| GET      | `/capture/{captureID}`                                  | `capture:write`                 | Estado del job.                                                                                                                                                                                                                                                                                         |
| GET      | `/events`                                               | `events:read`                   | Filtros EPCIS 2.0: `eventType`, `GE_/LT_eventTime`, `GE_/LT_recordTime`, `EQ_bizStep`, `EQ_disposition`, `EQ_readPoint`, `EQ_bizLocation`, `EQ_action`, `EQ_eventID`, `MATCH_epc`, `MATCH_anyEPC`, `MATCH_parentID`, `MATCH_inputEPC`, `MATCH_outputEPC`, `MATCH_epcClass`, `perPage`, `nextPageToken`. |
| GET      | `/events/{eventID}`                                     | `events:read`                   | Un evento.                                                                                                                                                                                                                                                                                              |
| GET      | `/eventTypes`, `/bizSteps`, `/bizLocations`             | `events:read`                   | Catálogos.                                                                                                                                                                                                                                                                                              |
| GET      | `/epcs/{epc}/events`                                    | `events:read`                   | Eventos de un EPC (URN o Digital Link).                                                                                                                                                                                                                                                                 |
| GET      | `/epcs/{epc}/trace?direction=backward\|forward&depth=n` | `events:read`                   | Recorrido por agregaciones/asociaciones y transformaciones.                                                                                                                                                                                                                                             |
| POST/GET | `/queries`, `/queries/{name}/events`                    | `queries:write` / `events:read` | Consultas con nombre.                                                                                                                                                                                                                                                                                   |
| POST     | `/rca`                                                  | `rca:write`                     | Crea un análisis de 5 porqués con evidencias (`eventIDs`).                                                                                                                                                                                                                                              |
| GET      | `/rca/{id}`, `/rca/{id}/chain`                          | `rca:read`                      | Análisis y cadena ordenada por profundidad.                                                                                                                                                                                                                                                             |
| GET      | `/health`, `/health/db`                                 | —                               | Sin autenticación; `/health/db` solo dice `ok`/`fail`.                                                                                                                                                                                                                                                  |

Respuestas con `GS1-EPCIS-Version: 2.0.0` y `GS1-CBV-Version: 2.0.0`; consultas en
`application/ld+json`; errores RFC 7807 (`application/problem+json`) con `requestId`.
Documentación interactiva en `/docs` (Scalar) y `/openapi.json` (apagados en producción salvo `ENABLE_DOCS=true`).

Autenticación: `X-API-Key: epk_…` **o** `Authorization: Bearer <JWT>`. Para capturar con un
sistema origen distinto al primero del cliente, envía `X-Source-System`.

### 5 porqués embebidos en un evento EPCIS

```json
{
  "@context": [
    "https://ref.gs1.org/standards/epcis/epcis-context.jsonld",
    { "rca": "https://trazabilidad.example/ns/rca#" }
  ],
  "type": "EPCISDocument",
  "schemaVersion": "2.0",
  "creationDate": "2026-12-01T10:00:00Z",
  "epcisBody": {
    "eventList": [
      {
        "type": "ObjectEvent",
        "action": "OBSERVE",
        "bizStep": "inspecting",
        "eventTime": "2026-12-01T10:00:00Z",
        "eventTimeZoneOffset": "+00:00",
        "epcList": ["urn:epc:id:sgtin:0614141.307346.MEZCLA-0001"],
        "rca:analysis": {
          "title": "…",
          "problem": { "description": "…" },
          "whys": [{ "answer": "…" }],
          "rootCause": { "description": "…" }
        }
      }
    ]
  }
}
```

El prefijo debe apuntar a `RCA_NAMESPACE` (por defecto `https://trazabilidad.example/ns/rca#`;
cámbialo por un dominio tuyo). El evento se añade como evidencia del problema.

## Correr en local

Requisitos: Node 22, pnpm 10, [Supabase CLI](https://supabase.com/docs/guides/local-development) (Docker) y [gitleaks](https://github.com/gitleaks/gitleaks#installing).

```bash
pnpm install                     # instala también los hooks de lefthook (gitleaks)
supabase start                   # Postgres local con pgmq en 127.0.0.1:54322
./scripts/test-db-setup.sh       # roles, contraseñas locales, schema y migraciones
cp .env.example .env             # ajusta DATABASE_URL a epcis_app@127.0.0.1:54322, DATABASE_SSL=disable
pnpm seed                        # crea el cliente dev-local e imprime su API key (solo local)
pnpm dev                         # http://localhost:3000/docs
```

Tests (unitarios + integración contra el Postgres local):

```bash
export TEST_DATABASE_URL=postgresql://epcis_app:local_only_app@127.0.0.1:54322/postgres
export TEST_DATABASE_URL_MIGRATOR=postgresql://epcis_migrator:local_only_migrator@127.0.0.1:54322/postgres
export TEST_DATABASE_URL_ADMIN=postgresql://postgres:postgres@127.0.0.1:54322/postgres
pnpm lint && pnpm typecheck && pnpm test
```

Sin esas variables los tests de integración se omiten (los unitarios siempre corren).

## Desplegar en Vercel + Supabase

`scripts/cloud-setup.sh` automatiza los pasos siguientes (repo, Vercel, roles y migración de la
base, environments y secretos de GitHub, protección de `main`, Vercel Authentication y primer PR),
**pidiendo confirmación antes de cada uno** y sin imprimir secretos. Pasos manuales equivalentes:

1. **Supabase**: crea el proyecto, activa _backups/PITR_ y _Network Restrictions_ si tu plan lo
   permite. **No** agregues `epcis` a _Settings → API → Exposed schemas_.
2. **Bootstrap** (una vez, desde tu máquina, con el usuario `postgres`):
   ```bash
   export DATABASE_URL_ADMIN="postgresql://postgres.<ref>:$SUPABASE_DB_PASSWORD@<region>.pooler.supabase.com:5432/postgres"
   pnpm db:bootstrap   # usa EPCIS_APP_DB_PASSWORD y EPCIS_MIGRATOR_DB_PASSWORD del entorno
   ```
   Después: `DATABASE_URL` = `epcis_app.<ref>` en el puerto **6543** (Supavisor, modo transacción)
   y `DATABASE_URL_DIRECT` = `epcis_migrator.<ref>` en el puerto **5432**.
3. **Migraciones**: las ejecuta el workflow `deploy.yml` (job `migrate`, con aprobación manual).
4. **Vercel**: `vercel link`, variables `DATABASE_URL`, `API_KEY_PEPPER`, `JWKS_URL`,
   `JWT_ISSUER`, `JWT_AUDIENCE`, `NODE_ENV=production`, `TRUST_PROXY=true` (y las opcionales de
   `.env.example`). Activa **Deployment Protection** para previews.
5. **GitHub**: secretos y environment `production` (ver `docs/seguridad.md`). Cada PR crea un
   preview; cada merge a `main` migra (con aprobación), despliega y ejecuta smoke tests con
   rollback automático.

> Previews: **nunca** con la base de producción. Define `DATABASE_URL_PREVIEW` apuntando a un
> **proyecto Supabase de staging** (recomendado). Sin él, el preview se despliega sin base y
> solo `/health` responde.

## Desplegar en otro hosting (Docker)

```bash
cp .env.example .env     # define al menos API_KEY_PEPPER y contraseñas
docker compose up --build
```

`docker-compose.yml` levanta Postgres con pgmq (`ghcr.io/pgmq/pg18-pgmq`), ejecuta bootstrap +
migraciones y arranca la API en `127.0.0.1:3000` con filesystem de solo lectura, sin
capabilities y `no-new-privileges`. Para producción con tu propio Postgres:

```bash
docker build --target runtime -t trazabilidad-epcis .
docker run --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -e NODE_ENV=production -e DATABASE_URL=... -e DATABASE_SSL=require -e API_KEY_PEPPER=... \
  -e JWKS_URL=... -e JWT_ISSUER=... -e JWT_AUDIENCE=... -p 3000:3000 trazabilidad-epcis
```

Las migraciones se aplican con la imagen `tools`:
`docker build --target tools -t epcis-tools . && docker run --rm -e DATABASE_URL_DIRECT=... epcis-tools db:migrate`.
Si tu Postgres no tiene pgmq, la API procesa las capturas en línea automáticamente.

## Migrar el grafo a Apache AGE (o Neo4j)

El grafo está detrás del puerto `GraphRepository` (`src/ports/index.ts`): `upsertNodes`,
`addEdges`, `trace` y `whyChain`. Para usar **Apache AGE**:

1. Instala la extensión (`CREATE EXTENSION age; SELECT create_graph('epcis');`). Supabase no la
   ofrece: usa Postgres propio (Docker `apache/age`) o un proveedor que la soporte.
2. Crea `src/adapters/age/graph-repository.ts` implementando `GraphRepository` con Cypher vía
   `SELECT * FROM cypher('epcis', $$ … $$, $1) AS (…)`, pasando valores **como parámetro agtype**
   (nunca interpolados). Ejemplo de recorrido:
   `MATCH p = (s:EPC {key: $key})-[:CHILD_OF|OUTPUT_OF*1..5]->(x) RETURN p`.
3. Regenera el grafo desde `epcis_events` (script que relee eventos y llama a `projectEvent`) y
   desde `rca_analyses`.
4. Cambia la construcción en `src/adapters/postgres/deps.ts` (o una variable `GRAPH_BACKEND`).
   Rutas y servicios no cambian. Ejecuta `tests/integration/rca.test.ts`, que valida el comportamiento.

Con Neo4j el procedimiento es el mismo usando el driver oficial (`neo4j-driver`) y parámetros de Cypher.

## Scripts

| Comando                                                        | Uso                                                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `pnpm dev` / `pnpm build` / `pnpm start`                       | Desarrollo, compilación, servidor Node.                                              |
| `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm coverage` | Calidad.                                                                             |
| `pnpm db:bootstrap`                                            | Roles, contraseñas (desde el entorno), schema y pgmq. Requiere `DATABASE_URL_ADMIN`. |
| `pnpm db:generate` / `pnpm db:migrate`                         | Generar y aplicar migraciones (`DATABASE_URL_DIRECT`).                               |
| `pnpm seed`                                                    | Cliente `dev-local` (solo contra base local).                                        |
| `pnpm keys:create\|rotate\|revoke\|list`                       | Gestión de API keys.                                                                 |
| `pnpm secrets:scan`                                            | gitleaks sobre todo el historial.                                                    |

## Licencias de terceros

- `schemas/` y el vocabulario CBV: GS1 (ver `schemas/README.md`).
- `src/epcis/hash/` es un port del generador de referencia de hash EPCIS (Apache-2.0);
  `tests/fixtures/vectors/` contiene sus vectores de prueba y su licencia.
