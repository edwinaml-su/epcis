import { handle } from 'hono/vercel';
import { bootstrap } from '../src/bootstrap.js';

/**
 * Adaptador Vercel (Node.js runtime, Fluid compute).
 * vercel.json reescribe todas las rutas a esta función.
 * La conexión a Postgres se crea una vez por instancia y se reutiliza.
 */
const { app } = bootstrap();

export const GET = handle(app);
export const POST = handle(app);
export const OPTIONS = handle(app);
export default handle(app);
