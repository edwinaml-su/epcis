import { OpenAPIHono } from '@hono/zod-openapi';
import { Scalar } from '@scalar/hono-api-reference';
import { requestId } from 'hono/request-id';
import { secureHeaders } from 'hono/secure-headers';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { JWTVerifyGetKey } from 'jose';
import type { Env } from './config/env.js';
import type { Logger } from './lib/logger.js';
import { HttpProblem, problemJson } from './lib/problem.js';
import { authenticate } from './middleware/auth.js';
import { audit, clientIpResolver, rateLimit, type ClientIp } from './middleware/security.js';
import type {
  ApiClientRepository,
  AuditLog,
  CaptureJobRepository,
  CaptureQueue,
  EventStore,
  GraphRepository,
  HealthPort,
  RateLimiter,
  SavedQueryRepository,
  UnitOfWork,
} from './ports/index.js';
import { captureRoutes } from './routes/capture.js';
import { eventRoutes } from './routes/events.js';
import { healthRoutes } from './routes/health.js';
import { rcaRoutes } from './routes/rca.js';
import { CaptureService, type Background } from './services/capture.js';
import { RcaService } from './services/rca.js';
import type { AppEnv } from './types.js';

export interface AppDeps {
  env: Env;
  logger: Logger;
  health?: HealthPort;
  uow?: UnitOfWork;
  events?: EventStore;
  graph?: GraphRepository;
  jobs?: CaptureJobRepository;
  queue?: CaptureQueue;
  savedQueries?: SavedQueryRepository;
  apiClients?: ApiClientRepository;
  auditLog?: AuditLog;
  rateLimiter?: RateLimiter;
  jwks?: JWTVerifyGetKey;
  /** Tareas tras la respuesta (Vercel: waitUntil; Node: setImmediate; tests: await). */
  background?: Background;
  /** IP del socket cuando no hay proxy de confianza (adaptador Node). */
  socketIp?: ClientIp;
}

export const PUBLIC_PATHS = new Set(['/health', '/health/db', '/openapi.json', '/docs']);

/**
 * Composición de la app. No conoce el runtime (Vercel, Node, tests):
 * los adaptadores construyen las dependencias y llaman a createApp().
 */
export function createApp(deps: AppDeps) {
  const { env, logger } = deps;
  const isProd = env.NODE_ENV === 'production';
  const docsEnabled = !isProd || env.ENABLE_DOCS;
  const background: Background =
    deps.background ??
    ((task) => {
      setImmediate(() => void task().catch(() => undefined));
    });
  const ipOf = clientIpResolver(env.TRUST_PROXY, deps.socketIp);

  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return problemJson(c, 400, 'Solicitud inválida', 'Parámetros o cuerpo no válidos', {
          errors: result.error.issues
            .slice(0, 20)
            .map((i) => ({ path: i.path.join('.'), message: i.message })),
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
        path: c.req.routePath || c.req.path,
        status: c.res.status,
        ms: Math.round(performance.now() - start),
        principal: c.get('principal')?.id,
      },
      'request',
    );
  });

  const headersFor = (docs: boolean) =>
    secureHeaders({
      strictTransportSecurity: 'max-age=63072000; includeSubDomains; preload',
      xContentTypeOptions: 'nosniff',
      referrerPolicy: 'no-referrer',
      xFrameOptions: 'DENY',
      crossOriginResourcePolicy: 'same-origin',
      contentSecurityPolicy: docs
        ? {
            defaultSrc: ["'none'"],
            scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
            styleSrc: [
              "'self'",
              "'unsafe-inline'",
              'https://cdn.jsdelivr.net',
              'https://fonts.googleapis.com',
            ],
            fontSrc: ["'self'", 'https://fonts.gstatic.com', 'https://cdn.jsdelivr.net'],
            imgSrc: ["'self'", 'data:'],
            connectSrc: ["'self'"],
            frameAncestors: ["'none'"],
          }
        : { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    });
  const docsHeaders = headersFor(true);
  const apiHeaders = headersFor(false);
  app.use('/docs', docsHeaders);
  app.use('*', async (c, next) => {
    if (c.req.path === '/docs') return next();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- tipos genéricos de Hono
    return apiHeaders(c, next);
  });

  app.use(
    '*',
    cors({
      // allowlist explícita; por defecto ninguna origin
      origin: (origin) => (env.CORS_ORIGINS.includes(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'X-API-Key',
        'X-Source-System',
        'GS1-EPCIS-Version',
      ],
      exposeHeaders: [
        'Location',
        'Link',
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

  // ---- Todo lo que sigue requiere autenticación (salvo PUBLIC_PATHS) ----------
  const isPublic = (path: string) => PUBLIC_PATHS.has(path);
  type Mw = ReturnType<typeof authenticate>;
  const guard =
    (mw: Mw): Mw =>
    (c, next) =>
      isPublic(c.req.path) || c.req.method === 'OPTIONS' ? next() : mw(c, next);

  if (deps.auditLog) {
    app.use('*', guard(audit(deps.auditLog, ipOf, background)));
  }
  if (deps.rateLimiter) {
    const limiter = deps.rateLimiter;
    app.use(
      '*',
      guard(
        rateLimit(limiter, env.RATE_LIMIT_IP_PER_MINUTE, (c) => {
          const ip = ipOf(c);
          // sin IP fiable no se agrupa a todos en un solo bucket (sería un DoS global)
          return ip ? `ip:${ip}` : null;
        }),
      ),
    );
  }
  app.use('*', guard(authenticate({ env, apiClients: deps.apiClients, jwks: deps.jwks })));
  if (deps.rateLimiter) {
    const limiter = deps.rateLimiter;
    app.use(
      '*',
      guard(
        rateLimit(limiter, env.RATE_LIMIT_PER_MINUTE, (c) => {
          const p = c.get('principal');
          return p ? `${p.kind}:${p.id}` : null;
        }),
      ),
    );
  }

  if (deps.uow && deps.events && deps.graph && deps.jobs && deps.queue && deps.savedQueries) {
    const rca = new RcaService(deps.uow, env.RCA_MAX_WHYS);
    const capture = new CaptureService({
      env,
      logger,
      uow: deps.uow,
      jobs: deps.jobs,
      queue: deps.queue,
      rca,
      background,
    });
    app.route('/', captureRoutes(env, capture, deps.jobs));
    app.route('/', eventRoutes(env, deps.events, deps.savedQueries));
    app.route('/', rcaRoutes(env, rca, deps.graph));
  }

  if (docsEnabled) {
    app.openAPIRegistry.registerComponent('securitySchemes', 'ApiKeyAuth', {
      type: 'apiKey',
      in: 'header',
      name: 'X-API-Key',
    });
    app.openAPIRegistry.registerComponent('securitySchemes', 'BearerAuth', {
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
    app.doc31('/openapi.json', {
      openapi: '3.1.0',
      info: {
        title: 'API de trazabilidad EPCIS 2.0 + 5 porqués',
        version: '0.1.0',
        description:
          'Repositorio estilo OpenEPCIS 2.0 (GS1 EPCIS 2.0 / CBV 2.0) con análisis de causa raíz de 5 porqués en un grafo sobre PostgreSQL.',
      },
      servers: [{ url: '/' }],
    });
    app.get('/docs', Scalar({ url: '/openapi.json', pageTitle: 'Trazabilidad EPCIS — API' }));
  }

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
