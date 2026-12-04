import type { Logger } from './lib/logger.js';

export type Scope =
  'capture:write' | 'events:read' | 'queries:write' | 'rca:write' | 'rca:read' | 'admin';

export const ALL_SCOPES: readonly Scope[] = [
  'capture:write',
  'events:read',
  'queries:write',
  'rca:write',
  'rca:read',
  'admin',
];

/** Identidad autenticada (API key o JWT). */
export interface Principal {
  kind: 'api_key' | 'jwt';
  /** client_id (API key) o `sub` (JWT). */
  id: string;
  name: string;
  scopes: Scope[];
  /** Sistemas origen cuyos eventos puede ver/escribir. Vacío + admin = todos. */
  sourceSystems: string[];
}

export interface AppVariables {
  requestId: string;
  logger: Logger;
  principal?: Principal;
}

export interface AppEnv {
  Variables: AppVariables;
}
