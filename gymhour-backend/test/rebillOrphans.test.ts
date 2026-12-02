import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeModel, resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
// Solo se simula la red: la validación de planes (rebillSubscriptionMatchesOrder) es la real.
const rebill = vi.hoisted(() => ({
  fetchRebillPayment: vi.fn(), fetchRebillSubscription: vi.fn(), updateRebillSubscription: vi.fn(),
  searchRebillPaymentIds: vi.fn(), findRebillPaymentIdByMetadata: vi.fn(),
}));
vi.mock('../src/services/rebill.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...rebill }));
const notify = vi.hoisted(() => ({
  notifyPurchaseConfirmed: vi.fn(), notifyRenewal: vi.fn(), notifyPaymentFailed: vi.fn(), notifySubscriptionPaused: vi.fn(),
}));
vi.mock('../src/services/billingNotifications.service.js', () => notify);

import { BILLING_CATALOG } from '../src/services/billingCatalog.service.js';
import { rebillPlanName } from '../src/services/rebill.service.js';
import { ORPHAN_CANCEL_AFTER_MS, recordUnlinkedPayment, resolveUnlinkedSubscription } from '../src/services/rebillOrphans.service.js';
import { runRebillMaintenance } from '../src/services/rebillMaintenance.service.js';
import { confirmCard } from '../src/controllers/billing.Controller.js';

const plan = (code: string) => BILLING_CATALOG.find(item => item.code === code)!;
const terms = (code: string) => ({ amount: plan(code).amountArs, currency: 'ARS', period: 'month', count: 1, repetitions: null });
const subscriptions: Record<string, any> = {};
const payments: Record<string, any> = {};
const subscriptionOn = (id: string, code: string, status = 'active') => {
  subscriptions[id] = { id, status, planId: 'pln_1', customerId: null, orderId: null,
    planName: rebillPlanName(plan(code)), terms: terms(code), planTerms: terms(code) };
};
const pay = (id: string, overrides: Record<string, unknown> = {}) => {
  payments[id] = { id, status: 'approved', amount: 49999, currency: 'ARS', subscriptionId: 'sub_new', planId: null,
    customerEmail: 'admin@gym.test', orderId: null, changeId: null, createdAt: new Date('2026-12-01T12:00:00.000Z'), ...overrides };
  return payments[id];
};
const orderById = (id: string) => db.tenantBillingOrder.rows.find((row: any) => row.id === id);
const tenantById = (id: number) => db.tenant.rows.find((row: any) => row.id === id);
const response = () => {
  const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis(), setHeader: vi.fn() };
  return res;
};

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  for (const store of [subscriptions, payments]) for (const key of Object.keys(store)) delete store[key];
  db.tenantBillingOrder = db.tenantBillingOrder ?? fakeModel({ unique: ['rebillPaymentId', 'rebillSubscriptionId'] });
  db.tenantPlanChange = db.tenantPlanChange ?? fakeModel();
  db.rebillProcessedPayment = db.rebillProcessedPayment ?? fakeModel({ unique: ['paymentId'] });
  db.rebillUnlinkedPayment = db.rebillUnlinkedPayment ?? fakeModel({ unique: ['paymentId'] });
  for (const model of [db.tenantBillingOrder, db.tenantPlanChange, db.rebillProcessedPayment, db.rebillUnlinkedPayment]) model.rows.length = 0;
  process.env.REBILL_SECRET_KEY = 'sk_test';

  await db.tenant.create({ data: { id: 7, name: 'Gym', slug: 'gym', status: 'ACTIVE', paidUntil: null, billingCreditArs: 0 } });
  await db.user.create({ data: { ID_Usuario: 1, tenantId: 7, role: 'ADMIN', email: 'admin@gym.test', estado: true } });
  await db.user.create({ data: { ID_Usuario: 2, tenantId: 7, role: 'ADMIN', email: 'socia@gym.test', estado: true } });
  // Compra con tarjeta pendiente: el admin pagó, pero el navegador no confirmó.
  await db.tenantBillingOrder.create({ data: { id: 'order_pending', tenantId: 7, method: 'CARD', status: 'PENDING',
    planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999, months: 1, creditUsedArs: 0, createdAt: new Date('2026-12-01T11:00:00.000Z') } });
  subscriptionOn('sub_new', 'ESSENTIAL_MONTHLY');

  rebill.fetchRebillPayment.mockImplementation(async (id: string) => {
    if (!payments[id]) throw new Error('REBILL_LOOKUP_404');
    return payments[id];
  });
  rebill.fetchRebillSubscription.mockImplementation(async (id: string) => {
    if (!subscriptions[id]) throw new Error('REBILL_LOOKUP_404');
    return subscriptions[id];
  });
  rebill.updateRebillSubscription.mockImplementation(async (id: string, changes: any) => {
    if (changes.status) subscriptions[id].status = changes.status;
  });
  rebill.searchRebillPaymentIds.mockImplementation(async () => Object.values(payments)
    .map(item => ({ id: item.id, subscriptionId: item.subscriptionId })));
  rebill.findRebillPaymentIdByMetadata.mockResolvedValue(null);
});

const orphan = async (payment: any) => {
  await recordUnlinkedPayment(payment, payment.subscriptionId);
  return resolveUnlinkedSubscription(payment.subscriptionId, { now: new Date('2026-12-01T12:05:00.000Z'), cancelStale: true });
};

describe('suscripciones cobradas sin orden', () => {
  it('si el navegador se cerró antes de confirmar, se vincula sola a la compra pendiente', async () => {
    expect(await orphan(pay('pay_first'))).toBe('LINKED');
    expect(orderById('order_pending')).toMatchObject({ status: 'PAID', rebillPaymentId: 'pay_first', rebillSubscriptionId: 'sub_new' });
    expect(tenantById(7).paidUntil).toEqual(new Date('2027-01-01T12:00:00.000Z'));
    expect(db.rebillUnlinkedPayment.rows.every((row: any) => row.linkedAt)).toBe(true);
    expect(notify.notifyPurchaseConfirmed).toHaveBeenCalledWith(7, 'ESSENTIAL_MONTHLY', new Date('2027-01-01T12:00:00.000Z'));
    expect(rebill.updateRebillSubscription).not.toHaveBeenCalled();
  });

  it('también acredita las renovaciones que quedaron sin vincular', async () => {
    await recordUnlinkedPayment(pay('pay_first'), 'sub_new');
    pay('pay_second', { createdAt: new Date('2027-01-01T12:30:00.000Z') });
    expect(await orphan(payments.pay_second)).toBe('LINKED');
    expect(tenantById(7).paidUntil).toEqual(new Date('2027-02-01T12:30:00.000Z'));
    expect(orderById('order_pending').rebillLatestPaymentId).toBe('pay_second');
  });

  it('si el gimnasio ya tenía una suscripción vigente, la segunda se cancela en Rebill y no da más acceso', async () => {
    Object.assign(orderById('order_pending'), { status: 'PAID', rebillPaymentId: 'pay_old', rebillSubscriptionId: 'sub_live',
      rebillSubscriptionStatus: 'active', paidAt: new Date('2026-12-01T11:30:00.000Z') });
    tenantById(7).paidUntil = new Date('2027-01-01T11:30:00.000Z');
    expect(await orphan(pay('pay_first'))).toBe('DUPLICATE_CANCELLED');
    expect(rebill.updateRebillSubscription).toHaveBeenCalledWith('sub_new', { status: 'cancelled' });
    expect(tenantById(7).paidUntil).toEqual(new Date('2027-01-01T11:30:00.000Z'));
    // Queda en "Pagos sin vincular" para devolver el cobro, y no se vuelve a cancelar cada día.
    expect(await resolveUnlinkedSubscription('sub_new', { cancelStale: true })).toBe('NEEDS_REVIEW');
    expect(rebill.updateRebillSubscription).toHaveBeenCalledTimes(1);
  });

  it('con un email que no es admin queda para el backoffice, y si nadie la vincula en 7 días se cancela', async () => {
    const payment = pay('pay_first', { customerEmail: 'otro@mail.test' });
    expect(await orphan(payment)).toBe('NEEDS_REVIEW');
    expect(orderById('order_pending').status).toBe('PENDING');
    const later = new Date(payment.createdAt.getTime() + ORPHAN_CANCEL_AFTER_MS + 1000);
    expect(await resolveUnlinkedSubscription('sub_new', { now: later, cancelStale: true })).toBe('CANCELLED');
    expect(subscriptions.sub_new.status).toBe('cancelled');
  });

  it('si el pago corresponde a más de una compra posible, no adivina: queda para el backoffice', async () => {
    await db.tenant.create({ data: { id: 8, name: 'Sucursal', slug: 'sucursal', status: 'ACTIVE', paidUntil: null, billingCreditArs: 0 } });
    await db.user.create({ data: { ID_Usuario: 3, tenantId: 8, role: 'ADMIN', email: 'admin@gym.test', estado: true } });
    await db.tenantBillingOrder.create({ data: { id: 'order_branch', tenantId: 8, method: 'CARD', status: 'PENDING',
      planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999, months: 1, creditUsedArs: 0, createdAt: new Date('2026-12-01T11:00:00.000Z') } });
    expect(await orphan(pay('pay_first'))).toBe('NEEDS_REVIEW');
    expect(orderById('order_pending').status).toBe('PENDING');
    expect(orderById('order_branch').status).toBe('PENDING');
  });

  it('un plan que no coincide con la compra no se vincula', async () => {
    subscriptionOn('sub_new', 'PRO_MONTHLY');
    expect(await orphan(pay('pay_first', { amount: 99999 }))).toBe('NEEDS_REVIEW');
    expect(orderById('order_pending').status).toBe('PENDING');
  });
});

describe('confirmación desde el navegador', () => {
  const confirm = async (email: string, body: Record<string, string>) => {
    const res = response();
    await confirmCard({ params: { id: 'order_pending' }, body, user: { tenantId: 7, email } } as any, res);
    return res;
  };

  it('acepta el pago hecho por otro admin del mismo gimnasio', async () => {
    pay('pay_first', { customerEmail: 'socia@gym.test' });
    const res = await confirm('admin@gym.test', { paymentId: 'pay_first', subscriptionId: 'sub_new' });
    expect(res.json).toHaveBeenCalledWith({ paidUntil: new Date('2027-01-01T12:00:00.000Z') });
    expect(orderById('order_pending').status).toBe('PAID');
  });

  it('si el pago se hizo con otro email, avisa que no vuelva a pagar y lo deja para revisar', async () => {
    pay('pay_first', { customerEmail: 'otro@mail.test' });
    const res = await confirm('admin@gym.test', { paymentId: 'pay_first', subscriptionId: 'sub_new' });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'PAYMENT_NEEDS_REVIEW' }));
    expect(db.rebillUnlinkedPayment.rows).toEqual([expect.objectContaining({ paymentId: 'pay_first', subscriptionId: 'sub_new' })]);
    expect(db.rebillUnlinkedPayment.rows[0].linkedAt ?? null).toBeNull();
    expect(orderById('order_pending').status).toBe('PENDING');
  });

  it('si el admin pagó dos veces, la segunda suscripción se cancela', async () => {
    pay('pay_first');
    expect((await confirm('admin@gym.test', { paymentId: 'pay_first', subscriptionId: 'sub_new' })).json)
      .toHaveBeenCalledWith({ paidUntil: expect.any(Date) });
    subscriptionOn('sub_second', 'ESSENTIAL_MONTHLY');
    pay('pay_second', { subscriptionId: 'sub_second', createdAt: new Date('2026-12-01T12:02:00.000Z') });
    const res = await confirm('admin@gym.test', { paymentId: 'pay_second', subscriptionId: 'sub_second' });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'DUPLICATE_SUBSCRIPTION' }));
    expect(subscriptions.sub_second.status).toBe('cancelled');
    expect(subscriptions.sub_new.status).toBe('active');
    expect(tenantById(7).paidUntil).toEqual(new Date('2027-01-01T12:00:00.000Z'));
  });

  it('si el aviso la vinculó primero, la confirmación del navegador responde bien', async () => {
    expect(await orphan(pay('pay_first'))).toBe('LINKED');
    const res = await confirm('admin@gym.test', { paymentId: 'pay_first', subscriptionId: 'sub_new' });
    expect(res.json).toHaveBeenCalledWith({ paidUntil: new Date('2027-01-01T12:00:00.000Z') });
  });
});

describe('conciliación diaria', () => {
  it('encuentra el primer pago que no llegó ni por el navegador ni por aviso, y lo vincula', async () => {
    pay('pay_first');
    const result = await runRebillMaintenance(new Date('2026-12-02T10:00:00.000Z'));
    expect(result).toMatchObject({ suscripcionesVinculadas: 1, errores: [] });
    expect(orderById('order_pending')).toMatchObject({ status: 'PAID', rebillSubscriptionId: 'sub_new' });
  });
});
