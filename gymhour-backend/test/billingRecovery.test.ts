import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  const client: any = {
    tenant: { findUniqueOrThrow: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    tenantBillingOrder: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    tenantPlanChange: { findFirst: vi.fn() },
    rebillWebhookEvent: { findUnique: vi.fn(), create: vi.fn() },
    rebillProcessedPayment: { findUnique: vi.fn(), create: vi.fn() },
    rebillUnlinkedPayment: { upsert: vi.fn(), updateMany: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    user: { findFirst: vi.fn() },
  };
  client.$transaction = vi.fn((fn: (tx: unknown) => unknown) => fn(client));
  return client;
});
const rebill = vi.hoisted(() => ({
  fetchRebillPayment: vi.fn(), fetchRebillSubscription: vi.fn(), findOrCreateRebillPlan: vi.fn(), findRebillPaymentIdByMetadata: vi.fn(),
  rebillSubscriptionMatchesOrder: vi.fn(), validRebillSignature: vi.fn(), createRebillOrderPlan: vi.fn(),
}));
const subscription = vi.hoisted(() => ({
  cancelTenantSubscriptions: vi.fn(), collectAfterCardUpdate: vi.fn(), liveSubscriptionOrders: vi.fn(),
}));
const access = vi.hoisted(() => ({ tenantPlanAccess: vi.fn() }));
const notify = vi.hoisted(() => ({
  notifyPurchaseConfirmed: vi.fn(), notifyRenewal: vi.fn(), notifyPaymentFailed: vi.fn(), notifySubscriptionPaused: vi.fn(),
}));

vi.mock('../src/models/Prisma.js', () => ({ systemPrisma: db }));
vi.mock('../src/services/rebill.service.js', () => rebill);
vi.mock('../src/services/tenantSubscription.service.js', () => subscription);
vi.mock('../src/services/planAccess.service.js', () => access);
vi.mock('../src/services/billingNotifications.service.js', () => notify);
vi.mock('../src/services/tenantBilling.service.js', () => ({ tenantBillingTier: vi.fn().mockResolvedValue({ activeStudents: 42 }) }));
vi.mock('../src/controllers/billingChange.Controller.js', () => ({ confirmPaidPlanChangePayment: vi.fn() }));

import { confirmTransfer, createOrder, rebillWebhook } from '../src/controllers/billing.Controller.js';

const response = () => {
  const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis(), setHeader: vi.fn() };
  return res;
};
const orderRequest = (body = {}) => ({
  user: { tenantId: 7, email: 'admin@example.com' },
  body: { planCode: 'ESSENTIAL_MONTHLY', method: 'TRANSFER', ...body },
}) as any;

beforeAll(() => {
  process.env.REBILL_PUBLIC_KEY = 'pk_test';
  process.env.REBILL_SECRET_KEY = 'sk_test';
});
afterAll(() => {
  delete process.env.REBILL_PUBLIC_KEY;
  delete process.env.REBILL_SECRET_KEY;
});

beforeEach(() => {
  vi.clearAllMocks();
  access.tenantPlanAccess.mockResolvedValue({ state: 'EXPIRED', inGrace: false, scheduledPlanCode: null });
  subscription.liveSubscriptionOrders.mockResolvedValue([]);
  subscription.cancelTenantSubscriptions.mockResolvedValue(1);
  db.tenant.findUniqueOrThrow.mockResolvedValue({ id: 7, billingCreditArs: 0, paidUntil: null });
  db.tenantBillingOrder.findFirst.mockResolvedValue(null);
  db.tenantBillingOrder.create.mockResolvedValue({ id: 'order_new' });
  db.rebillWebhookEvent.findUnique.mockResolvedValue(null);
  rebill.validRebillSignature.mockReturnValue(true);
});

describe('compra con una suscripción de tarjeta sin resolver', () => {
  it('pide decidir antes de cobrar', async () => {
    subscription.liveSubscriptionOrders.mockResolvedValue([{ id: 'order_old' }]);
    const res = response();
    await createOrder(orderRequest(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'SUBSCRIPTION_RECOVERY_REQUIRED' }));
    expect(subscription.cancelTenantSubscriptions).not.toHaveBeenCalled();
    expect(db.tenantBillingOrder.create).not.toHaveBeenCalled();
  });

  it('con confirmación cancela la anterior y recién ahí crea la orden', async () => {
    subscription.liveSubscriptionOrders.mockResolvedValue([{ id: 'order_old' }]);
    const res = response();
    await createOrder(orderRequest({ replaceSubscription: true }), res);
    expect(subscription.cancelTenantSubscriptions).toHaveBeenCalledWith(7, 'Reemplazada por una nueva compra', 'admin@example.com');
    expect(subscription.cancelTenantSubscriptions.mock.invocationCallOrder[0])
      .toBeLessThan(db.tenantBillingOrder.create.mock.invocationCallOrder[0]);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('si Rebill no cancela la anterior, no crea la orden', async () => {
    subscription.liveSubscriptionOrders.mockResolvedValue([{ id: 'order_old' }]);
    subscription.cancelTenantSubscriptions.mockRejectedValue(new Error('REBILL_LOOKUP_500'));
    const res = response();
    await createOrder(orderRequest({ replaceSubscription: true }), res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(db.tenantBillingOrder.create).not.toHaveBeenCalled();
  });

  it('permite comprar durante la tolerancia, pero no con el período al día', async () => {
    access.tenantPlanAccess.mockResolvedValue({ state: 'PAID', inGrace: true, scheduledPlanCode: null });
    const inGrace = response();
    await createOrder(orderRequest(), inGrace);
    expect(inGrace.status).toHaveBeenCalledWith(201);

    access.tenantPlanAccess.mockResolvedValue({ state: 'PAID', inGrace: false, scheduledPlanCode: null });
    const paid = response();
    await createOrder(orderRequest(), paid);
    expect(paid.status).toHaveBeenCalledWith(409);
  });
});

describe('compra con tarjeta', () => {
  beforeEach(() => {
    db.tenant.findUniqueOrThrow.mockResolvedValue({ id: 7, name: 'Gym Norte', billingCreditArs: 0, paidUntil: null });
    db.tenantBillingOrder.create.mockResolvedValue({ id: 'order_card', tenantId: 7, amountArs: 49999, months: 1, rebillPlanId: null });
    db.tenantBillingOrder.updateMany.mockResolvedValue({ count: 1 });
  });

  it('prepara un plan de Rebill propio de la orden, con el nombre del gimnasio, y lo reutiliza', async () => {
    rebill.createRebillOrderPlan.mockResolvedValue('test_pln_order');
    const res = response();
    await createOrder(orderRequest({ method: 'CARD' }), res);
    expect(rebill.createRebillOrderPlan).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ESSENTIAL_MONTHLY' }), expect.objectContaining({ id: 'order_card' }), 'Gym Norte');
    expect(db.tenantBillingOrder.updateMany).toHaveBeenCalledWith({ where: { id: 'order_card', rebillPlanId: null }, data: { rebillPlanId: 'test_pln_order' } });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ planId: 'test_pln_order' }));
    expect(rebill.findOrCreateRebillPlan).not.toHaveBeenCalled();

    // Si vuelve a abrir el pago, la orden pendiente ya tiene su plan: no se crea otro.
    vi.clearAllMocks();
    db.tenantBillingOrder.findFirst.mockResolvedValue({ id: 'order_card', tenantId: 7, amountArs: 49999, months: 1, rebillPlanId: 'test_pln_order' });
    const again = response();
    await createOrder(orderRequest({ method: 'CARD' }), again);
    expect(again.status).toHaveBeenCalledWith(200);
    expect(again.json).toHaveBeenCalledWith(expect.objectContaining({ planId: 'test_pln_order' }));
    expect(rebill.createRebillOrderPlan).not.toHaveBeenCalled();
  });

  it('solo retoma la compra pendiente si el importe sigue siendo el mismo', async () => {
    rebill.createRebillOrderPlan.mockResolvedValue('test_pln_order');
    await createOrder(orderRequest({ method: 'CARD' }), response());
    expect(db.tenantBillingOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      status: 'PENDING', method: 'CARD', planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999, creditUsedArs: 0, months: 1,
    }) }));
  });

  it('si Rebill no crea el plan, no inicia el pago', async () => {
    rebill.createRebillOrderPlan.mockRejectedValue(new Error('REBILL_LOOKUP_500'));
    const res = response();
    await createOrder(orderRequest({ method: 'CARD' }), res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(db.tenantBillingOrder.updateMany).not.toHaveBeenCalled();
  });
});

describe('transferencia sin ID de pago en el navegador', () => {
  const transferOrder = {
    id: 'order_t', tenantId: 7, method: 'TRANSFER', status: 'PENDING', planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999, months: 1,
    creditUsedArs: 0, rebillPaymentId: null, createdAt: new Date('2026-11-04T00:19:00.000Z'),
  };
  const confirm = async () => {
    const res = response();
    await confirmTransfer({ params: { id: 'order_t' }, body: {}, user: { tenantId: 7, email: 'Admin@Example.com' } } as any, res);
    return res;
  };

  beforeEach(() => { db.tenantBillingOrder.findFirst.mockResolvedValue(transferOrder); });

  it('responde pendiente mientras Rebill no tiene el pago', async () => {
    rebill.findRebillPaymentIdByMetadata.mockResolvedValue(null);
    const res = await confirm();
    // Se busca por la orden entre los pagos creados desde que se inició, no por el email del admin.
    expect(rebill.findRebillPaymentIdByMetadata).toHaveBeenCalledWith('gymhourOrderId', 'order_t', transferOrder.createdAt);
    expect(res.status).toHaveBeenCalledWith(202);
    expect(rebill.fetchRebillPayment).not.toHaveBeenCalled();
  });

  it('encuentra el pago por la orden, lo valida y lo acredita', async () => {
    rebill.findRebillPaymentIdByMetadata.mockResolvedValue('test_pay_t');
    rebill.fetchRebillPayment.mockResolvedValue({
      id: 'test_pay_t', status: 'approved', amount: 49999, currency: 'ARS', orderId: 'order_t',
      subscriptionId: null, customerEmail: 'admin@example.com', createdAt: new Date('2026-11-04T00:19:30.000Z'),
    });
    db.tenantBillingOrder.updateMany.mockResolvedValue({ count: 1 });
    db.tenant.updateMany.mockResolvedValue({ count: 1 });
    const res = await confirm();
    expect(rebill.fetchRebillPayment).toHaveBeenCalledWith('test_pay_t');
    expect(db.tenantBillingOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'PAID', rebillPaymentId: 'test_pay_t' }),
    }));
    expect(res.json).toHaveBeenCalledWith({ paidUntil: new Date('2026-12-04T00:19:30.000Z') });
    expect(notify.notifyPurchaseConfirmed).toHaveBeenCalledWith(7, 'ESSENTIAL_MONTHLY', new Date('2026-12-04T00:19:30.000Z'));
  });

  it('acredita aunque el admin haya pagado con otro email: el pago se identifica por la orden', async () => {
    rebill.findRebillPaymentIdByMetadata.mockResolvedValue('test_pay_t');
    rebill.fetchRebillPayment.mockResolvedValue({
      id: 'test_pay_t', status: 'approved', amount: 49999, currency: 'ARS', orderId: 'order_t',
      subscriptionId: null, customerEmail: 'personal@otro-mail.test', createdAt: new Date('2026-11-04T00:19:30.000Z'),
    });
    db.tenantBillingOrder.updateMany.mockResolvedValue({ count: 1 });
    db.tenant.updateMany.mockResolvedValue({ count: 1 });
    const res = await confirm();
    expect(res.json).toHaveBeenCalledWith({ paidUntil: new Date('2026-12-04T00:19:30.000Z') });
    expect(db.user.findFirst).not.toHaveBeenCalled();
  });

  it('rechaza un pago encontrado que pertenece a otra orden', async () => {
    rebill.findRebillPaymentIdByMetadata.mockResolvedValue('test_pay_t');
    rebill.fetchRebillPayment.mockResolvedValue({
      id: 'test_pay_t', status: 'approved', amount: 49999, currency: 'ARS', orderId: 'order_otra',
      subscriptionId: null, customerEmail: 'admin@example.com', createdAt: new Date('2026-11-04T00:19:30.000Z'),
    });
    const res = await confirm();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.tenantBillingOrder.updateMany).not.toHaveBeenCalled();
  });

  describe('con una transferencia guardada que no se acreditó', () => {
    const stored = { ...transferOrder, rebillPaymentId: 'test_pay_old' };
    const payment = (id: string, status: string) => ({
      id, status, amount: 49999, currency: 'ARS', orderId: 'order_t', subscriptionId: null,
      customerEmail: 'admin@example.com', createdAt: new Date('2026-11-04T00:19:30.000Z'),
    });
    beforeEach(() => {
      db.tenantBillingOrder.findFirst.mockResolvedValue(stored);
      db.tenantBillingOrder.updateMany.mockResolvedValue({ count: 1 });
      db.tenant.updateMany.mockResolvedValue({ count: 1 });
      db.user.findFirst.mockResolvedValue({ ID_Usuario: 1 });
    });

    it('si venció o se rechazó, libera la orden y pide generar otra en lugar de responder pendiente', async () => {
      rebill.findRebillPaymentIdByMetadata.mockResolvedValue('test_pay_old');
      rebill.fetchRebillPayment.mockResolvedValue(payment('test_pay_old', 'expired'));
      const res = await confirm();
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'TRANSFER_NOT_COMPLETED' }));
      expect(db.tenantBillingOrder.updateMany).toHaveBeenCalledWith({
        where: { id: 'order_t', method: 'TRANSFER', status: 'PENDING', rebillPaymentId: 'test_pay_old' }, data: { rebillPaymentId: null },
      });
    });

    it('si el admin pagó otra transferencia de la misma orden, acredita esa', async () => {
      rebill.findRebillPaymentIdByMetadata.mockResolvedValue('test_pay_new');
      rebill.fetchRebillPayment.mockImplementation(async (id: string) => payment(id, id === 'test_pay_new' ? 'approved' : 'pending'));
      const res = await confirm();
      expect(db.tenantBillingOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ status: 'PAID', rebillPaymentId: 'test_pay_new' }),
      }));
      expect(res.json).toHaveBeenCalledWith({ paidUntil: new Date('2026-12-04T00:19:30.000Z') });
    });

    it('si sigue pendiente, sigue esperando', async () => {
      rebill.findRebillPaymentIdByMetadata.mockResolvedValue('test_pay_old');
      rebill.fetchRebillPayment.mockResolvedValue(payment('test_pay_old', 'pending'));
      const res = await confirm();
      expect(res.status).toHaveBeenCalledWith(202);
    });

    it('el aviso de Rebill de una transferencia rechazada libera la orden', async () => {
      rebill.fetchRebillPayment.mockResolvedValue(payment('test_pay_old', 'rejected'));
      const res = response();
      await rebillWebhook({ rawBody: Buffer.from('{}'), headers: { 'x-rebill-signature': 'firma' },
        body: { webhook: { event: 'payment.updated', logId: 'we_log_t' }, data: { id: 'test_pay_old' } } } as any, res);
      expect(db.tenantBillingOrder.updateMany).toHaveBeenCalledWith({
        where: { id: 'order_t', method: 'TRANSFER', status: 'PENDING', rebillPaymentId: 'test_pay_old' }, data: { rebillPaymentId: null },
      });
      expect(res.status).toHaveBeenCalledWith(204);
    });
  });

  it('si Rebill no responde, avisa sin marcar nada', async () => {
    rebill.findRebillPaymentIdByMetadata.mockRejectedValue(new Error('REBILL_LOOKUP_500'));
    const res = await confirm();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(db.tenantBillingOrder.updateMany).not.toHaveBeenCalled();
  });
});

describe('webhook de Rebill', () => {
  const webhook = (event: string, data: unknown) => ({
    rawBody: Buffer.from('{}'), headers: { 'x-rebill-signature': 'firma' },
    body: { webhook: { event, logId: 'we_log_1' }, data },
  }) as any;

  it('quita la tolerancia si la suscripción queda pausada', async () => {
    db.tenantBillingOrder.findUnique.mockResolvedValue({ id: 'order_1', tenantId: 7 });
    const res = response();
    await rebillWebhook(webhook('subscription.updated', { id: 'test_sub_1', status: 'paused' }), res);
    expect(db.tenantBillingOrder.updateMany).toHaveBeenCalledWith({ where: { rebillSubscriptionId: 'test_sub_1' }, data: { rebillSubscriptionStatus: 'paused' } });
    expect(db.tenant.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { billingGraceUntil: null } });
    expect(res.status).toHaveBeenCalledWith(204);
  });

  it('mantiene la tolerancia mientras Rebill reintenta', async () => {
    db.tenantBillingOrder.findUnique.mockResolvedValue({ id: 'order_1', tenantId: 7 });
    await rebillWebhook(webhook('subscription.updated', { id: 'test_sub_1', status: 'retrying' }), response());
    expect(db.tenant.update).not.toHaveBeenCalled();
  });

  it('al cambiar la tarjeta intenta cobrar y no toca el estado guardado', async () => {
    const order = { id: 'order_1', tenantId: 7, rebillSubscriptionId: 'test_sub_1' };
    db.tenantBillingOrder.findUnique.mockResolvedValue(order);
    const res = response();
    await rebillWebhook(webhook('subscription.updated', { id: 'test_sub_1', status: 'retrying', cardUpdated: true }), res);
    expect(subscription.collectAfterCardUpdate).toHaveBeenCalledWith(order);
    expect(db.tenantBillingOrder.updateMany).not.toHaveBeenCalled();
    expect(db.rebillWebhookEvent.create).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(204);
  });

  it('si falla el cobro tras cambiar la tarjeta, no marca el evento para que Rebill reintente', async () => {
    db.tenantBillingOrder.findUnique.mockResolvedValue({ id: 'order_1', tenantId: 7, rebillSubscriptionId: 'test_sub_1' });
    subscription.collectAfterCardUpdate.mockRejectedValueOnce(new Error('REBILL_LOOKUP_500'));
    await expect(rebillWebhook(webhook('subscription.updated', { id: 'test_sub_1', cardUpdated: true }), response())).rejects.toThrow();
    expect(db.rebillWebhookEvent.create).not.toHaveBeenCalled();
  });

  const renewalOrder = {
    id: 'order_1', tenantId: 7, method: 'CARD', status: 'PAID', planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999, months: 1,
    rebillPaymentId: 'pay_first', rebillSubscriptionId: 'test_sub_1',
  };
  const renewal = { payment: { id: 'test_pay_2' }, subscriptionId: 'test_sub_1' };

  it('un cobro rechazado responde 204 y no extiende el acceso', async () => {
    db.tenantBillingOrder.findUnique.mockResolvedValue(renewalOrder);
    db.tenantPlanChange.findFirst.mockResolvedValue(null);
    rebill.fetchRebillPayment.mockResolvedValue({ id: 'test_pay_2', status: 'rejected', amount: 49999, currency: 'ARS', createdAt: new Date() });
    rebill.fetchRebillSubscription.mockResolvedValue({ id: 'test_sub_1' });
    const res = response();
    await rebillWebhook(webhook('payment.created', renewal), res);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(db.tenant.update).not.toHaveBeenCalled();
    expect(db.rebillWebhookEvent.create).toHaveBeenCalled();
  });

  it('una renovación aprobada extiende el acceso y renueva la tolerancia', async () => {
    const createdAt = new Date('2026-11-10T15:00:00.000Z');
    db.tenantBillingOrder.findUnique.mockResolvedValue(renewalOrder);
    db.tenantPlanChange.findFirst.mockResolvedValue(null);
    db.rebillProcessedPayment.findUnique.mockResolvedValue(null);
    db.tenant.findUnique.mockResolvedValue({ paidUntil: new Date('2026-11-10T12:00:00.000Z') });
    db.tenant.findUniqueOrThrow.mockResolvedValue({ id: 7, paidUntil: new Date('2026-11-10T12:00:00.000Z') });
    rebill.fetchRebillPayment.mockResolvedValue({ id: 'test_pay_2', status: 'approved', amount: 49999, currency: 'ARS', subscriptionId: 'test_sub_1', createdAt });
    rebill.fetchRebillSubscription.mockResolvedValue({ id: 'test_sub_1' });
    rebill.rebillSubscriptionMatchesOrder.mockReturnValue(true);
    const res = response();
    await rebillWebhook(webhook('payment.created', renewal), res);
    expect(db.tenant.update).toHaveBeenCalledWith({ where: { id: 7 }, data: {
      paidUntil: new Date('2026-12-10T15:00:00.000Z'), billingGraceUntil: new Date('2026-12-12T15:00:00.000Z'),
    } });
    expect(res.status).toHaveBeenCalledWith(204);
    expect(notify.notifyRenewal).toHaveBeenCalledWith(7, new Date('2026-12-10T15:00:00.000Z'));
  });

  describe('renovaciones que antes se perdían', () => {
    const createdAt = new Date('2026-11-10T15:00:00.000Z');
    const approved = { id: 'test_pay_2', status: 'approved', amount: 49999, currency: 'ARS', subscriptionId: 'test_sub_1', createdAt };
    beforeEach(() => {
      db.tenantBillingOrder.findUnique.mockResolvedValue(renewalOrder);
      db.tenantPlanChange.findFirst.mockResolvedValue(null);
      db.rebillProcessedPayment.findUnique.mockResolvedValue(null);
      db.rebillProcessedPayment.create.mockResolvedValue({});
      db.tenant.findUnique.mockResolvedValue({ paidUntil: new Date('2026-11-10T12:00:00.000Z') });
      db.tenant.findUniqueOrThrow.mockResolvedValue({ id: 7, paidUntil: new Date('2026-11-10T12:00:00.000Z') });
      rebill.fetchRebillSubscription.mockResolvedValue({ id: 'test_sub_1' });
      rebill.rebillSubscriptionMatchesOrder.mockReturnValue(true);
    });

    it('un cobro creado pendiente no se rechaza: se registra el aviso y se acredita con payment.updated', async () => {
      rebill.fetchRebillPayment.mockResolvedValue({ ...approved, status: 'pending' });
      const pending = response();
      await rebillWebhook(webhook('payment.created', renewal), pending);
      expect(pending.status).toHaveBeenCalledWith(204);
      expect(db.tenant.update).not.toHaveBeenCalled();
      expect(db.rebillWebhookEvent.create).toHaveBeenCalled();

      rebill.fetchRebillPayment.mockResolvedValue(approved);
      const updated = response();
      await rebillWebhook({ ...webhook('payment.updated', renewal), body: { webhook: { event: 'payment.updated', logId: 'we_log_2' }, data: renewal } }, updated);
      expect(updated.status).toHaveBeenCalledWith(204);
      expect(db.tenant.update).toHaveBeenCalledWith({ where: { id: 7 }, data: expect.objectContaining({
        paidUntil: new Date('2026-12-10T15:00:00.000Z'),
      }) });
      expect(notify.notifyRenewal).toHaveBeenCalledWith(7, new Date('2026-12-10T15:00:00.000Z'));
    });

    it('toma la suscripción del pago que devuelve Rebill aunque el aviso no la traiga', async () => {
      rebill.fetchRebillPayment.mockResolvedValue(approved);
      const res = response();
      await rebillWebhook(webhook('payment.updated', { id: 'test_pay_2' }), res);
      expect(db.tenantBillingOrder.findUnique).toHaveBeenCalledWith({ where: { rebillSubscriptionId: 'test_sub_1' } });
      expect(db.tenant.update).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(204);
    });

    it('una baja a Esencial de un período anterior no cambia lo que se espera de la renovación', async () => {
      const oldEnd = new Date('2026-09-10T12:00:00.000Z');
      const proOrder = { ...renewalOrder, planCode: 'PRO_MONTHLY', amountArs: 99999 };
      db.tenantBillingOrder.findUnique.mockResolvedValue(proOrder);
      // La baja vieja solo aparece si se la busca por su período.
      db.tenantPlanChange.findFirst.mockImplementation(async ({ where }: any) => (
        where.periodEnd?.getTime() === oldEnd.getTime()
          ? { id: 'old_downgrade', fromPlanCode: 'PRO_MONTHLY', toPlanCode: 'ESSENTIAL_MONTHLY', periodEnd: oldEnd, status: 'APPLIED' }
          : null));
      rebill.rebillSubscriptionMatchesOrder.mockImplementation((_subscription: unknown, order: any) => order.planCode === 'PRO_MONTHLY');
      rebill.fetchRebillPayment.mockResolvedValue({ ...approved, amount: 99999 });
      const res = response();
      await rebillWebhook(webhook('payment.created', renewal), res);
      expect(res.status).toHaveBeenCalledWith(204);
      expect(db.tenantPlanChange.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ periodEnd: new Date('2026-11-10T12:00:00.000Z') }),
      }));
      expect(db.tenant.update).toHaveBeenCalled();
      expect(db.tenantBillingOrder.update).toHaveBeenCalledWith({ where: { id: 'order_1' }, data: expect.not.objectContaining({ planCode: 'ESSENTIAL_MONTHLY' }) });
      db.tenantPlanChange.findFirst.mockReset();
      rebill.rebillSubscriptionMatchesOrder.mockReset();
    });

    it('si el pago ya lo acreditó la conciliación al mismo tiempo, no extiende el acceso dos veces', async () => {
      rebill.fetchRebillPayment.mockResolvedValue(approved);
      db.rebillProcessedPayment.create.mockRejectedValue(Object.assign(new Error('Unique'), { code: 'P2002' }));
      const res = response();
      await rebillWebhook(webhook('payment.created', renewal), res);
      expect(res.status).toHaveBeenCalledWith(204);
      expect(db.tenant.update).not.toHaveBeenCalled();
      expect(notify.notifyRenewal).not.toHaveBeenCalled();
      expect(db.rebillWebhookEvent.create).toHaveBeenCalled();
    });

    it('una renovación que no coincide con la orden responde 409 y no registra el aviso', async () => {
      rebill.fetchRebillPayment.mockResolvedValue({ ...approved, amount: 1 });
      const res = response();
      await rebillWebhook(webhook('payment.created', renewal), res);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(db.tenant.update).not.toHaveBeenCalled();
      expect(db.rebillWebhookEvent.create).not.toHaveBeenCalled();
    });
  });

  it('avisa el cobro rechazado una sola vez por período', async () => {
    const paidUntil = new Date('2026-11-10T12:00:00.000Z');
    db.tenantPlanChange.findFirst.mockResolvedValue(null);
    db.tenant.findUnique.mockResolvedValue({ billingGraceUntil: new Date('2026-11-12T12:00:00.000Z') });
    rebill.fetchRebillPayment.mockResolvedValue({ id: 'test_pay_2', status: 'rejected', amount: 49999, currency: 'ARS', createdAt: new Date() });
    rebill.fetchRebillSubscription.mockResolvedValue({ id: 'test_sub_1' });

    db.tenantBillingOrder.findUnique.mockResolvedValue({ ...renewalOrder, paidUntil, failureNotifiedUntil: null });
    await rebillWebhook(webhook('payment.created', renewal), response());
    expect(db.tenantBillingOrder.update).toHaveBeenCalledWith({ where: { id: 'order_1' }, data: { failureNotifiedUntil: paidUntil } });
    expect(notify.notifyPaymentFailed).toHaveBeenCalledWith(7, new Date('2026-11-12T12:00:00.000Z'));

    vi.clearAllMocks();
    db.rebillWebhookEvent.findUnique.mockResolvedValue(null);
    rebill.validRebillSignature.mockReturnValue(true);
    db.tenantBillingOrder.findUnique.mockResolvedValue({ ...renewalOrder, paidUntil, failureNotifiedUntil: paidUntil });
    await rebillWebhook(webhook('payment.created', renewal), response());
    expect(db.tenantBillingOrder.update).not.toHaveBeenCalled();
    expect(notify.notifyPaymentFailed).not.toHaveBeenCalled();
    expect(db.rebillWebhookEvent.create).toHaveBeenCalled();
  });

  it('avisa la pausa por falta de pago, pero no la que pidió Gymhour al suspender', async () => {
    db.tenant.findUnique.mockResolvedValue({ status: 'ACTIVE' });
    db.tenantBillingOrder.findUnique.mockResolvedValue({ id: 'order_1', tenantId: 7, rebillSubscriptionStatus: 'retrying', pausedBySuspensionAt: null });
    await rebillWebhook(webhook('subscription.updated', { id: 'test_sub_1', status: 'paused' }), response());
    expect(notify.notifySubscriptionPaused).toHaveBeenCalledWith(7);

    notify.notifySubscriptionPaused.mockClear();
    db.tenantBillingOrder.findUnique.mockResolvedValue({ id: 'order_1', tenantId: 7, rebillSubscriptionStatus: 'paused', pausedBySuspensionAt: new Date() });
    await rebillWebhook(webhook('subscription.updated', { id: 'test_sub_1', status: 'paused' }), response());
    expect(notify.notifySubscriptionPaused).not.toHaveBeenCalled();
  });

  it('guarda el primer pago de una suscripción sin orden para vincularlo a mano', async () => {
    db.tenantBillingOrder.findUnique.mockResolvedValue(null);
    const paidAt = new Date('2026-11-10T15:00:00.000Z');
    rebill.fetchRebillPayment.mockResolvedValue({
      id: 'test_pay_1', status: 'approved', amount: 49999, currency: 'ARS', subscriptionId: 'test_sub_9',
      customerEmail: 'admin@example.com', createdAt: paidAt,
    });
    const res = response();
    await rebillWebhook(webhook('payment.created', { payment: { id: 'test_pay_1' }, subscriptionId: 'test_sub_9' }), res);
    expect(db.rebillUnlinkedPayment.upsert).toHaveBeenCalledWith({ where: { paymentId: 'test_pay_1' }, update: {}, create: {
      paymentId: 'test_pay_1', subscriptionId: 'test_sub_9', customerEmail: 'admin@example.com',
      amountArs: 49999, currency: 'ARS', paidAt,
    } });
    expect(db.rebillWebhookEvent.create).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(204);
  });

  it('no guarda pagos rechazados ni registra el evento si Rebill no responde', async () => {
    db.tenantBillingOrder.findUnique.mockResolvedValue(null);
    rebill.fetchRebillPayment.mockResolvedValue({ id: 'test_pay_1', status: 'rejected', amount: 49999, currency: 'ARS', createdAt: new Date() });
    await rebillWebhook(webhook('payment.created', { payment: { id: 'test_pay_1' }, subscriptionId: 'test_sub_9' }), response());
    expect(db.rebillUnlinkedPayment.upsert).not.toHaveBeenCalled();

    db.rebillWebhookEvent.create.mockClear();
    rebill.fetchRebillPayment.mockRejectedValue(new Error('REBILL_LOOKUP_500'));
    await expect(rebillWebhook(webhook('payment.created', { payment: { id: 'test_pay_1' }, subscriptionId: 'test_sub_9' }), response())).rejects.toThrow();
    expect(db.rebillWebhookEvent.create).not.toHaveBeenCalled();
  });
});
