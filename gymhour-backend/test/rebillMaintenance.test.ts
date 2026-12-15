import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeModel, resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
// Se simula la red; la elección del pago entre los listados (pickRebillPaymentByMetadata) es la real.
const rebill = vi.hoisted(() => ({
  fetchRebillPayment: vi.fn(), fetchRebillSubscription: vi.fn(), listRebillPaymentsSince: vi.fn(),
  searchRebillPaymentIds: vi.fn(), rebillSubscriptionMatchesOrder: vi.fn(),
}));
vi.mock('../src/services/rebill.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...rebill }));
const changes = vi.hoisted(() => ({
  applyChange: vi.fn(), confirmPaidPlanChangePayment: vi.fn(), completeDowngradeCancellation: vi.fn(), scheduleDowngrade: vi.fn(),
}));
vi.mock('../src/controllers/billingChange.Controller.js', () => changes);
const notify = vi.hoisted(() => ({
  notifyPurchaseConfirmed: vi.fn(), notifyRenewal: vi.fn(), notifyPaymentFailed: vi.fn(),
}));
vi.mock('../src/services/billingNotifications.service.js', () => notify);

import { runRebillMaintenance } from '../src/services/rebillMaintenance.service.js';
import { processRenewalPayment } from '../src/services/rebillPayments.service.js';

const DAY = 86_400_000;
const now = new Date('2026-12-11T10:00:00.000Z');
const paidUntil = new Date('2026-12-10T12:00:00.000Z');
const payments: Record<string, any> = {};
const pay = (id: string, overrides: Record<string, unknown> = {}) => {
  payments[id] = { id, status: 'approved', amount: 49999, currency: 'ARS', subscriptionId: 'sub_1',
    customerEmail: 'admin@gym.test', orderId: null, changeId: null, createdAt: new Date('2026-12-10T13:00:00.000Z'), ...overrides };
  return payments[id];
};
const order = () => db.tenantBillingOrder.rows.find((row: any) => row.id === 'order_card');
const tenant = () => db.tenant.rows.find((row: any) => row.id === 7);

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  for (const key of Object.keys(payments)) delete payments[key];
  db.tenantBillingOrder = db.tenantBillingOrder ?? fakeModel({ unique: ['rebillPaymentId', 'rebillSubscriptionId'] });
  db.tenantPlanChange = db.tenantPlanChange ?? fakeModel();
  db.rebillProcessedPayment = db.rebillProcessedPayment ?? fakeModel({ unique: ['paymentId'] });
  db.rebillUnlinkedPayment = db.rebillUnlinkedPayment ?? fakeModel({ unique: ['paymentId'] });
  for (const model of [db.tenantBillingOrder, db.tenantPlanChange, db.rebillProcessedPayment, db.rebillUnlinkedPayment]) model.rows.length = 0;
  process.env.REBILL_SECRET_KEY = 'sk_test';

  await db.tenant.create({ data: { id: 7, name: 'Gym', slug: 'gym', status: 'ACTIVE', paidUntil, billingCreditArs: 0,
    billingExempt: false, billingGraceUntil: new Date(paidUntil.getTime() + 2 * DAY) } });
  await db.user.create({ data: { ID_Usuario: 1, tenantId: 7, role: 'ADMIN', email: 'admin@gym.test', estado: true } });
  // Suscripción con tarjeta: el primer pago fue el 10/11 y la renovación del 10/12 no llegó por aviso.
  await db.tenantBillingOrder.create({ data: { id: 'order_card', tenantId: 7, method: 'CARD', status: 'PAID',
    planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999, months: 1, creditUsedArs: 0,
    rebillPaymentId: 'pay_first', rebillSubscriptionId: 'sub_1', rebillSubscriptionStatus: 'active',
    paidAt: new Date('2026-11-10T12:00:00.000Z'), currentPeriodStart: new Date('2026-11-10T12:00:00.000Z'), paidUntil } });
  await db.rebillProcessedPayment.create({ data: { paymentId: 'pay_first' } });
  pay('pay_first', { createdAt: new Date('2026-11-10T12:00:00.000Z') });

  rebill.fetchRebillPayment.mockImplementation(async (id: string) => {
    if (!payments[id]) throw new Error('REBILL_LOOKUP_404');
    return payments[id];
  });
  rebill.fetchRebillSubscription.mockResolvedValue({ id: 'sub_1', status: 'active' });
  rebill.rebillSubscriptionMatchesOrder.mockReturnValue(true);
  rebill.searchRebillPaymentIds.mockImplementation(async () => Object.values(payments)
    .map(item => ({ id: item.id, subscriptionId: item.subscriptionId })));
  // Todos los pagos de la cuenta desde una fecha, sin filtrar por email.
  rebill.listRebillPaymentsSince.mockImplementation(async (since: Date) => Object.values(payments)
    .filter(item => item.createdAt >= since)
    .map(item => ({ id: item.id, status: item.status, subscriptionId: item.subscriptionId, orderId: item.orderId,
      changeId: item.changeId, createdAt: item.createdAt })));
});

afterEach(() => { delete process.env.REBILL_SECRET_KEY; });

describe('renovaciones con tarjeta', () => {
  it('acredita la renovación que no llegó por aviso, una sola vez', async () => {
    pay('pay_renewal');
    const result = await runRebillMaintenance(now);
    expect(result).toMatchObject({ renovacionesAcreditadas: 1, errores: [] });
    // Se cobró a las 13:00, después del vencimiento de las 12:00: el período nuevo arranca con el pago.
    expect(tenant().paidUntil).toEqual(new Date('2027-01-10T13:00:00.000Z'));
    expect(tenant().billingGraceUntil).toEqual(new Date('2027-01-12T13:00:00.000Z'));
    expect(order()).toMatchObject({ rebillLatestPaymentId: 'pay_renewal', currentPeriodStart: new Date('2026-12-10T13:00:00.000Z') });
    expect(notify.notifyRenewal).toHaveBeenCalledWith(7, new Date('2027-01-10T13:00:00.000Z'));

    // Ya no vence en los próximos 3 días: la siguiente corrida no la revisa.
    expect(await runRebillMaintenance(now)).toMatchObject({ renovacionesAcreditadas: 0 });
    // Aunque la revise, el pago ya figura procesado.
    tenant().paidUntil = paidUntil;
    expect(await runRebillMaintenance(now)).toMatchObject({ renovacionesAcreditadas: 0 });
  });

  it('si el webhook y la conciliación procesan el mismo pago a la vez, el acceso se extiende una vez', async () => {
    const renewal = pay('pay_renewal');
    const results = await Promise.all([
      processRenewalPayment({ ...order() }, renewal),
      processRenewalPayment({ ...order() }, renewal),
    ]);
    expect(results.sort()).toEqual(['ALREADY_PROCESSED', 'RENEWED']);
    expect(tenant().paidUntil).toEqual(new Date('2027-01-10T13:00:00.000Z'));
  });

  it('no acredita pagos de otra suscripción del mismo email ni pagos anteriores al período vigente', async () => {
    pay('pay_old_subscription', { subscriptionId: 'sub_replaced' });
    pay('pay_missing_subscription', { subscriptionId: null });
    pay('pay_before_period', { createdAt: new Date('2026-11-05T12:00:00.000Z') });
    const result = await runRebillMaintenance(now);
    expect(result.renovacionesAcreditadas).toBe(0);
    expect(tenant().paidUntil).toEqual(paidUntil);
    expect(rebill.fetchRebillPayment).not.toHaveBeenCalledWith('pay_old_subscription');
  });

  it('un pago pendiente se deja para más adelante; uno rechazado de la renovación en curso se avisa una vez', async () => {
    pay('pay_pending', { status: 'pending' });
    pay('pay_rejected', { status: 'rejected' });
    expect(await runRebillMaintenance(now)).toMatchObject({ renovacionesAcreditadas: 0 });
    expect(tenant().paidUntil).toEqual(paidUntil);
    expect(notify.notifyPaymentFailed).toHaveBeenCalledTimes(1);
    expect(order().failureNotifiedUntil).toEqual(paidUntil);
    await runRebillMaintenance(now);
    expect(notify.notifyPaymentFailed).toHaveBeenCalledTimes(1);
  });

  it('un rechazo de un período anterior, ya resuelto, no se vuelve a avisar', async () => {
    pay('pay_old_rejected', { status: 'rejected', createdAt: new Date('2026-11-10T11:00:00.000Z') });
    await runRebillMaintenance(now);
    expect(notify.notifyPaymentFailed).not.toHaveBeenCalled();
  });

  it('acredita varias renovaciones perdidas en orden', async () => {
    tenant().paidUntil = new Date('2026-11-10T12:00:00.000Z');
    order().paidUntil = new Date('2026-11-10T12:00:00.000Z');
    order().currentPeriodStart = new Date('2026-10-10T12:00:00.000Z');
    order().paidAt = new Date('2026-10-10T12:00:00.000Z');
    payments.pay_first.createdAt = new Date('2026-10-10T12:00:00.000Z');
    pay('pay_december', { createdAt: new Date('2026-12-10T13:00:00.000Z') });
    pay('pay_november', { createdAt: new Date('2026-11-10T13:00:00.000Z') });
    expect(await runRebillMaintenance(now)).toMatchObject({ renovacionesAcreditadas: 2 });
    expect(tenant().paidUntil).toEqual(new Date('2027-01-10T13:00:00.000Z'));
    expect(order().rebillLatestPaymentId).toBe('pay_december');
  });

  it('aplica la baja a Esencial programada para el período que vence', async () => {
    Object.assign(order(), { planCode: 'PRO_MONTHLY', amountArs: 99999 });
    await db.tenantPlanChange.create({ data: { id: 'downgrade', tenantId: 7, orderId: 'order_card', amountArs: 0, status: 'APPLIED',
      fromPlanCode: 'PRO_MONTHLY', toPlanCode: 'ESSENTIAL_MONTHLY', periodEnd: paidUntil, appliedAt: new Date() } });
    rebill.rebillSubscriptionMatchesOrder.mockImplementation((_subscription: unknown, expected: any) => expected.planCode === 'ESSENTIAL_MONTHLY');
    pay('pay_renewal');
    expect(await runRebillMaintenance(now)).toMatchObject({ renovacionesAcreditadas: 1 });
    expect(order()).toMatchObject({ planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999 });
  });

  it('sincroniza el estado de la suscripción y no revisa las que vencen más adelante', async () => {
    rebill.fetchRebillSubscription.mockResolvedValue({ id: 'sub_1', status: 'paused' });
    expect(await runRebillMaintenance(now)).toMatchObject({ suscripcionesActualizadas: 1 });
    expect(order().rebillSubscriptionStatus).toBe('paused');

    vi.clearAllMocks();
    order().rebillSubscriptionStatus = 'active';
    tenant().paidUntil = new Date(now.getTime() + 20 * DAY);
    await runRebillMaintenance(now);
    expect(rebill.fetchRebillSubscription).not.toHaveBeenCalled();
  });

  it('un error en una suscripción no frena las demás', async () => {
    await db.tenant.create({ data: { id: 8, name: 'Otro', slug: 'otro', status: 'ACTIVE', paidUntil, billingCreditArs: 0 } });
    await db.tenantBillingOrder.create({ data: { id: 'order_other', tenantId: 8, method: 'CARD', status: 'PAID',
      planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999, months: 1, creditUsedArs: 0, rebillPaymentId: 'pay_other_first',
      rebillSubscriptionId: 'sub_other', paidAt: new Date('2026-11-10T12:00:00.000Z'), currentPeriodStart: new Date('2026-11-10T12:00:00.000Z') } });
    rebill.fetchRebillSubscription.mockImplementation(async (id: string) => {
      if (id === 'sub_other') throw new Error('REBILL_LOOKUP_500');
      return { id, status: 'active' };
    });
    pay('pay_renewal');
    const result = await runRebillMaintenance(now);
    expect(result.renovacionesAcreditadas).toBe(1);
    expect(result.errores).toEqual([expect.stringContaining('order_other')]);
  });

  it('sin las claves de Rebill no hace nada', async () => {
    delete process.env.REBILL_SECRET_KEY;
    pay('pay_renewal');
    expect(await runRebillMaintenance(now)).toMatchObject({ renovacionesAcreditadas: 0, errores: [] });
    expect(rebill.fetchRebillSubscription).not.toHaveBeenCalled();
  });
});

describe('bajas a Esencial y cambios que se cruzan con la renovación', () => {
  const change = () => db.tenantPlanChange.rows.find((row: any) => row.id === 'downgrade');
  const onPlan = (code: string) => rebill.rebillSubscriptionMatchesOrder
    .mockImplementation((_subscription: unknown, expected: any) => expected.planCode === code);
  beforeEach(async () => {
    Object.assign(order(), { planCode: 'PRO_MONTHLY', amountArs: 99999 });
    // La renovación llegó por aviso; los reintentos de bajas del cron no aplican (vence en menos de 15 minutos).
    await db.tenantPlanChange.create({ data: { id: 'downgrade', tenantId: 7, orderId: 'order_card', amountArs: 0,
      status: 'FAILED', rebillRefundId: 'CANCELLING_DOWNGRADE', fromPlanCode: 'PRO_MONTHLY', toPlanCode: 'ESSENTIAL_MONTHLY',
      periodEnd: paidUntil, appliedAt: new Date('2026-12-01T00:00:00.000Z') } });
  });

  it('cancelación trabada y Rebill cobró Esencial: se acredita Esencial y la baja queda aplicada', async () => {
    onPlan('ESSENTIAL_MONTHLY');
    expect(await processRenewalPayment({ ...order() }, pay('pay_renewal', { amount: 49999 }))).toBe('RENEWED');
    expect(order()).toMatchObject({ planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999 });
    expect(change()).toMatchObject({ status: 'APPLIED', rebillRefundId: null });
    expect(tenant().paidUntil).toEqual(new Date('2027-01-10T13:00:00.000Z'));
  });

  it('cancelación trabada y Rebill cobró Pro: se acredita Pro y la baja queda cancelada', async () => {
    onPlan('PRO_MONTHLY');
    expect(await processRenewalPayment({ ...order() }, pay('pay_renewal', { amount: 99999 }))).toBe('RENEWED');
    expect(order()).toMatchObject({ planCode: 'PRO_MONTHLY', amountArs: 99999 });
    expect(change()).toMatchObject({ status: 'FAILED', rebillRefundId: 'CANCELLED_DOWNGRADE' });
  });

  it('baja programada que se cruzó con el cobro de Pro: se acredita Pro y la baja pasa al período siguiente', async () => {
    Object.assign(change(), { status: 'APPLIED', rebillRefundId: null });
    onPlan('ESSENTIAL_MONTHLY'); // Rebill ya está en Esencial, pero cobró Pro antes del cambio.
    expect(await processRenewalPayment({ ...order() }, pay('pay_renewal', { amount: 99999 }))).toBe('RENEWED');
    expect(order().planCode).toBe('PRO_MONTHLY');
    expect(change()).toMatchObject({ status: 'APPLIED', periodEnd: new Date('2027-01-10T13:00:00.000Z') });
    // La renovación siguiente cobra Esencial y aplica la baja.
    expect(await processRenewalPayment({ ...order() }, pay('pay_next', { amount: 49999, createdAt: new Date('2027-01-10T14:00:00.000Z') }))).toBe('RENEWED');
    expect(order().planCode).toBe('ESSENTIAL_MONTHLY');
  });

  it('nunca acredita un importe que no es precio del catálogo, ni una suscripción fuera de los planes de Gymhour', async () => {
    onPlan('PRO_MONTHLY');
    expect(await processRenewalPayment({ ...order() }, pay('pay_cheap', { amount: 1 }))).toBe('MISMATCH');
    onPlan('NINGUNO');
    expect(await processRenewalPayment({ ...order() }, pay('pay_tampered', { amount: 99999 }))).toBe('MISMATCH');
    expect(tenant().paidUntil).toEqual(paidUntil);
  });

  it('después de volver a Pro sin baja programada, sigue lo que cobra Rebill', async () => {
    db.tenantPlanChange.rows.length = 0;
    Object.assign(order(), { planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999 });
    onPlan('PRO_MONTHLY');
    expect(await processRenewalPayment({ ...order() }, pay('pay_renewal', { amount: 99999 }))).toBe('RENEWED');
    expect(order()).toMatchObject({ planCode: 'PRO_MONTHLY', amountArs: 99999 });
  });

  it('el cron termina las cancelaciones y programa las bajas que quedaron a medio hacer antes de la renovación', async () => {
    change().periodEnd = new Date(now.getTime() + 5 * DAY);
    await db.tenantPlanChange.create({ data: { id: 'pending_downgrade', tenantId: 7, orderId: 'order_card', amountArs: 0,
      status: 'PENDING', fromPlanCode: 'PRO_MONTHLY', toPlanCode: 'ESSENTIAL_MONTHLY', periodEnd: new Date(now.getTime() + 6 * DAY) } });
    await db.tenantPlanChange.create({ data: { id: 'too_close', tenantId: 7, orderId: 'order_card', amountArs: 0,
      status: 'PENDING', fromPlanCode: 'PRO_MONTHLY', toPlanCode: 'ESSENTIAL_MONTHLY', periodEnd: new Date(now.getTime() + 60_000) } });
    changes.scheduleDowngrade.mockResolvedValue({ status: 'SCHEDULED' });
    const result = await runRebillMaintenance(now);
    expect(result).toMatchObject({ bajasProgramadas: 1, bajasCanceladas: 1, errores: [] });
    expect(changes.completeDowngradeCancellation).toHaveBeenCalledWith('downgrade', expect.objectContaining({ id: 'order_card' }));
    expect(changes.scheduleDowngrade).toHaveBeenCalledWith('pending_downgrade', 7);
    expect(changes.scheduleDowngrade).not.toHaveBeenCalledWith('too_close', 7);
  });

  it('una baja que ya no corresponde (más de 100 socios) no cuenta como error', async () => {
    db.tenantPlanChange.rows.length = 0;
    await db.tenantPlanChange.create({ data: { id: 'pending_downgrade', tenantId: 7, orderId: 'order_card', amountArs: 0,
      status: 'PENDING', fromPlanCode: 'PRO_MONTHLY', toPlanCode: 'ESSENTIAL_MONTHLY', periodEnd: new Date(now.getTime() + 6 * DAY) } });
    changes.scheduleDowngrade.mockRejectedValue(new Error('DOWNGRADE_NOT_AVAILABLE'));
    expect(await runRebillMaintenance(now)).toMatchObject({ bajasProgramadas: 0, errores: [] });
  });
});

describe('transferencias y cambios de plan', () => {
  beforeEach(async () => {
    await db.tenantBillingOrder.create({ data: { id: 'order_transfer', tenantId: 7, method: 'TRANSFER', status: 'PENDING',
      planCode: 'ESSENTIAL_MONTHLY', amountArs: 49999, months: 1, creditUsedArs: 0, createdAt: new Date(now.getTime() - DAY) } });
  });

  it('acredita una transferencia aprobada que no llegó por aviso, una sola vez', async () => {
    pay('pay_other_order', { subscriptionId: null, orderId: 'order_otra', createdAt: new Date('2026-12-11T08:00:00.000Z') });
    pay('pay_transfer', { subscriptionId: null, orderId: 'order_transfer', createdAt: new Date('2026-12-11T09:00:00.000Z') });
    expect(await runRebillMaintenance(now)).toMatchObject({ transferenciasAcreditadas: 1 });
    // Una sola búsqueda, desde la orden pendiente más vieja.
    expect(rebill.listRebillPaymentsSince).toHaveBeenCalledTimes(1);
    expect(rebill.listRebillPaymentsSince).toHaveBeenCalledWith(new Date(now.getTime() - DAY));
    expect(db.tenantBillingOrder.rows.find((row: any) => row.id === 'order_transfer')).toMatchObject({ status: 'PAID', rebillPaymentId: 'pay_transfer' });
    // Tenía acceso hasta el 10/12: el período nuevo se suma desde el pago.
    expect(tenant().paidUntil).toEqual(new Date('2027-01-11T09:00:00.000Z'));
    expect(notify.notifyPurchaseConfirmed).toHaveBeenCalledTimes(1);
    expect(await runRebillMaintenance(now)).toMatchObject({ transferenciasAcreditadas: 0 });
  });

  it('una transferencia pagada mientras había acceso vigente se suma al final y no lo acorta', async () => {
    tenant().paidUntil = new Date('2026-12-20T12:00:00.000Z');
    pay('pay_transfer', { subscriptionId: null, orderId: 'order_transfer', createdAt: new Date('2026-12-11T09:00:00.000Z') });
    await runRebillMaintenance(now);
    expect(tenant().paidUntil).toEqual(new Date('2027-01-20T12:00:00.000Z'));
  });

  it('acredita la transferencia aunque se haya pagado con un email que no es de ningún admin', async () => {
    pay('pay_transfer', { subscriptionId: null, orderId: 'order_transfer', customerEmail: 'personal@otro-mail.test',
      createdAt: new Date('2026-12-11T09:00:00.000Z') });
    expect(await runRebillMaintenance(now)).toMatchObject({ transferenciasAcreditadas: 1 });
  });

  it('no acredita transferencias pendientes ni de otro importe', async () => {
    for (const overrides of [{ status: 'pending' }, { amount: 100 }]) {
      pay('pay_transfer', { subscriptionId: null, orderId: 'order_transfer', ...overrides });
      expect(await runRebillMaintenance(now)).toMatchObject({ transferenciasAcreditadas: 0 });
    }
    expect(db.tenantBillingOrder.rows.find((row: any) => row.id === 'order_transfer').status).toBe('PENDING');
  });

  it('aplica un ajuste de plan pagado y reintenta uno confirmado que no se pudo aplicar', async () => {
    await db.tenantPlanChange.create({ data: { id: 'change_paid', tenantId: 7, orderId: 'order_card', amountArs: 30000, status: 'PENDING',
      fromPlanCode: 'ESSENTIAL_MONTHLY', toPlanCode: 'PRO_MONTHLY', periodEnd: new Date(now.getTime() + 10 * DAY),
      createdAt: new Date(now.getTime() - 2 * DAY) } });
    await db.tenantPlanChange.create({ data: { id: 'change_confirmed', tenantId: 7, orderId: 'order_card', amountArs: 30000, status: 'PAYMENT_CONFIRMED',
      fromPlanCode: 'ESSENTIAL_MONTHLY', toPlanCode: 'PRO_MONTHLY', periodEnd: new Date(now.getTime() + 10 * DAY) } });
    pay('pay_change', { subscriptionId: null, changeId: 'change_paid', customerEmail: 'personal@otro-mail.test' });
    expect(await runRebillMaintenance(now)).toMatchObject({ cambiosDePlanAplicados: 2 });
    expect(changes.confirmPaidPlanChangePayment).toHaveBeenCalledWith('change_paid', 'pay_change');
    expect(changes.applyChange).toHaveBeenCalledWith('change_confirmed', 7);
  });

  it('si Rebill no responde la búsqueda, lo informa y aplica igual los ajustes ya confirmados', async () => {
    await db.tenantPlanChange.create({ data: { id: 'change_confirmed', tenantId: 7, orderId: 'order_card', amountArs: 30000, status: 'PAYMENT_CONFIRMED',
      fromPlanCode: 'ESSENTIAL_MONTHLY', toPlanCode: 'PRO_MONTHLY', periodEnd: new Date(now.getTime() + 10 * DAY) } });
    rebill.listRebillPaymentsSince.mockRejectedValue(new Error('REBILL_LOOKUP_500'));
    pay('pay_transfer', { subscriptionId: null, orderId: 'order_transfer', createdAt: new Date('2026-12-11T09:00:00.000Z') });
    const result = await runRebillMaintenance(now);
    expect(result).toMatchObject({ transferenciasAcreditadas: 0, cambiosDePlanAplicados: 1 });
    expect(result.errores).toEqual([expect.stringContaining('búsqueda de pagos recientes')]);
    expect(db.tenantBillingOrder.rows.find((row: any) => row.id === 'order_transfer').status).toBe('PENDING');
  });
});
