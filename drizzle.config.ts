import { defineConfig } from 'drizzle-kit';

/**
 * Migraciones: SQL plano en drizzle/, aplicado con `drizzle-kit migrate`
 * usando DATABASE_URL_DIRECT (rol epcis_migrator, puerto 5432).
 */
const url = process.env.DATABASE_URL_DIRECT ?? '';
const sslDisabled = process.env.DATABASE_SSL === 'disable';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  schemaFilter: ['epcis'],
  migrations: { schema: 'epcis', table: '__drizzle_migrations' },
  dbCredentials: { url, ssl: sslDisabled ? false : 'require' },
  strict: true,
  verbose: false,
});
