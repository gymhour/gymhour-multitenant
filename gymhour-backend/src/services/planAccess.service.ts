import type { NextFunction, Request, Response } from 'express';
import { systemPrisma } from '../models/Prisma.js';
import { getBillingAccess } from './billing.service.js';
import { tierCodeFromPlanCode } from './billingCatalog.service.js';
import { liveSubscriptionOrders } from './tenantSubscription.service.js';

// MEMBER_PAYMENTS: cobro de cuotas a socios con Mercado Pago (botón de pago y débito automático).
export type PaidFeature = 'CHECK_IN' | 'ATTENDANCE' | 'CHURN' | 'AI' | 'MEMBER_PAYMENTS';
export const PAID_FEATURES: PaidFeature[] = ['CHECK_IN', 'ATTENDANCE', 'CHURN', 'AI', 'MEMBER_PAYMENTS'];

// La prueba gratis da todo Pro solo mientras el gimnasio no pagó. Si paga Esencial antes de que termine,
// rige Esencial desde ese momento: las funciones Pro quedan bloqueadas e invitan a subir.
export function hasPaidFeature(state: string, tierCode: string | null, _feature: PaidFeature) {
  if (state === 'EXEMPT' || state === 'TRIAL') return true;
  if (state !== 'PAID') return false;
  return tierCode === 'PRO' || tierCode === 'LEGACY';
}

export function effectivePlanCode(planCode: string | null, scheduled: {
  fromPlanCode: string; toPlanCode: string; periodEnd: Date;
} | null, now = new Date()) {
  return scheduled && planCode === scheduled.toPlanCode && now < scheduled.periodEnd
    ? scheduled.fromPlanCode : planCode;
}

// Una baja Pro → Esencial vale solo para el período en que se programó:
// - mientras no llegó la renovación (su fin es el vencimiento actual), o
// - si Rebill ya cobró Esencial, hasta el fin del período Pro que se pagó.
// Una baja de un período anterior ya se aplicó en su renovación, aunque después el gimnasio haya vuelto a Pro.
export function downgradeStillScheduled(
  scheduled: { toPlanCode: string; periodEnd: Date } | null,
  orderPlanCode: string | null, paidUntil: Date | null, now = new Date(),
): boolean {
  if (!scheduled) return false;
  if (paidUntil && scheduled.periodEnd.getTime() === paidUntil.getTime()) return true;
  return orderPlanCode === scheduled.toPlanCode && now < scheduled.periodEnd;
}

export async function tenantPlanAccess(tenantId: number) {
  const [tenant, order, [liveOrder]] = await Promise.all([
    systemPrisma.tenant.findUniqueOrThrow({ where: { id: tenantId } }),
    systemPrisma.tenantBillingOrder.findFirst({ where: { tenantId, status: 'PAID' }, orderBy: { paidAt: 'desc' }, select: { id: true, planCode: true, method: true } }),
    liveSubscriptionOrders(tenantId),
  ]);
  const billing = getBillingAccess(tenant);
  const latestDowngrade = order && await systemPrisma.tenantPlanChange.findFirst({ where: {
    tenantId, orderId: order.id, amountArs: 0,
    OR: [{ status: 'APPLIED' }, { status: 'FAILED', rebillRefundId: 'CANCELLING_DOWNGRADE' }],
    fromPlanCode: 'PRO_MONTHLY', toPlanCode: 'ESSENTIAL_MONTHLY',
  }, orderBy: { createdAt: 'desc' } });
  const scheduled = latestDowngrade
    && downgradeStillScheduled(latestDowngrade, order?.planCode ?? null, tenant.paidUntil, billing.serverNow)
    ? latestDowngrade : null;
  const planCode = effectivePlanCode(order?.planCode ?? null, scheduled, billing.serverNow);
  const tierCode = tierCodeFromPlanCode(planCode) ?? (billing.state === 'PAID' ? 'LEGACY' : null);
  return { ...billing, tierCode, planCode, paymentMethod: order?.method ?? null,
    liveSubscriptionStatus: liveOrder ? liveOrder.rebillSubscriptionStatus || 'active' : null,
    scheduledPlanCode: scheduled && (order?.planCode === scheduled.fromPlanCode || billing.serverNow < scheduled.periodEnd)
      ? scheduled.toPlanCode : null,
    scheduledEffectiveAt: scheduled?.periodEnd ?? null,
    features: Object.fromEntries(PAID_FEATURES
      .map(feature => [feature, hasPaidFeature(billing.state, tierCode, feature)])) as Record<PaidFeature, boolean> };
}

export const requirePaidFeature = (feature: PaidFeature) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const access = await tenantPlanAccess(req.user?.tenantId ?? req.tenant!.id);
    if (access.features[feature]) { next(); return; }
    res.status(403).json({ code: 'PLAN_UPGRADE_REQUIRED', feature, requiredPlan: 'PRO',
      message: 'Esta función está disponible en el plan Pro.' });
  } catch (error) { next(error); }
};
