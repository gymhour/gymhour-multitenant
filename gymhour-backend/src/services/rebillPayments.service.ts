import type { TenantBillingOrder } from '@prisma/client';
import { systemPrisma } from '../models/Prisma.js';
import { cardGraceUntil } from './billing.service.js';
import { BILLING_CATALOG, paidUntilFromPurchase } from './billingCatalog.service.js';
import { notifyPaymentFailed, notifyPurchaseConfirmed, notifyRenewal } from './billingNotifications.service.js';
import { trackMembershipPayment } from './metaEvents.service.js';
import { fetchRebillSubscription, rebillSubscriptionMatchesOrder, type RebillPayment } from './rebill.service.js';

// Acreditación de los pagos de Rebill que no pasan por el navegador: renovaciones con tarjeta y
// transferencias. La usan el webhook y la conciliación diaria (rebillMaintenance.service.ts), así que
// cada operación es idempotente: un pago se acredita una sola vez (RebillProcessedPayment).

type RebillSubscription = Awaited<ReturnType<typeof fetchRebillSubscription>>;

const isUniqueError = (error: unknown) => (error as { code?: string } | null)?.code === 'P2002';

export type RenewalResult =
  | 'RENEWED' // se extendió el acceso
  | 'ALREADY_PROCESSED' // el pago ya estaba acreditado
  | 'NOT_A_RENEWAL' // es el primer pago de la suscripción, o la orden no es una suscripción paga
  | 'REJECTED' // cobro rechazado: se avisa una vez por período
  | 'NOT_APPROVED' // pendiente u otro estado: se acredita cuando Rebill lo apruebe
  | 'MISMATCH'; // no corresponde a la orden (importe, plan, suscripción)

type PlanTerms = { code: string; amountArs: number; months: number };

// La baja Pro → Esencial del período que vence en `periodEnd`: programada (APPLIED) o con la cancelación
// a medio hacer (CANCELLING_DOWNGRADE). Solo cuenta la de ese período: una de un período anterior ya se
// aplicó en su renovación, aunque después el gimnasio haya vuelto a Pro.
export async function downgradeForRenewal(order: Pick<TenantBillingOrder, 'id' | 'tenantId'>, periodEnd: Date | null) {
  if (!periodEnd) return null;
  return systemPrisma.tenantPlanChange.findFirst({
    where: {
      tenantId: order.tenantId, orderId: order.id, amountArs: 0, toPlanCode: 'ESSENTIAL_MONTHLY', periodEnd,
      OR: [{ status: 'APPLIED' }, { status: 'FAILED', rebillRefundId: 'CANCELLING_DOWNGRADE' }],
    },
    orderBy: { createdAt: 'desc' },
  });
}

// Qué plan pagó esta renovación. Rebill cobra el plan en el que está la suscripción, y ese plan solo lo
// cambia Gymhour (suba, baja programada o su cancelación). Se acredita lo que Rebill cobró, siempre que:
// - la suscripción esté hoy en un plan de Gymhour (nombre, precio y frecuencia del catálogo), y
// - el importe cobrado sea el precio del plan de la orden, el de la baja de este período o el del plan
//   actual de la suscripción.
// Así una baja, su cancelación o un cambio que se cruzó con el cobro nunca dejan una renovación sin acreditar,
// y un precio que no es del catálogo nunca se acredita.
function chargedPlan(order: TenantBillingOrder, downgradeTarget: PlanTerms | null, subscription: RebillSubscription, payment: RebillPayment) {
  const own: PlanTerms = { code: order.planCode, amountArs: order.amountArs, months: order.months };
  const isOn = (plan: PlanTerms) => rebillSubscriptionMatchesOrder(subscription, { planCode: plan.code, amountArs: plan.amountArs, months: plan.months });
  const current = [own, ...BILLING_CATALOG].find(isOn);
  if (!current) return { charged: null, isOn };
  const charged = [own, downgradeTarget, current].find(plan => plan && plan.amountArs === payment.amount) ?? null;
  return { charged: charged && { code: charged.code, amountArs: charged.amountArs, months: charged.months }, isOn };
}

// Un cobro rechazado se avisa una sola vez por período, aunque Rebill reintente varias veces.
async function notifyFailureOncePerPeriod(order: TenantBillingOrder): Promise<void> {
  if (!order.paidUntil || order.failureNotifiedUntil?.getTime() === order.paidUntil.getTime()) return;
  await systemPrisma.tenantBillingOrder.update({ where: { id: order.id }, data: { failureNotifiedUntil: order.paidUntil } });
  const tenant = await systemPrisma.tenant.findUnique({ where: { id: order.tenantId }, select: { billingGraceUntil: true } });
  notifyPaymentFailed(order.tenantId, tenant?.billingGraceUntil ?? null);
}

// Un pago de la suscripción con tarjeta de una orden ya pagada. Si está aprobado, extiende el acceso un
// período con el plan que Rebill cobró, y deja resuelta la baja programada para este período.
export async function processRenewalPayment(
  order: TenantBillingOrder, payment: RebillPayment, options: { subscription?: RebillSubscription } = {},
): Promise<RenewalResult> {
  const subscriptionId = order.rebillSubscriptionId;
  if (order.status !== 'PAID' || !subscriptionId || order.rebillPaymentId === payment.id) return 'NOT_A_RENEWAL';
  if (payment.subscriptionId && payment.subscriptionId !== subscriptionId) return 'MISMATCH';
  // Un cobro rechazado no se aprueba después: Rebill reintenta con un pago nuevo.
  if (payment.status === 'rejected') {
    await notifyFailureOncePerPeriod(order);
    return 'REJECTED';
  }
  if (payment.status !== 'approved') return 'NOT_APPROVED';
  if (await systemPrisma.rebillProcessedPayment.findUnique({ where: { paymentId: payment.id } })) return 'ALREADY_PROCESSED';

  const tenant = await systemPrisma.tenant.findUnique({ where: { id: order.tenantId }, select: { paidUntil: true } });
  const downgrade = await downgradeForRenewal(order, tenant?.paidUntil ?? null);
  const downgradeTarget = downgrade ? BILLING_CATALOG.find(plan => plan.code === downgrade.toPlanCode) ?? null : null;
  const subscription = options.subscription ?? await fetchRebillSubscription(subscriptionId);
  const { charged, isOn } = chargedPlan(order, downgradeTarget, subscription, payment);
  if (!charged || subscription.id !== subscriptionId
    || (subscription.orderId && subscription.orderId !== order.id)
    || payment.currency !== 'ARS' || !Number.isFinite(payment.createdAt.getTime())) {
    console.error('[rebill] la renovación no coincide con la orden', {
      orderId: order.id, paymentId: payment.id, subscriptionId, amount: payment.amount, orderPlan: order.planCode,
    });
    return 'MISMATCH';
  }

  try {
    const renewedUntil = await systemPrisma.$transaction(async tx => {
      // Primero se reserva el pago: si el webhook y la conciliación lo procesan a la vez, el segundo
      // falla acá (clave única) y el acceso no se extiende dos veces.
      await tx.rebillProcessedPayment.create({ data: { paymentId: payment.id } });
      const current = await tx.tenant.findUniqueOrThrow({ where: { id: order.tenantId } });
      const start = current.paidUntil && current.paidUntil > payment.createdAt ? current.paidUntil : payment.createdAt;
      const paidUntil = paidUntilFromPurchase(start, charged.months);
      await tx.tenant.update({ where: { id: order.tenantId }, data: { paidUntil, billingGraceUntil: cardGraceUntil(paidUntil) } });
      await tx.tenantBillingOrder.update({ where: { id: order.id }, data: {
        currentPeriodStart: start, paidUntil, rebillLatestPaymentId: payment.id,
        planCode: charged.code, amountArs: charged.amountArs, months: charged.months,
      } });
      if (downgrade && downgradeTarget) {
        if (charged.code === downgradeTarget.code) {
          // Se cobró Esencial: la baja quedó aplicada con esta renovación (también si se estaba cancelando
          // y la cancelación no llegó a Rebill antes del cobro).
          await tx.tenantPlanChange.updateMany({ where: { id: downgrade.id }, data: {
            status: 'APPLIED', rebillRefundId: null, appliedAt: downgrade.appliedAt ?? new Date(),
          } });
        } else if (isOn(downgradeTarget)) {
          // Se cobró Pro, pero Rebill ya pasó a Esencial (el cambio se cruzó con el cobro): la baja, o su
          // cancelación pendiente, sigue para el período siguiente.
          await tx.tenantPlanChange.updateMany({ where: { id: downgrade.id }, data: { periodEnd: paidUntil } });
        } else {
          // Se cobró Pro y Rebill sigue en Pro: la baja no se aplicó.
          await tx.tenantPlanChange.updateMany({ where: { id: downgrade.id }, data: {
            status: 'FAILED', rebillRefundId: 'CANCELLED_DOWNGRADE',
          } });
        }
      }
      return paidUntil;
    });
    notifyRenewal(order.tenantId, renewedUntil);
    trackMembershipPayment({ tenantId: order.tenantId, paymentId: payment.id, amountArs: payment.amount, renewal: true });
    return 'RENEWED';
  } catch (error) {
    if (isUniqueError(error)) return 'ALREADY_PROCESSED';
    throw error;
  }
}

// --- Transferencias ---

// Estados de un pago de Rebill que ya no se van a aprobar (la transferencia venció, se rechazó o se anuló).
export const TRANSFER_FAILED_STATUSES = new Set([
  'rejected', 'cancelled', 'canceled', 'expired', 'failed', 'declined', 'error', 'voided', 'refunded', 'chargeback',
]);

// La transferencia guardada en la orden no se completó: se libera la orden para que el admin genere otra.
export async function releaseFailedTransfer(orderId: string, paymentId: string): Promise<boolean> {
  const released = await systemPrisma.tenantBillingOrder.updateMany({
    where: { id: orderId, method: 'TRANSFER', status: 'PENDING', rebillPaymentId: paymentId }, data: { rebillPaymentId: null },
  });
  return released.count > 0;
}

// El pago único es de esta orden: Rebill lo tiene con la referencia de la orden, el importe y la moneda.
// El estado se valida aparte. Quién pagó no cuenta: la referencia de la orden es lo que identifica el pago,
// y solo puede acreditar la orden que nombra.
export function transferPaymentBelongsToOrder(order: TenantBillingOrder, payment: RebillPayment): boolean {
  return order.method === 'TRANSFER' && payment.orderId === order.id && !payment.subscriptionId
    && payment.amount === order.amountArs && payment.currency === 'ARS' && Number.isFinite(payment.createdAt.getTime());
}

// Acredita una transferencia aprobada. El período empieza con el pago; si el gimnasio ya tenía acceso
// pago más allá de esa fecha (por ejemplo, pagó dos órdenes), se suma al final y nunca se acorta.
export async function creditTransferOrder(
  order: TenantBillingOrder, payment: RebillPayment,
): Promise<{ credited: boolean; paidUntil: Date | null }> {
  const result = await systemPrisma.$transaction(async tx => {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: order.tenantId } });
    const start = tenant.paidUntil && tenant.paidUntil > payment.createdAt ? tenant.paidUntil : payment.createdAt;
    const paidUntil = paidUntilFromPurchase(start, order.months);
    const changed = await tx.tenantBillingOrder.updateMany({ where: { id: order.id, status: 'PENDING' }, data: {
      status: 'PAID', rebillPaymentId: payment.id, currentPeriodStart: start, paidAt: payment.createdAt, paidUntil,
    } });
    if (!changed.count) return { credited: false, paidUntil: null };
    await tx.rebillProcessedPayment.create({ data: { paymentId: payment.id } });
    const updated = await tx.tenant.updateMany({ where: { id: order.tenantId, billingCreditArs: { gte: order.creditUsedArs } },
      data: { paidUntil, billingExempt: false, billingCreditArs: { decrement: order.creditUsedArs } } });
    if (!updated.count) throw new Error('BILLING_CREDIT_CHANGED');
    return { credited: true, paidUntil };
  });
  if (result.credited && result.paidUntil) {
    notifyPurchaseConfirmed(order.tenantId, order.planCode, result.paidUntil);
    trackMembershipPayment({ tenantId: order.tenantId, paymentId: payment.id, amountArs: payment.amount, renewal: false });
  }
  return result;
}
