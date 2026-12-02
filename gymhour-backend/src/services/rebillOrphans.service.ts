import type { TenantBillingOrder } from '@prisma/client';
import { systemPrisma } from '../models/Prisma.js';
import { notifyPurchaseConfirmed } from './billingNotifications.service.js';
import { activateCardOrder, cardPaymentMatchesOrder } from './cardOrder.service.js';
import { fetchRebillPayment, fetchRebillSubscription, updateRebillSubscription, type RebillPayment } from './rebill.service.js';
import { processRenewalPayment } from './rebillPayments.service.js';
import { isTerminalSubscriptionStatus, liveSubscriptionOrders } from './tenantSubscription.service.js';

// Suscripciones con tarjeta que Rebill cobró, pero que no quedaron vinculadas a ninguna orden de Gymhour.
// Pasa si el navegador se cerró antes de confirmar, si Gymhour rechazó la confirmación (por ejemplo, otro
// email) o si el admin pagó dos veces. Sin resolverlas, Rebill seguiría cobrando todos los meses sin que
// el gimnasio tenga acceso. Ver BILLING_REBILL.md, "Pagos sin vincular".

const DAY_MS = 24 * 60 * 60 * 1000;
// Tiempo que tiene el backoffice para vincular a mano una suscripción ambigua antes de que se cancele.
// La próxima cuota es recién al mes, así que se corta antes de un segundo cobro.
export const ORPHAN_CANCEL_AFTER_MS = 7 * DAY_MS;

export type OrphanResult =
  | 'LINKED' // se vinculó a la única orden pendiente que le corresponde
  | 'DUPLICATE_CANCELLED' // el gimnasio ya tenía una suscripción vigente: esta sobraba y se canceló
  | 'CANCELLED' // nadie la vinculó en 7 días: se canceló para que no vuelva a cobrar
  | 'NEEDS_REVIEW' // queda en "Pagos sin vincular" para el backoffice
  | 'NOTHING';

// Guarda un cobro de una suscripción sin orden para vincularlo (automáticamente o desde el backoffice).
export async function recordUnlinkedPayment(payment: RebillPayment, subscriptionId: string): Promise<void> {
  if (payment.status !== 'approved' || (payment.subscriptionId && payment.subscriptionId !== subscriptionId)
    || !Number.isFinite(payment.createdAt.getTime())) return;
  await systemPrisma.rebillUnlinkedPayment.upsert({ where: { paymentId: payment.id }, update: {}, create: {
    paymentId: payment.id, subscriptionId, customerEmail: payment.customerEmail,
    amountArs: payment.amount, currency: payment.currency.slice(0, 10), paidAt: payment.createdAt,
  } });
}

const markLinked = (subscriptionId: string, orderId: string, linkedBy: string) => systemPrisma.rebillUnlinkedPayment.updateMany({
  where: { subscriptionId, linkedAt: null }, data: { linkedAt: new Date(), linkedOrderId: orderId, linkedBy },
});

// La suscripción ya tiene orden (el navegador confirmó después del aviso): los cobros que quedaron sueltos
// son renovaciones, que se acreditan con la lógica de siempre.
async function settleLinked(order: TenantBillingOrder, payments: RebillPayment[], linkedBy: string): Promise<void> {
  for (const payment of payments) {
    const current = await systemPrisma.tenantBillingOrder.findUniqueOrThrow({ where: { id: order.id } });
    await processRenewalPayment(current, payment);
  }
  await markLinked(order.rebillSubscriptionId!, order.id, linkedBy);
}

async function approvedPaymentsOf(subscriptionId: string): Promise<RebillPayment[]> {
  const records = await systemPrisma.rebillUnlinkedPayment.findMany({ where: { subscriptionId, linkedAt: null }, orderBy: { paidAt: 'asc' } });
  const payments = await Promise.all(records.map(record => fetchRebillPayment(record.paymentId)));
  return payments
    .filter(payment => payment.status === 'approved' && (!payment.subscriptionId || payment.subscriptionId === subscriptionId)
      && Number.isFinite(payment.createdAt.getTime()))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

export async function resolveUnlinkedSubscription(
  subscriptionId: string, options: { now?: Date; cancelStale?: boolean } = {},
): Promise<OrphanResult> {
  const now = options.now ?? new Date();
  // Dos intentos: si otro proceso (el navegador o el webhook) vinculó la orden justo antes, se vuelve a mirar.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const payments = await approvedPaymentsOf(subscriptionId);
    if (!payments.length) return 'NOTHING';
    const linked = await systemPrisma.tenantBillingOrder.findUnique({ where: { rebillSubscriptionId: subscriptionId } });
    if (linked) {
      await settleLinked(linked, payments, 'Confirmado al pagar');
      return 'LINKED';
    }

    const subscription = await fetchRebillSubscription(subscriptionId);
    if (subscription.id !== subscriptionId) throw new Error('REBILL_SUBSCRIPTION_MISMATCH');
    const [first, ...renewals] = payments;
    // Los gimnasios donde el email que pagó es admin.
    const tenantIds = first.customerEmail ? [...new Set((await systemPrisma.user.findMany({
      where: { role: 'ADMIN', email: first.customerEmail }, select: { tenantId: true },
    })).map(user => user.tenantId))] : [];
    const withLiveSubscription: number[] = [];
    const candidates: TenantBillingOrder[] = [];
    for (const tenantId of tenantIds) {
      // Un gimnasio con otra suscripción vigente no puede tener una segunda: si esta es suya, sobra.
      if ((await liveSubscriptionOrders(tenantId)).some(order => order.rebillSubscriptionId !== subscriptionId)) {
        withLiveSubscription.push(tenantId); continue;
      }
      const pending = await systemPrisma.tenantBillingOrder.findMany({ where: { tenantId, method: 'CARD', status: 'PENDING' } });
      candidates.push(...pending.filter(order => cardPaymentMatchesOrder(order, first, subscription)));
    }

    // Una sola orden posible: es la misma validación que hace el navegador al confirmar, con el email de un
    // admin de ese gimnasio. Se vincula sola, con las renovaciones que también hayan quedado sueltas.
    if (candidates.length === 1) {
      const [order] = candidates;
      const { activated, paidUntil } = await systemPrisma.$transaction(tx => activateCardOrder(tx, order, first, subscription));
      if (!activated) continue; // Otro proceso la confirmó: se vuelve a mirar.
      notifyPurchaseConfirmed(order.tenantId, order.planCode, paidUntil);
      const current = await systemPrisma.tenantBillingOrder.findUniqueOrThrow({ where: { id: order.id } });
      await settleLinked(current, renewals, 'Automático · Gymhour');
      return 'LINKED';
    }

    const terminal = isTerminalSubscriptionStatus(subscription.status);
    // El admin pagó de nuevo teniendo la suscripción vigente: se cancela la de más. El primer cobro queda en
    // "Pagos sin vincular" para devolverlo desde Rebill.
    if (!candidates.length && tenantIds.length > 0 && withLiveSubscription.length === tenantIds.length) {
      // Ya cancelada: solo falta devolver el cobro desde Rebill.
      if (terminal) return 'NEEDS_REVIEW';
      await updateRebillSubscription(subscriptionId, { status: 'cancelled' });
      console.error('[rebill] suscripción duplicada cancelada: devolver el cobro desde Rebill', { subscriptionId, paymentId: first.id });
      return 'DUPLICATE_CANCELLED';
    }
    // Ambigua o de un email desconocido: la vincula el backoffice. Si en 7 días nadie lo hizo, se cancela.
    if (options.cancelStale && !terminal && now.getTime() - first.createdAt.getTime() > ORPHAN_CANCEL_AFTER_MS) {
      await updateRebillSubscription(subscriptionId, { status: 'cancelled' });
      console.error('[rebill] suscripción sin vincular cancelada a los 7 días', { subscriptionId, paymentId: first.id });
      return 'CANCELLED';
    }
    return 'NEEDS_REVIEW';
  }
  return 'NEEDS_REVIEW';
}
