import { randomUUID } from 'node:crypto';
import type { Mail } from '../src/alerts.js';
import { createApp } from '../src/app.js';
import type { Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { pglite } from '../scripts/pglite.js';

export const ORIGIN = 'https://portal.gymhour.test';
export const TOKEN = 'token-de-prueba-con-mas-de-32-caracteres';
export const env = { ALLOWED_ORIGINS: ORIGIN, ADMIN_TOKEN: TOKEN, ALERT_EMAILS: 'equipo@gymhour.test', BACKOFFICE_URL: 'https://admin.gymhour.test/' };

export const createDb = async (): Promise<Db> => { const db = await pglite(); await migrate(db); return db; };
export const reset = (db: Db) => db.script('TRUNCATE error_groups, error_events, feedback, counters RESTART IDENTITY CASCADE');

export const httpEvent = (overrides: Record<string, unknown> = {}) => ({
  id: randomUUID(), kind: 'http', method: 'GET', path: '/cuotas/183', status: 500, message: 'No pudimos cargar las cuotas.',
  explained: true, tenantId: 7, tenantName: 'Box Sur', userId: 41, role: 'ADMIN', screen: '/admin/cuotas', ...overrides,
});
export const message = (overrides: Record<string, unknown> = {}) => ({ id: randomUUID(), message: 'Quise cobrar una cuota y no anduvo.', ...overrides });

export function harness(db: Db, extraEnv: Record<string, string | undefined> = {}) {
  const mails: Mail[] = [];
  const pending: Promise<unknown>[] = [];
  const clock = { now: new Date() };
  const handle = createApp({
    db: () => db, sendMail: async mail => { mails.push(mail); }, background: work => { pending.push(work); },
    env: { ...env, ...extraEnv }, now: () => clock.now,
  });
  const settle = async () => { await Promise.all(pending.splice(0)); };
  const send = async (body: unknown, headers: Record<string, string> = {}) => {
    const response = await handle(new Request('https://signal.test/v1/reports', {
      method: 'POST', headers: { origin: ORIGIN, 'content-type': 'text/plain', 'x-real-ip': '10.0.0.1', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }));
    await settle();
    return response;
  };
  const admin = async (path: string, init: RequestInit = {}, token = TOKEN) => {
    const response = await handle(new Request(`https://signal.test/v1/admin${path}`, { ...init, headers: { authorization: `Bearer ${token}` } }));
    return { status: response.status, body: response.status === 204 ? null : await response.json() as any };
  };
  const groups = async (view = 'fallas') => (await admin(`/groups?view=${view}`)).body.items as any[];
  return { handle, send, admin, groups, mails, clock };
}
