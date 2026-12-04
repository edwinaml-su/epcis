import type { AppDeps } from './app.js';
import { createApp } from './app.js';
import { getEnv } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { createDeps } from './adapters/postgres/deps.js';

/**
 * Construye la app real (Postgres) a partir del entorno. Usado por los adaptadores de runtime
 * (Vercel y Node), que aportan cómo ejecutar tareas en segundo plano y cómo obtener la IP.
 */
export function bootstrap(runtime: Pick<AppDeps, 'background' | 'socketIp'> = {}) {
  const env = getEnv();
  const logger = createLogger(env.LOG_LEVEL, env.FORBIDDEN_EXTENSION_KEYS);
  const deps = createDeps(env, logger);
  const app = createApp({ env, logger, ...deps, ...runtime });
  return { app, env, logger, deps, close: deps.close };
}
