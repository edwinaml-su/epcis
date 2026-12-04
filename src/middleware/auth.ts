import type { MiddlewareHandler } from 'hono';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { Env } from '../config/env.js';
import { HttpProblem } from '../lib/problem.js';
import type { ApiClientRepository } from '../ports/index.js';
import { ALL_SCOPES, type AppEnv, type Principal, type Scope } from '../types.js';
import { DUMMY_HASH, hashApiKey, parseApiKey, safeEqualHex } from '../auth/api-key.js';

export interface AuthDeps {
  env: Env;
  apiClients?: ApiClientRepository;
  /** Inyectable en tests; por defecto JWKS remoto (JWKS_URL). */
  jwks?: JWTVerifyGetKey;
}

const unauthorized = (detail: string) =>
  new HttpProblem(401, 'No autenticado', detail, {}, { 'WWW-Authenticate': 'Bearer, ApiKey' });

const toScopes = (v: unknown): Scope[] => {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\s+/) : [];
  return list.filter((s): s is Scope => (ALL_SCOPES as readonly string[]).includes(s as string));
};

const toStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];

/** Mapea los claims del JWT a un Principal (compatible con Supabase Auth: app_metadata). */
export function principalFromJwt(p: JWTPayload): Principal {
  const appMeta = (p.app_metadata ?? {}) as Record<string, unknown>;
  const scopes = [
    ...new Set([...toScopes(p.scope), ...toScopes(p.scopes), ...toScopes(appMeta.scopes)]),
  ];
  const sourceSystems = [
    ...new Set([...toStrings(p.source_systems), ...toStrings(appMeta.source_systems)]),
  ];
  return { kind: 'jwt', id: String(p.sub), name: String(p.sub), scopes, sourceSystems };
}

/**
 * Autentica con X-API-Key o Authorization: Bearer <JWT>. Nunca acepta ambos a la vez.
 * Rutas públicas: se excluyen al montar el middleware (ver app.ts).
 */
export function authenticate(deps: AuthDeps): MiddlewareHandler<AppEnv> {
  const { env } = deps;
  let jwks = deps.jwks;
  const getJwks = () => {
    if (!jwks && env.JWKS_URL) {
      jwks = createRemoteJWKSet(new URL(env.JWKS_URL), {
        cooldownDuration: 30_000,
        timeoutDuration: 5_000,
      });
    }
    return jwks;
  };

  return async (c, next) => {
    const apiKey = c.req.header('x-api-key');
    const authz = c.req.header('authorization');
    if (apiKey && authz) throw unauthorized('Usa X-API-Key o Authorization, no ambos');

    if (apiKey) {
      const parsed = parseApiKey(apiKey);
      const record =
        parsed && deps.apiClients ? await deps.apiClients.findByPrefix(parsed.prefix) : null;
      const computed = hashApiKey(apiKey, env.API_KEY_PEPPER);
      const match = safeEqualHex(computed, record?.keyHash ?? DUMMY_HASH);
      const now = Date.now();
      if (
        !record ||
        !match ||
        !record.active ||
        record.revokedAt !== null ||
        (record.expiresAt !== null && record.expiresAt.getTime() <= now)
      ) {
        throw unauthorized('API key inválida, revocada o expirada');
      }
      c.set('principal', {
        kind: 'api_key',
        id: record.id,
        name: record.name,
        scopes: record.scopes,
        sourceSystems: record.sourceSystems,
      });
      void deps.apiClients?.touch(record.id).catch(() => undefined);
      return next();
    }

    if (authz?.toLowerCase().startsWith('bearer ')) {
      const token = authz.slice(7).trim();
      const keySet = getJwks();
      if (!keySet) throw unauthorized('JWT no habilitado (falta JWKS_URL)');
      try {
        const { payload } = await jwtVerify(token, keySet, {
          issuer: env.JWT_ISSUER,
          audience: env.JWT_AUDIENCE,
          algorithms: env.JWT_ALGORITHMS,
          requiredClaims: ['exp', 'sub'],
          clockTolerance: 30,
        });
        c.set('principal', principalFromJwt(payload));
      } catch {
        throw unauthorized('JWT inválido o expirado');
      }
      return next();
    }

    throw unauthorized('Falta autenticación (X-API-Key o Authorization: Bearer)');
  };
}

/** Exige un scope (o admin). Cada ruta protegida declara el suyo. */
export function requireScope(scope: Scope): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const p = c.get('principal');
    if (!p) throw unauthorized('Falta autenticación');
    if (!p.scopes.includes(scope) && !p.scopes.includes('admin')) {
      throw new HttpProblem(403, 'Prohibido', `Se requiere el scope ${scope}`);
    }
    await next();
  };
}

/** Alcance de datos del principal: admin ve todo; el resto, solo sus sistemas origen. */
export function accessScopeOf(p: Principal): { sourceSystems: string[] | null } {
  return p.scopes.includes('admin') ? { sourceSystems: null } : { sourceSystems: p.sourceSystems };
}
