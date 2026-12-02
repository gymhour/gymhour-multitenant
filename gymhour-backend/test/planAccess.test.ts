import { describe, expect, it } from 'vitest';
import { downgradeStillScheduled, effectivePlanCode, hasPaidFeature } from '../src/services/planAccess.service.js';
import { tierCodeFromPlanCode } from '../src/services/billingCatalog.service.js';

describe('plan features', () => {
  it('allows all features during the free trial while no plan was paid', () => {
    expect(hasPaidFeature('TRIAL', null, 'AI')).toBe(true);
    expect(hasPaidFeature('TRIAL', null, 'MEMBER_PAYMENTS')).toBe(true);
  });

  it('a plan paid during the trial replaces it: Esencial blocks the Pro features right away', () => {
    expect(hasPaidFeature('PAID', 'ESSENTIAL', 'CHECK_IN')).toBe(false);
    expect(hasPaidFeature('PAID', 'ESSENTIAL', 'MEMBER_PAYMENTS')).toBe(false);
    expect(hasPaidFeature('PAID', 'PRO', 'CHECK_IN')).toBe(true);
  });

  it('restricts Esencial and enables Pro', () => {
    expect(hasPaidFeature('PAID', 'ESSENTIAL', 'AI')).toBe(false);
    expect(hasPaidFeature('PAID', 'ESSENTIAL', 'ATTENDANCE')).toBe(false);
    expect(hasPaidFeature('PAID', 'PRO', 'CHURN')).toBe(true);
    expect(hasPaidFeature('PAID', 'PRO', 'CHECK_IN')).toBe(true);
    expect(tierCodeFromPlanCode('ESSENTIAL_MONTHLY')).toBe('ESSENTIAL');
    expect(tierCodeFromPlanCode('PRO_MONTHLY')).toBe('PRO');
  });

  it('preserves legacy subscriptions and exempts', () => {
    expect(tierCodeFromPlanCode('UP_TO_100_ANNUAL')).toBe('LEGACY');
    expect(hasPaidFeature('PAID', 'LEGACY', 'AI')).toBe(true);
    expect(hasPaidFeature('EXEMPT', null, 'AI')).toBe(true);
    expect(hasPaidFeature('EXPIRED', 'PRO', 'AI')).toBe(false);
  });

  it('conserva Pro hasta el vencimiento aunque Rebill cobre Esencial en la renovación', () => {
    const scheduled = { fromPlanCode: 'PRO_MONTHLY', toPlanCode: 'ESSENTIAL_MONTHLY',
      periodEnd: new Date('2026-11-01T00:00:00Z') };
    expect(effectivePlanCode('ESSENTIAL_MONTHLY', scheduled, new Date('2026-10-31T23:59:59Z'))).toBe('PRO_MONTHLY');
    expect(effectivePlanCode('ESSENTIAL_MONTHLY', scheduled, scheduled.periodEnd)).toBe('ESSENTIAL_MONTHLY');
  });

  it('una baja a Esencial vale solo para el período en que se programó', () => {
    const periodEnd = new Date('2026-11-01T00:00:00Z');
    const downgrade = { toPlanCode: 'ESSENTIAL_MONTHLY', periodEnd };
    // Programada para el período actual, todavía sin renovar.
    expect(downgradeStillScheduled(downgrade, 'PRO_MONTHLY', periodEnd, new Date('2026-10-20T00:00:00Z'))).toBe(true);
    // Rebill ya cobró Esencial antes del vencimiento: Pro sigue hasta el fin del período pago.
    expect(downgradeStillScheduled(downgrade, 'ESSENTIAL_MONTHLY', new Date('2026-12-01T00:00:00Z'), new Date('2026-10-31T23:00:00Z'))).toBe(true);
    // Ya aplicada y, después, el gimnasio volvió a Pro: no hay ninguna baja programada.
    expect(downgradeStillScheduled(downgrade, 'PRO_MONTHLY', new Date('2027-01-01T00:00:00Z'), new Date('2026-12-15T00:00:00Z'))).toBe(false);
    expect(downgradeStillScheduled(downgrade, 'PRO_MONTHLY', new Date('2026-12-01T00:00:00Z'), new Date('2026-10-31T23:00:00Z'))).toBe(false);
    expect(downgradeStillScheduled(null, 'PRO_MONTHLY', periodEnd)).toBe(false);
  });
});
