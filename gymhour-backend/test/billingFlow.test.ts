// Flujo completo de la suscripción de un gimnasio a Gymhour con Rebill, de punta a punta: compra, renovaciones,
// suba y baja de plan, cancelación de la baja, avisos perdidos, tarjeta rechazada y transferencia.
// Rebill se simula en memoria (solo la red): los controladores, la validación de planes, la firma del webhook,
// la acreditación y la conciliación diaria son los reales.
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeModel, resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
const notify = vi.hoisted(() => ({
  notifyPurchaseConfirmed: vi.fn(), notifyRenewal: vi.fn(), notifyPaymentFailed: vi.fn(),
  notifySubscriptionPaused: vi.fn(), notifySubscriptionCancelled: vi.fn(), notifyTenantAdmins: vi.fn(),
}));
vi.mock('../src/services/billingNotifications.service.js', () => notify);

// --- Rebill en memoria ---
const rebillState = vi.hoisted(() => ({
  // Planes: los compartidos del catálogo (sin orden) y los propios de cada compra con tarjeta.
  plans: {} as Record<string, { planCode: string; orderId: string | null; name: string }>,
  subscriptions: {} as Record<string, { planId: string; planCode: string; status: string; customerEmail: string }>,
  payments: {} as Record<string, any>,
  seq: 0,
}));
vi.mock('../src/services/rebill.service.js', async importOriginal => {
  const real = await importOriginal<any>();
  const { ALL_BILLING_PLANS } = await import('../src/services/billingCatalog.service.js');
  const subscription = (id: string) => {
    const sub = rebillState.subscriptions[id];
    if (!sub) throw new Error('REBILL_LOOKUP_404');
    const stored = rebillState.plans[sub.planId];
    const plan = ALL_BILLING_PLANS.find((item: any) => item.code === stored.planCode)!;
    const terms = { amount: plan.amountArs, currency: 'ARS', period: 'month', count: plan.months, repetitions: null };
    return { id, status: sub.status, planId: sub.planId, customerId: null, orderId: stored.orderId, planCode: stored.planCode,
      planName: stored.name, terms, planTerms: terms };
  };
  return {
    ...real,
    findOrCreateRebillPlan: async (plan: any) => {
      rebillState.plans[`pln_${plan.code}`] = { planCode: plan.code, orderId: null, name: real.rebillPlanName(plan) };
      return `pln_${plan.code}`;
    },
    createRebillOrderPlan: async (plan: any, order: any, gymName: string) => {
      rebillState.seq += 1;
      const id = `pln_order_${rebillState.seq}`;
      rebillState.plans[id] = { planCode: plan.code, orderId: order.id, name: real.rebillOrderPlanName(plan, gymName) };
      return id;
    },
    fetchRebillSubscription: async (id: string) => subscription(id),
    changeRebillSubscriptionPlan: async (id: string, planId: string) => {
      Object.assign(rebillState.subscriptions[id], { planId, planCode: rebillState.plans[planId].planCode });
    },
    updateRebillSubscription: async (id: string, changes: any) => { if (changes.status) rebillState.subscriptions[id].status = changes.status; },
    createRebillCardUpdateLink: async () => 'https://pay.rebill.test/card',
    fetchRebillPayment: async (id: string) => {
      if (!rebillState.payments[id]) throw new Error('REBILL_LOOKUP_404');
      return { ...rebillState.payments[id] };
    },
    // Todos los pagos de la cuenta desde una fecha, del más nuevo al más viejo: no filtra por email.
    listRebillPaymentsSince: async (since: Date) => Object.values(rebillState.payments).reverse()
      .filter((item: any) => item.createdAt >= since)
      .map((item: any) => ({ id: item.id, status: item.status, subscriptionId: item.subscriptionId,
        orderId: item.orderId, changeId: item.changeId, createdAt: item.createdAt })),
    findRebillPaymentIdByMetadata: async (key: string, value: string, since: Date) => {
      const matches = Object.values(rebillState.payments).reverse()
        .filter((item: any) => item.createdAt >= since && item.metadata?.[key] === value);
      return (matches.find((item: any) => item.status === 'approved') ?? matches[0])?.id ?? null;
    },
    searchRebillPaymentIds: async (email: string) => Object.values(rebillState.payments).reverse()
      .filter((item: any) => item.customerEmail === email).map((item: any) => ({ id: item.id, subscriptionId: item.subscriptionId })),
  };
});

import { BILLING_CATALOG } from '../src/services/billingCatalog.service.js';
import { catalog, confirmCard, confirmTransfer, createOrder, rebillWebhook } from '../src/controllers/billing.Controller.js';
import { cancelScheduledDowngrade, confirmPlanChange, createPlanChange, quotePlanChange } from '../src/controllers/billingChange.Controller.js';
import { tenantPlanAccess } from '../src/services/planAccess.service.js';
import { runRebillMaintenance } from '../src/services/rebillMaintenance.service.js';
import { settleMetaEvents } from '../src/services/metaEvents.service.js';

const SECRET = 'whsec_flow';
const ADMIN = 'admin@gym.test';
const price = (code: string) => BILLING_CATALOG.find(plan => plan.code === code)!.amountArs;
const at = (iso: string) => vi.setSystemTime(new Date(iso));
const tenant = (id = 7) => db.tenant.rows.find((row: any) => row.id === id);

// --- Simulación del checkout de Rebill y de sus cobros ---
const newPayment = (data: Record<string, unknown>) => {
  rebillState.seq += 1;
  const payment = { id: `pay_${rebillState.seq}`, status: 'approved', currency: 'ARS', customerEmail: ADMIN, subscriptionId: null,
    planId: null, orderId: null, changeId: null, metadata: null, createdAt: new Date(), ...data };
  payment.orderId = (payment.metadata as any)?.gymhourOrderId ?? null;
  payment.changeId = (payment.metadata as any)?.gymhourPlanChangeId ?? null;
  rebillState.payments[payment.id] = payment;
  return payment;
};
// Checkout con plan-id: crea la suscripción con el plan que devolvió la orden y cobra el primer mes.
const cardCheckout = (planId: string, customerEmail = ADMIN) => {
  rebillState.seq += 1;
  const subscriptionId = `sub_${rebillState.seq}`;
  const { planCode } = rebillState.plans[planId];
  rebillState.subscriptions[subscriptionId] = { planId, planCode, status: 'active', customerEmail };
  const payment = newPayment({ amount: price(planCode), subscriptionId, customerEmail });
  return { paymentId: payment.id, subscriptionId };
};
// Rebill cobra la cuota del mes al mismo cliente, con el plan en el que esté la suscripción.
const charge = (subscriptionId: string, status = 'approved') => newPayment({
  amount: price(rebillState.subscriptions[subscriptionId].planCode), subscriptionId, status,
  customerEmail: rebillState.subscriptions[subscriptionId].customerEmail,
});

// --- Pedidos al backend ---
const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: unknown) => { res.body = body; return res; });
  res.end = vi.fn(() => res);
  res.setHeader = vi.fn();
  return res;
};
const asAdmin = async (handler: (req: any, res: any) => Promise<void>, req: Record<string, unknown> = {}, tenantId = 7) => {
  const res = response();
  await handler({ params: {}, query: {}, body: {}, user: { id: 1, tenantId, email: ADMIN, role: 'ADMIN' }, ...req }, res);
  return res;
};
let logSeq = 0;
const webhook = async (event: string, data: Record<string, unknown>) => {
  logSeq += 1;
  const body = { webhook: { event, logId: `log_${logSeq}` }, data };
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
  const res = response();
  await rebillWebhook({ rawBody, body, headers: { 'x-rebill-signature': signature } } as any, res);
  return res.statusCode;
};
const paymentWebhook = (payment: any, event = 'payment.created') => webhook(event, {
  payment: { id: payment.id }, ...(payment.subscriptionId ? { subscriptionId: payment.subscriptionId } : {}),
});
const access = (id = 7) => tenantPlanAccess(id);
const changePlan = async (planCode: string) => {
  const quote = await asAdmin(quotePlanChange, { query: { planCode } });
  expect(quote.statusCode).toBe(200);
  const created = await asAdmin(createPlanChange, { body: { planCode, expectedAmountArs: quote.body.amountArs } });
  return { quote: quote.body, created };
};

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  Object.assign(process.env, { REBILL_PUBLIC_KEY: 'pk_test', REBILL_SECRET_KEY: 'sk_test', REBILL_SIGNING_SECRET: SECRET });
});
afterAll(() => {
  vi.useRealTimers();
  for (const key of ['REBILL_PUBLIC_KEY', 'REBILL_SECRET_KEY', 'REBILL_SIGNING_SECRET']) delete process.env[key];
});

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  rebillState.plans = {};
  rebillState.subscriptions = {};
  rebillState.payments = {};
  // Los valores por defecto del esquema de Prisma.
  db.tenantBillingOrder = db.tenantBillingOrder ?? fakeModel({ unique: ['rebillPaymentId', 'rebillSubscriptionId'], defaults: () => ({
    status: 'PENDING', creditUsedArs: 0, rebillPaymentId: null, rebillSubscriptionId: null, rebillSubscriptionStatus: null, rebillPlanId: null,
    rebillLatestPaymentId: null, currentPeriodStart: null, paidAt: null, paidUntil: null, failureNotifiedUntil: null,
    pausedBySuspensionAt: null, cancelledAt: null,
  }) });
  db.tenantPlanChange = db.tenantPlanChange ?? fakeModel({ unique: ['rebillPaymentId'], defaults: () => ({
    status: 'PENDING', rebillPaymentId: null, rebillRefundId: null, appliedAt: null,
  }) });
  db.rebillProcessedPayment = db.rebillProcessedPayment ?? fakeModel({ unique: ['paymentId'] });
  db.rebillUnlinkedPayment = db.rebillUnlinkedPayment ?? fakeModel({ unique: ['paymentId'] });
  db.rebillWebhookEvent = db.rebillWebhookEvent ?? fakeModel({ unique: ['logId'] });
  for (const model of [db.tenantBillingOrder, db.tenantPlanChange, db.rebillProcessedPayment, db.rebillUnlinkedPayment, db.rebillWebhookEvent]) {
    model.rows.length = 0;
  }
  at('2026-12-01T12:00:00.000Z');
  // Gimnasio con la prueba vencida y 10 socios activos.
  await db.tenant.create({ data: { id: 7, name: 'Gym', slug: 'gym', status: 'ACTIVE', trialEndsAt: new Date('2026-11-30T00:00:00.000Z'),
    paidUntil: null, billingCreditArs: 0, billingExempt: false, billingGraceUntil: null } });
  await db.user.create({ data: { ID_Usuario: 1, tenantId: 7, role: 'ADMIN', email: ADMIN, estado: true } });
  for (let index = 0; index < 10; index += 1) {
    await db.user.create({ data: { ID_Usuario: 100 + index, tenantId: 7, role: 'STUDENT', email: `socio${index}@gym.test`, estado: true } });
  }
});

describe('suscripción con tarjeta', () => {
  it('compra Esencial, renueva, sube a Pro, baja a Esencial, vuelve a Pro y cancela una baja', async () => {
    // 1) Catálogo: Esencial y Pro con tarjeta.
    expect((await access()).state).toBe('EXPIRED');
    const shown = await asAdmin(catalog);
    expect(shown.body.plans.map((plan: any) => plan.code)).toEqual(['ESSENTIAL_MONTHLY', 'PRO_MONTHLY']);

    // 2) Compra Esencial con tarjeta y el navegador confirma. El checkout cobra con un plan propio de la orden,
    // con el nombre del gimnasio; el admin paga con otro email y se vincula igual.
    const order = await asAdmin(createOrder, { body: { planCode: 'ESSENTIAL_MONTHLY', method: 'CARD' } });
    expect(order.statusCode).toBe(201);
    const { planId } = order.body;
    expect(rebillState.plans[planId]).toEqual({ planCode: 'ESSENTIAL_MONTHLY', orderId: order.body.order.id, name: 'Gymhour Esencial Mensual · Gym' });
    // Si vuelve a abrir el pago, reutiliza la orden y su plan.
    expect((await asAdmin(createOrder, { body: { planCode: 'ESSENTIAL_MONTHLY', method: 'CARD' } })).body.planId).toBe(planId);
    expect(Object.keys(rebillState.plans)).toHaveLength(1);
    at('2026-12-01T12:05:00.000Z');
    const checkout = cardCheckout(planId, 'personal@otro-mail.test');
    const confirmed = await asAdmin(confirmCard, { params: { id: order.body.order.id }, body: checkout });
    expect(confirmed.body).toEqual({ paidUntil: new Date('2027-01-01T12:05:00.000Z') });
    expect(await access()).toMatchObject({ state: 'PAID', tierCode: 'ESSENTIAL', planCode: 'ESSENTIAL_MONTHLY' });
    // El aviso del primer pago llega después y no cambia nada.
    expect(await paymentWebhook(rebillState.payments[checkout.paymentId])).toBe(204);
    expect(tenant().paidUntil).toEqual(new Date('2027-01-01T12:05:00.000Z'));
    const { subscriptionId } = checkout;

    // 3) Renovación mensual por aviso. El mismo aviso repetido no suma otro mes.
    at('2027-01-01T12:10:00.000Z');
    const january = charge(subscriptionId);
    expect(await paymentWebhook(january)).toBe(204);
    expect(await paymentWebhook(january, 'payment.updated')).toBe(204);
    expect(tenant().paidUntil).toEqual(new Date('2027-02-01T12:10:00.000Z'));
    expect(notify.notifyRenewal).toHaveBeenCalledTimes(1);

    // 4) Sube a Pro a mitad de mes: paga el proporcional una vez y la cuota siguiente es de Pro.
    at('2027-01-15T12:00:00.000Z');
    const upgrade = await changePlan('PRO_MONTHLY');
    expect(upgrade.quote).toMatchObject({ adjustment: 'CHARGE', nextAmountArs: price('PRO_MONTHLY') });
    expect(upgrade.quote.amountArs).toBeGreaterThan(0);
    expect(upgrade.quote.amountArs).toBeLessThan(price('PRO_MONTHLY') - price('ESSENTIAL_MONTHLY'));
    const changeId = upgrade.created.body.change.id;
    at('2027-01-15T12:01:00.000Z');
    const proration = newPayment({ amount: upgrade.quote.amountArs, metadata: { gymhourPlanChangeId: changeId } });
    const applied = await asAdmin(confirmPlanChange, { params: { id: changeId }, body: { paymentId: proration.id } });
    expect(applied.body).toEqual({ status: 'APPLIED' });
    expect(rebillState.subscriptions[subscriptionId].planCode).toBe('PRO_MONTHLY');
    expect(await access()).toMatchObject({ tierCode: 'PRO', planCode: 'PRO_MONTHLY', scheduledPlanCode: null });
    expect(tenant().paidUntil).toEqual(new Date('2027-02-01T12:10:00.000Z'));

    // 5) Renovación de Pro.
    at('2027-02-01T12:15:00.000Z');
    expect(await paymentWebhook(charge(subscriptionId))).toBe(204);
    expect(tenant().paidUntil).toEqual(new Date('2027-03-01T12:15:00.000Z'));

    // 6) Baja a Esencial: sin cobro, Pro sigue hasta el vencimiento y la próxima cuota es de Esencial.
    at('2027-02-10T12:00:00.000Z');
    const downgrade = await changePlan('ESSENTIAL_MONTHLY');
    expect(downgrade.quote).toMatchObject({ amountArs: 0, adjustment: 'SCHEDULED' });
    expect(downgrade.created.body).toMatchObject({ status: 'SCHEDULED' });
    expect(rebillState.subscriptions[subscriptionId].planCode).toBe('ESSENTIAL_MONTHLY');
    expect(await access()).toMatchObject({ tierCode: 'PRO', scheduledPlanCode: 'ESSENTIAL_MONTHLY' });

    // 7) La renovación cobra Esencial y el gimnasio pasa a Esencial.
    at('2027-03-01T12:20:00.000Z');
    expect(await paymentWebhook(charge(subscriptionId))).toBe(204);
    expect(tenant().paidUntil).toEqual(new Date('2027-04-01T12:20:00.000Z'));
    expect(await access()).toMatchObject({ tierCode: 'ESSENTIAL', planCode: 'ESSENTIAL_MONTHLY', scheduledPlanCode: null });

    // 8) Vuelve a Pro: no aparece la baja vieja y la renovación de Pro se acredita (era el bug grave 2).
    at('2027-03-10T12:00:00.000Z');
    const again = await changePlan('PRO_MONTHLY');
    at('2027-03-10T12:01:00.000Z');
    const secondProration = newPayment({ amount: again.quote.amountArs, metadata: { gymhourPlanChangeId: again.created.body.change.id } });
    expect((await asAdmin(confirmPlanChange, { params: { id: again.created.body.change.id }, body: { paymentId: secondProration.id } })).body)
      .toEqual({ status: 'APPLIED' });
    expect(await access()).toMatchObject({ tierCode: 'PRO', scheduledPlanCode: null });
    at('2027-04-01T12:25:00.000Z');
    expect(await paymentWebhook(charge(subscriptionId))).toBe(204);
    expect(tenant().paidUntil).toEqual(new Date('2027-05-01T12:25:00.000Z'));
    expect(await access()).toMatchObject({ tierCode: 'PRO', planCode: 'PRO_MONTHLY', scheduledPlanCode: null });

    // 9) Programa otra baja y la cancela: Rebill vuelve a Pro y la renovación sigue en Pro.
    at('2027-04-10T12:00:00.000Z');
    await changePlan('ESSENTIAL_MONTHLY');
    expect(rebillState.subscriptions[subscriptionId].planCode).toBe('ESSENTIAL_MONTHLY');
    expect((await asAdmin(cancelScheduledDowngrade)).body).toEqual({ status: 'CANCELLED' });
    expect(rebillState.subscriptions[subscriptionId].planCode).toBe('PRO_MONTHLY');
    expect((await access()).scheduledPlanCode).toBeNull();

    // 10) La renovación de mayo se cobra pero el aviso se pierde: la conciliación diaria la acredita.
    at('2027-05-01T12:30:00.000Z');
    charge(subscriptionId);
    at('2027-05-02T10:00:00.000Z');
    expect(await runRebillMaintenance()).toMatchObject({ renovacionesAcreditadas: 1, errores: [] });
    expect(tenant().paidUntil).toEqual(new Date('2027-06-01T12:30:00.000Z'));
    expect(await access()).toMatchObject({ state: 'PAID', tierCode: 'PRO' });

    // 11) Tarjeta rechazada: avisa una vez, conserva 48 horas de acceso y bloquea después. Un reintento aprobado lo recupera.
    at('2027-06-01T12:35:00.000Z');
    expect(await paymentWebhook(charge(subscriptionId, 'rejected'))).toBe(204);
    expect(await paymentWebhook(charge(subscriptionId, 'rejected'))).toBe(204);
    expect(notify.notifyPaymentFailed).toHaveBeenCalledTimes(1);
    expect(await access()).toMatchObject({ state: 'PAID', inGrace: true });
    at('2027-06-04T12:00:00.000Z');
    expect((await access()).state).toBe('EXPIRED');
    expect(await paymentWebhook(charge(subscriptionId))).toBe(204);
    expect(tenant().paidUntil).toEqual(new Date('2027-07-04T12:00:00.000Z'));
    expect(await access()).toMatchObject({ state: 'PAID', tierCode: 'PRO' });
  });

  it('una cancelación de baja que quedó a medias no deja la renovación sin acreditar', async () => {
    const order = await asAdmin(createOrder, { body: { planCode: 'PRO_MONTHLY', method: 'CARD' } });
    const checkout = cardCheckout(order.body.planId);
    await asAdmin(confirmCard, { params: { id: order.body.order.id }, body: checkout });
    at('2026-12-10T12:00:00.000Z');
    await changePlan('ESSENTIAL_MONTHLY');
    // La cancelación marca la baja y falla antes de llegar a Rebill (sigue en Esencial).
    const change = db.tenantPlanChange.rows[0];
    Object.assign(change, { status: 'FAILED', rebillRefundId: 'CANCELLING_DOWNGRADE' });
    // Rebill cobra Esencial: se acredita Esencial y la baja queda aplicada.
    at('2027-01-01T12:10:00.000Z');
    expect(await paymentWebhook(charge(checkout.subscriptionId))).toBe(204);
    expect(tenant().paidUntil).toEqual(new Date('2027-02-01T12:10:00.000Z'));
    expect(change).toMatchObject({ status: 'APPLIED', rebillRefundId: null });
    expect((await access()).tierCode).toBe('ESSENTIAL');
  });

  it('si el navegador se cerró antes de confirmar, el aviso vincula la compra solo, con cualquier email', async () => {
    const order = await asAdmin(createOrder, { body: { planCode: 'ESSENTIAL_MONTHLY', method: 'CARD' } });
    const checkout = cardCheckout(order.body.planId, 'personal@otro-mail.test');
    expect(await paymentWebhook(rebillState.payments[checkout.paymentId])).toBe(204);
    expect(db.tenantBillingOrder.rows.find((row: any) => row.id === order.body.order.id)).toMatchObject({ status: 'PAID' });
    expect(await access()).toMatchObject({ state: 'PAID', tierCode: 'ESSENTIAL' });
  });
});

describe('Subscribe para Meta Ads', () => {
  it('sale uno por pago acreditado, por cualquier camino, y el proporcional de un cambio de plan no cuenta', async () => {
    const sent: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
      sent.push(JSON.parse(init.body).data[0]);
      return new Response(JSON.stringify({ events_received: 1 }), { status: 200 });
    }));
    Object.assign(process.env, { META_PIXEL_ID: '111', META_CAPI_ACCESS_TOKEN: 'token' });
    const subscribes = async () => {
      await settleMetaEvents();
      return sent.splice(0).map(event => [event.event_name, event.custom_data.value, event.custom_data.currency]);
    };
    const essential = price('ESSENTIAL_MONTHLY');
    try {
      // 1) Tarjeta: el navegador confirma y además llega el aviso del mismo pago.
      const order = await asAdmin(createOrder, { body: { planCode: 'ESSENTIAL_MONTHLY', method: 'CARD' } });
      const checkout = cardCheckout(order.body.planId);
      await asAdmin(confirmCard, { params: { id: order.body.order.id }, body: checkout });
      await paymentWebhook(rebillState.payments[checkout.paymentId]);
      expect(await subscribes()).toEqual([['Subscribe', essential, 'ARS']]);

      // 2) Renovación por aviso, repetido.
      at('2027-01-01T12:10:00.000Z');
      const renewal = charge(checkout.subscriptionId);
      await paymentWebhook(renewal);
      await paymentWebhook(renewal, 'payment.updated');
      expect(await subscribes()).toEqual([['Subscribe', essential, 'ARS']]);

      // 3) Sube a Pro a mitad de mes: el proporcional no es un pago de la membresía.
      at('2027-01-15T12:00:00.000Z');
      const upgrade = await changePlan('PRO_MONTHLY');
      const changeId = upgrade.created.body.change.id;
      newPayment({ amount: upgrade.quote.amountArs, metadata: { gymhourPlanChangeId: changeId } });
      await asAdmin(confirmPlanChange, { params: { id: changeId } });
      expect(await subscribes()).toEqual([]);

      // 4) Otro gimnasio paga con tarjeta y cierra el navegador: lo vincula el aviso.
      await db.tenant.create({ data: { id: 8, name: 'Otro', slug: 'otro', status: 'ACTIVE', trialEndsAt: new Date('2026-11-30T00:00:00.000Z'),
        paidUntil: null, billingCreditArs: 0, billingExempt: false, billingGraceUntil: null } });
      const other = await asAdmin(createOrder, { body: { planCode: 'ESSENTIAL_MONTHLY', method: 'CARD' },
        user: { id: 2, tenantId: 8, email: 'otro@gym.test', role: 'ADMIN' } });
      await paymentWebhook(rebillState.payments[cardCheckout(other.body.planId).paymentId]);
      expect(await subscribes()).toEqual([['Subscribe', essential, 'ARS']]);
    } finally {
      vi.unstubAllGlobals();
      delete process.env.META_PIXEL_ID;
      delete process.env.META_CAPI_ACCESS_TOKEN;
    }
  });

  it('una transferencia acreditada también cuenta, una vez', async () => {
    Object.assign(process.env, { META_PIXEL_ID: '111' });
    try {
      const order = await asAdmin(createOrder, { body: { planCode: 'PRO_MONTHLY', method: 'TRANSFER' } });
      const transfer = newPayment({ amount: price('PRO_MONTHLY'), metadata: { gymhourOrderId: order.body.order.id } });
      await paymentWebhook(transfer);
      await asAdmin(confirmTransfer, { params: { id: order.body.order.id }, body: { paymentId: transfer.id } });
      await settleMetaEvents();
      expect(db.metaEvent.rows.map((row: any) => row.dedupeKey)).toEqual([`7:Subscribe:${transfer.id}`]);
    } finally { delete process.env.META_PIXEL_ID; }
  });
});

describe('suscripción por transferencia', () => {
  it('espera la acreditación, la acredita por aviso y, si una transferencia vence, deja generar otra', async () => {
    const order = await asAdmin(createOrder, { body: { planCode: 'PRO_MONTHLY', method: 'TRANSFER' } });
    expect(order.statusCode).toBe(201);
    const orderId = order.body.order.id;
    // El checkout genera el QR: el pago existe pendiente. El admin lo paga con otro email.
    at('2026-12-01T12:05:00.000Z');
    const qr = newPayment({ amount: price('PRO_MONTHLY'), status: 'pending', metadata: { gymhourOrderId: orderId },
      customerEmail: 'personal@otro-mail.test' });
    const pending = await asAdmin(confirmTransfer, { params: { id: orderId } });
    expect(pending.statusCode).toBe(202);
    expect((await access()).state).toBe('EXPIRED');
    // Rebill la aprueba y avisa.
    rebillState.payments[qr.id].status = 'approved';
    expect(await paymentWebhook(rebillState.payments[qr.id], 'payment.updated')).toBe(204);
    expect(tenant().paidUntil).toEqual(new Date('2027-01-01T12:05:00.000Z'));
    expect(await access()).toMatchObject({ state: 'PAID', tierCode: 'PRO', paymentMethod: 'TRANSFER' });

    // Vence el mes: compra otra vez por transferencia, el QR vence y genera otro.
    at('2027-01-02T12:00:00.000Z');
    expect((await access()).state).toBe('EXPIRED');
    const next = await asAdmin(createOrder, { body: { planCode: 'PRO_MONTHLY', method: 'TRANSFER' } });
    const nextId = next.body.order.id;
    const expired = newPayment({ amount: price('PRO_MONTHLY'), status: 'pending', metadata: { gymhourOrderId: nextId } });
    expect((await asAdmin(confirmTransfer, { params: { id: nextId } })).statusCode).toBe(202);
    rebillState.payments[expired.id].status = 'expired';
    const stuck = await asAdmin(confirmTransfer, { params: { id: nextId }, body: { paymentId: expired.id } });
    expect(stuck.body).toMatchObject({ code: 'TRANSFER_NOT_COMPLETED' });
    // Genera otro QR y paga; el aviso se pierde, pero la conciliación diaria lo acredita.
    at('2027-01-02T12:30:00.000Z');
    newPayment({ amount: price('PRO_MONTHLY'), metadata: { gymhourOrderId: nextId } });
    at('2027-01-03T10:00:00.000Z');
    expect(await runRebillMaintenance()).toMatchObject({ transferenciasAcreditadas: 1, errores: [] });
    expect(tenant().paidUntil).toEqual(new Date('2027-02-02T12:30:00.000Z'));
  });

  it('sube a Pro pagando el proporcional por transferencia', async () => {
    const order = await asAdmin(createOrder, { body: { planCode: 'ESSENTIAL_MONTHLY', method: 'TRANSFER' } });
    newPayment({ amount: price('ESSENTIAL_MONTHLY'), metadata: { gymhourOrderId: order.body.order.id } });
    expect((await asAdmin(confirmTransfer, { params: { id: order.body.order.id } })).statusCode).toBe(200);
    at('2026-12-15T12:00:00.000Z');
    const upgrade = await changePlan('PRO_MONTHLY');
    const changeId = upgrade.created.body.change.id;
    // Sin el pago todavía: espera.
    expect((await asAdmin(confirmPlanChange, { params: { id: changeId } })).statusCode).toBe(202);
    at('2026-12-15T12:10:00.000Z');
    newPayment({ amount: upgrade.quote.amountArs, metadata: { gymhourPlanChangeId: changeId } });
    expect((await asAdmin(confirmPlanChange, { params: { id: changeId } })).body).toEqual({ status: 'APPLIED' });
    expect(await access()).toMatchObject({ tierCode: 'PRO', planCode: 'PRO_MONTHLY' });
  });
});
