// Flujo completo del cobro de cuotas a socios con Mercado Pago, de punta a punta: botón de pago (con recargo,
// avisos simultáneos, devolución y nuevo pago) y débito automático (adhesión, autorización, cobros con avisos
// simultáneos, cobro con aviso perdido y baja). Mercado Pago se simula en memoria (solo la red): el webhook
// firmado, la conexión con tokens cifrados, la acreditación y la conciliación son los reales.
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeModel, resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
vi.mock('../src/services/billingNotifications.service.js', () => ({ notifyTenantAdmins: vi.fn() }));
vi.mock('../src/services/feeCycle.service.js', () => ({ generateDueFeesForUser: vi.fn() }));

// --- Mercado Pago en memoria ---
const mpState = vi.hoisted(() => ({
  preferences: [] as any[], payments: {} as Record<string, any>, preapprovals: {} as Record<string, any>,
  authorized: {} as Record<string, any>, tokens: new Set<string>(),
}));
vi.mock('../src/services/mercadoPago.service.js', async importOriginal => {
  const real = await importOriginal<any>();
  const auth = (token: string) => {
    mpState.tokens.add(token);
    if (token !== 'APP_USR-gym') throw new real.MercadoPagoError(401, 'MP_UNAUTHORIZED');
  };
  const found = (store: Record<string, any>, id: string) => {
    if (!store[id]) throw new real.MercadoPagoError(404, 'MP_NOT_FOUND');
    return { ...store[id] };
  };
  return {
    ...real,
    createPreference: async (token: string, body: any) => {
      auth(token);
      const id = `pref_${mpState.preferences.length + 1}`;
      mpState.preferences.push({ id, body });
      return { id, initPoint: `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${id}` };
    },
    getPayment: async (token: string, id: string) => { auth(token); return found(mpState.payments, id); },
    searchPaymentsByReference: async (token: string, reference: string) => {
      auth(token);
      return Object.values(mpState.payments).filter((payment: any) => payment.externalReference === reference).map(item => ({ ...item }));
    },
    createPreapproval: async (token: string, body: any) => {
      auth(token);
      const id = `pre_00000${Object.keys(mpState.preapprovals).length + 1}`;
      mpState.preapprovals[id] = { id, status: 'pending', externalReference: body.external_reference, collectorId: '99',
        amount: body.auto_recurring.transaction_amount, currency: 'ARS', frequency: body.auto_recurring.frequency,
        frequencyType: body.auto_recurring.frequency_type, nextPaymentDate: new Date(body.auto_recurring.start_date),
        initPoint: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${id}`, body };
      return { ...mpState.preapprovals[id] };
    },
    getPreapproval: async (token: string, id: string) => { auth(token); return found(mpState.preapprovals, id); },
    cancelPreapproval: async (token: string, id: string) => {
      auth(token);
      mpState.preapprovals[id].status = 'cancelled';
      return { ...mpState.preapprovals[id] };
    },
    updatePreapprovalAmount: async (token: string, id: string, amount: number) => {
      auth(token);
      mpState.preapprovals[id].amount = amount;
      return { ...mpState.preapprovals[id] };
    },
    getAuthorizedPayment: async (token: string, id: string) => { auth(token); return found(mpState.authorized, id); },
    searchAuthorizedPayments: async (token: string, preapprovalId: string) => {
      auth(token);
      return Object.values(mpState.authorized).filter((item: any) => item.preapprovalId === preapprovalId).map(item => ({ ...item }));
    },
  };
});

import { adhere, cancelMyDebit, checkout, mercadoPagoWebhook, myState, verify } from '../src/controllers/mercadoPago.Controller.js';
import { reconcileActiveDebits } from '../src/services/automaticDebit.service.js';
import { listAlerts } from '../src/services/memberPayments.service.js';
import { parseEncryptionKey, sealSecret } from '../src/services/secretBox.service.js';

const KEY_HEX = 'b'.repeat(64);
const WEBHOOK_SECRET = 'mp-webhook-secret';
const DAY = 86_400_000;
const at = (iso: string) => vi.setSystemTime(new Date(iso));
const cuota = (id: number) => db.cuota.rows.find((row: any) => row.ID_Cuota === id);

// Un pago en Mercado Pago, como lo devuelve la API normalizado.
let paymentSeq = 9000;
const mpPayment = (data: Record<string, unknown>) => {
  paymentSeq += 1;
  const payment = { id: String(paymentSeq), status: 'approved', statusDetail: 'accredited', refundedAmount: 0, currency: 'ARS',
    collectorId: '99', merchantOrderId: null, paymentMethod: 'Visa débito', netAmount: null, payerEmail: 'socio@mail.test',
    dateApproved: new Date(), dateCreated: new Date(), externalReference: null, ...data };
  mpState.payments[payment.id] = payment;
  return payment;
};

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: unknown) => { res.body = body; return res; });
  res.end = vi.fn(() => res);
  return res;
};
const asMember = async (handler: (req: any, res: any) => Promise<void>, req: Record<string, unknown> = {}) => {
  const res = response();
  await handler({ params: {}, query: {}, body: {}, tenant: { id: 7 }, user: { id: 1, tenantId: 7, role: 'STUDENT', email: 'socio@gym.test' }, ...req }, res);
  return res;
};
// Aviso con formato Webhooks, firmado como lo firma Mercado Pago.
let requestSeq = 0;
const notify = async (type: string, dataId: string, query: Record<string, string> = {}) => {
  requestSeq += 1;
  const requestId = `req-${requestSeq}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`id:${dataId};request-id:${requestId};ts:${ts};`).digest('hex');
  const res = response();
  await mercadoPagoWebhook({ query: { 'data.id': dataId, type, ...query }, body: { type, data: { id: dataId }, user_id: 99 },
    headers: { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId } } as any, res);
  return res.statusCode;
};

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  Object.assign(process.env, {
    MP_CLIENT_ID: 'client', MP_CLIENT_SECRET: 'secret', MP_TOKEN_ENCRYPTION_KEY: KEY_HEX, MP_WEBHOOK_SECRET: WEBHOOK_SECRET,
    API_PUBLIC_URL: 'https://api.gymhour.test', FRONTEND_URL: 'https://app.gymhour.test', MP_TEST_MODE: 'false',
  });
});
afterAll(() => {
  vi.useRealTimers();
  for (const key of ['MP_CLIENT_ID', 'MP_CLIENT_SECRET', 'MP_TOKEN_ENCRYPTION_KEY', 'MP_WEBHOOK_SECRET', 'API_PUBLIC_URL', 'FRONTEND_URL', 'MP_TEST_MODE']) {
    delete process.env[key];
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  for (const store of [mpState.payments, mpState.preapprovals, mpState.authorized]) for (const key of Object.keys(store)) delete store[key];
  mpState.preferences.length = 0;
  mpState.tokens.clear();
  db.tenantBillingOrder = db.tenantBillingOrder ?? fakeModel();
  db.tenantPlanChange = db.tenantPlanChange ?? fakeModel();
  db.tenantBillingOrder.rows.length = 0;
  db.tenantPlanChange.rows.length = 0;
  at('2026-12-10T15:00:00.000Z'); // 12:00 en Córdoba

  const key = parseEncryptionKey(KEY_HEX, 'MP_TOKEN_ENCRYPTION_KEY');
  // Gimnasio en prueba (todas las funciones), con recargo fijo de $1500 y Mercado Pago conectado.
  await db.tenant.create({ data: { id: 7, name: 'Gym Norte', slug: 'gym-norte', status: 'ACTIVE',
    trialEndsAt: new Date('2027-03-01T00:00:00.000Z'), paidUntil: null, billingExempt: false, billingGraceUntil: null } });
  await db.tenantSettings.create({ data: { tenantId: 7, timezone: 'America/Argentina/Cordoba',
    recargoTipo: 'FIJO', recargoValor: 1500, recargoTope: null, recargoDiasGracia: 0 } });
  await db.mercadoPagoAccount.create({ data: { tenantId: 7, mpUserId: '99', status: 'CONNECTED', liveMode: true,
    accessTokenEnc: sealSecret('APP_USR-gym', key), refreshTokenEnc: sealSecret('TG-refresh', key),
    tokenExpiresAt: new Date(Date.now() + 100 * DAY), lastRefreshAt: new Date(), reconnectNotifiedAt: null } });
  const plan = { ID_Plan: 3, nombre: 'Musculación', precio: 25000, duracion: 'MONTHS:1' };
  await db.user.create({ data: { ID_Usuario: 1, tenantId: 7, role: 'STUDENT', estado: true, email: 'socio@gym.test',
    nombre: 'Ana', apellido: 'Paz', ID_Plan: 3, plan, cobroAutomaticoActivo: true,
    proximoInicioCuota: new Date('2027-01-05T00:00:00.000Z'), diaAnclaCobro: 5 } });
  // Cuota vencida del 5/11 (lleva recargo) y la del período siguiente, generada por el cron.
  await db.cuota.create({ data: { ID_Cuota: 10, tenantId: 7, ID_Usuario: 1, importe: 25000, mes: '2026-11',
    fechaInicio: new Date('2026-11-05T00:00:00.000Z'), fechaFin: new Date('2026-12-04T00:00:00.000Z'),
    vence: new Date('2026-11-05T23:59:59.999Z'), pagada: false, vencida: true } });
  await db.cuota.create({ data: { ID_Cuota: 11, tenantId: 7, ID_Usuario: 1, importe: 25000, mes: '2027-01',
    fechaInicio: new Date('2027-01-05T00:00:00.000Z'), fechaFin: new Date('2027-02-04T00:00:00.000Z'),
    vence: new Date('2027-01-05T23:59:59.999Z'), pagada: false, vencida: false } });
});

describe('botón de pago', () => {
  it('el socio paga su cuota vencida con recargo; varios avisos juntos la registran una vez; una devolución la reabre', async () => {
    expect((await asMember(myState)).body).toMatchObject({ disponible: true, intentoActivo: null });

    // 1) Inicia el pago: el monto lo calcula el servidor (cuota + recargo) y el checkout es del gimnasio.
    const started = await asMember(checkout, { params: { id: '10' } });
    expect(started.body).toMatchObject({ amount: 26500, recargo: 1500, initPoint: expect.stringContaining('mercadopago.com.ar') });
    const ref = started.body.ref;
    const preference = mpState.preferences[0].body;
    expect(preference).toMatchObject({ external_reference: ref, items: [expect.objectContaining({ unit_price: 26500, currency_id: 'ARS' })],
      notification_url: `https://api.gymhour.test/pagos/webhooks/mercadopago?ref=${ref}` });
    expect([...mpState.tokens]).toEqual(['APP_USR-gym']);

    // 2) Paga en Mercado Pago. Llegan payment.created y payment.updated y el socio vuelve al sitio, todo a la vez.
    const payment = mpPayment({ amount: 26500, externalReference: ref });
    const [created, updated, back] = await Promise.all([
      notify('payment', payment.id, { ref }), notify('payment', payment.id, { ref }),
      asMember(verify, { params: { ref } }),
    ]);
    expect([created, updated, back.statusCode]).toEqual([200, 200, 200]);
    expect(cuota(10)).toMatchObject({ pagada: true, vencida: false, recargo: 1500, referenciaPago: payment.id, formaPago: 'Mercado Pago' });
    expect(db.cuotaPago.rows).toHaveLength(1);
    expect(db.cuotaPago.rows[0]).toMatchObject({ status: 'APROBADO', mpPaymentId: payment.id, lockKey: null });
    expect(await listAlerts(7)).toEqual([]);

    // 3) Un aviso falso sin firma no se procesa.
    const unsigned = response();
    await mercadoPagoWebhook({ query: { 'data.id': payment.id, type: 'payment', ref }, body: { user_id: 99 }, headers: {} } as any, unsigned);
    expect(unsigned.statusCode).toBe(401);

    // 4) El gimnasio devuelve el pago desde Mercado Pago: la cuota vuelve a impaga y el admin ve el aviso.
    mpState.payments[payment.id] = { ...payment, status: 'refunded', refundedAmount: 26500 };
    expect(await notify('payment', payment.id, { ref })).toBe(200);
    expect(cuota(10)).toMatchObject({ pagada: false, referenciaPago: null });
    expect(await listAlerts(7)).toEqual([expect.objectContaining({ status: 'DEVUELTO', mpPaymentId: payment.id })]);

    // 5) Puede volver a pagarla: nuevo checkout, y queda pagada al volver del pago.
    at('2026-12-10T15:30:00.000Z');
    const again = await asMember(checkout, { params: { id: '10' } });
    expect(again.body.ref).not.toBe(ref);
    const second = mpPayment({ amount: again.body.amount, externalReference: again.body.ref });
    expect((await asMember(verify, { params: { ref: again.body.ref } })).body).toMatchObject({ status: 'APROBADO', mpPaymentId: second.id });
    expect(cuota(10)).toMatchObject({ pagada: true, referenciaPago: second.id });
  });

  it('con un pago en curso no puede iniciar otro, y un rechazo le deja reintentar en el mismo checkout', async () => {
    const started = await asMember(checkout, { params: { id: '10' } });
    expect((await asMember(checkout, { params: { id: '11' } })).body).toMatchObject({ code: 'PAGO_EN_CURSO' });
    const rejected = mpPayment({ amount: 26500, externalReference: started.body.ref, status: 'rejected', statusDetail: 'cc_rejected_insufficient_amount' });
    expect(await notify('payment', rejected.id, { ref: started.body.ref })).toBe(200);
    expect((await asMember(checkout, { params: { id: '10' } })).body).toMatchObject({ resumed: true, ref: started.body.ref });
    const approved = mpPayment({ amount: 26500, externalReference: started.body.ref });
    expect(await notify('payment', approved.id, { ref: started.body.ref })).toBe(200);
    expect(cuota(10)).toMatchObject({ pagada: true, referenciaPago: approved.id });
  });
});

describe('débito automático', () => {
  it('se adhiere, autoriza, cobra cada mes una sola vez aunque lleguen dos avisos, recupera un cobro perdido y se da de baja', async () => {
    // 1) Adhesión: el primer cobro es el próximo período sin pagar, por el importe de esa cuota.
    const adhered = await asMember(adhere, { body: { email: 'socio@mail.test' } });
    expect(adhered.body).toMatchObject({ status: 'PENDIENTE', initPoint: expect.stringContaining('preapproval_id=') });
    const [preapprovalId] = Object.keys(mpState.preapprovals);
    const preapproval = mpState.preapprovals[preapprovalId];
    expect(preapproval.body).toMatchObject({ payer_email: 'socio@mail.test',
      auto_recurring: expect.objectContaining({ transaction_amount: 25000, frequency: 1, frequency_type: 'months', start_date: '2027-01-05T12:00:00.000-03:00' }) });
    // La cuota del período del débito ya no se puede pagar por otro medio.
    expect((await asMember(checkout, { params: { id: '11' } })).body).toMatchObject({ code: 'CUOTA_CON_DEBITO' });

    // 2) El socio autoriza en Mercado Pago y llega el aviso.
    mpState.preapprovals[preapprovalId].status = 'authorized';
    expect(await notify('subscription_preapproval', preapprovalId)).toBe(200);
    expect(db.debitoAutomatico.rows[0]).toMatchObject({ status: 'ACTIVO', preapprovalId });

    // 3) Primer cobro: llegan el aviso del pago y el del cobro de la suscripción a la vez.
    at('2027-01-05T15:00:00.000Z');
    const january = mpPayment({ amount: 25000, externalReference: preapproval.externalReference });
    mpState.authorized['7001'] = { id: '7001', preapprovalId, status: 'processed', amount: 25000,
      debitDate: new Date('2027-01-05T15:00:00.000Z'), paymentId: january.id, paymentStatus: 'approved' };
    const results = await Promise.all([notify('payment', january.id), notify('subscription_authorized_payment', '7001')]);
    expect(results).toEqual([200, 200]);
    expect(cuota(11)).toMatchObject({ pagada: true, referenciaPago: january.id, formaPago: 'Mercado Pago (débito automático)', recargo: 0 });
    expect(db.cuotaPago.rows).toHaveLength(1);
    expect(db.cuotaPago.rows[0]).toMatchObject({ status: 'APROBADO', origen: 'DEBITO' });
    expect(await listAlerts(7)).toEqual([]);

    // 4) El cron genera la cuota de febrero; Mercado Pago cobra pero el aviso se pierde: la conciliación lo registra.
    await db.cuota.create({ data: { ID_Cuota: 12, tenantId: 7, ID_Usuario: 1, importe: 25000, mes: '2027-02',
      fechaInicio: new Date('2027-02-05T00:00:00.000Z'), fechaFin: new Date('2027-03-04T00:00:00.000Z'),
      vence: new Date('2027-02-05T23:59:59.999Z'), pagada: false, vencida: false } });
    at('2027-02-05T15:00:00.000Z');
    const february = mpPayment({ amount: 25000, externalReference: preapproval.externalReference });
    // Mercado Pago lo muestra por las dos vías de la conciliación (referencia y cobros de la suscripción): se registra una vez.
    mpState.authorized['7002'] = { id: '7002', preapprovalId, status: 'processed', amount: 25000,
      debitDate: new Date('2027-02-05T15:00:00.000Z'), paymentId: february.id, paymentStatus: 'approved' };
    at('2027-02-06T10:00:00.000Z');
    expect(await reconcileActiveDebits(7)).toBe(1);
    expect(cuota(12)).toMatchObject({ pagada: true, referenciaPago: february.id });
    expect(await reconcileActiveDebits(7)).toBe(0);

    // 5) Se da de baja: Mercado Pago confirma la cancelación y no hay más cobros.
    const cancelled = await asMember(cancelMyDebit, { body: { motivo: 'Me mudo' } });
    expect(cancelled.body).toMatchObject({ status: 'CANCELADO', cancelReason: 'Me mudo' });
    expect(mpState.preapprovals[preapprovalId].status).toBe('cancelled');
  });
});
