// Desde dónde se dispara cada evento del panel. Qué se manda a Meta se prueba en metaEvents.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  tenantSettings: { findFirst: vi.fn(async () => ({ timezone: 'America/Argentina/Cordoba' })) },
  user: { create: vi.fn() },
}));
vi.mock('../src/models/Prisma.js', () => ({ default: db, systemPrisma: db }));
vi.mock('../src/services/password.service.js', () => ({ hashPassword: vi.fn(async () => 'hash'), comparePassword: vi.fn() }));
vi.mock('../src/services/email.service.js', async importOriginal => ({ ...(await importOriginal<any>()), sendWelcomeEmail: vi.fn() }));
const account = vi.hoisted(() => ({ completeConnection: vi.fn() }));
vi.mock('../src/services/mercadoPagoAccount.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...account }));
vi.mock('../src/services/mercadoPagoWebhook.service.js', () => ({
  normalizeTopic: vi.fn(), processMercadoPagoNotification: vi.fn(), processQueuedNotifications: vi.fn(async () => undefined),
}));
const meta = vi.hoisted(() => ({ trackMembersLoaded: vi.fn(), trackMercadoPagoConnected: vi.fn() }));
vi.mock('../src/services/metaEvents.service.js', () => meta);

import { oauthCallback } from '../src/controllers/mercadoPago.Controller.js';
import { createUser } from '../src/controllers/user.Controller.js';

const response = () => {
  const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), redirect: vi.fn() };
  return res;
};
beforeEach(() => { vi.clearAllMocks(); });

describe('alta manual de un usuario', () => {
  const create = async (role: string) => {
    db.user.create.mockResolvedValue({ ID_Usuario: 50, role });
    const req = { body: { email: 'a@b.test', password: 'clave', nombre: 'Ana', apellido: 'Pérez', role }, tenant: { id: 7 } } as any;
    const res = response();
    await createUser(req, res);
    expect(res.status).toHaveBeenCalledWith(201);
    return req;
  };

  it('un alumno cuenta para ImportoSocios', async () => {
    const req = await create('STUDENT');
    expect(meta.trackMembersLoaded).toHaveBeenCalledWith(req, 7, 1);
  });

  it.each(['TRAINER', 'ADMIN'])('un %s no cuenta', async role => {
    await create(role);
    expect(meta.trackMembersLoaded).not.toHaveBeenCalled();
  });
});

describe('vuelta de Mercado Pago', () => {
  const callback = async () => {
    const req = { query: { state: 's', code: 'c' } } as any;
    const res = response();
    await oauthCallback(req, res);
    return { req, res };
  };

  it('la primera conexión manda ConectoMercadoPago', async () => {
    account.completeConnection.mockResolvedValue({ tenantId: 7, firstConnection: true });
    const { req, res } = await callback();
    expect(meta.trackMercadoPagoConnected).toHaveBeenCalledWith(req, 7);
    expect(res.redirect).toHaveBeenCalledWith(302, expect.stringContaining('mp=conectado'));
  });

  it('una reconexión o un error, no', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    account.completeConnection.mockResolvedValue({ tenantId: 7, firstConnection: false });
    await callback();
    account.completeConnection.mockRejectedValue(new Error('falló'));
    await callback();
    expect(meta.trackMercadoPagoConnected).not.toHaveBeenCalled();
  });
});
