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
