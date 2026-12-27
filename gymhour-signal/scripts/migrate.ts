import { postgres } from '../src/db.js';
import { migrate } from '../src/migrate.js';

try { process.loadEnvFile(); } catch { /* Sin .env se usan las variables del entorno. */ }
if (!process.env.DATABASE_URL) { console.error('Falta DATABASE_URL.'); process.exit(1); }
const applied = await migrate(postgres(process.env.DATABASE_URL));
console.log(applied.length ? `Migraciones aplicadas: ${applied.join(', ')}` : 'No hay migraciones pendientes.');
process.exit(0);
