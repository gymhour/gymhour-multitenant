import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  platformSession: { findUnique: vi.fn(), update: vi.fn() },
  tenant: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
}));
vi.mock('../src/models/Prisma.js', () => ({ systemPrisma: db, default: db }));

import platformRouter from '../src/routes/platform.Routes.js';

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const app = express().use(express.json()).use('/platform', platformRouter);
const signal = vi.fn();
const answer = (body: unknown, status = 200) => signal.mockResolvedValue(new Response(status === 204 ? null : JSON.stringify(body), { status }));
const call = (method: 'get' | 'patch', path: string) => request(app)[method](`/platform/errors${path}`).set('Cookie', 'gh_platform_session=sesion');

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', signal);
  vi.stubEnv('SIGNAL_URL', 'https://signal.test/');
  vi.stubEnv('SIGNAL_ADMIN_TOKEN', 'token-privado');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  db.platformSession.findUnique.mockResolvedValue({
    id: 1, csrfHash: sha256('csrf'), revokedAt: null, expiresAt: new Date(Date.now() + 60_000), lastSeenAt: new Date(), authVersion: 1,
    user: { id: 1, email: 'pedro@gymhour.test', active: true, role: 'SUPER_ADMIN', authVersion: 1 },
  });
  db.tenant.findMany.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue([]);
});
afterAll(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('errores en el backoffice', () => {
  it('exige sesión, y CSRF para modificar', async () => {
    expect((await request(app).get('/platform/errors')).status).toBe(401);
    expect((await call('patch', '/3').send({ state: 'RESOLVED' })).status).toBe(403);
    expect(signal).not.toHaveBeenCalled();
  });

  it('lista con el token privado y no lo devuelve', async () => {
    answer({ items: [], total: 0 });
    const response = await call('get', '?view=mensajes&tenantId=7&page=2');
    const [url, init] = signal.mock.calls[0];
    expect(url).toBe('https://signal.test/v1/admin/groups?view=mensajes&page=2&pageSize=25&tenantId=7');
    expect(init.headers.Authorization).toBe('Bearer token-privado');
    expect([response.status, response.text.includes('token-privado')]).toEqual([200, false]);
  });

  it('completa gimnasio y usuario, y no muestra a alguien de otro gimnasio', async () => {
    db.tenant.findMany.mockResolvedValue([{ id: 7, name: 'Box Sur', slug: 'box-sur' }, { id: 8, name: 'Otro', slug: 'otro' }]);
    db.user.findMany.mockResolvedValue([{ ID_Usuario: 41, tenantId: 7, nombre: 'Ana', apellido: 'Paz', email: 'ana@gym.test', tel: '341 555', role: 'ADMIN' }]);
    answer({ id: 3, feedback: [{ tenantId: 7, userId: 41 }], events: [{ tenantId: 8, userId: 41 }, { tenantId: null, userId: null }] });
    const { body } = await call('get', '/3');
    expect(body.feedback[0]).toMatchObject({ tenant: { name: 'Box Sur' }, user: { name: 'Ana Paz', email: 'ana@gym.test', phone: '341 555' } });
    expect(body.events.map((event: any) => [event.tenant?.name ?? null, event.user])).toEqual([['Otro', null], [null, null]]);
  });

  it('al resolver deja quién lo hizo, tomado de la sesión', async () => {
    answer(null, 204);
    const response = await call('patch', '/3').set('X-CSRF-Token', 'csrf').send({ state: 'RESOLVED', by: 'otro@gymhour.test' });
    expect(response.status).toBe(204);
    expect(JSON.parse(signal.mock.calls[0][1].body)).toEqual({ state: 'RESOLVED', read: false, by: 'pedro@gymhour.test' });
  });

  it.each([
    ['sin configurar', () => { vi.stubEnv('SIGNAL_URL', ''); }, 503, /no está configurado/],
    ['caído', () => { signal.mockRejectedValue(new TypeError('fetch failed')); }, 502, /no respondió/],
    ['con otro token', () => { answer({}, 401); }, 502, /rechazó el token/],
    ['con una falla propia', () => { answer({}, 500); }, 502, /no pudo completar/],
    ['sin ese error', () => { answer({}, 404); }, 404, /No encontramos/],
  ])('con el servicio %s responde un mensaje claro', async (_name, prepare, status, text) => {
    prepare();
    const response = await call('get', '/3');
    expect(response.status).toBe(status);
    expect(response.body.message).toMatch(text);
  });

  it('rechaza datos inválidos sin llamar al servicio', async () => {
    expect((await call('get', '/abc')).status).toBe(400);
    expect((await call('get', '?tenantId=abc')).status).toBe(400);
    expect((await call('patch', '/3').set('X-CSRF-Token', 'csrf').send({ state: 'BORRADO' })).status).toBe(400);
    expect(signal).not.toHaveBeenCalled();
  });
});
