import postgres from 'postgres';

/**
 * Integración contra Postgres real (supabase start en local/CI, o docker compose).
 *  TEST_DATABASE_URL           → rol epcis_app (el que usa la API)
 *  TEST_DATABASE_URL_MIGRATOR  → rol epcis_migrator
 *  TEST_DATABASE_URL_ADMIN     → postgres (solo para simular roles de Supabase en tests)
 */
export const dbUrls = {
  app: process.env.TEST_DATABASE_URL,
  migrator: process.env.TEST_DATABASE_URL_MIGRATOR,
  admin: process.env.TEST_DATABASE_URL_ADMIN,
};

export const hasDb = Boolean(dbUrls.app && dbUrls.migrator && dbUrls.admin);

export function connect(url: string | undefined) {
  if (!url) throw new Error('URL de base de test no definida');
  return postgres(url, { ssl: false, prepare: false, max: 2, onnotice: () => undefined });
}

export const uid = (p = 'T') =>
  `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
