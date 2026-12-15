import type { TenantBillingOrder, TenantPlanChange } from '@prisma/client';
import {
  applyChange, completeDowngradeCancellation, confirmPaidPlanChangePayment, scheduleDowngrade,
} from '../controllers/billingChange.Controller.js';
import { systemPrisma } from '../models/Prisma.js';
import {
  fetchRebillPayment, fetchRebillSubscription, listRebillPaymentsSince, pickRebillPaymentByMetadata, searchRebillPaymentIds,
  type RebillPaymentRecord,
} from './rebill.service.js';
import {
  TRANSFER_FAILED_STATUSES, creditTransferOrder, processRenewalPayment, releaseFailedTransfer, transferPaymentBelongsToOrder,
} from './rebillPayments.service.js';
import { recordUnlinkedPayment, resolveUnlinkedSubscription } from './rebillOrphans.service.js';
import { isTerminalSubscriptionStatus } from './tenantSubscription.service.js';

// Conciliación diaria de los pagos de Rebill. Es la red de seguridad para los avisos (webhooks) que no
// llegaron: Rebill cobró, pero Gymhour no se enteró y el gimnasio quedaría bloqueado aunque pagó.
// Consulta a Rebill y acredita lo que falte, con la misma lógica que el webhook, así que es idempotente.
// Corre en scripts/dailyCron.ts y en GET /cron/nightly, antes de las tareas de cada gimnasio. Ver BILLING_REBILL.md.

const DAY_MS = 24 * 60 * 60 * 1000;
// Una suscripción se revisa si vence en los próximos 3 días o ya venció: recién ahí puede haber una renovación.
const RENEWAL_WINDOW_MS = 3 * DAY_MS;
// Transferencias y compras con tarjeta iniciadas en las últimas 2 semanas que siguen sin acreditar.
const PENDING_WINDOW_MS = 14 * DAY_MS;
// Cobros sin vincular que se siguen revisando. Los más viejos quedan solo para el backoffice.
const ORPHAN_WINDOW_MS = 60 * DAY_MS;

export const isRebillConfigured = () => Boolean(process.env.REBILL_SECRET_KEY);

// --- Suscripciones con tarjeta ---

// Sincroniza el estado de la suscripción y acredita las renovaciones aprobadas que no llegaron por aviso.
export async function reconcileCardSubscription(order: TenantBillingOrder): Promise<{ renewed: number; statusChanged: boolean }> {
  const subscriptionId = order.rebillSubscriptionId;
  if (!subscriptionId || !order.rebillPaymentId) return { renewed: 0, statusChanged: false };
  const subscription = await fetchRebillSubscription(subscriptionId);
  if (subscription.id !== subscriptionId) throw new Error('REBILL_SUBSCRIPTION_MISMATCH');

  let statusChanged = false;
  if (subscription.status && subscription.status !== (order.rebillSubscriptionStatus || 'active')) {
    await systemPrisma.tenantBillingOrder.update({ where: { id: order.id }, data: {
      rebillSubscriptionStatus: subscription.status.slice(0, 40),
    } });
    statusChanged = true;
  }

  // Rebill no tiene una búsqueda por suscripción en la API que usa Gymhour: se buscan los pagos del
  // cliente por el email con que se pagó la suscripción (el del primer pago) y se queda con los de esta.
  const first = await fetchRebillPayment(order.rebillPaymentId);
  if (!first.customerEmail) return { renewed: 0, statusChanged };
  const candidates = (await searchRebillPaymentIds(first.customerEmail))
    .filter(item => item.id !== order.rebillPaymentId && (!item.subscriptionId || item.subscriptionId === subscriptionId));
  if (!candidates.length) return { renewed: 0, statusChanged };
  const processed = new Set((await systemPrisma.rebillProcessedPayment.findMany({
    where: { paymentId: { in: candidates.map(item => item.id) } }, select: { paymentId: true },
  })).map(item => item.paymentId));

  const payments = [];
  for (const candidate of candidates) {
    if (processed.has(candidate.id)) continue;
    const payment = await fetchRebillPayment(candidate.id);
    // Se vuelve a consultar cada pago: solo cuentan los que Rebill confirma de esta suscripción.
    if (payment.id === candidate.id && payment.subscriptionId === subscriptionId && Number.isFinite(payment.createdAt.getTime())
      && ['approved', 'rejected'].includes(payment.status)) payments.push(payment);
  }
  payments.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  let renewed = 0;
  for (const payment of payments) {
    // Cada renovación cambia el período de la orden (y el plan, si había una baja): se relee antes de cada pago.
    const current = await systemPrisma.tenantBillingOrder.findUniqueOrThrow({ where: { id: order.id } });
    const periodStart = current.currentPeriodStart ?? current.paidAt;
    // Una renovación nueva es posterior al inicio del período vigente. Un pago anterior sin acreditar no
    // se suma solo: queda en el log para revisarlo.
    if (payment.status === 'approved' && periodStart && payment.createdAt <= periodStart) {
      console.error('[rebill:cron] pago aprobado sin acreditar, anterior al período vigente', { orderId: order.id, paymentId: payment.id });
      continue;
    }
    // Un rechazo solo se avisa si es de la renovación en curso, no de un período ya resuelto.
    if (payment.status === 'rejected'
      && (!current.paidUntil || payment.createdAt.getTime() < current.paidUntil.getTime() - RENEWAL_WINDOW_MS)) continue;
    const result = await processRenewalPayment(current, payment, { subscription });
    if (result === 'RENEWED') renewed += 1;
    if (result === 'MISMATCH') {
      console.error('[rebill:cron] renovación sin acreditar', { orderId: order.id, paymentId: payment.id, result });
    }
  }
  return { renewed, statusChanged };
}

// --- Transferencias ---

// Una transferencia pendiente cuyo pago Rebill ya aprobó, pero que no se acreditó (el webhook no llegó y el
// admin cerró la página). Se busca por la referencia de la orden entre los pagos recientes de Rebill.
export async function reconcileTransferOrder(order: TenantBillingOrder, recent: RebillPaymentRecord[]): Promise<boolean> {
  const paymentId = pickRebillPaymentByMetadata(recent, 'gymhourOrderId', order.id);
  if (paymentId) {
    const payment = await fetchRebillPayment(paymentId);
    if (payment.id === paymentId && payment.status === 'approved' && transferPaymentBelongsToOrder(order, payment)) {
      return (await creditTransferOrder(order, payment)).credited;
    }
  }
  // Sin pago aprobado: si la transferencia guardada venció o se rechazó, la orden queda libre para otra.
  if (order.rebillPaymentId) {
    const stored = await fetchRebillPayment(order.rebillPaymentId);
    if (TRANSFER_FAILED_STATUSES.has(stored.status)) await releaseFailedTransfer(order.id, order.rebillPaymentId);
  }
  return false;
}

// --- Cambios de plan pagados ---

// Un ajuste proporcional pagado que no se aplicó: el pago no llegó por aviso, o se confirmó pero falló
// el cambio de plan en Rebill. Se reintenta con la misma lógica que la confirmación del navegador.
export async function reconcilePlanChange(change: TenantPlanChange, recent: RebillPaymentRecord[]): Promise<boolean> {
  if (change.status === 'PAYMENT_CONFIRMED') {
    await applyChange(change.id, change.tenantId);
    return true;
  }
  const paymentId = pickRebillPaymentByMetadata(recent, 'gymhourPlanChangeId', change.id);
  if (!paymentId) return false;
  const payment = await fetchRebillPayment(paymentId);
  if (payment.id !== paymentId || payment.status !== 'approved') return false;
  await confirmPaidPlanChangePayment(change.id, paymentId);
  return true;
}

// --- Compras con tarjeta sin confirmar ---

// Cobros de suscripciones posteriores a una compra con tarjeta pendiente que no llegaron ni por el navegador
// ni por aviso. Los que no son de ninguna suscripción vinculada se guardan como pagos sin vincular, y el
// paso siguiente los vincula a la orden que nombra su plan.
export async function recordMissedCardPayments(recent: RebillPaymentRecord[], since: Date): Promise<number> {
  let found = 0;
  for (const candidate of recent) {
    if (!candidate.subscriptionId || candidate.status !== 'approved' || (candidate.createdAt && candidate.createdAt < since)) continue;
    if (await systemPrisma.rebillProcessedPayment.findUnique({ where: { paymentId: candidate.id } })) continue;
    if (await systemPrisma.rebillUnlinkedPayment.findUnique({ where: { paymentId: candidate.id } })) continue;
    if (await systemPrisma.tenantBillingOrder.findUnique({ where: { rebillSubscriptionId: candidate.subscriptionId } })) continue;
    const payment = await fetchRebillPayment(candidate.id);
    if (payment.id !== candidate.id || payment.status !== 'approved' || !payment.subscriptionId
      || !Number.isFinite(payment.createdAt.getTime()) || payment.createdAt < since) continue;
    await recordUnlinkedPayment(payment, payment.subscriptionId);
    found += 1;
  }
  return found;
}

// --- Bajas a Esencial a medio hacer ---

// Una baja confirmada por el admin que no se terminó de programar en Rebill (PENDING), o una cancelación de
// baja que quedó a mitad de camino (CANCELLING_DOWNGRADE). Se reintentan antes de la renovación para que
// Rebill cobre el plan que eligió el admin. Si la renovación llega antes, se acredita lo que Rebill cobró.
export async function reconcileDowngrade(change: TenantPlanChange): Promise<'SCHEDULED' | 'CANCELLED' | 'NOT_AVAILABLE'> {
  if (change.status === 'PENDING') {
    try {
      await scheduleDowngrade(change.id, change.tenantId);
      return 'SCHEDULED';
    } catch (error) {
      // Ya no corresponde (por ejemplo, el gimnasio superó los 100 socios): no es un error de cobro.
      if ((error as Error).message === 'DOWNGRADE_NOT_AVAILABLE') return 'NOT_AVAILABLE';
      throw error;
    }
  }
  const order = await systemPrisma.tenantBillingOrder.findFirst({ where: { id: change.orderId, tenantId: change.tenantId, status: 'PAID' } });
  if (!order) return 'NOT_AVAILABLE';
  await completeDowngradeCancellation(change.id, order);
  return 'CANCELLED';
}

export async function runRebillMaintenance(now = new Date()) {
  const result = {
    renovacionesAcreditadas: 0, suscripcionesActualizadas: 0, transferenciasAcreditadas: 0,
    cambiosDePlanAplicados: 0, bajasProgramadas: 0, bajasCanceladas: 0,
    suscripcionesVinculadas: 0, suscripcionesCanceladas: 0, suscripcionesParaRevisar: 0, errores: [] as string[],
  };
  if (!isRebillConfigured()) return result;
  const fail = (scope: string, error: unknown) => {
    result.errores.push(`${scope}: ${(error as Error).message}`);
    console.error('[rebill:cron]', scope, error);
  };

  // 1) Bajas a medio hacer, antes de mirar las renovaciones: así Rebill cobra el plan que eligió el admin.
  // Se dejan las que vencen en menos de 15 minutos: la renovación puede estar en curso.
  const downgrades = await systemPrisma.tenantPlanChange.findMany({ where: {
    amountArs: 0, toPlanCode: 'ESSENTIAL_MONTHLY', periodEnd: { gt: new Date(now.getTime() + 15 * 60_000) },
    OR: [{ status: 'PENDING' }, { status: 'FAILED', rebillRefundId: 'CANCELLING_DOWNGRADE' }],
  } });
  for (const change of downgrades) {
    try {
      const outcome = await reconcileDowngrade(change);
      if (outcome === 'SCHEDULED') result.bajasProgramadas += 1;
      if (outcome === 'CANCELLED') result.bajasCanceladas += 1;
    } catch (error) { fail(`baja ${change.id}`, error); }
  }

  // Compras pendientes de las últimas 2 semanas y ajustes de plan del período en curso (dura como mucho un mes).
  const pendingWindow = { gte: new Date(now.getTime() - PENDING_WINDOW_MS) };
  const [pendingCards, transfers, changes] = await Promise.all([
    systemPrisma.tenantBillingOrder.findMany({ where: { method: 'CARD', status: 'PENDING', createdAt: pendingWindow } }),
    systemPrisma.tenantBillingOrder.findMany({ where: { method: 'TRANSFER', status: 'PENDING', createdAt: pendingWindow } }),
    systemPrisma.tenantPlanChange.findMany({ where: {
      amountArs: { gt: 0 }, status: { in: ['PENDING', 'PAYMENT_CONFIRMED'] }, periodEnd: { gt: now },
    } }),
  ]);
  // Los pagos de Rebill desde la compra o el ajuste pendiente más viejo, buscados una sola vez: cada pago se
  // encuentra por la orden o el cambio que nombra su metadata.
  const searched = [...pendingCards, ...transfers, ...changes.filter(change => change.status === 'PENDING')];
  let recent: RebillPaymentRecord[] | null = null;
  if (searched.length) {
    try {
      recent = await listRebillPaymentsSince(new Date(Math.min(...searched.map(item => item.createdAt.getTime()))));
    } catch (error) { fail('búsqueda de pagos recientes', error); }
  }

  // 2) Compras con tarjeta pendientes cuyo primer pago no llegó por ningún lado.
  if (pendingCards.length && recent) {
    const since = new Date(Math.min(...pendingCards.map(order => order.createdAt.getTime())));
    try { await recordMissedCardPayments(recent, since); } catch (error) { fail('compras con tarjeta pendientes', error); }
  }

  // 3) Suscripciones cobradas sin orden: se vinculan solas si corresponden a una sola compra, se cancelan si
  // sobran (el gimnasio ya tenía otra vigente) o si nadie las vinculó en 7 días.
  const orphans = await systemPrisma.rebillUnlinkedPayment.findMany({
    where: { linkedAt: null, paidAt: { gte: new Date(now.getTime() - ORPHAN_WINDOW_MS) } },
    select: { subscriptionId: true }, orderBy: { paidAt: 'asc' }, take: 500,
  });
  for (const subscriptionId of [...new Set(orphans.map(item => item.subscriptionId))]) {
    try {
      const outcome = await resolveUnlinkedSubscription(subscriptionId, { now, cancelStale: true });
      if (outcome === 'LINKED') result.suscripcionesVinculadas += 1;
      if (outcome === 'DUPLICATE_CANCELLED' || outcome === 'CANCELLED') result.suscripcionesCanceladas += 1;
      if (outcome === 'NEEDS_REVIEW') result.suscripcionesParaRevisar += 1;
    } catch (error) { fail(`suscripción sin vincular ${subscriptionId}`, error); }
  }

  // 4) Suscripciones con tarjeta que vencen pronto, ya vencieron o están en reintento o pausa.
  const orders = (await systemPrisma.tenantBillingOrder.findMany({ where: {
    method: 'CARD', status: 'PAID', rebillSubscriptionId: { not: null }, rebillPaymentId: { not: null },
  } })).filter(order => !isTerminalSubscriptionStatus(order.rebillSubscriptionStatus));
  const tenants = orders.length ? await systemPrisma.tenant.findMany({
    where: { id: { in: [...new Set(orders.map(order => order.tenantId))] } }, select: { id: true, paidUntil: true },
  }) : [];
  const paidUntilByTenant = new Map(tenants.map(tenant => [tenant.id, tenant.paidUntil]));
  for (const order of orders) {
    const paidUntil = paidUntilByTenant.get(order.tenantId) ?? null;
    const due = !paidUntil || paidUntil.getTime() <= now.getTime() + RENEWAL_WINDOW_MS
      || ['retrying', 'paused'].includes(order.rebillSubscriptionStatus ?? '');
    if (!due) continue;
    try {
      const { renewed, statusChanged } = await reconcileCardSubscription(order);
      result.renovacionesAcreditadas += renewed;
      if (statusChanged) result.suscripcionesActualizadas += 1;
    } catch (error) { fail(`suscripción de la orden ${order.id}`, error); }
  }

  // 5) Transferencias pendientes de las últimas 2 semanas.
  for (const order of recent ? transfers : []) {
    try {
      if (await reconcileTransferOrder(order, recent!)) result.transferenciasAcreditadas += 1;
    } catch (error) { fail(`transferencia ${order.id}`, error); }
  }

  // 6) Ajustes de plan pagados (o por pagar) del período en curso. Los ya confirmados no necesitan la búsqueda.
  for (const change of changes) {
    if (change.status === 'PENDING' && !recent) continue;
    try {
      if (await reconcilePlanChange(change, recent ?? [])) result.cambiosDePlanAplicados += 1;
    } catch (error) { fail(`cambio de plan ${change.id}`, error); }
  }
  return result;
}
