import type { Prisma } from '@prisma/client';
import { systemPrisma } from '../models/Prisma.js';
import { cardGraceUntil } from './billing.service.js';
import { ALL_BILLING_PLANS, paidUntilFromPurchase } from './billingCatalog.service.js';
import { createRebillOrderPlan, fetchRebillSubscription, rebillSubscriptionMatchesOrder, type RebillPayment } from './rebill.service.js';

type CardOrder = {
  id: string; tenantId: number; planCode: string; amountArs: number; months: number;
  creditUsedArs: number; createdAt: Date; rebillPlanId?: string | null;
};
type RebillSubscription = Awaited<ReturnType<typeof fetchRebillSubscription>>;

// La suscripción se creó con el plan propio de esta orden: lo dice el ID de la orden en la metadata del plan
// o, si Rebill no devuelve la metadata, el ID del plan guardado en la orden. Si nombra otra orden, no es suya.
function subscriptionIsForOrder(order: CardOrder, subscription: RebillSubscription): boolean {
  if (subscription.orderId) return subscription.orderId === order.id;
  return Boolean(order.rebillPlanId) && subscription.planId === order.rebillPlanId;
}

// Lo que Rebill tiene que confirmar para habilitar una compra con tarjeta, con un nombre por condición para
// dejar en el log cuál falló. El email con que se pagó no cuenta.
function cardOrderChecks(order: CardOrder, payment: RebillPayment, subscription: RebillSubscription) {
  return {
    pagoAprobado: payment.status === 'approved',
    importe: payment.amount === order.amountArs && payment.currency === 'ARS',
    suscripcionDelPago: !payment.subscriptionId || payment.subscriptionId === subscription.id,
    planDeGymhour: rebillSubscriptionMatchesOrder(subscription, order),
    noEsDeOtraOrden: (!subscription.orderId || subscription.orderId === order.id) && (!payment.orderId || payment.orderId === order.id),
    posteriorALaOrden: Number.isFinite(payment.createdAt.getTime()) && payment.createdAt >= order.createdAt,
    planDelPago: !payment.planId || !subscription.planId || payment.planId === subscription.planId,
    planDeLaOrden: subscriptionIsForOrder(order, subscription),
  };
}

// Valida cobro aprobado, importe, plan y fecha. El backoffice vincula con esta validación, que acepta una
// suscripción con el plan compartido; lo automático además exige cardPaymentIsForOrder.
export function cardPaymentMatchesOrder(order: CardOrder, payment: RebillPayment, subscription: RebillSubscription): boolean {
  const { planDeLaOrden: _ownPlan, ...checks } = cardOrderChecks(order, payment, subscription);
  return Object.values(checks).every(Boolean);
}

// El cobro es de esta compra: la suscripción se creó con el plan propio de la orden. Es lo que permite
// vincular un pago sin que intervenga nadie, pague el admin con el email que pague.
export function cardPaymentIsForOrder(order: CardOrder, payment: RebillPayment, subscription: RebillSubscription): boolean {
  return Object.values(cardOrderChecks(order, payment, subscription)).every(Boolean);
}

// Deja en el log por qué un cobro no se pudo vincular a la orden, con lo que Rebill devolvió de la
// suscripción (importes, frecuencia, plan). Sin datos del cliente.
export function logCardMismatch(scope: string, order: CardOrder, payment: RebillPayment, subscription: RebillSubscription): void {
  const failed = Object.entries(cardOrderChecks(order, payment, subscription)).filter(([, ok]) => !ok).map(([name]) => name);
  console.error(`[${scope}] el cobro no coincide con la orden`, {
    orderId: order.id, paymentId: payment.id, subscriptionId: subscription.id, failed,
    payment: { status: payment.status, amount: payment.amount, currency: payment.currency, planId: payment.planId, orderId: payment.orderId },
    order: { planCode: order.planCode, amountArs: order.amountArs, months: order.months, rebillPlanId: order.rebillPlanId ?? null },
    subscription: { status: subscription.status, planId: subscription.planId, orderId: subscription.orderId, planCode: subscription.planCode,
      planName: subscription.planName, terms: subscription.terms, planTerms: subscription.planTerms },
  });
}

const provisioning = new Map<string, Promise<string>>();

// El plan de Rebill propio de la compra, para el checkout. Se crea una sola vez por orden y se reutiliza
// mientras siga pendiente (el admin puede volver a abrir el pago).
export async function ensureRebillOrderPlan(
  order: CardOrder & { rebillPlanId: string | null }, plan: (typeof ALL_BILLING_PLANS)[number], gymName: string,
): Promise<string> {
  if (order.rebillPlanId) return order.rebillPlanId;
  const running = provisioning.get(order.id);
  if (running) return running;
  const creation = (async () => {
    const planId = await createRebillOrderPlan(plan, order, gymName);
    const saved = await systemPrisma.tenantBillingOrder.updateMany({ where: { id: order.id, rebillPlanId: null }, data: { rebillPlanId: planId } });
    if (saved.count) return planId;
    // Otro pedido lo guardó al mismo tiempo: vale el guardado. El que sobra no se usa en ningún checkout.
    const current = await systemPrisma.tenantBillingOrder.findUnique({ where: { id: order.id }, select: { rebillPlanId: true } });
    return current?.rebillPlanId ?? planId;
  })();
  provisioning.set(order.id, creation);
  try { return await creation; } finally { provisioning.delete(order.id); }
}

// Marca la orden como pagada y extiende el acceso. Devuelve false si otra confirmación ya la procesó.
export async function activateCardOrder(
  tx: Prisma.TransactionClient, order: CardOrder, payment: RebillPayment, subscription: RebillSubscription,
): Promise<{ activated: boolean; paidUntil: Date }> {
  const paidUntil = paidUntilFromPurchase(payment.createdAt, order.months);
  const changed = await tx.tenantBillingOrder.updateMany({ where: { id: order.id, status: 'PENDING' }, data: {
    status: 'PAID', rebillPaymentId: payment.id, rebillSubscriptionId: subscription.id,
    rebillSubscriptionStatus: subscription.status,
    rebillLatestPaymentId: payment.id, currentPeriodStart: payment.createdAt,
    paidAt: payment.createdAt, paidUntil,
  } });
  if (!changed.count) return { activated: false, paidUntil };
  await tx.rebillProcessedPayment.create({ data: { paymentId: payment.id } });
  // Si el webhook llegó antes que la confirmación, el pago ya figuraba como sin vincular.
  await tx.rebillUnlinkedPayment.updateMany({ where: { paymentId: payment.id, linkedAt: null },
    data: { linkedAt: new Date(), linkedOrderId: order.id, linkedBy: 'Confirmado al pagar' } });
  const tenant = await tx.tenant.updateMany({ where: { id: order.tenantId, billingCreditArs: { gte: order.creditUsedArs } },
    data: { paidUntil, billingGraceUntil: cardGraceUntil(paidUntil), billingExempt: false, billingCreditArs: { decrement: order.creditUsedArs } } });
  if (!tenant.count) throw new Error('BILLING_CREDIT_CHANGED');
  return { activated: true, paidUntil };
}
