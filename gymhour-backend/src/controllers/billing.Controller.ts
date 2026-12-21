import type { Request, Response } from 'express';
import { systemPrisma } from '../models/Prisma.js';
import { BILLING_CATALOG, BILLING_TIERS, billingOfferForActiveStudentCount } from '../services/billingCatalog.service.js';
import { fetchRebillPayment, fetchRebillSubscription, findRebillPaymentIdByMetadata, validRebillSignature, type RebillPayment } from '../services/rebill.service.js';
import {
  TRANSFER_FAILED_STATUSES, creditTransferOrder, processRenewalPayment, releaseFailedTransfer, transferPaymentBelongsToOrder,
} from '../services/rebillPayments.service.js';
import { recordUnlinkedPayment, resolveUnlinkedSubscription, type OrphanResult } from '../services/rebillOrphans.service.js';
import { tenantBillingTier } from '../services/tenantBilling.service.js';
import { tenantPlanAccess } from '../services/planAccess.service.js';
import { activateCardOrder, cardPaymentIsForOrder, ensureRebillOrderPlan, logCardMismatch } from '../services/cardOrder.service.js';
import { notifyPurchaseConfirmed, notifySubscriptionPaused } from '../services/billingNotifications.service.js';
import { cancelTenantSubscriptions, collectAfterCardUpdate, liveSubscriptionOrders } from '../services/tenantSubscription.service.js';
import { trackMembershipPayment } from '../services/metaEvents.service.js';
import { confirmPaidPlanChangePayment } from './billingChange.Controller.js';

const findPlan = (code: unknown) => BILLING_CATALOG.find(plan => plan.code === code);
const latestOrder = (tenantId: number) => systemPrisma.tenantBillingOrder.findFirst({
  where: { tenantId }, orderBy: { createdAt: 'desc' },
});

export async function catalog(req: Request, res: Response): Promise<void> {
  const { activeStudents } = await tenantBillingTier(req.user!.tenantId);
  const offer = billingOfferForActiveStudentCount(activeStudents);
  const tenant = await systemPrisma.tenant.findUniqueOrThrow({ where: { id: req.user!.tenantId } });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ activeStudents, offer, tiers: BILLING_TIERS, plans: offer.kind === 'SELF_SERVICE'
    ? BILLING_CATALOG.filter(plan => activeStudents <= plan.maxUsers).map(plan => ({
      ...plan, cardAvailable: Boolean(process.env.REBILL_PUBLIC_KEY && process.env.REBILL_SECRET_KEY),
      transferAvailable: Boolean(process.env.REBILL_PUBLIC_KEY && process.env.REBILL_SECRET_KEY),
    })) : [],
    rebillPublicKey: process.env.REBILL_PUBLIC_KEY || null,
    billing: await tenantPlanAccess(tenant.id), billingCreditArs: tenant.billingCreditArs,
    order: await latestOrder(tenant.id),
    planChange: await systemPrisma.tenantPlanChange.findFirst({ where: {
      tenantId: tenant.id, periodEnd: { gt: new Date() },
      OR: [
        { status: { in: ['PENDING', 'PAYMENT_CONFIRMED'] } },
        { status: 'FAILED', OR: [{ rebillRefundId: null }, { rebillRefundId: { notIn: ['CANCELLING_DOWNGRADE', 'CANCELLED_DOWNGRADE'] } }] },
      ],
    }, orderBy: { createdAt: 'desc' } }),
  });
}

export async function createOrder(req: Request, res: Response): Promise<void> {
  const plan = findPlan(req.body?.planCode);
  const method = req.body?.method;
  const { activeStudents } = await tenantBillingTier(req.user!.tenantId);
  const offer = billingOfferForActiveStudentCount(activeStudents);
  if (!plan || offer.kind !== 'SELF_SERVICE' || activeStudents > plan.maxUsers
    || !['CARD', 'TRANSFER'].includes(method)) {
    res.status(400).json({ message: 'El plan seleccionado no corresponde a tu gimnasio.' }); return;
  }
  const access = await tenantPlanAccess(req.user!.tenantId);
  if (access.state === 'PAID' && !access.inGrace) {
    res.status(409).json({ message: 'Tu suscripción sigue activa. Elegí el nuevo plan desde Mi suscripción.' }); return;
  }
  if (access.scheduledPlanCode && plan.code !== access.scheduledPlanCode) {
    res.status(409).json({ message: 'Tenés un cambio a Esencial programado. La próxima cuota corresponde a ese plan.' }); return;
  }
  const tenantCredit = await systemPrisma.tenant.findUniqueOrThrow({ where: { id: req.user!.tenantId }, select: { billingCreditArs: true } });
  if (method === 'CARD' && tenantCredit.billingCreditArs > 0) {
    res.status(409).json({ message: 'Tenés saldo a favor de una transferencia. Usalo en la próxima cuota por transferencia antes de activar la tarjeta.' }); return;
  }
  if (method === 'TRANSFER' && (!process.env.REBILL_PUBLIC_KEY || !process.env.REBILL_SECRET_KEY)) {
    res.status(503).json({ message: 'El pago por transferencia todavía no está configurado en Rebill.' }); return;
  }
  if (method === 'CARD' && (!process.env.REBILL_PUBLIC_KEY || !process.env.REBILL_SECRET_KEY)) {
    res.status(503).json({ message: 'El pago con tarjeta todavía no está configurado.' }); return;
  }
  const hasLiveSubscription = (await liveSubscriptionOrders(req.user!.tenantId)).length > 0;
  if (hasLiveSubscription && req.body?.replaceSubscription !== true) {
    res.status(409).json({ code: 'SUBSCRIPTION_RECOVERY_REQUIRED',
      message: 'Este gimnasio tiene una suscripción con tarjeta. Actualizá la tarjeta o confirmá que querés reemplazarla.' });
    return;
  }
  // Se cancela antes de iniciar el pago nuevo para que no queden dos débitos activos.
  if (hasLiveSubscription) {
    try { await cancelTenantSubscriptions(req.user!.tenantId, 'Reemplazada por una nueva compra', req.user!.email); }
    catch { res.status(503).json({ message: 'No pudimos cancelar la suscripción anterior. Intentá de nuevo.' }); return; }
  }
  const tenant = await systemPrisma.tenant.findUniqueOrThrow({ where: { id: req.user!.tenantId } });
  const creditUsedArs = method === 'TRANSFER' ? Math.min(tenant.billingCreditArs, plan.amountArs - 1) : 0;
  // Se retoma la compra pendiente del mismo plan solo si el importe sigue siendo el mismo: si cambió el precio
  // o el saldo a favor, se cobra el importe de hoy con una orden nueva.
  const pending = await systemPrisma.tenantBillingOrder.findFirst({ where: {
    tenantId: req.user!.tenantId, status: 'PENDING', method, planCode: plan.code,
    amountArs: plan.amountArs - creditUsedArs, creditUsedArs, months: plan.months,
    ...(method === 'TRANSFER' ? { rebillPaymentId: null } : {}),
  }, orderBy: { createdAt: 'desc' } });
  const order = pending ?? await systemPrisma.tenantBillingOrder.create({ data: {
    tenantId: req.user!.tenantId, planCode: plan.code, method,
    amountArs: plan.amountArs - creditUsedArs, creditUsedArs, months: plan.months,
  } });
  // Con tarjeta, el checkout cobra con un plan propio de esta orden: la suscripción queda vinculada a la orden
  // por su ID, pague el admin con el email que pague.
  let planId: string | null = null;
  if (method === 'CARD') {
    try { planId = await ensureRebillOrderPlan(order, plan, tenant.name); }
    catch (error) {
      console.error('[billing/orders] plan de Rebill de la orden', order.id, error);
      res.status(503).json({ message: 'No pudimos preparar la suscripción en Rebill. Intentá de nuevo.' }); return;
    }
  }
  res.status(pending ? 200 : 201).json({ order: { ...order, rebillPlanId: planId ?? order.rebillPlanId }, planId });
}

// El navegador confirma una suscripción que no se puede vincular a esta orden. Si Rebill la cobró, se guarda
// como pago sin vincular y se resuelve: se vincula sola a la orden que le corresponde, se cancela si sobra
// (el gimnasio ya tenía otra vigente) o queda para el backoffice. Así nunca queda cobrando sin dar acceso.
async function settleUnconfirmedSubscription(payment: RebillPayment, subscriptionId: string): Promise<OrphanResult> {
  if (payment.status !== 'approved' || payment.subscriptionId !== subscriptionId) return 'NOTHING';
  if (await systemPrisma.tenantBillingOrder.findUnique({ where: { rebillSubscriptionId: subscriptionId } })) return 'NOTHING';
  await recordUnlinkedPayment(payment, subscriptionId);
  try {
    return await resolveUnlinkedSubscription(subscriptionId);
  } catch (error) {
    console.error('[billing/confirm-card] suscripción sin vincular', subscriptionId, error);
    return 'NEEDS_REVIEW';
  }
}

const DUPLICATE_MESSAGE = 'Tu suscripción ya estaba activa, así que cancelamos la repetida para que no se vuelva a cobrar. Escribinos para devolverte ese cobro.';

export async function confirmCard(req: Request, res: Response): Promise<void> {
  const order = await systemPrisma.tenantBillingOrder.findFirst({ where: {
    id: req.params.id, tenantId: req.user!.tenantId, method: 'CARD',
  } });
  if (!order) { res.status(404).json({ message: 'Pago no encontrado.' }); return; }
  const paymentId = String(req.body?.paymentId ?? '');
  const subscriptionId = String(req.body?.subscriptionId ?? '');
  if (!/^(test_)?pay_[\w-]+$/.test(paymentId) || !/^(test_)?sub_[\w-]+$/.test(subscriptionId)) {
    res.status(400).json({ message: 'Identificadores de pago inválidos.' }); return;
  }
  if (order.status === 'PAID' && order.rebillPaymentId === paymentId && order.rebillSubscriptionId === subscriptionId) {
    res.json({ paidUntil: order.paidUntil }); return;
  }
  if (order.status !== 'PENDING') {
    // La compra ya se confirmó con otra suscripción: si el admin volvió a pagar, la segunda sobra.
    if (order.status === 'PAID' && order.rebillSubscriptionId !== subscriptionId
      && await settleUnconfirmedSubscription(await fetchRebillPayment(paymentId), subscriptionId) === 'DUPLICATE_CANCELLED') {
      res.status(409).json({ code: 'DUPLICATE_SUBSCRIPTION', message: DUPLICATE_MESSAGE }); return;
    }
    res.status(409).json({ message: 'Esta solicitud ya fue procesada.' }); return;
  }
  const [payment, subscription] = await Promise.all([
    fetchRebillPayment(paymentId), fetchRebillSubscription(subscriptionId),
  ]);
  // Se habilita si Rebill confirma el cobro con el plan propio de esta orden. El email con que se pagó no cuenta.
  if (payment.id !== paymentId || subscription.id !== subscriptionId || !cardPaymentIsForOrder(order, payment, subscription)) {
    if (payment.id === paymentId && subscription.id === subscriptionId) logCardMismatch('billing/confirm-card', order, payment, subscription);
    const outcome = payment.id === paymentId ? await settleUnconfirmedSubscription(payment, subscriptionId) : 'NOTHING';
    if (outcome === 'LINKED') {
      // Le correspondía otra compra pendiente del gimnasio: quedó vinculada a esa.
      const tenant = await systemPrisma.tenant.findUnique({ where: { id: order.tenantId }, select: { paidUntil: true } });
      res.json({ paidUntil: tenant?.paidUntil ?? null }); return;
    }
    if (outcome === 'DUPLICATE_CANCELLED') { res.status(409).json({ code: 'DUPLICATE_SUBSCRIPTION', message: DUPLICATE_MESSAGE }); return; }
    if (outcome === 'NEEDS_REVIEW') {
      res.status(409).json({ code: 'PAYMENT_NEEDS_REVIEW',
        message: 'Rebill cobró el pago, pero no pudimos asociarlo a tu compra. No vuelvas a pagar: lo revisamos y habilitamos tu acceso.' });
      return;
    }
    res.status(409).json({ message: 'Rebill no confirmó este pago para el plan y la cuenta seleccionados.' }); return;
  }
  const { activated, paidUntil } = await systemPrisma.$transaction(tx => activateCardOrder(tx, order, payment, subscription));
  if (activated) {
    notifyPurchaseConfirmed(order.tenantId, order.planCode, paidUntil);
    trackMembershipPayment({ tenantId: order.tenantId, paymentId: payment.id, amountArs: payment.amount, renewal: false });
  }
  res.json({ paidUntil });
}

export async function confirmTransfer(req: Request, res: Response): Promise<void> {
  const order = await systemPrisma.tenantBillingOrder.findFirst({ where: {
    id: req.params.id, tenantId: req.user!.tenantId, method: 'TRANSFER',
  } });
  if (!order) { res.status(404).json({ message: 'Pago no encontrado.' }); return; }
  let paymentId = String(req.body?.paymentId ?? order.rebillPaymentId ?? '');
  if (!paymentId && order.status === 'PENDING') {
    try { paymentId = await findRebillPaymentIdByMetadata('gymhourOrderId', order.id, order.createdAt) ?? ''; }
    catch { res.status(503).json({ message: 'No pudimos consultar Rebill. Intentá de nuevo en unos minutos.' }); return; }
    if (!paymentId) {
      res.status(202).json({ status: 'PENDING', message: 'Todavía no recibimos la transferencia. Si ya la hiciste, puede demorar unos minutos.' });
      return;
    }
  }
  if (!/^(test_)?pay_[\w-]+$/.test(paymentId)) {
    res.status(400).json({ message: 'Identificador de pago inválido.' }); return;
  }
  if (order.status === 'PAID' && order.rebillPaymentId === paymentId) {
    res.json({ paidUntil: order.paidUntil }); return;
  }
  if (order.status !== 'PENDING' || (order.rebillPaymentId && order.rebillPaymentId !== paymentId)) {
    res.status(409).json({ message: 'Esta solicitud ya fue procesada.' }); return;
  }
  const payment = await fetchRebillPayment(paymentId);
  if (payment.id !== paymentId || !transferPaymentBelongsToOrder(order, payment)) {
    res.status(409).json({ message: 'Rebill no confirmó este pago para la cuenta y el período seleccionados.' }); return;
  }
  let credited = payment;
  if (payment.status !== 'approved') {
    // El admin puede haber generado otra transferencia para la misma orden y pagado esa.
    const approvedId = await findRebillPaymentIdByMetadata('gymhourOrderId', order.id, order.createdAt).catch(() => null);
    const other = approvedId && approvedId !== paymentId ? await fetchRebillPayment(approvedId) : null;
    if (other?.id === approvedId && other.status === 'approved' && transferPaymentBelongsToOrder(order, other)) {
      credited = other;
    } else if (TRANSFER_FAILED_STATUSES.has(payment.status)) {
      // Venció o se rechazó: se libera la orden para que el admin genere una transferencia nueva.
      await releaseFailedTransfer(order.id, paymentId);
      res.status(409).json({ code: 'TRANSFER_NOT_COMPLETED',
        message: 'La transferencia no se completó en Rebill (venció o fue rechazada). Generá una nueva para pagar.' });
      return;
    } else {
      await systemPrisma.tenantBillingOrder.updateMany({ where: { id: order.id, status: 'PENDING', rebillPaymentId: null },
        data: { rebillPaymentId: paymentId } });
      res.status(202).json({ status: 'PENDING', message: 'La transferencia sigue pendiente de acreditación en Rebill.' }); return;
    }
  }
  const { paidUntil } = await creditTransferOrder(order, credited);
  // Si el webhook o la conciliación la acreditaron justo antes, se informa el vencimiento que quedó.
  const current = paidUntil ?? (await systemPrisma.tenantBillingOrder.findUnique({ where: { id: order.id } }))?.paidUntil ?? null;
  res.json({ paidUntil: current });
}

// Una transferencia aprobada que avisa Rebill. Se acredita a la orden pendiente que nombra su referencia,
// si el importe es el de la orden.
async function creditTransferFromWebhook(payment: RebillPayment): Promise<void> {
  const order = payment.orderId ? await systemPrisma.tenantBillingOrder.findUnique({ where: { id: payment.orderId } }) : null;
  if (!order || order.status !== 'PENDING' || !transferPaymentBelongsToOrder(order, payment)) return;
  await creditTransferOrder(order, payment);
}

async function recordWebhookEvent(logId: string, event: string): Promise<void> {
  try {
    await systemPrisma.rebillWebhookEvent.create({ data: { logId, event } });
  } catch (error) {
    // El mismo aviso procesado dos veces a la vez: ya quedó registrado.
    if ((error as { code?: string } | null)?.code !== 'P2002') throw error;
  }
}

export async function rebillWebhook(req: Request & { rawBody?: Buffer }, res: Response): Promise<void> {
  if (!validRebillSignature(req.rawBody, req.headers['x-rebill-signature'])) {
    res.status(401).end(); return;
  }
  const event = req.body?.webhook?.event;
  const logId = req.body?.webhook?.logId;
  if (typeof logId !== 'string' || logId.length > 100 || typeof event !== 'string') {
    res.status(400).end(); return;
  }
  if (await systemPrisma.rebillWebhookEvent.findUnique({ where: { logId } })) { res.status(204).end(); return; }
  const bodySubscriptionId = req.body?.data?.subscriptionId;
  const paymentId = req.body?.data?.payment?.id ?? req.body?.data?.id;
  if (event === 'subscription.updated' && typeof req.body?.data?.id === 'string') {
    const order = await systemPrisma.tenantBillingOrder.findUnique({ where: { rebillSubscriptionId: req.body.data.id } });
    // Un cambio de tarjeta no cambia el estado. Si este cobro falla, responde 500 y Rebill reintenta.
    if (req.body.data.cardUpdated === true) {
      if (order) await collectAfterCardUpdate(order);
      await systemPrisma.rebillWebhookEvent.create({ data: { logId, event } });
      res.status(204).end(); return;
    }
    const status = String(req.body.data.status ?? '').slice(0, 40);
    const processed = await systemPrisma.$transaction(async tx => {
      if (await tx.rebillWebhookEvent.findUnique({ where: { logId } })) return false;
      await tx.tenantBillingOrder.updateMany({ where: { rebillSubscriptionId: req.body.data.id },
        data: { rebillSubscriptionStatus: status } });
      if (order && ['paused', 'cancelled', 'finished'].includes(status)) {
        await tx.tenant.update({ where: { id: order.tenantId }, data: { billingGraceUntil: null } });
      }
      await tx.rebillWebhookEvent.create({ data: { logId, event } });
      return true;
    });
    // Una pausa que pidió Gymhour al suspender el gimnasio no se avisa como falta de pago.
    if (processed && order && status === 'paused' && order.rebillSubscriptionStatus !== 'paused' && !order.pausedBySuspensionAt) {
      const tenant = await systemPrisma.tenant.findUnique({ where: { id: order.tenantId }, select: { status: true } });
      if (tenant?.status === 'ACTIVE') notifySubscriptionPaused(order.tenantId);
    }
    res.status(204).end(); return;
  }
  if (['payment.created', 'payment.updated'].includes(event) && typeof paymentId === 'string') {
    // Si falla la consulta a Rebill, responde 500 y Rebill reintenta: el pago no se pierde.
    const payment = await fetchRebillPayment(paymentId);
    if (payment.id !== paymentId) { res.status(409).end(); return; }
    // La suscripción sale del pago que devuelve la API; el cuerpo del aviso solo la completa si falta.
    const subscriptionId = payment.subscriptionId ?? (typeof bodySubscriptionId === 'string' ? bodySubscriptionId : null);
    if (subscriptionId) {
      const order = await systemPrisma.tenantBillingOrder.findUnique({ where: { rebillSubscriptionId: subscriptionId } });
      if (order) {
        // Renovación: se procesa con payment.created y con payment.updated, porque Rebill puede crear el
        // cobro pendiente y aprobarlo después. Si igual se pierde, la conciliación diaria lo acredita.
        const result = await processRenewalPayment(order, payment);
        if (result === 'MISMATCH') { res.status(409).end(); return; }
      } else {
        await recordUnlinkedPayment(payment, subscriptionId);
        // Se intenta vincular sola (el navegador se cerró antes de confirmar) o cancelar si sobra. Si falla,
        // el pago ya quedó guardado y la conciliación diaria lo vuelve a intentar.
        await resolveUnlinkedSubscription(subscriptionId)
          .catch(error => console.error('[billing/webhook] suscripción sin vincular', subscriptionId, error));
      }
    } else if (payment.status === 'approved' && payment.changeId) {
      await confirmPaidPlanChangePayment(payment.changeId, paymentId);
    } else if (payment.status === 'approved' && payment.orderId) {
      await creditTransferFromWebhook(payment);
    } else if (payment.orderId && TRANSFER_FAILED_STATUSES.has(payment.status)) {
      // La transferencia venció o se rechazó: la orden queda libre para generar otra.
      await releaseFailedTransfer(payment.orderId, payment.id);
    }
  }
  await recordWebhookEvent(logId, event);
  res.status(204).end();
}
