import crypto from 'node:crypto';
import { ALL_BILLING_PLANS } from './billingCatalog.service.js';

type BillingPlan = (typeof ALL_BILLING_PLANS)[number];

const tierNames: Record<string, string> = {
  ESSENTIAL: 'Esencial', PRO: 'Pro',
  UP_TO_100: '1–100', UP_TO_300: '101–300', UP_TO_1000: '301–1000',
};

export function rebillPlanName(plan: { tierCode: string; periodLabel: string }): string {
  return `Gymhour ${tierNames[plan.tierCode]} ${plan.periodLabel}`;
}

// El plan de una compra con tarjeta lleva el nombre del gimnasio: lo ve el admin en el checkout y el equipo en
// el panel de Rebill. Es solo para leerlo: la orden se identifica por el ID del plan y por su metadata.
// Hasta 40 caracteres del nombre, contados sin partir emojis ni acentos compuestos.
export function rebillOrderPlanName(plan: { tierCode: string; periodLabel: string }, gymName: string): string {
  const gym = Array.from(gymName.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 40).join('').trim();
  return gym ? `${rebillPlanName(plan)} · ${gym}` : rebillPlanName(plan);
}

// El nombre de un plan de Rebill en español (viene como lista por idioma; se acepta también texto).
function planNameText(plan: any): string | null {
  if (typeof plan?.name === 'string') return plan.name;
  if (!Array.isArray(plan?.name)) return null;
  const text = (plan.name.find((item: any) => item?.language === 'es') ?? plan.name[0])?.text;
  return typeof text === 'string' ? text : null;
}

// El nombre del plan corresponde al plan de Gymhour: el compartido o el de una compra (con el gimnasio al final).
function planNameMatches(name: unknown, expected: { tierCode: string; periodLabel: string }): boolean {
  const base = rebillPlanName(expected);
  return typeof name === 'string' && (name === base || name.startsWith(`${base} · `));
}

export type RebillPayment = {
  id: string;
  status: string;
  amount: number;
  currency: string;
  customerEmail: string | null;
  subscriptionId: string | null;
  planId: string | null;
  orderId: string | null;
  changeId: string | null;
  createdAt: Date;
};

async function rebillRequest(path: string, method = 'GET', payload?: unknown): Promise<Record<string, any>> {
  const base = process.env.REBILL_API_BASE_URL || 'https://api.rebill.com';
  const key = process.env.REBILL_SECRET_KEY;
  if (!key) throw new Error('REBILL_NOT_CONFIGURED');
  const response = await fetch(`${base.replace(/\/$/, '')}/v3/${path}`, {
    method, headers: { 'x-api-key': key, ...(payload ? { 'content-type': 'application/json' } : {}) },
    ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) {
    // Un pedido que Rebill rechaza por su contenido (400, 422) explica qué campo falta o sobra: se deja en el log.
    // Los demás errores (404, 5xx) no traen nada útil.
    if ([400, 422].includes(response.status)) {
      const detail = (await response.text().catch(() => '')).slice(0, 500);
      console.error('[rebill] pedido rechazado', { method, path, status: response.status, detail });
    }
    throw new Error(`REBILL_LOOKUP_${response.status}`);
  }
  return await response.json() as Record<string, any>;
}

const rebillGet = (path: string) => rebillRequest(path);

export async function changeRebillSubscriptionPlan(subscriptionId: string, planId: string): Promise<void> {
  if (!/^(test_)?sub_[\w-]+$/.test(subscriptionId) || !/^(test_)?pln_[\w-]+$/.test(planId)) {
    throw new Error('INVALID_REBILL_IDENTIFIER');
  }
  await rebillRequest(`subscriptions/${encodeURIComponent(subscriptionId)}/plan`, 'PATCH', { planId });
}

export async function updateRebillSubscription(
  subscriptionId: string,
  changes: { status?: 'active' | 'paused' | 'cancelled'; nextChargeDate?: string },
): Promise<void> {
  if (!/^(test_)?sub_[\w-]+$/.test(subscriptionId)) throw new Error('INVALID_REBILL_IDENTIFIER');
  await rebillRequest(`subscriptions/${encodeURIComponent(subscriptionId)}`, 'PATCH', changes);
}

export async function createRebillCardUpdateLink(subscriptionId: string): Promise<string> {
  if (!/^(test_)?sub_[\w-]+$/.test(subscriptionId)) throw new Error('INVALID_REBILL_IDENTIFIER');
  const body = await rebillRequest(`subscriptions/${encodeURIComponent(subscriptionId)}/card/update-link`, 'POST');
  const url = String(body.url ?? body.data?.url ?? '');
  if (!url.startsWith('https://')) throw new Error('REBILL_CARD_LINK_INVALID');
  return url;
}

const frequencyFor = (months: number) => (months === 12 ? { period: 'year', count: 1 } : { period: 'month', count: months });

function termsMatch(terms: SubscriptionTerms | null, amountArs: number, months: number): boolean {
  return Boolean(terms && terms.amount === amountArs && terms.currency === 'ARS'
    && ((terms.period === 'month' && terms.count === months) || (months === 12 && terms.period === 'year' && terms.count === 1)));
}

// Un plan activo, sin prueba ni fin, con el importe y la frecuencia esperados.
function recurringPlanMatches(plan: any, amountArs: number, months: number): boolean {
  const terms = subscriptionTerms(plan, plan);
  return plan?.status === 'active' && termsMatch(terms, amountArs, months) && terms?.repetitions === null && !plan.trialPeriodDays;
}

// El plan compartido de un plan del catálogo. Nunca el de una compra, aunque tenga el mismo importe: ese
// identifica a otra orden.
function planMatches(plan: any, expected: BillingPlan): boolean {
  return !plan?.metadata?.gymhourOrderId && planNameText(plan) === rebillPlanName(expected)
    && recurringPlanMatches(plan, expected.amountArs, expected.months);
}

// Lo que devolvió Rebill al crear un plan que no se pudo validar, sin datos de clientes (un plan no los tiene).
function logInvalidPlan(result: any): void {
  console.error('[rebill] plan creado con datos inesperados', {
    id: result?.id, status: result?.status, name: result?.name, frequency: result?.frequency, prices: result?.prices,
    repetitions: result?.repetitions, trialPeriodDays: result?.trialPeriodDays, keys: Object.keys(result ?? {}),
  });
}

const provisioning = new Map<string, Promise<string>>();

export async function findOrCreateRebillPlan(plan: BillingPlan): Promise<string> {
  const existing = provisioning.get(plan.code);
  if (existing) return existing;
  const lookup = (async () => {
    const name = rebillPlanName(plan);
    const search = await rebillRequest('plans/search', 'POST', {
      search: name, pagination: { limit: 30, offset: 0, order: 'DESC' },
    });
    const found = search.records?.find?.((item: any) => planMatches(item, plan));
    if (found?.id) return String(found.id);
    const created = await rebillRequest('plans', 'POST', {
      name: [{ language: 'es', text: name }],
      frequency: frequencyFor(plan.months),
      prices: [{ amount: plan.amountArs, currency: 'ARS', isDefault: true }],
      metadata: { gymhourPlanCode: plan.code },
    });
    const result = created.data?.plan ?? created.data ?? created.plan ?? created;
    if (!/^(test_)?pln_[\w-]+$/.test(String(result.id ?? '')) || !planMatches(result, plan)) {
      logInvalidPlan(result);
      throw new Error('REBILL_PLAN_CREATION_INVALID');
    }
    return String(result.id);
  })();
  provisioning.set(plan.code, lookup);
  try { return await lookup; } finally { provisioning.delete(plan.code); }
}

// Plan propio de una compra con tarjeta. El checkout cobra con este plan, y su metadata lleva el ID de la
// orden: así la suscripción que crea Rebill se vincula a la orden, pague el admin con el email que pague.
// Tiene el importe y la frecuencia de la orden. Ver BILLING_REBILL.md, "Cómo se identifica cada pago".
export async function createRebillOrderPlan(
  plan: BillingPlan, order: { id: string; tenantId: number; amountArs: number; months: number }, gymName: string,
): Promise<string> {
  const name = rebillOrderPlanName(plan, gymName);
  const created = await rebillRequest('plans', 'POST', {
    name: [{ language: 'es', text: name }],
    frequency: frequencyFor(order.months),
    prices: [{ amount: order.amountArs, currency: 'ARS', isDefault: true }],
    metadata: { gymhourPlanCode: plan.code, gymhourOrderId: order.id, gymhourTenantId: String(order.tenantId) },
  });
  const result = created.data?.plan ?? created.data ?? created.plan ?? created;
  // El nombre solo se controla hasta el nivel: si Rebill ajusta el nombre del gimnasio, el plan sigue siendo válido.
  if (!/^(test_)?pln_[\w-]+$/.test(String(result.id ?? '')) || !planNameMatches(planNameText(result), plan)
    || !recurringPlanMatches(result, order.amountArs, order.months)) {
    logInvalidPlan(result);
    throw new Error('REBILL_PLAN_CREATION_INVALID');
  }
  return String(result.id);
}

export async function fetchRebillPayment(id: string): Promise<RebillPayment> {
  if (!/^(test_)?pay_[\w-]+$/.test(id)) throw new Error('INVALID_PAYMENT_ID');
  const body = await rebillGet(`payments/${encodeURIComponent(id)}`);
  const payment = body.data?.payment ?? body.data ?? body.payment ?? body;
  return {
    id: String(payment.id ?? ''), status: String(payment.status ?? ''),
    amount: Number(payment.amount), currency: String(payment.currency ?? ''),
    customerEmail: payment.customer?.email ? String(payment.customer.email).toLowerCase() : null,
    subscriptionId: payment.subscriptionId ?? payment.subscription?.id ?? body.subscriptionId ?? null,
    planId: payment.planId ?? payment.plan?.id ?? body.planId ?? null,
    orderId: payment.metadata?.gymhourOrderId ?? body.metadata?.gymhourOrderId ?? null,
    changeId: payment.metadata?.gymhourPlanChangeId ?? body.metadata?.gymhourPlanChangeId ?? null,
    createdAt: new Date(payment.createdAt),
  };
}

const PAGE_SIZE = 20;

// Los pagos más recientes de un cliente, buscados por su email.
async function searchPaymentRecords(email: string): Promise<any[]> {
  const body = await rebillRequest('payments/search', 'POST', {
    search: email, pagination: { limit: PAGE_SIZE, offset: 0, sort: 'created_at', order: 'DESC' },
  });
  return Array.isArray(body.records) ? body.records : [];
}

// Un pago tal como lo lista la búsqueda. Sirve para encontrarlo: antes de acreditar, siempre se vuelve a
// consultar con fetchRebillPayment.
export type RebillPaymentRecord = {
  id: string;
  status: string;
  subscriptionId: string | null;
  orderId: string | null;
  changeId: string | null;
  createdAt: Date | null;
};

function paymentRecord(item: any): RebillPaymentRecord | null {
  if (!/^(test_)?pay_[\w-]+$/.test(String(item?.id ?? ''))) return null;
  const subscriptionId = item.subscriptionId ?? item.subscription?.id;
  const createdAt = new Date(item.createdAt ?? item.created_at ?? NaN);
  const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  return {
    id: String(item.id), status: String(item.status ?? ''),
    subscriptionId: typeof subscriptionId === 'string' ? subscriptionId : null,
    orderId: typeof metadata.gymhourOrderId === 'string' ? metadata.gymhourOrderId : null,
    changeId: typeof metadata.gymhourPlanChangeId === 'string' ? metadata.gymhourPlanChangeId : null,
    createdAt: Number.isFinite(createdAt.getTime()) ? createdAt : null,
  };
}

// Hasta 100 páginas (2000 pagos). Si la ventana tiene más, se corta con un error en lugar de dar por
// buscado lo que no se leyó.
const MAX_SEARCH_PAGES = 100;

// Todos los pagos de la cuenta de Rebill desde una fecha, del más nuevo al más viejo. No filtra por cliente:
// los pagos de Gymhour se identifican por la orden o el cambio de plan que lleva su metadata, nunca por el
// email, porque en el checkout el admin puede usar cualquiera.
export async function listRebillPaymentsSince(since: Date): Promise<RebillPaymentRecord[]> {
  const found = new Map<string, RebillPaymentRecord>();
  for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
    const body = await rebillRequest('payments/search', 'POST', {
      pagination: { limit: PAGE_SIZE, offset: page * PAGE_SIZE, sort: 'created_at', order: 'DESC' },
    });
    const records = (Array.isArray(body.records) ? body.records : []).map(paymentRecord);
    // Si entra un pago nuevo mientras se pagina, la página siguiente repite uno: no se saltea ninguno.
    for (const record of records) if (record && !found.has(record.id)) found.set(record.id, record);
    const oldest = records[records.length - 1]?.createdAt;
    if (records.length < PAGE_SIZE || (oldest && oldest < since)) {
      return [...found.values()].filter(record => !record.createdAt || record.createdAt >= since);
    }
  }
  throw new Error('REBILL_PAYMENT_SEARCH_TOO_LONG');
}

// El pago de una orden o de un cambio de plan entre los pagos listados: el aprobado si hay uno (el admin
// pudo generar otra transferencia después de que venciera la primera) o el más reciente.
export function pickRebillPaymentByMetadata(
  records: RebillPaymentRecord[], key: 'gymhourOrderId' | 'gymhourPlanChangeId', value: string,
): string | null {
  const matches = records.filter(record => (key === 'gymhourOrderId' ? record.orderId : record.changeId) === value);
  return (matches.find(record => record.status === 'approved') ?? matches[0])?.id ?? null;
}

// Con transferencia, el checkout avisa al generar el QR, sin el ID del pago: se busca por la orden o el
// cambio de plan entre los pagos creados desde que se inició.
export async function findRebillPaymentIdByMetadata(
  key: 'gymhourOrderId' | 'gymhourPlanChangeId', value: string, since: Date,
): Promise<string | null> {
  return pickRebillPaymentByMetadata(await listRebillPaymentsSince(since), key, value);
}

// IDs de los pagos recientes de un cliente, para buscar las renovaciones de una suscripción con el email de
// quien la pagó. La búsqueda es por texto: puede traer pagos de otros clientes o de otras suscripciones.
// Quien la usa vuelve a consultar cada pago.
export async function searchRebillPaymentIds(email: string): Promise<Array<{ id: string; subscriptionId: string | null }>> {
  return (await searchPaymentRecords(email))
    .filter((item: any) => /^(test_)?pay_[\w-]+$/.test(String(item?.id ?? '')))
    .map((item: any) => {
      const subscriptionId = item.subscriptionId ?? item.subscription?.id;
      return { id: String(item.id), subscriptionId: typeof subscriptionId === 'string' ? subscriptionId : null };
    });
}

export async function fetchRebillSubscription(id: string) {
  if (!/^(test_)?sub_[\w-]+$/.test(id)) throw new Error('INVALID_SUBSCRIPTION_ID');
  const body = await rebillGet(`subscriptions/${encodeURIComponent(id)}`);
  const subscription = body.data?.subscription ?? body.data ?? body.subscription ?? body;
  const plan = typeof subscription.plan === 'object' && subscription.plan !== null ? subscription.plan : null;
  const planId = subscription.planId ?? (typeof subscription.plan === 'string' ? subscription.plan : plan?.id) ?? null;
  // The stored plan is authoritative for the recurring amount and cadence.
  const planBody = typeof planId === 'string' && /^(test_)?pln_[\w-]+$/.test(planId)
    ? await rebillGet(`plans/${encodeURIComponent(planId)}`) : null;
  const storedPlan = planBody?.data?.plan ?? planBody?.data ?? planBody?.plan ?? planBody;
  // La orden de Gymhour a la que pertenece: la lleva el plan de la compra con que se pagó.
  const orderId = subscription.metadata?.gymhourOrderId ?? storedPlan?.metadata?.gymhourOrderId ?? plan?.metadata?.gymhourOrderId;
  const planCode = storedPlan?.metadata?.gymhourPlanCode;
  return {
    id: String(subscription.id ?? ''),
    planId,
    customerId: subscription.customerId ?? subscription.customer?.id ?? null,
    status: String(subscription.status ?? ''),
    orderId: typeof orderId === 'string' ? orderId : null,
    planCode: typeof planCode === 'string' ? planCode : null,
    planName: planNameText(storedPlan) ?? planNameText(plan),
    terms: subscriptionTerms(subscription, null),
    planTerms: subscriptionTerms(storedPlan, storedPlan),
  };
}

type SubscriptionTerms = { amount: number; currency: string; period: string; count: number; repetitions: number | null };

function subscriptionTerms(subscription: any, plan: any): SubscriptionTerms | null {
  if (!subscription || typeof subscription !== 'object') return null;
  const frequency = plan?.frequency ?? subscription.frequency;
  const price = subscription.price ?? plan?.price
    ?? subscription.prices?.find?.((item: any) => item.isDefault) ?? subscription.prices?.[0]
    ?? plan?.prices?.find?.((item: any) => item.isDefault) ?? plan?.prices?.[0];
  const amount = Number(price?.amount ?? subscription.amount ?? plan?.amount);
  const currency = price?.currency ?? subscription.currency ?? plan?.currency;
  const count = Number(frequency?.count ?? frequency?.quantity);
  const repetitions = plan?.repetitions ?? subscription.repetitions ?? null;
  if (!Number.isFinite(amount) || typeof currency !== 'string'
    || typeof frequency?.period !== 'string' || !Number.isInteger(count)) return null;
  return { amount, currency, period: frequency.period, count, repetitions };
}

// La suscripción cobra lo que corresponde al plan: importe, moneda y frecuencia, en la suscripción y en el
// plan guardado, sin fin, y con un plan de Gymhour de ese nivel (el compartido o el de una compra).
export function rebillSubscriptionMatchesOrder(
  subscription: { terms: SubscriptionTerms | null; planTerms: SubscriptionTerms | null; planName: string | null; planCode?: string | null },
  order: { amountArs: number; months: number; planCode: string },
): boolean {
  const expected = ALL_BILLING_PLANS.find(plan => plan.code === order.planCode);
  if (!expected) return false;
  return termsMatch(subscription.terms, order.amountArs, order.months)
    && termsMatch(subscription.planTerms, order.amountArs, order.months)
    && subscription.planTerms?.repetitions === null && planNameMatches(subscription.planName, expected)
    && (!subscription.planCode || subscription.planCode === expected.code);
}

export function validRebillSignature(raw: Buffer | undefined, signature: unknown, secret = process.env.REBILL_SIGNING_SECRET): boolean {
  if (!raw || !secret || typeof signature !== 'string' || !/^[a-f\d]{64}$/i.test(signature)) return false;
  const actual = Buffer.from(signature, 'hex');
  const expected = crypto.createHmac('sha256', secret).update(raw).digest();
  return crypto.timingSafeEqual(actual, expected);
}
