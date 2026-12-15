import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_BILLING_PLANS } from '../src/services/billingCatalog.service.js';
import {
  changeRebillSubscriptionPlan, createRebillCardUpdateLink, createRebillOrderPlan, updateRebillSubscription, fetchRebillPayment,
  findRebillPaymentIdByMetadata, fetchRebillSubscription, findOrCreateRebillPlan, listRebillPaymentsSince, rebillOrderPlanName,
  rebillSubscriptionMatchesOrder, validRebillSignature,
} from '../src/services/rebill.service.js';

describe('Rebill configuration and webhook signature', () => {
  afterEach(() => {
    delete process.env.REBILL_SECRET_KEY;
    vi.unstubAllGlobals();
  });

  it('verifies exact raw bytes and rejects a tampered body', () => {
    const body = Buffer.from('{"data":{"payment":{"id":"pay_123"}}}');
    const secret = 'whsec_test';
    const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');
    expect(validRebillSignature(body, signature, secret)).toBe(true);
    expect(validRebillSignature(Buffer.from('{}'), signature, secret)).toBe(false);
    expect(validRebillSignature(body, 'not-hex', secret)).toBe(false);
  });

  it('checks the authoritative payment using the private API key', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      id: 'test_pay_123', status: 'approved', amount: 50000, currency: 'ARS',
      subscriptionId: 'test_sub_123', planId: 'test_pln_123', createdAt: '2026-10-27T10:00:00Z',
      customer: { email: 'admin@example.com' },
    }) });
    vi.stubGlobal('fetch', fetchMock);
    const payment = await fetchRebillPayment('test_pay_123');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.rebill.com/v3/payments/test_pay_123');
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ 'x-api-key': 'sk_test' });
    expect(payment).toMatchObject({ status: 'approved', amount: 50000, customerEmail: 'admin@example.com' });
  });

  it('reads the order reference from a one-time Rebill payment', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      id: 'test_pay_transfer', status: 'approved', amount: 50000, currency: 'ARS',
      createdAt: '2026-10-27T10:00:00Z', customer: { email: 'admin@example.com' },
      metadata: { gymhourOrderId: 'order_123' },
    }) }));
    const payment = await fetchRebillPayment('test_pay_transfer');
    expect(payment).toMatchObject({ orderId: 'order_123', subscriptionId: null });
  });

  it('finds the transfer payment of an order by its metadata, whatever email paid it', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const record = (id: string, status: string, metadata: unknown = null) => ({
      id, status, metadata, createdAt: '2026-11-04T10:00:00Z', customer: { email: `${id}@cualquiera.test` },
    });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ records: [
      record('test_pay_other', 'approved', { gymhourOrderId: 'order_other' }),
      record('test_pay_pending', 'pending', { gymhourOrderId: 'order_123' }),
      record('test_pay_ok', 'approved', { gymhourOrderId: 'order_123' }),
      record('test_pay_card', 'approved'),
      record('test_pay_change', 'approved', { gymhourPlanChangeId: 'change_1' }),
    ] }) });
    vi.stubGlobal('fetch', fetchMock);
    const since = new Date('2026-11-04T00:00:00Z');
    expect(await findRebillPaymentIdByMetadata('gymhourOrderId', 'order_123', since)).toBe('test_pay_ok');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.rebill.com/v3/payments/search');
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    // Sin texto de búsqueda: lista todos los pagos de la cuenta, no los de un email.
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ pagination: { limit: 20, offset: 0, sort: 'created_at', order: 'DESC' } });
    expect(await findRebillPaymentIdByMetadata('gymhourOrderId', 'order_missing', since)).toBeNull();
    expect(await findRebillPaymentIdByMetadata('gymhourPlanChangeId', 'change_1', since)).toBe('test_pay_change');
  });

  it('pages back until the payments are older than the date asked for', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const page = (prefix: string, createdAt: string, size = 20) => Array.from({ length: size }, (_, index) => ({
      id: `test_pay_${prefix}${index}`, status: 'approved', createdAt, metadata: null,
    }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ records: page('new', '2026-11-05T10:00:00Z') }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ records: [
        ...page('mid', '2026-11-04T10:00:00Z', 10), ...page('old', '2026-10-01T10:00:00Z', 10),
      ] }) });
    vi.stubGlobal('fetch', fetchMock);
    const records = await listRebillPaymentsSince(new Date('2026-11-04T00:00:00Z'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).pagination).toMatchObject({ offset: 20, limit: 20 });
    expect(records).toHaveLength(30);
    expect(records.some(item => item.id.startsWith('test_pay_old'))).toBe(false);
  });

  it('stops with an error instead of giving a search it could not finish as done', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    let call = 0;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
      call += 1;
      return { ok: true, json: async () => ({ records: Array.from({ length: 20 }, (_, index) => ({
        id: `test_pay_${call}_${index}`, status: 'approved', createdAt: '2026-11-05T10:00:00Z',
      })) }) };
    }));
    await expect(listRebillPaymentsSince(new Date('2026-11-04T00:00:00Z'))).rejects.toThrow('REBILL_PAYMENT_SEARCH_TOO_LONG');
  });

  it('creates the plan of a card purchase with the gym name and the order reference', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const plan = ALL_BILLING_PLANS.find(item => item.code === 'ESSENTIAL_MONTHLY')!;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      id: 'test_pln_order', status: 'active', name: [{ language: 'es', text: 'Gymhour Esencial Mensual · Gym Norte' }],
      frequency: { period: 'month', count: 1 }, repetitions: null, prices: [{ amount: plan.amountArs, currency: 'ARS', isDefault: true }],
    }) });
    vi.stubGlobal('fetch', fetchMock);
    const order = { id: 'order_123', tenantId: 7, amountArs: plan.amountArs, months: 1 };
    expect(await createRebillOrderPlan(plan, order, '  Gym\n  Norte ')).toBe('test_pln_order');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.rebill.com/v3/plans');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      name: [{ language: 'es', text: 'Gymhour Esencial Mensual · Gym Norte' }],
      frequency: { period: 'month', count: 1 }, prices: [{ amount: plan.amountArs, currency: 'ARS', isDefault: true }],
      metadata: { gymhourPlanCode: 'ESSENTIAL_MONTHLY', gymhourOrderId: 'order_123', gymhourTenantId: '7' },
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      id: 'test_pln_order', status: 'active', name: [{ language: 'es', text: 'Gymhour Esencial Mensual · Gym Norte' }],
      frequency: { period: 'month', count: 1 }, repetitions: null, prices: [{ amount: 1, currency: 'ARS', isDefault: true }],
    }) }));
    await expect(createRebillOrderPlan(plan, order, 'Gym Norte')).rejects.toThrow('REBILL_PLAN_CREATION_INVALID');
  });

  it('accepts the plan of a purchase by its name prefix and its plan code, never another level', () => {
    const essential = ALL_BILLING_PLANS.find(item => item.code === 'ESSENTIAL_MONTHLY')!;
    const terms = { amount: essential.amountArs, currency: 'ARS', period: 'month', count: 1, repetitions: null };
    const order = { planCode: 'ESSENTIAL_MONTHLY', amountArs: essential.amountArs, months: 1 };
    const subscription = (planName: string, planCode: string | null = 'ESSENTIAL_MONTHLY') => ({ terms, planTerms: terms, planName, planCode });
    expect(rebillSubscriptionMatchesOrder(subscription(rebillOrderPlanName(essential, 'Gym Norte')), order)).toBe(true);
    expect(rebillSubscriptionMatchesOrder(subscription('Gymhour Esencial Mensual', null), order)).toBe(true);
    expect(rebillSubscriptionMatchesOrder(subscription('Gymhour Esencial Mensual · Gym', 'PRO_MONTHLY'), order)).toBe(false);
    expect(rebillSubscriptionMatchesOrder(subscription('Gymhour Esencial Mensualmente'), order)).toBe(false);
    expect(rebillSubscriptionMatchesOrder(subscription('Gymhour Pro Mensual · Gym'), order)).toBe(false);
    expect(rebillOrderPlanName(essential, 'x'.repeat(200))).toHaveLength('Gymhour Esencial Mensual · '.length + 40);
    // Corta por caracteres, sin partir un emoji en dos.
    expect(rebillOrderPlanName(essential, `${'a'.repeat(39)}💪💪`)).toBe(`Gymhour Esencial Mensual · ${'a'.repeat(39)}💪`);
    expect(rebillOrderPlanName(essential, '   ')).toBe('Gymhour Esencial Mensual');
  });

  it('accepts a purchase plan whose gym name Rebill adjusted, and logs what it rejects', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const plan = ALL_BILLING_PLANS.find(item => item.code === 'ESSENTIAL_MONTHLY')!;
    const order = { id: 'order_123', tenantId: 7, amountArs: plan.amountArs, months: 1 };
    const created = (text: string) => ({ ok: true, json: async () => ({ data: {
      id: 'pln_order', status: 'active', name: [{ language: 'es', text }],
      frequency: { period: 'month', count: 1 }, repetitions: null, prices: [{ amount: plan.amountArs, currency: 'ARS', isDefault: true }],
    } }) });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(created('Gymhour Esencial Mensual · Gym Nor')));
    expect(await createRebillOrderPlan(plan, order, 'Gym Norte')).toBe('pln_order');

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(created('Gymhour Pro Mensual · Gym Norte')));
    await expect(createRebillOrderPlan(plan, order, 'Gym Norte')).rejects.toThrow('REBILL_PLAN_CREATION_INVALID');
    expect(log).toHaveBeenCalledWith('[rebill] plan creado con datos inesperados', expect.objectContaining({ id: 'pln_order' }));

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 422, text: async () => '{"message":["metadata must be an object"]}' }));
    await expect(createRebillOrderPlan(plan, order, 'Gym Norte')).rejects.toThrow('REBILL_LOOKUP_422');
    expect(log).toHaveBeenCalledWith('[rebill] pedido rechazado', expect.objectContaining({
      method: 'POST', path: 'plans', status: 422, detail: '{"message":["metadata must be an object"]}',
    }));
    log.mockRestore();
  });

  it('changes the recurring plan without charging the current cycle', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'rfd_123' }) });
    vi.stubGlobal('fetch', fetchMock);
    await changeRebillSubscriptionPlan('test_sub_123', 'test_pln_pro');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.rebill.com/v3/subscriptions/test_sub_123/plan');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ planId: 'test_pln_pro' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('updates the subscription status and next charge date', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'test_sub_123' }) });
    vi.stubGlobal('fetch', fetchMock);
    await updateRebillSubscription('test_sub_123', { status: 'active', nextChargeDate: '2026-11-02T15:00:00.000Z' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.rebill.com/v3/subscriptions/test_sub_123');
    expect(fetchMock.mock.calls[0][1].method).toBe('PATCH');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ status: 'active', nextChargeDate: '2026-11-02T15:00:00.000Z' });
    await expect(updateRebillSubscription('../plans', { status: 'cancelled' })).rejects.toThrow('INVALID_REBILL_IDENTIFIER');
  });

  it('returns the hosted card update link and rejects an unsafe one', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const url = 'https://pay.rebill.com/gymhour/card-renewal/test_sub_123?token=abc';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ url }) });
    vi.stubGlobal('fetch', fetchMock);
    expect(await createRebillCardUpdateLink('test_sub_123')).toBe(url);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.rebill.com/v3/subscriptions/test_sub_123/card/update-link');
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ url: 'javascript:alert(1)' }) }));
    await expect(createRebillCardUpdateLink('test_sub_123')).rejects.toThrow('REBILL_CARD_LINK_INVALID');
  });

  it('checks the recurring amount, cadence and plan name', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({
        id: 'test_sub_123', status: 'active', amount: 135000, currency: 'ARS',
        frequency: { period: 'month', count: 3 }, metadata: { gymhourOrderId: 'order_123' },
        plan: { id: 'test_pln_123' },
      }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({
        id: 'test_pln_123', status: 'active',
        name: [{ language: 'es', text: 'Gymhour 1–100 Trimestral' }],
        frequency: { period: 'month', count: 3 }, repetitions: null,
        prices: [{ amount: 135000, currency: 'ARS', isDefault: true }],
      }) });
    vi.stubGlobal('fetch', fetchMock);
    const subscription = await fetchRebillSubscription('test_sub_123');
    expect(subscription.orderId).toBe('order_123');
    expect(rebillSubscriptionMatchesOrder(subscription, { planCode: 'UP_TO_100_QUARTERLY', amountArs: 135000, months: 3 })).toBe(true);
    expect(rebillSubscriptionMatchesOrder(subscription, { planCode: 'UP_TO_100_QUARTERLY', amountArs: 135000, months: 1 })).toBe(false);
    expect(rebillSubscriptionMatchesOrder(subscription, { planCode: 'UP_TO_100_QUARTERLY', amountArs: 50000, months: 3 })).toBe(false);
    expect(rebillSubscriptionMatchesOrder(subscription, { planCode: 'UP_TO_300_QUARTERLY', amountArs: 135000, months: 3 })).toBe(false);
  });

  it('fetches stored plan terms if the subscription only contains a plan ID', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'test_sub_123', planId: 'test_pln_123', status: 'active',
        amount: 50000, currency: 'ARS', frequency: { period: 'month', count: 1 },
      }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'test_pln_123',
        name: [{ language: 'es', text: 'Gymhour 1–100 Mensual' }],
        frequency: { period: 'month', count: 1 }, prices: [{ amount: 50000, currency: 'ARS', isDefault: true }],
        metadata: { gymhourOrderId: 'order_123' },
      }) });
    vi.stubGlobal('fetch', fetchMock);
    const subscription = await fetchRebillSubscription('test_sub_123');
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.rebill.com/v3/plans/test_pln_123');
    expect(subscription.orderId).toBe('order_123');
    expect(rebillSubscriptionMatchesOrder(subscription, { planCode: 'UP_TO_100_MONTHLY', amountArs: 50000, months: 1 })).toBe(true);
  });

  it('rejects subscriptions without verifiable recurring terms', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      id: 'test_sub_123', status: 'active', amount: 50000, currency: 'ARS',
    }) }));
    const subscription = await fetchRebillSubscription('test_sub_123');
    expect(rebillSubscriptionMatchesOrder(subscription, { planCode: 'UP_TO_100_MONTHLY', amountArs: 50000, months: 1 })).toBe(false);
  });

  it('rejects a subscription changed to a different recurring amount', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'test_sub_123', planId: 'test_pln_123',
        amount: 1, currency: 'ARS', frequency: { period: 'month', count: 1 },
      }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'test_pln_123',
        name: [{ language: 'es', text: 'Gymhour 1–100 Mensual' }],
        frequency: { period: 'month', count: 1 }, prices: [{ amount: 50000, currency: 'ARS', isDefault: true }],
      }) });
    vi.stubGlobal('fetch', fetchMock);
    const subscription = await fetchRebillSubscription('test_sub_123');
    expect(rebillSubscriptionMatchesOrder(subscription, { planCode: 'UP_TO_100_MONTHLY', amountArs: 50000, months: 1 })).toBe(false);
  });

  it('reuses a matching shared plan without creating another, never the plan of a purchase', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const plan = ALL_BILLING_PLANS.find(item => item.code === 'UP_TO_100_QUARTERLY')!;
    const shared = { status: 'active', name: [{ language: 'es', text: 'Gymhour 1–100 Trimestral' }],
      frequency: { period: 'month', count: 3 }, prices: [{ amount: 135000, currency: 'ARS', isDefault: true }] };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ records: [
      { ...shared, id: 'test_pln_order', metadata: { gymhourOrderId: 'order_otra' } },
      { ...shared, id: 'test_pln_existing' },
    ] }) });
    vi.stubGlobal('fetch', fetchMock);
    expect(await findOrCreateRebillPlan(plan)).toBe('test_pln_existing');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('creates a missing recurring plan automatically', async () => {
    process.env.REBILL_SECRET_KEY = 'sk_test';
    const plan = ALL_BILLING_PLANS.find(item => item.code === 'UP_TO_100_ANNUAL')!;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ records: [] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({
        id: 'test_pln_new', status: 'active', name: [{ language: 'es', text: 'Gymhour 1–100 Anual' }],
        frequency: { period: 'year', count: 1 }, prices: [{ amount: 480000, currency: 'ARS', isDefault: true }],
      }) });
    vi.stubGlobal('fetch', fetchMock);
    expect(await findOrCreateRebillPlan(plan)).toBe('test_pln_new');
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.rebill.com/v3/plans');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
      frequency: { period: 'year', count: 1 }, prices: [{ amount: 480000, currency: 'ARS' }],
    });
  });
});
