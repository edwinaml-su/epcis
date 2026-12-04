import type { Context, MiddlewareHandler } from 'hono';
import { HttpProblem } from '../lib/problem.js';
import type { AuditLog, RateLimiter } from '../ports/index.js';
import type { AppEnv } from '../types.js';

export type ClientIp = (c: Context) => string | null;

/** IP del cliente. Solo confía en X-Forwarded-For detrás de un proxy conocido (Vercel). */
export function clientIpResolver(trustProxy: boolean, fallback?: ClientIp): ClientIp {
  return (c) => {
    if (trustProxy) {
      const xff = c.req.header('x-forwarded-for');
      const first = xff?.split(',')[0]?.trim();
      if (first) return first.slice(0, 64);
      const real = c.req.header('x-real-ip');
      if (real) return real.slice(0, 64);
    }
    return fallback?.(c) ?? null;
  };
}

/**
 * Rate limiting persistente (Postgres) por bucket. Si la base falla, se deja pasar
 * (fail-open) y se registra: preferimos disponibilidad a bloquear todo el tráfico.
 */
export function rateLimit(
  limiter: RateLimiter,
  limit: number,
  bucketOf: (c: Context<AppEnv>) => string | null,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const bucket = bucketOf(c);
    if (bucket) {
      let res: { count: number; resetSeconds: number } | undefined;
      try {
        res = await limiter.hit(bucket, 60);
      } catch (e) {
        c.get('logger')?.warn(
          { err: e instanceof Error ? e.message : 'unknown' },
          'rate limiter unavailable',
        );
      }
      if (res) {
        c.header('RateLimit-Limit', String(limit));
        c.header('RateLimit-Remaining', String(Math.max(0, limit - res.count)));
        if (res.count > limit) {
          throw new HttpProblem(
            429,
            'Demasiadas solicitudes',
            'Límite por minuto excedido',
            {},
            {
              'Retry-After': String(res.resetSeconds),
            },
          );
        }
      }
    }
    await next();
  };
}

/** Auditoría append-only de cada solicitud (sin body). No bloquea la respuesta. */
export function audit(
  log: AuditLog,
  ipOf: ClientIp,
  background: (t: () => Promise<void>) => void,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    try {
      await next();
    } finally {
      const p = c.get('principal');
      const entry = {
        requestId: c.get('requestId'),
        principal: p ? { kind: p.kind, id: p.id } : undefined,
        method: c.req.method,
        path: c.req.routePath && c.req.routePath !== '/*' ? c.req.routePath : c.req.path,
        status: c.res.status,
        ip: ipOf(c),
      };
      const logger = c.get('logger');
      background(() =>
        log
          .record(entry)
          .catch((e: unknown) =>
            logger?.error({ err: e instanceof Error ? e.message : 'unknown' }, 'audit failed'),
          ),
      );
    }
  };
}
