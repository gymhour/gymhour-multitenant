import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
const mp = vi.hoisted(() => ({ getPayment: vi.fn() }));
vi.mock('../src/services/mercadoPago.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...mp }));
const accounts = vi.hoisted(() => ({ withTenantToken: vi.fn(), queueNotification: vi.fn() }));
vi.mock('../src/services/mercadoPagoAccount.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...accounts }));
const payments = vi.hoisted(() => ({ applyPaymentUpdate: vi.fn() }));
vi.mock('../src/services/memberPayments.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...payments }));
const debits = vi.hoisted(() => ({ applyAuthorizedPayment: vi.fn(), applyDebitPaymentByReference: vi.fn(), syncDebit: vi.fn() }));
vi.mock('../src/services/automaticDebit.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...debits }));

import { MercadoPagoError } from '../src/services/mercadoPago.service.js';
import { processMercadoPagoNotification, processQueuedNotifications } from '../src/services/mercadoPagoWebhook.service.js';
import { mercadoPagoWebhook } from '../src/controllers/mercadoPago.Controller.js';

const response = () => {
  const res: any = { status: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  return res;
};
const tokenInput = (tenantId: number) => ({ account: { tenantId, mpUserId: '99' }, accessToken: `TOKEN-${tenantId}` });

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  process.env.MP_WEBHOOK_SECRET = 'webhook-secret';
  accounts.withTenantToken.mockImplementation((tenantId: number, operation: (input: unknown) => unknown) => operation(tokenInput(tenantId)));
  mp.getPayment.mockResolvedValue({ id: '1001', status: 'approved', externalReference: 'ref-checkout-0001' });
  payments.applyPaymentUpdate.mockResolvedValue('APLICADO');
  await db.cuotaPago.create({ data: { tenantId: 7, ID_Cuota: 10, ID_Usuario: 1, externalReference: 'ref-checkout-0001', status: 'INICIADO' } });
});

describe('a qué gimnasio corresponde cada aviso', () => {
  it('un pago con la referencia de un checkout se consulta con el token de ese gimnasio', async () => {
    await expect(processMercadoPagoNotification({ topic: 'payment', resourceId: '1001', reference: 'ref-checkout-0001' })).resolves.toBe('APLICADO');
    expect(mp.getPayment).toHaveBeenCalledWith('TOKEN-7', '1001');
    expect(payments.applyPaymentUpdate).toHaveBeenCalledWith(7, expect.objectContaining({ tenantId: 7 }), expect.objectContaining({ id: '1001' }));
  });

  it('sin referencia, prueba con los gimnasios de esa cuenta de Mercado Pago', async () => {
    await db.mercadoPagoAccount.create({ data: { tenantId: 7, mpUserId: '99', status: 'CONNECTED' } });
    await db.mercadoPagoAccount.create({ data: { tenantId: 8, mpUserId: '99', status: 'CONNECTED' } });
    payments.applyPaymentUpdate.mockResolvedValueOnce('IGNORADO').mockResolvedValueOnce('APLICADO');
    debits.applyDebitPaymentByReference.mockResolvedValue('IGNORADO');
    await expect(processMercadoPagoNotification({ topic: 'payment', resourceId: '1001', mpUserId: '99' })).resolves.toBe('APLICADO');
    expect(payments.applyPaymentUpdate.mock.calls.map(call => call[0])).toEqual([7, 8]);
  });

  it('un pago que no es de un checkout se prueba como cobro de un débito', async () => {
    payments.applyPaymentUpdate.mockResolvedValue('IGNORADO');
    debits.applyDebitPaymentByReference.mockResolvedValue('APLICADO');
    await expect(processMercadoPagoNotification({ topic: 'payment', resourceId: '1001', reference: 'ref-checkout-0001' })).resolves.toBe('APLICADO');
  });

  it('los avisos de suscripciones y de cobros del débito van a su servicio', async () => {
    await db.debitoAutomatico.create({ data: { tenantId: 7, ID_Usuario: 1, preapprovalId: 'pre_000001', externalReference: 'deb-ref-1', status: 'ACTIVO' } });
    await expect(processMercadoPagoNotification({ topic: 'subscription_preapproval', resourceId: 'pre_000001' })).resolves.toBe('SINCRONIZADO');
    expect(debits.syncDebit).toHaveBeenCalled();
    await db.mercadoPagoAccount.create({ data: { tenantId: 7, mpUserId: '99', status: 'CONNECTED' } });
    debits.applyAuthorizedPayment.mockResolvedValue('APLICADO');
    await expect(processMercadoPagoNotification({ topic: 'subscription_authorized_payment', resourceId: '555', mpUserId: '99' })).resolves.toBe('APLICADO');
    expect(debits.applyAuthorizedPayment).toHaveBeenCalledWith(7, expect.anything(), 'TOKEN-7', '555');
  });

  describe('cobros de suscripciones sin user_id, como los manda Mercado Pago', () => {
    const DAY = 86_400_000;
    const debit = (tenantId: number, extra: Record<string, unknown>) => db.debitoAutomatico.create({ data: {
      tenantId, ID_Usuario: tenantId, preapprovalId: `pre_${tenantId}000`, externalReference: `deb-ref-${tenantId}`,
      activeKey: `${tenantId}:1`, status: 'ACTIVO', ...extra,
    } });

    it('prueba con los gimnasios que tienen un débito cobrando ahora, hasta encontrar el suyo', async () => {
      for (const tenantId of [7, 8, 9]) await db.mercadoPagoAccount.create({ data: { tenantId, mpUserId: String(tenantId), status: 'CONNECTED' } });
      await debit(7, { nextChargeDate: new Date(Date.now() - DAY) });
      await debit(8, { status: 'CON_RECHAZO', nextChargeDate: new Date(Date.now() + 20 * DAY) });
      // Cobra dentro de 20 días: no es de este aviso.
      await debit(9, { nextChargeDate: new Date(Date.now() + 20 * DAY) });
      debits.applyAuthorizedPayment.mockRejectedValueOnce(new MercadoPagoError(404, 'MP_NOT_FOUND')).mockResolvedValueOnce('APLICADO');
      await expect(processMercadoPagoNotification({ topic: 'subscription_authorized_payment', resourceId: '7034803355' })).resolves.toBe('APLICADO');
      expect(debits.applyAuthorizedPayment.mock.calls.map(call => [call[0], call[3]])).toEqual([[7, '7034803355'], [8, '7034803355']]);
    });

    it('incluye los que cobraron en los últimos 3 días y saltea los que no tienen un token utilizable', async () => {
      await db.mercadoPagoAccount.create({ data: { tenantId: 7, mpUserId: '7', status: 'ERROR' } });
      await db.mercadoPagoAccount.create({ data: { tenantId: 8, mpUserId: '8', status: 'CONNECTED' } });
      await debit(7, { nextChargeDate: new Date(Date.now() - DAY) });
      await debit(8, { nextChargeDate: new Date(Date.now() + 7 * DAY), lastChargeAt: new Date(Date.now() - DAY) });
      debits.applyAuthorizedPayment.mockResolvedValue('RECHAZADO');
      await expect(processMercadoPagoNotification({ topic: 'subscription_authorized_payment', resourceId: '7034803355' })).resolves.toBe('RECHAZADO');
      expect(debits.applyAuthorizedPayment.mock.calls.map(call => call[0])).toEqual([8]);
      expect(accounts.queueNotification).not.toHaveBeenCalled();
    });

    it('sin débitos cobrando, se ignora sin consultar a Mercado Pago', async () => {
      await db.mercadoPagoAccount.create({ data: { tenantId: 7, mpUserId: '7', status: 'CONNECTED' } });
      await debit(7, { status: 'CANCELADO', activeKey: null });
      await expect(processMercadoPagoNotification({ topic: 'subscription_authorized_payment', resourceId: '7034803355' })).resolves.toBe('IGNORADO');
      expect(accounts.withTenantToken).not.toHaveBeenCalled();
    });

    it('el endpoint procesa el aviso firmado aunque el cuerpo no traiga user_id', async () => {
      await db.mercadoPagoAccount.create({ data: { tenantId: 7, mpUserId: '7', status: 'CONNECTED' } });
      await debit(7, { nextChargeDate: new Date() });
      debits.applyAuthorizedPayment.mockResolvedValue('APLICADO');
      const ts = String(Math.floor(Date.now() / 1000));
      const v1 = crypto.createHmac('sha256', 'webhook-secret').update(`id:7034803355;request-id:req-1;ts:${ts};`).digest('hex');
      const res = response();
      await mercadoPagoWebhook({
        query: { 'data.id': '7034803355', type: 'subscription_authorized_payment' },
        body: { action: 'created', data: { id: '7034803355' }, entity: 'authorized_payment', type: 'subscription_authorized_payment' },
        headers: { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': 'req-1' },
      } as any, res);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(debits.applyAuthorizedPayment).toHaveBeenCalledWith(7, expect.anything(), 'TOKEN-7', '7034803355');
    });
  });

  it('ignora tópicos desconocidos, IDs inválidos y recursos de otra cuenta', async () => {
    await expect(processMercadoPagoNotification({ topic: 'merchant_order', resourceId: '1' })).resolves.toBe('IGNORADO');
    await expect(processMercadoPagoNotification({ topic: 'payment', resourceId: '../x', reference: 'ref-checkout-0001' })).resolves.toBe('IGNORADO');
    mp.getPayment.mockRejectedValue(new MercadoPagoError(404, 'MP_NOT_FOUND'));
    await expect(processMercadoPagoNotification({ topic: 'payment', resourceId: '1001', reference: 'ref-checkout-0001' })).resolves.toBe('IGNORADO');
  });

  it('un 403 por un recurso ajeno se ignora sin dejar la cuenta en cola ni en error', async () => {
    mp.getPayment.mockRejectedValue(new MercadoPagoError(403, 'MP_FORBIDDEN'));
    await expect(processMercadoPagoNotification({ topic: 'payment', resourceId: '1001', reference: 'ref-checkout-0001' })).resolves.toBe('IGNORADO');
    expect(accounts.queueNotification).not.toHaveBeenCalled();
  });

  it('si el token del gimnasio no sirve, el aviso queda en cola para cuando reconecte', async () => {
    accounts.withTenantToken.mockRejectedValue(new MercadoPagoError(409, 'MP_RECONNECT_REQUIRED'));
    await expect(processMercadoPagoNotification({ topic: 'payment', resourceId: '1001', reference: 'ref-checkout-0001' })).resolves.toBe('EN_COLA');
    expect(accounts.queueNotification).toHaveBeenCalledWith(7, 'payment', '1001');
  });

  it('al reconectar, procesa la cola y marca cada aviso', async () => {
    await db.mercadoPagoPendingNotification.create({ data: { tenantId: 7, topic: 'payment', resourceId: '1001', processedAt: null, receivedAt: new Date() } });
    await expect(processQueuedNotifications(7)).resolves.toBe(1);
    expect(db.mercadoPagoPendingNotification.rows[0].processedAt).toBeInstanceOf(Date);
  });

  it('un 429 frena la cola: los avisos quedan pendientes para la próxima corrida', async () => {
    for (const resourceId of ['1001', '1002']) {
      await db.mercadoPagoPendingNotification.create({ data: { tenantId: 7, topic: 'payment', resourceId, processedAt: null, receivedAt: new Date() } });
    }
    mp.getPayment.mockRejectedValue(new MercadoPagoError(503, 'MP_RATE_LIMITED'));
    await expect(processQueuedNotifications(7)).rejects.toMatchObject({ code: 'MP_RATE_LIMITED' });
    expect(mp.getPayment).toHaveBeenCalledTimes(1);
    expect(db.mercadoPagoPendingNotification.rows.every((row: any) => row.processedAt === null)).toBe(true);
  });
});

describe('endpoint del webhook', () => {
  const signed = (dataId: string, requestId = 'req-1') => {
    const ts = String(Math.floor(Date.now() / 1000));
    const v1 = crypto.createHmac('sha256', 'webhook-secret').update(`id:${dataId};request-id:${requestId};ts:${ts};`).digest('hex');
    return { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId };
  };
  const call = async (req: Record<string, unknown>) => {
    const res = response();
    await mercadoPagoWebhook({ query: {}, body: {}, headers: {}, ...req } as any, res);
    return res;
  };

  it('procesa un aviso firmado y responde 200', async () => {
    const res = await call({ query: { ref: 'ref-checkout-0001', 'data.id': '1001', type: 'payment' }, headers: signed('1001') });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(payments.applyPaymentUpdate).toHaveBeenCalled();
  });

  it('rechaza una firma inválida sin procesar nada', async () => {
    const res = await call({ query: { ref: 'ref-checkout-0001', 'data.id': '1001', type: 'payment' }, headers: signed('9999') });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(mp.getPayment).not.toHaveBeenCalled();
  });

  it('los avisos con formato IPN se confirman con 200 sin procesar: el mismo pago llega con formato Webhooks', async () => {
    const res = await call({ query: { ref: 'ref-checkout-0001', id: '1001', topic: 'payment' }, headers: signed('otro') });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mp.getPayment).not.toHaveBeenCalled();
  });

  it('los tópicos que no usa, como merchant_order, se confirman con 200 sin verificar ni procesar', async () => {
    const res = await call({ query: { ref: 'ref-checkout-0001', id: '46366038949', topic: 'merchant_order' }, headers: signed('otro') });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mp.getPayment).not.toHaveBeenCalled();
  });

  it('un aviso sin ID se confirma sin procesar', async () => {
    const res = await call({ body: { type: 'payment' } });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mp.getPayment).not.toHaveBeenCalled();
  });

  it('si falla el procesamiento responde 500 para que Mercado Pago reintente', async () => {
    mp.getPayment.mockRejectedValue(new MercadoPagoError(503, 'MP_UNAVAILABLE'));
    const res = await call({ query: { ref: 'ref-checkout-0001', 'data.id': '1001', type: 'payment' }, headers: signed('1001') });
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('rechaza un aviso sin firma sin consultar a Mercado Pago', async () => {
    const res = await call({ query: { ref: 'ref-checkout-0001', 'data.id': '1001', type: 'payment' }, body: { user_id: 99 } });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(mp.getPayment).not.toHaveBeenCalled();
    expect(accounts.withTenantToken).not.toHaveBeenCalled();
  });

  describe('sin MP_WEBHOOK_SECRET', () => {
    const unsigned = { query: { ref: 'ref-checkout-0001', 'data.id': '1001', type: 'payment' } };
    const saved = { ...process.env };
    beforeEach(() => {
      delete process.env.MP_WEBHOOK_SECRET;
      delete process.env.MP_ALLOW_UNSIGNED_WEBHOOKS;
      delete process.env.RAILWAY_ENVIRONMENT_NAME;
    });
    afterEach(() => {
      for (const name of ['NODE_ENV', 'MP_WEBHOOK_SECRET', 'MP_ALLOW_UNSIGNED_WEBHOOKS', 'RAILWAY_ENVIRONMENT_NAME']) {
        if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
      }
    });

    it('en producción rechaza todo, aunque esté el flag de avisos sin firma', async () => {
      process.env.NODE_ENV = 'production';
      process.env.MP_ALLOW_UNSIGNED_WEBHOOKS = 'true';
      expect((await call(unsigned)).status).toHaveBeenCalledWith(401);
      expect(mp.getPayment).not.toHaveBeenCalled();
    });

    it('si falta NODE_ENV también los rechaza: los avisos sin firma necesitan el flag explícito', async () => {
      delete process.env.NODE_ENV;
      expect((await call(unsigned)).status).toHaveBeenCalledWith(401);
      process.env.NODE_ENV = 'development';
      expect((await call(unsigned)).status).toHaveBeenCalledWith(401);
      expect(mp.getPayment).not.toHaveBeenCalled();
    });

    it('en el entorno production de Railway los rechaza aunque NODE_ENV diga otra cosa', async () => {
      process.env.NODE_ENV = 'development';
      process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
      process.env.MP_ALLOW_UNSIGNED_WEBHOOKS = 'true';
      expect((await call(unsigned)).status).toHaveBeenCalledWith(401);
      expect(mp.getPayment).not.toHaveBeenCalled();
    });

    it('en local, con MP_ALLOW_UNSIGNED_WEBHOOKS=true, acepta avisos sin firma', async () => {
      process.env.NODE_ENV = 'development';
      process.env.MP_ALLOW_UNSIGNED_WEBHOOKS = 'true';
      expect((await call(unsigned)).status).toHaveBeenCalledWith(200);
      expect(mp.getPayment).toHaveBeenCalled();
    });
  });

  it('con MP_WEBHOOK_SECRET, el flag no habilita avisos sin firma', async () => {
    process.env.MP_ALLOW_UNSIGNED_WEBHOOKS = 'true';
    try {
      const res = await call({ query: { ref: 'ref-checkout-0001', 'data.id': '1001', type: 'payment' } });
      expect(res.status).toHaveBeenCalledWith(401);
      expect(mp.getPayment).not.toHaveBeenCalled();
    } finally {
      delete process.env.MP_ALLOW_UNSIGNED_WEBHOOKS;
    }
  });
});
