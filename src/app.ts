import { OpenAPIHono } from '@hono/zod-openapi';
import { requestId } from 'hono/request-id';
import { secureHeaders } from 'hono/secure-headers';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { Env } from './config/env.js';
import type { Logger } from './lib/logger.js';
import { HttpProblem, problemJson } from './lib/problem.js';
import type { AppEnv } from './types.js';
import type { HealthPort } from './ports/health.js';
import { healthRoutes } from './routes/health.js';

export interface AppDeps {
  env: Env;
  logger: Logger;
  health?: HealthPort;
}

/**
 * Composición de la app. No conoce el runtime (Vercel, Node, tests):
 * los adaptadores construyen las dependencias y llaman a createApp().
 */
export function createApp(deps: AppDeps) {
  const { env, logger } = deps;
  const isProd = env.NODE_ENV === 'production';

  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return problemJson(c, 400, 'Solicitud inválida', 'Parámetros o cuerpo no válidos', {
          errors: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        });
      }
    },
  });

  app.use('*', requestId({ headerName: 'X-Request-Id', limitLength: 64 }));

  app.use('*', async (c, next) => {
    c.set('logger', logger.child({ requestId: c.get('requestId') }));
    const start = performance.now();
    await next();
    c.get('logger').info(
      {
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        ms: Math.round(performance.now() - start),
        principal: c.get('principal')?.id,
      },
      'request',
    );
  });

  app.use(
    '*',
    secureHeaders({
      strictTransportSecurity: 'max-age=63072000; includeSubDomains; preload',
      xContentTypeOptions: 'nosniff',
      referrerPolicy: 'no-referrer',
      xFrameOptions: 'DENY',
      crossOriginResourcePolicy: 'same-origin',
      contentSecurityPolicy: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    }),
  );

  app.use(
    '*',
    cors({
      // allowlist explícita; por defecto ninguna origin
      origin: (origin) => (env.CORS_ORIGINS.includes(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'GS1-EPCIS-Version'],
      exposeHeaders: [
        'Location',
        'X-Request-Id',
        'Retry-After',
        'GS1-EPCIS-Version',
        'GS1-CBV-Version',
      ],
      maxAge: 600,
    }),
  );

  // Cabeceras GS1 en todas las respuestas
  app.use('*', async (c, next) => {
    await next();
    c.header('GS1-EPCIS-Version', '2.0.0');
    c.header('GS1-CBV-Version', '2.0.0');
  });

  app.route('/', healthRoutes(deps.health));

  app.notFound((c) => problemJson(c, 404, 'No encontrado', 'Recurso inexistente'));

  app.onError((err, c) => {
    if (err instanceof HttpProblem) {
      for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
      return problemJson(c, err.status, err.title, err.detail, err.extra);
    }
    if (err instanceof HTTPException) {
      return problemJson(c, err.status, err.message || 'Error HTTP');
    }
    c.get('logger')?.error({ err: { name: err.name, message: err.message } }, 'unhandled');
    // En producción nunca se exponen stack traces, SQL ni rutas internas.
    return problemJson(c, 500, 'Error interno', isProd ? undefined : err.message);
  });

  return app;
}

export type App = ReturnType<typeof createApp>;
