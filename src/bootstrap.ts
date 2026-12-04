import { getEnv } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { createApp } from './app.js';
import { createDeps } from './adapters/postgres/deps.js';

/**
 * Construye la app real (Postgres) a partir del entorno.
 * Usado por los adaptadores de runtime (Vercel y Node).
 */
export function bootstrap() {
  const env = getEnv();
  const logger = createLogger(env.LOG_LEVEL, env.FORBIDDEN_EXTENSION_KEYS);
  const deps = createDeps(env, logger);
  return { app: createApp({ env, logger, ...deps }), env, logger, close: deps.close };
}
