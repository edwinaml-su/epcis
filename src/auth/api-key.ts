import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * API keys con formato `epk_<prefijo>_<secreto>`:
 *  - prefijo: 8 caracteres alfanuméricos, público, sirve para buscar el cliente.
 *  - secreto: 32 bytes aleatorios en base64url.
 * En la base solo se guarda SHA-256(pepper ":" key) en hex. El pepper vive fuera de la base
 * (variable API_KEY_PEPPER), así que un volcado de la tabla no permite validar keys.
 */
const KEY_RE = /^epk_([A-Za-z0-9]{8})_([A-Za-z0-9_-]{43})$/;
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function generateApiKey(): { key: string; prefix: string } {
  const bytes = randomBytes(8);
  let prefix = '';
  for (const b of bytes) prefix += ALNUM[b % ALNUM.length];
  const secret = randomBytes(32).toString('base64url');
  return { key: `epk_${prefix}_${secret}`, prefix };
}

export function parseApiKey(key: string): { prefix: string } | null {
  const m = KEY_RE.exec(key);
  return m ? { prefix: m[1]! } : null;
}

export function hashApiKey(key: string, pepper: string): string {
  return createHash('sha256').update(`${pepper}:${key}`, 'utf8').digest('hex');
}

/** Comparación en tiempo constante de dos hashes hex. */
export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length !== bb.length || ba.length === 0) {
    // compara igualmente para no filtrar información por tiempo
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

/** Hash de relleno para claves con prefijo inexistente (evita diferencias de tiempo). */
export const DUMMY_HASH = 'a'.repeat(64);
