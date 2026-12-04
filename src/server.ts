import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { bootstrap } from './bootstrap.js';
import { CaptureService } from './services/capture.js';
import { RcaService } from './services/rca.js';

/** Adaptador Node (Docker / cualquier hosting con Node 22). */
const { app, env, logger, deps, close } = bootstrap({
  socketIp: (c) => {
    try {
      return getConnInfo(c).remote.address ?? null;
    } catch {
      return null;
    }
  },
});

const server = serve({ fetch: app.fetch, port: env.PORT, hostname: '0.0.0.0' }, (info) => {
  logger.info({ port: info.port }, 'server listening');
});

// Worker de captura: drena la cola pgmq periódicamente (reintentos y mensajes pendientes).
let timer: NodeJS.Timeout | undefined;
if (env.WORKER_INTERVAL_MS > 0) {
  const rca = new RcaService(deps.uow, env.RCA_MAX_WHYS);
  const worker = new CaptureService({
    env,
    logger,
    uow: deps.uow,
    jobs: deps.jobs,
    queue: deps.queue,
    rca,
    background: (t) => void t(),
  });
  let running = false;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    worker
      .drain()
      .catch((e: unknown) =>
        logger.error({ err: e instanceof Error ? e.message : 'unknown' }, 'worker error'),
      )
      .finally(() => {
        running = false;
      });
  }, env.WORKER_INTERVAL_MS);
  timer.unref();
}

const shutdown = (signal: string) => {
  logger.info({ signal }, 'shutting down');
  if (timer) clearInterval(timer);
  server.close(() => {
    void close().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
