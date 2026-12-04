/**
 * Gestión de API keys (usa DATABASE_URL_DIRECT: rol epcis_migrator; la API no puede crear clientes).
 *
 *   pnpm keys:create  -- --name HIS --scopes capture:write,events:read --systems HIS [--days 90]
 *   pnpm keys:rotate  -- --name HIS [--days 90]      (invalida la key anterior al instante)
 *   pnpm keys:revoke  -- --name HIS                  (revocación inmediata)
 *   pnpm keys:list
 *
 * La key nueva se imprime UNA sola vez por stdout: guárdala en tu gestor de secretos.
 * Nunca se registra en logs ni en la base (solo su hash con pepper).
 */
import postgres from 'postgres';
import { parseArgs } from 'node:util';
import { generateApiKey, hashApiKey } from '../src/auth/api-key.js';
import { ALL_SCOPES, type Scope } from '../src/types.js';

const [command = 'list'] = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== command),
  options: {
    name: { type: 'string' },
    scopes: { type: 'string' },
    systems: { type: 'string' },
    days: { type: 'string' },
  },
  allowPositionals: true,
});

function env(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Falta ${name}`);
    process.exit(1);
  }
  return v;
}

const sql = postgres(env('DATABASE_URL_DIRECT'), {
  ssl: process.env.DATABASE_SSL === 'disable' ? false : 'require',
  prepare: false,
  max: 1,
  onnotice: () => undefined,
});
const pepper = env('API_KEY_PEPPER');

const expiry = () => {
  const days = Number(values.days ?? 90);
  if (!Number.isFinite(days) || days <= 0 || days > 730) throw new Error('--days entre 1 y 730');
  return new Date(Date.now() + days * 86_400_000);
};

const csv = (v?: string) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

function printKey(key: string, name: string, expiresAt: Date) {
  console.log(
    `\nAPI key de "${name}" (expira ${expiresAt.toISOString().slice(0, 10)}). Se muestra una sola vez:\n`,
  );
  console.log(key);
  console.log('\nGuárdala en tu gestor de secretos; no la pegues en tickets, chats ni commits.\n');
}

async function main() {
  switch (command) {
    case 'create': {
      const name = values.name ?? '';
      const scopes = csv(values.scopes) as Scope[];
      const systems = csv(values.systems);
      if (!name) throw new Error('--name es obligatorio');
      if (!scopes.length || scopes.some((s) => !ALL_SCOPES.includes(s))) {
        throw new Error(`--scopes debe ser una lista de: ${ALL_SCOPES.join(', ')}`);
      }
      if (!systems.length && !scopes.includes('admin'))
        throw new Error('--systems es obligatorio (salvo admin)');
      const { key, prefix } = generateApiKey();
      const expiresAt = expiry();
      await sql`
        insert into epcis.api_clients (name, key_prefix, key_hash, scopes, source_systems, expires_at)
        values (${name}, ${prefix}, ${hashApiKey(key, pepper)}, ${scopes}::text[], ${systems}::text[], ${expiresAt})`;
      printKey(key, name, expiresAt);
      break;
    }
    case 'rotate': {
      const name = values.name ?? '';
      const { key, prefix } = generateApiKey();
      const expiresAt = expiry();
      const res = await sql`
        update epcis.api_clients
        set key_prefix = ${prefix}, key_hash = ${hashApiKey(key, pepper)}, expires_at = ${expiresAt},
            active = true, revoked_at = null
        where name = ${name}`;
      if (res.count !== 1) throw new Error(`Cliente "${name}" no encontrado (o nombre ambiguo)`);
      printKey(key, name, expiresAt);
      break;
    }
    case 'revoke': {
      const res = await sql`
        update epcis.api_clients set active = false, revoked_at = now() where name = ${values.name ?? ''}`;
      if (!res.count) throw new Error('Cliente no encontrado');
      console.log(`Revocado: ${values.name}. Efecto inmediato en la siguiente solicitud.`);
      break;
    }
    case 'list': {
      const rows = await sql<
        {
          name: string;
          key_prefix: string;
          scopes: string[];
          source_systems: string[];
          active: boolean;
          expires_at: Date | null;
          last_used_at: Date | null;
        }[]
      >`
        select name, key_prefix, scopes, source_systems, active, expires_at, last_used_at
        from epcis.api_clients order by name`;
      console.table(
        rows.map((r) => ({
          name: r.name,
          prefix: `epk_${r.key_prefix}_…`,
          scopes: r.scopes.join(','),
          systems: r.source_systems.join(','),
          active: r.active,
          expires: r.expires_at?.toISOString().slice(0, 10) ?? '—',
          lastUsed: r.last_used_at?.toISOString() ?? '—',
        })),
      );
      break;
    }
    default:
      throw new Error(`Comando desconocido: ${command}`);
  }
}

main()
  .catch((e: unknown) => {
    console.error(
      e instanceof Error ? e.message.replace(/postgres(ql)?:\/\/\S+/g, '[url]') : 'error',
    );
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));
