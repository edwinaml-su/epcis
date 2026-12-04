import { loadEnv, type Env } from '../../src/config/env.js';

export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      process.env.TEST_DATABASE_URL ?? 'postgresql://epcis_app:test@localhost:54322/postgres',
    DATABASE_SSL: 'disable',
    API_KEY_PEPPER: 'test-pepper-test-pepper-test-pepper-0001',
    ...overrides,
  });
}
