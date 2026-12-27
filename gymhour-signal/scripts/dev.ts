import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { postgres } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { pglite } from './pglite.js';

// Servidor local. Sin DATABASE_URL usa una base embebida en .data/, y sin SMTP muestra los mails en la consola.
try { process.loadEnvFile(); } catch { /* Sin .env se usan los valores de abajo. */ }
process.env.ALLOWED_ORIGINS ||= 'http://localhost:3001';
process.env.ADMIN_TOKEN ||= 'solo-para-desarrollo-local-0123456789';
process.env.ALERT_EMAILS ||= 'equipo@gymhour.test';
const port = Number(process.env.PORT) || 3010;

await mkdir('.data', { recursive: true });
const db = process.env.DATABASE_URL ? postgres(process.env.DATABASE_URL) : await pglite('.data/pg');
await migrate(db);

const { smtpMail } = await import('../src/alerts.js');
const { createApp } = await import('../src/app.js');
const handle = createApp({
  db: () => db,
  sendMail: smtpMail ?? (async mail => console.log(`\n[mail] ${mail.to}\n${mail.subject}\n${mail.text}\n`)),
  background: () => undefined,
});

createServer(async (req, res) => {
  const hasBody = !['GET', 'HEAD'].includes(req.method ?? 'GET');
  const response = await handle(new Request(`http://localhost:${port}${req.url}`, {
    method: req.method, headers: req.headers as Record<string, string>,
    ...(hasBody ? { body: Readable.toWeb(req) as any, duplex: 'half' } : {}),
  } as RequestInit));
  console.log(req.method, req.url, response.status);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, () => console.log(`gymhour-signal en http://localhost:${port} (${process.env.DATABASE_URL ? 'Postgres' : 'base local'})`));
