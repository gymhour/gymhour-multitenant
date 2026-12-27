import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { createDb, harness, httpEvent, message, ORIGIN, reset } from './helpers.js';

const HOUR = 3_600_000;
let db: Db;
beforeAll(async () => { db = await createDb(); });
beforeEach(() => reset(db));

describe('recepción', () => {
  it('agrupa las repeticiones y cuenta los gimnasios afectados', async () => {
    const app = harness(db);
    expect((await app.send({ event: httpEvent() })).status).toBe(202);
    await app.send({ event: httpEvent({ path: '/cuotas/9', tenantId: 8, repeats: 4 }) });
    const [group, ...rest] = await app.groups();
    expect(rest).toEqual([]);
    expect(group).toMatchObject({ endpoint: '/cuotas/:id', status: 500, occurrences: 5, tenants: 2, state: 'OPEN' });
  });

  it('un reporte reintentado no se guarda dos veces, ni su mensaje', async () => {
    const app = harness(db);
    const event = httpEvent();
    const feedback = message();
    await app.send({ event });
    await Promise.all([app.send({ event, feedback }), app.send({ event, feedback }), app.send({ event, feedback })]);
    expect(await app.groups()).toMatchObject([{ occurrences: 1, messages: 1, unread: 1 }]);
    expect(app.mails.filter(mail => mail.subject.includes('Mensaje'))).toHaveLength(1);
  });

  it('el mensaje llega aunque el error nunca haya llegado', async () => {
    const app = harness(db);
    await app.send({ event: httpEvent(), feedback: message({ contact: 'ana@gym.test' }) });
    const [group] = await app.groups('mensajes');
    const { body } = await app.admin(`/groups/${group.id}`);
    expect(body.feedback).toMatchObject([{ message: 'Quise cobrar una cuota y no anduvo.', contact: 'ana@gym.test', tenantId: 7, userId: 41, readAt: null }]);
    expect(body.events).toHaveLength(1);
  });

  it('las validaciones van aparte y no mandan mail', async () => {
    const app = harness(db);
    await app.send({ event: httpEvent({ status: 400, message: 'Elegí un plan válido.' }) });
    expect(await app.groups()).toEqual([]);
    expect(await app.groups('validaciones')).toMatchObject([{ message: 'Elegí un plan válido.', severity: 'VALIDATION' }]);
    expect(app.mails).toEqual([]);
  });

  it('rechaza otros orígenes, cuerpos grandes y contenido inválido', async () => {
    const app = harness(db);
    expect((await app.send({ event: httpEvent() }, { origin: 'https://otro.test' })).status).toBe(403);
    expect((await app.send(JSON.stringify({ event: httpEvent({ stack: 'x'.repeat(17_000) }) }))).status).toBe(413);
    expect((await app.send('no es json')).status).toBe(400);
    expect((await app.send('null')).status).toBe(400);
    expect(await app.groups()).toEqual([]);
  });

  it('responde el preflight solo a los orígenes permitidos', async () => {
    const app = harness(db);
    const preflight = (origin: string) => app.handle(new Request('https://signal.test/v1/reports', { method: 'OPTIONS', headers: { origin } }));
    const allowed = await preflight(ORIGIN);
    expect([allowed.status, allowed.headers.get('access-control-allow-origin')]).toEqual([204, ORIGIN]);
    expect((await preflight('https://otro.test')).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('limita por IP sin afectar a las demás', async () => {
    const app = harness(db);
    await app.send({ event: httpEvent() });
    await db.query(`UPDATE counters SET hits = 300 WHERE key LIKE 'ip:%'`);
    expect((await app.send({ event: httpEvent() })).status).toBe(429);
    expect((await app.send({ event: httpEvent() }, { 'x-real-ip': '10.0.0.2' })).status).toBe(202);
    const keys = await db.query('SELECT key FROM counters');
    expect(JSON.stringify(keys)).not.toContain('10.0.0');
  });

  it('usa la ruta que manda vercel.json', async () => {
    const app = harness(db);
    const response = await app.handle(new Request('https://signal.test/api/index?__path=health'));
    expect(response.status).toBe(200);
  });

  it('con la base caída responde 500 legible, para que el navegador lo deje en espera', async () => {
    const broken = harness({ query: async () => { throw new Error('sin base'); } } as unknown as Db);
    const response = await broken.send({ event: httpEvent() });
    expect([response.status, response.headers.get('access-control-allow-origin')]).toEqual([500, ORIGIN]);
  });
});

describe('avisos por mail', () => {
  it('avisa una falla nueva una vez, y cada mensaje', async () => {
    const app = harness(db);
    await app.send({ event: httpEvent() });
    await app.send({ event: httpEvent() });
    await app.send({ event: httpEvent(), feedback: message({ message: 'Ayuda <b>ya</b>' }) });
    await app.send({ event: httpEvent(), feedback: message() });
    expect(app.mails.map(mail => mail.subject)).toEqual([
      '[Gymhour] Falla nueva: GET /cuotas/:id (500)', '[Gymhour] Mensaje de un usuario: GET /cuotas/:id (500)', '[Gymhour] Mensaje de un usuario: GET /cuotas/:id (500)',
    ]);
    expect(app.mails[1]!.html).toContain('Ayuda &lt;b&gt;ya&lt;/b&gt;');
    expect(app.mails[0]!.text).toContain('Gimnasio: Box Sur (ID 7)');
    expect(app.mails[0]!.text).toContain('https://admin.gymhour.test/errores?id=1');
  });

  it('la segunda caída avisa aunque la primera siga abierta', async () => {
    const app = harness(db);
    const down = () => app.send({ event: { ...httpEvent(), kind: 'network' } });
    await down();
    app.clock.now = new Date(app.clock.now.getTime() + 20 * 60_000);
    await down();
    expect(app.mails).toHaveLength(1);
    app.clock.now = new Date(app.clock.now.getTime() + 2 * HOUR);
    await down();
    expect(app.mails[1]!.subject).toContain('Volvió una falla abierta: La API no responde');
  });

  it('no avisa los errores de JavaScript que no rompen la pantalla', async () => {
    const app = harness(db);
    await app.send({ event: { id: randomUUID(), kind: 'js', message: 'x is undefined' } });
    expect(app.mails).toEqual([]);
    expect(await app.groups()).toHaveLength(1);
  });

  it('respeta el tope por hora', async () => {
    const app = harness(db);
    for (let index = 0; index < 33; index += 1) await app.send({ event: httpEvent({ path: `/ruta-${'abcdefghijklmnopqrstuvwxyzABCDEFG'[index]}` }) });
    expect(app.mails).toHaveLength(30);
  });

  it('un salto de línea en el error no llega al asunto', async () => {
    const app = harness(db);
    await app.send({ event: { id: randomUUID(), kind: 'crash', message: 'Falla\r\nBcc: otro@test.com' } });
    expect(app.mails[0]!.subject).not.toMatch(/[\r\n]/);
  });
});

describe('backoffice', () => {
  it('exige el token, y sin un token seguro no se habilita', async () => {
    expect((await harness(db).admin('/summary', {}, 'otro')).status).toBe(401);
    expect((await harness(db, { ADMIN_TOKEN: undefined }).admin('/summary', {}, '')).status).toBe(401);
    expect((await harness(db, { ADMIN_TOKEN: 'corto' }).admin('/summary', {}, 'corto')).status).toBe(401);
  });

  it('resuelve, y reabre solo si el error vuelve a ocurrir después', async () => {
    const app = harness(db);
    await app.send({ event: httpEvent() });
    const [group] = await app.groups();
    const before = new Date(Date.now() - HOUR).toISOString();
    expect((await app.admin(`/groups/${group.id}`, { method: 'PATCH', body: JSON.stringify({ state: 'RESOLVED', by: 'pedro@gymhour.test' }) })).status).toBe(204);
    expect(await app.groups('resueltas')).toMatchObject([{ resolvedBy: 'pedro@gymhour.test' }]);

    app.clock.now = new Date(Date.now() + 1_000);
    await app.send({ event: httpEvent({ occurredAt: before }) });
    expect(await app.groups()).toEqual([]);

    app.clock.now = new Date(Date.now() + 7 * HOUR);
    await app.send({ event: httpEvent() });
    expect(await app.groups()).toMatchObject([{ state: 'OPEN', resolvedAt: null, resolvedBy: null, occurrences: 3 }]);
    expect(app.mails.at(-1)!.subject).toContain('Volvió una falla resuelta');
  });

  it('resume, marca como leído y filtra por gimnasio', async () => {
    const app = harness(db);
    await app.send({ event: httpEvent(), feedback: message() });
    await app.send({ event: httpEvent({ path: '/planes', tenantId: 9 }) });
    expect((await app.admin('/summary')).body).toEqual({ openFailures: 2, unreadMessages: 1 });
    const filtered = (await app.admin('/groups?view=fallas&tenantId=9')).body;
    expect([filtered.total, filtered.items[0].endpoint]).toEqual([1, '/planes']);
    const [group] = await app.groups('mensajes');
    await app.admin(`/groups/${group.id}`, { method: 'PATCH', body: JSON.stringify({ read: true }) });
    expect((await app.admin('/summary')).body.unreadMessages).toBe(0);
  });

  it('responde 404 y 400 cuando corresponde', async () => {
    const app = harness(db);
    expect((await app.admin('/groups/99')).status).toBe(404);
    expect((await app.admin('/groups/99', { method: 'PATCH', body: '{"state":"RESOLVED"}' })).status).toBe(404);
    expect((await app.admin('/groups/1', { method: 'PATCH', body: '{"state":"BORRADO"}' })).status).toBe(400);
    expect((await app.admin('/groups?view=otra')).status).toBe(400);
  });
});

describe('limpieza', () => {
  it('borra lo de más de 90 días una vez por día, y conserva fallas y mensajes', async () => {
    const app = harness(db);
    await app.send({ event: httpEvent(), feedback: message() });
    await app.send({ event: httpEvent({ status: 400 }) });
    await db.query(`UPDATE error_events SET received_at = now() - interval '91 days'`);
    await db.query(`UPDATE error_groups SET last_seen = now() - interval '91 days'`);
    app.clock.now = new Date(Date.now() + 25 * HOUR);
    await app.send({ event: httpEvent({ path: '/planes' }) });
    expect(await app.groups('validaciones')).toEqual([]);
    expect((await app.groups('mensajes'))[0]).toMatchObject({ endpoint: '/cuotas/:id', messages: 1, tenants: 0 });
    expect(await db.query('SELECT path FROM error_events')).toEqual([{ path: '/planes' }]);
  });
});
