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
