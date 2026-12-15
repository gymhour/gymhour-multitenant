import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
vi.mock('../src/services/feeCycle.service.js', () => ({
  localFeeToday: vi.fn(async () => new Date('2026-12-20T00:00:00.000Z')),
  generateDueFeesForUser: vi.fn(),
}));
vi.mock('../src/services/memberPayments.service.js', () => ({
  onlinePaymentLock: vi.fn(async () => null), attachOnlinePayments: vi.fn(),
}));
const debits = vi.hoisted(() => ({ activeDebitForUser: vi.fn(), cancelDebitForUser: vi.fn() }));
vi.mock('../src/services/automaticDebit.service.js', () => debits);

import { cuotaMethods } from '../src/controllers/cuota.Controller.js';

const debit = { id: 'deb_1', tenantId: 7, ID_Usuario: 1, status: 'ACTIVO', activeKey: '7:1' };

const remove = async (query: Record<string, string> = {}) => {
  const res: any = { statusCode: 200, body: null };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: unknown) => { res.body = body; return res; });
  await cuotaMethods.deleteCuota({
    params: { id: '60' }, query, tenant: { id: 7 }, user: { id: 99, email: 'admin@gym.test', role: 'ADMIN' },
  } as any, res);
  return res;
};

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  debits.activeDebitForUser.mockResolvedValue(debit);
  debits.cancelDebitForUser.mockResolvedValue({ ...debit, status: 'CANCELADO', activeKey: null });
  await db.user.create({ data: { ID_Usuario: 1, tenantId: 7, role: 'STUDENT', estado: true, cobroAutomaticoActivo: true } });
  await db.cuota.create({ data: { ID_Cuota: 60, tenantId: 7, ID_Usuario: 1, importe: 15000, pagada: true } });
});

describe('eliminar la última cuota de un socio con débito automático', () => {
  it('sin confirmar, avisa que también se da de baja el débito y no elimina nada', async () => {
    const res = await remove();
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'ULTIMA_CUOTA_CON_DEBITO' });
    expect(db.cuota.rows).toHaveLength(1);
    expect(debits.cancelDebitForUser).not.toHaveBeenCalled();
  });

  it('con la confirmación, da de baja el débito en Mercado Pago y después elimina la cuota', async () => {
    const res = await remove({ cancelarDebito: '1' });
    expect(res.statusCode).toBe(200);
    expect(debits.cancelDebitForUser).toHaveBeenCalledWith(7, 1, {
      by: 'Admin · admin@gym.test', reason: 'Se eliminó la última cuota del socio en Gymhour.',
    });
    expect(db.cuota.rows).toHaveLength(0);
    // Sin cuotas, el ciclo del socio vuelve al estado de alta.
    expect(db.user.rows[0].cobroAutomaticoActivo).toBe(false);
  });

  it('si Mercado Pago no da de baja el débito, la cuota no se elimina', async () => {
    debits.cancelDebitForUser.mockRejectedValue(Object.assign(new Error('fallo'), { code: 'MP_UPSTREAM' }));
    const res = await remove({ cancelarDebito: '1' });
    expect(res.statusCode).toBe(502);
    expect(res.body.message).toMatch(/la cuota no se eliminó/);
    expect(db.cuota.rows).toHaveLength(1);
  });

  it('si no es la última cuota, o el socio no tiene débito, se elimina sin preguntar', async () => {
    await db.cuota.create({ data: { ID_Cuota: 61, tenantId: 7, ID_Usuario: 1, importe: 15000, pagada: false } });
    expect((await remove()).statusCode).toBe(200);
    expect(db.cuota.rows.map((row: any) => row.ID_Cuota)).toEqual([61]);

    db.cuota.rows[0].ID_Cuota = 60;
    debits.activeDebitForUser.mockResolvedValue(null);
    expect((await remove()).statusCode).toBe(200);
    expect(db.cuota.rows).toHaveLength(0);
    expect(debits.cancelDebitForUser).not.toHaveBeenCalled();
  });
});
