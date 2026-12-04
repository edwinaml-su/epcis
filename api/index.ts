import { waitUntil } from '@vercel/functions';
import { handle } from 'hono/vercel';
import { bootstrap } from '../src/bootstrap.js';

/**
 * Adaptador Vercel (runtime Node.js, Fluid compute). vercel.json reescribe todas las rutas aquí.
 * La conexión a Postgres (pooler Supavisor) se crea una vez por instancia y se reutiliza.
 * Las tareas posteriores a la respuesta (drenar la cola de captura, auditoría) usan waitUntil.
 */
const { app } = bootstrap({
  background: (task) => waitUntil(task().catch(() => undefined)),
});

// Solo exports con nombre por método (handlers Web estándar). Un `export default` haría que
// Vercel lo tratara como handler Node clásico (req, res) y Hono recibiría un IncomingMessage.
const handler = handle(app);
export const GET = handler;
export const POST = handler;
export const OPTIONS = handler;
