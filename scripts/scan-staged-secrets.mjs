#!/usr/bin/env node
// Segunda barrera (además de gitleaks): revisa `git diff --cached` en busca de
// patrones típicos de secretos. Nunca imprime el valor encontrado.
import { execFileSync } from 'node:child_process';

const diff = execFileSync('git', ['diff', '--cached', '-U0', '--no-color'], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});

const patterns = [
  [
    'URL postgres con contraseña',
    /postgres(?:ql)?:\/\/[^:\s/]+:(?!CAMBIAME|local_only|test@|test\b|pass@|postgres@|\$)[^@\s]{6,}@/,
  ],
  ['JWT', /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['Supabase token', /sbp_[a-f0-9]{20,}/],
  ['Vercel token', /\b(?:vercel_|vc[pk]_)[A-Za-z0-9]{20,}/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['API key epcis', /epk_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{32,}/],
  ['Clave privada', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

let file = '';
const hits = [];
for (const line of diff.split('\n')) {
  if (line.startsWith('+++ b/')) file = line.slice(6);
  if (!line.startsWith('+') || line.startsWith('+++')) continue;
  if (/^(pnpm-lock\.yaml|schemas\/|tests\/fixtures\/vectors\/)/.test(file)) continue;
  for (const [name, re] of patterns) if (re.test(line)) hits.push(`${file}: posible ${name}`);
}

if (hits.length) {
  console.error(
    'Posibles secretos en el commit:\n' + [...new Set(hits)].map((h) => '  - ' + h).join('\n'),
  );
  process.exit(1);
}
