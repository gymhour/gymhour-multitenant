import { createHmac, timingSafeEqual } from 'node:crypto';
import { alertRecipients, buildAlert, type SendMail } from './alerts.js';
import type { Db } from './db.js';
import { parseReport, ReportError, type Report } from './report.js';
import { alertAllowed, cleanupOncePerDay, groupDetail, hit, ingest, isView, listGroups, summary, updateGroup, type AlertReason } from './store.js';

const MAX_BODY_BYTES = 16 * 1024;
const RATE_WINDOW_MS = 10 * 60_000;
// Por IP. Es holgado porque todo un gimnasio suele salir a internet con la misma.
const REPORTS_PER_WINDOW = 300;
const MESSAGES_PER_WINDOW = 30;

export type Deps = {
  db: () => Db;
  sendMail: SendMail | null;
  /** Trabajo que sigue después de responder. En Vercel es `waitUntil`. */
  background: (work: Promise<unknown>) => void;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => (
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } })
);

const clientIp = (request: Request): string => (
  request.headers.get('x-vercel-forwarded-for') ?? request.headers.get('x-real-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'desconocida'
);

const sameSecret = (given: string, expected: string): boolean => {
  const digest = (value: string) => createHmac('sha256', 'comparacion').update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
};

/** Lee el cuerpo sin pasar del límite, aunque Content-Length falte o mienta. */
async function readBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) { await reader.cancel(); return null; }
    chunks.push(value);
  }
}

export function createApp(deps: Deps): (request: Request) => Promise<Response> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const allowedOrigins = new Set((env.ALLOWED_ORIGINS ?? '').split(',').map(item => item.trim().replace(/\/$/, '')).filter(Boolean));

  const notify = async (reason: AlertReason, report: Report, groupId: number) => {
    const recipients = alertRecipients(env);
    if (!deps.sendMail || !recipients.length) { console.warn('[alertas] sin SMTP o sin ALERT_EMAILS: no se manda el mail'); return; }
    if (!await alertAllowed(deps.db(), now())) { console.warn('[alertas] se llegó al tope de mails por hora'); return; }
    const mail = buildAlert(reason, report, groupId, env);
    for (const to of recipients) {
      await deps.sendMail({ to, ...mail }).catch(error => console.error('[alertas] no se pudo mandar el mail', (error as Error).message));
    }
  };

  const receive = async (request: Request): Promise<Response> => {
    const origin = request.headers.get('origin') ?? '';
    if (!allowedOrigins.has(origin)) return json(403, { message: 'Origen no autorizado.' });
    const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
    if (request.method === 'OPTIONS') {
      return json(204, null, { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' });
    }
    if (request.method !== 'POST') return json(405, { message: 'Método no permitido.' }, cors);

    const db = deps.db();
    const ip = createHmac('sha256', env.ADMIN_TOKEN ?? '').update(clientIp(request)).digest('hex').slice(0, 32);
    if (await hit(db, `ip:${ip}`, RATE_WINDOW_MS, now()) > REPORTS_PER_WINDOW) return json(429, { message: 'Demasiados reportes.' }, cors);

    const raw = await readBody(request);
    if (raw === null) return json(413, { message: 'El reporte es demasiado grande.' }, cors);
    let report: Report;
    try {
      report = parseReport(JSON.parse(raw), request.headers.get('user-agent'), now());
    } catch (error) {
      if (error instanceof ReportError || error instanceof SyntaxError) return json(400, { message: 'El reporte no es válido.' }, cors);
      throw error;
    }
    if (report.feedback && await hit(db, `msg:${ip}`, RATE_WINDOW_MS, now()) > MESSAGES_PER_WINDOW) return json(429, { message: 'Demasiados mensajes.' }, cors);

    const { groupId, alert } = await ingest(db, report, now());
    deps.background((async () => {
      if (alert) await notify(alert, report, groupId);
      await cleanupOncePerDay(db, now());
    })().catch(error => console.error('[signal] tarea posterior', error)));
    return json(202, { ok: true }, cors);
  };

  const admin = async (request: Request, path: string, url: URL): Promise<Response> => {
    const given = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    // Sin un token cargado, o con uno muy corto, no se habilita la lectura.
    if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 32 || !sameSecret(given, env.ADMIN_TOKEN)) return json(401, { message: 'No autorizado.' });
    const db = deps.db();
    if (path === '/v1/admin/summary' && request.method === 'GET') return json(200, await summary(db));
    if (path === '/v1/admin/groups' && request.method === 'GET') {
      const view = url.searchParams.get('view') ?? 'fallas';
      if (!isView(view)) return json(400, { message: 'Vista inválida.' });
      const number = (name: string, fallback: number, max: number) => {
        const value = Number(url.searchParams.get(name));
        return Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;
      };
      return json(200, await listGroups(db, {
        view, tenantId: number('tenantId', 0, 2_147_483_647) || null, page: number('page', 1, 100_000), pageSize: number('pageSize', 25, 100),
      }));
    }
    const id = Number(/^\/v1\/admin\/groups\/(\d{1,15})$/.exec(path)?.[1]);
    if (id && request.method === 'GET') {
      const detail = await groupDetail(db, id);
      return detail ? json(200, detail) : json(404, { message: 'No encontramos ese error.' });
    }
    if (id && request.method === 'PATCH') {
      const body = await request.json().catch(() => null) as any;
      const state = body?.state;
      if (!body || (state !== undefined && state !== 'OPEN' && state !== 'RESOLVED')) return json(400, { message: 'Cambio inválido.' });
      const found = await updateGroup(db, id, { state, read: body.read === true, by: typeof body.by === 'string' ? body.by.slice(0, 190) : null });
      return found ? json(204, null) : json(404, { message: 'No encontramos ese error.' });
    }
    return json(404, { message: 'Ruta no encontrada.' });
  };

  return async request => {
    const url = new URL(request.url, 'http://localhost');
    // En Vercel todas las rutas llegan a una sola función: vercel.json pasa la original en __path.
    const path = `/${(url.searchParams.get('__path') ?? url.pathname).replace(/^\/+|\/+$/g, '')}`;
    try {
      if (path === '/health') { await deps.db().query('SELECT 1'); return json(200, { status: 'ok' }); }
      if (path === '/v1/reports') return await receive(request);
      if (path.startsWith('/v1/admin/')) return await admin(request, path, url);
      return json(404, { message: 'Ruta no encontrada.' });
    } catch (error) {
      console.error('[signal]', error);
      // Con el encabezado de origen, el navegador puede leer el 500 y dejar el reporte en espera.
      const origin = request.headers.get('origin') ?? '';
      return json(500, { message: 'No pudimos completar la operación.' }, allowedOrigins.has(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {});
    }
  };
}
