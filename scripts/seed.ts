/**
 * Datos de desarrollo: crea (o rota) el api_client "dev-local" y muestra su key.
 * SOLO en local: se niega a ejecutarse si NODE_ENV=production o si la base no es local.
 *
 *   pnpm seed    # crea/rota dev-local (scopes de escritura y lectura, sistema HIS-DEV)
 *
 * Para cargar datos de ejemplo, captúralos por la API con la key impresa (ver README).
 */
import postgres from 'postgres';
import { generateApiKey, hashApiKey } from '../src/auth/api-key.js';

const url = process.env.DATABASE_URL_DIRECT;
const pepper = process.env.API_KEY_PEPPER;
if (!url || !pepper) {
  console.error('Faltan DATABASE_URL_DIRECT y/o API_KEY_PEPPER');
  process.exit(1);
}
const host = new URL(url).hostname;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'db', 'postgres']);
if (process.env.NODE_ENV === 'production' || !LOCAL_HOSTS.has(host)) {
  console.error('seed solo se ejecuta contra una base local (localhost/db) y fuera de producción.');
  process.exit(1);
}

const sql = postgres(url, { ssl: false, prepare: false, max: 1, onnotice: () => undefined });

async function main() {
  const { key, prefix } = generateApiKey();
  const scopes = ['capture:write', 'events:read', 'queries:write', 'rca:write', 'rca:read'];
  await sql`
    insert into epcis.api_clients (name, key_prefix, key_hash, scopes, source_systems, expires_at)
    values ('dev-local', ${prefix}, ${hashApiKey(key, pepper!)}, ${scopes}::text[], ${['HIS-DEV']}::text[],
            now() + interval '30 days')
    on conflict (key_prefix) do nothing`;
  // si ya existía "dev-local" con otra key, la reemplaza (rotación local)
  await sql`
    update epcis.api_clients set key_prefix = ${prefix}, key_hash = ${hashApiKey(key, pepper!)},
      active = true, revoked_at = null, expires_at = now() + interval '30 days'
    where name = 'dev-local'`;
  const [smoke] = await sql<
    { n: number }[]
  >`select count(*)::int as n from epcis.api_clients where name = 'dev-local'`;
  if (!smoke?.n) throw new Error('no se pudo crear dev-local');

  console.log('\nAPI key de desarrollo (dev-local, sistema HIS-DEV). SOLO para uso local:\n');
  console.log(key);
  console.log('\nCargar el ejemplo hospitalario:');
  console.log('  curl -X POST http://localhost:3000/capture -H "X-API-Key: <key>" \\');
  console.log(
    '       -H "Content-Type: application/ld+json" --data-binary @tests/fixtures/hospital-document.json\n',
  );
}

main()
  .catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : 'error');
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));
