import type { TenantBillingOrder } from '@prisma/client';
import { systemPrisma } from '../models/Prisma.js';
import { notifyPurchaseConfirmed } from './billingNotifications.service.js';
import { trackMembershipPayment } from './metaEvents.service.js';
import { activateCardOrder, cardPaymentIsForOrder, logCardMismatch } from './cardOrder.service.js';
import { fetchRebillPayment, fetchRebillSubscription, updateRebillSubscription, type RebillPayment } from './rebill.service.js';
import { processRenewalPayment } from './rebillPayments.service.js';
import { isTerminalSubscriptionStatus, liveSubscriptionOrders } from './tenantSubscription.service.js';

// Suscripciones con tarjeta que Rebill cobró, pero que no quedaron vinculadas a ninguna orden de Gymhour.
// Pasa si el navegador se cerró antes de confirmar, si el admin pagó dos veces o si el cobro no coincide con
// la compra. Cada suscripción se vincula a la orden que nombra el plan con que se pagó (un plan por compra),
// nunca por el email. Sin resolverlas, Rebill seguiría cobrando todos los meses sin que el gimnasio tenga
// acceso. Ver BILLING_REBILL.md, "Pagos sin vincular".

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

const markLinked = (subscriptionId: string, orderId: string | null, linkedBy: string) => systemPrisma.rebillUnlinkedPayment.updateMany({
  where: { subscriptionId, linkedAt: null }, data: { linkedAt: new Date(), linkedOrderId: orderId, linkedBy },
});

type RebillSubscription = Awaited<ReturnType<typeof fetchRebillSubscription>>;

// Los planes de Gymhour: el de una compra (con la orden en la metadata) y el compartido de cada nivel (con el
// código del plan), todos con un nombre que empieza con "Gymhour ". Solo una suscripción con un plan de
// Gymhour se cancela sola: la cuenta de Rebill puede tener otras suscripciones que no son de Gymhour.
const isGymhourPlan = (subscription: RebillSubscription) => Boolean(subscription.orderId || subscription.planCode
  || subscription.planName?.startsWith('Gymhour '));
// Se sabe que no es de Gymhour: Rebill devolvió el nombre del plan y no es uno de Gymhour.
const isForeignPlan = (subscription: RebillSubscription) => !isGymhourPlan(subscription) && subscription.planName !== null;

// La compra a la que pertenece la suscripción: la nombra la metadata del plan con que se pagó o, si Rebill no
// devuelve la metadata, el plan propio que se guardó en la orden.
async function orderOfSubscription(subscription: RebillSubscription): Promise<TenantBillingOrder | null> {
  if (subscription.orderId) return systemPrisma.tenantBillingOrder.findUnique({ where: { id: subscription.orderId } });
  if (!subscription.planId) return null;
  return systemPrisma.tenantBillingOrder.findUnique({ where: { rebillPlanId: subscription.planId } });
}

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
    const terminal = isTerminalSubscriptionStatus(subscription.status);
    // Una suscripción de la cuenta de Rebill que no es de Gymhour: no se toca. Se marca para que no aparezca
    // en "Pagos sin vincular" ni se vuelva a revisar.
    if (isForeignPlan(subscription)) {
      await markLinked(subscriptionId, null, 'Ignorado · no es un plan de Gymhour');
      return 'NOTHING';
    }
    const order = await orderOfSubscription(subscription);
    if (order) {
      // Un gimnasio con otra suscripción vigente no puede tener una segunda: el admin pagó de nuevo y esta
      // sobra. Se cancela; el primer cobro queda en "Pagos sin vincular" para devolverlo desde Rebill.
      if ((await liveSubscriptionOrders(order.tenantId)).some(item => item.rebillSubscriptionId !== subscriptionId)) {
        // Ya cancelada: solo falta devolver el cobro desde Rebill.
        if (terminal) return 'NEEDS_REVIEW';
        await updateRebillSubscription(subscriptionId, { status: 'cancelled' });
        console.error('[rebill] suscripción duplicada cancelada: devolver el cobro desde Rebill', { subscriptionId, paymentId: first.id });
        return 'DUPLICATE_CANCELLED';
      }
      // La compra sigue pendiente y Rebill cobró lo que corresponde: es la misma validación que hace el
      // navegador al confirmar. Se vincula sola, con las renovaciones que también hayan quedado sueltas.
      if (order.method === 'CARD' && order.status === 'PENDING' && cardPaymentIsForOrder(order, first, subscription)) {
        const { activated, paidUntil } = await systemPrisma.$transaction(tx => activateCardOrder(tx, order, first, subscription));
        if (!activated) continue; // Otro proceso la confirmó: se vuelve a mirar.
        notifyPurchaseConfirmed(order.tenantId, order.planCode, paidUntil);
        trackMembershipPayment({ tenantId: order.tenantId, paymentId: first.id, amountArs: first.amount, renewal: false });
        const current = await systemPrisma.tenantBillingOrder.findUniqueOrThrow({ where: { id: order.id } });
        await settleLinked(current, renewals, 'Automático · Gymhour');
        return 'LINKED';
      }
      if (order.method === 'CARD' && order.status === 'PENDING') logCardMismatch('rebill', order, first, subscription);
    }
    // Sin una compra pendiente que le corresponda (el cobro no coincide con la orden, la orden ya se pagó o
    // es una suscripción con el plan compartido): la vincula el backoffice. Si en 7 días nadie lo hizo, se cancela.
    if (options.cancelStale && !terminal && isGymhourPlan(subscription)
      && now.getTime() - first.createdAt.getTime() > ORPHAN_CANCEL_AFTER_MS) {
      await updateRebillSubscription(subscriptionId, { status: 'cancelled' });
      console.error('[rebill] suscripción sin vincular cancelada a los 7 días', { subscriptionId, paymentId: first.id });
      return 'CANCELLED';
    }
    return 'NEEDS_REVIEW';
  }
  return 'NEEDS_REVIEW';
}
