// Mails de la prueba gratuita: una secuencia para los admins de los gimnasios nuevos, cada 3 días.
//
//   Día 0   WELCOME    Bienvenida. Sale al verificar el email; si no lo verifica, la manda el cron a las 12 horas.
//   Día 3   MEMBERS    Cargar planes y socios (o, si ya los cargó, clases y rutinas).
//   Día 6   CHECK_IN   Pantalla de ingreso (o, si ya registra ingresos, asistencias).
//   Día 9   PAYMENTS   Cuotas automáticas, avisos a socios, Mercado Pago y funciones Pro.
//   Día 12  LAST_DAYS  Resumen de lo que hizo y planes.
//   Día 14  EXPIRED    Terminó la prueba: sus datos siguen guardados.
//   Día 17  FEEDBACK   Qué le faltó para seguir.
//
// Los días son de calendario, en hora de Argentina, desde el inicio de la prueba. La secuencia se corta
// apenas el gimnasio paga (o queda exento), y cada admin se puede dar de baja con el link del pie.
// Corre una vez por día desde dailyCron.ts y GET /cron/reminders; la tabla TrialEmail evita repetir un paso.
import crypto from 'node:crypto';
import type { Tenant } from '@prisma/client';
import { systemPrisma } from '../models/Prisma.js';
import { sendEmail } from './email.service.js';
import {
  renderTrialEmail, TRIAL_EMAIL_STEPS, type TrialEmailContext, type TrialEmailStep, type TrialStats,
} from './trialEmailTemplates.service.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TRIAL_DAYS = 14;
// Argentina es UTC-3 todo el año.
const ARGENTINA_OFFSET_MS = 3 * HOUR_MS;

export const TRIAL_EMAIL_SCHEDULE: ReadonlyArray<{ step: TrialEmailStep; day: number }> = [
  { step: 'WELCOME', day: 0 },
  { step: 'MEMBERS', day: 3 },
  { step: 'CHECK_IN', day: 6 },
  { step: 'PAYMENTS', day: 9 },
  { step: 'LAST_DAYS', day: 12 },
  { step: 'EXPIRED', day: 14 },
  { step: 'FEEDBACK', day: 17 },
];
// Pasado este día no se manda nada más, aunque haya quedado un paso sin enviar.
const LAST_SEQUENCE_DAY = 20;
// Si no verifica el email, la bienvenida sale con el cron, pero recién a las 12 horas del alta.
const WELCOME_DELAY_MS = 12 * HOUR_MS;
// Nunca dos mails el mismo día: por ejemplo, si verificó el email tarde y la bienvenida salió recién.
// Más separación no hace falta (la da el calendario) y atrasaría los pasos siguientes.
const MIN_GAP_MS = 20 * HOUR_MS;
const AFTER_TRIAL_STEPS = new Set<TrialEmailStep>(['EXPIRED', 'FEEDBACK']);
// Sin actividad en el gimnasio durante este tiempo, el mail suma una oferta de ayuda.
const INACTIVE_AFTER_MS = 4 * DAY_MS;

type TrialTenant = Pick<Tenant, 'id' | 'status' | 'createdAt' | 'trialEndsAt' | 'paidUntil' | 'billingExempt'>;
type SentStep = { step: string; sentAt: Date };
type Recipient = { ID_Usuario: number; email: string; nombre: string | null };

/** Número de día de calendario en Argentina: sirve para contar días entre dos fechas. */
export const argentinaDay = (date: Date): number => Math.floor((date.getTime() - ARGENTINA_OFFSET_MS) / DAY_MS);

/** El gimnasio arrancó con prueba: el registro le da 14 días, salvo que el email ya administrara otro. */
export const hadTrial = (tenant: Pick<Tenant, 'createdAt' | 'trialEndsAt'>): boolean => Boolean(
  tenant.trialEndsAt && tenant.trialEndsAt.getTime() - tenant.createdAt.getTime() >= DAY_MS,
);

/** Recibe la secuencia: gimnasio activo, con prueba, que nunca pagó y no está exento. */
export const isTrialEmailTenant = (tenant: TrialTenant): boolean =>
  tenant.status === 'ACTIVE' && !tenant.billingExempt && !tenant.paidUntil && hadTrial(tenant);

/**
 * Qué paso le toca hoy al gimnasio, o null. Siempre el último paso vencido: si el cron no corrió unos días,
 * no se ponen al día los anteriores. Nunca repite un paso ni manda uno anterior a otro ya enviado.
 */
export function dueTrialStep(tenant: TrialTenant, sent: SentStep[], now = new Date()): TrialEmailStep | null {
  if (!isTrialEmailTenant(tenant) || !tenant.trialEndsAt) return null;
  const trialStart = new Date(tenant.trialEndsAt.getTime() - TRIAL_DAYS * DAY_MS);
  const day = argentinaDay(now) - argentinaDay(trialStart);
  if (day < 0 || day > LAST_SEQUENCE_DAY) return null;

  const ended = now >= tenant.trialEndsAt;
  const due = [...TRIAL_EMAIL_SCHEDULE].reverse()
    .find(item => item.day <= day && AFTER_TRIAL_STEPS.has(item.step) === ended);
  if (!due) return null;

  const dueIndex = TRIAL_EMAIL_STEPS.indexOf(due.step);
  if (sent.some(item => TRIAL_EMAIL_STEPS.indexOf(item.step as TrialEmailStep) >= dueIndex)) return null;
  if (due.step === 'WELCOME' && now.getTime() - tenant.createdAt.getTime() < WELCOME_DELAY_MS) return null;

  const lastSentAt = Math.max(0, ...sent.map(item => item.sentAt.getTime()));
  if (lastSentAt && now.getTime() - lastSentAt < MIN_GAP_MS) return null;
  return due.step;
}

// --- Estado de la secuencia, para el CRM del backoffice ---

// Hora de la corrida diaria (ver dailyCron.ts): 07:00 de Argentina.
const CRON_HOUR_UTC = 10;

export type TrialEmailTimelineItem = {
  step: TrialEmailStep;
  state: 'SENT' | 'SCHEDULED' | 'NOT_SENT';
  // Cuándo salió o, si está programado, cuándo saldría.
  at: Date | null;
};
export type TrialEmailStopReason = 'SUSPENDED' | 'EXEMPT' | 'PAID' | 'NO_TRIAL' | 'UNSUBSCRIBED';

/**
 * Los siete pasos con lo que ya salió y lo que falta. Las fechas futuras se calculan simulando las próximas
 * corridas del cron con dueTrialStep, así siguen las mismas reglas que el envío real.
 */
export function trialEmailTimeline(
  tenant: TrialTenant, sent: SentStep[], unsubscribed: boolean, now = new Date(),
): { items: TrialEmailTimelineItem[]; stopReason: TrialEmailStopReason | null } {
  const stopReason: TrialEmailStopReason | null = tenant.status !== 'ACTIVE' ? 'SUSPENDED'
    : tenant.billingExempt ? 'EXEMPT'
      : tenant.paidUntil ? 'PAID'
        : !hadTrial(tenant) ? 'NO_TRIAL'
          : unsubscribed ? 'UNSUBSCRIBED' : null;

  const scheduled = new Map<string, Date>();
  if (!stopReason) {
    const history = [...sent];
    let run = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), CRON_HOUR_UTC);
    if (run <= now.getTime()) run += DAY_MS;
    for (let day = 0; day <= LAST_SEQUENCE_DAY + 1; day += 1, run += DAY_MS) {
      const runAt = new Date(run);
      const step = dueTrialStep(tenant, history, runAt);
      if (!step) continue;
      history.push({ step, sentAt: runAt });
      scheduled.set(step, runAt);
    }
  }

  const sentAt = new Map(sent.map(item => [item.step, item.sentAt]));
  return {
    stopReason,
    items: TRIAL_EMAIL_STEPS.map(step => {
      const deliveredAt = sentAt.get(step);
      if (deliveredAt) return { step, state: 'SENT', at: deliveredAt };
      const nextAt = scheduled.get(step);
      return nextAt ? { step, state: 'SCHEDULED', at: nextAt } : { step, state: 'NOT_SENT', at: null };
    }),
  };
}

// --- Baja de los mails ---

const unsubscribeSecret = (): string => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET no está configurado.');
  return secret;
};

export const trialUnsubscribeToken = (userId: number): string =>
  crypto.createHmac('sha256', unsubscribeSecret()).update(`trial-emails:unsubscribe:${userId}`).digest('base64url');

export function isValidTrialUnsubscribeToken(userId: number, token: string): boolean {
  if (!Number.isInteger(userId) || userId < 1 || !token) return false;
  const expected = Buffer.from(trialUnsubscribeToken(userId));
  const received = Buffer.from(token);
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

/** Sin API_PUBLIC_URL el mail sale igual, pero sin link de baja. */
export function trialUnsubscribeUrl(userId: number): string | null {
  const base = process.env.API_PUBLIC_URL?.replace(/\/$/, '');
  if (!base) return null;
  return `${base}/auth/trial-emails/unsubscribe?u=${userId}&t=${trialUnsubscribeToken(userId)}`;
}

export async function unsubscribeFromTrialEmails(userId: number): Promise<void> {
  await systemPrisma.user.updateMany({
    where: { ID_Usuario: userId, trialEmailsOptOutAt: null },
    data: { trialEmailsOptOutAt: new Date() },
  });
}

// --- Datos del gimnasio para personalizar el mail ---

export async function trialStats(tenantId: number): Promise<TrialStats> {
  const [activeStudents, studentsWithPlan, plans, classes, attendances, paidFees, mercadoPago, settings] = await Promise.all([
    systemPrisma.user.count({ where: { tenantId, role: 'STUDENT', estado: true } }),
    systemPrisma.user.count({ where: { tenantId, role: 'STUDENT', ID_Plan: { not: null } } }),
    systemPrisma.plan.count({ where: { tenantId } }),
    systemPrisma.clase.count({ where: { tenantId } }),
    systemPrisma.asistencia.count({ where: { tenantId, permitido: true } }),
    systemPrisma.cuota.count({ where: { tenantId, pagada: true } }),
    systemPrisma.mercadoPagoAccount.findUnique({ where: { tenantId }, select: { status: true } }),
    systemPrisma.tenantSettings.findUnique({ where: { tenantId }, select: { onboardingCompleted: true } }),
  ]);
  return {
    activeStudents, studentsWithPlan, plans, classes, attendances, paidFees,
    mpConnected: mercadoPago?.status === 'CONNECTED',
    onboardingCompleted: settings?.onboardingCompleted ?? false,
  };
}

const recipientsFor = (tenantId: number): Promise<Recipient[]> => systemPrisma.user.findMany({
  where: { tenantId, role: 'ADMIN', estado: true, trialEmailsOptOutAt: null },
  select: { ID_Usuario: true, email: true, nombre: true },
  orderBy: { ID_Usuario: 'asc' },
});

// El logo vive en el frontend: public/email/logo-gymhour.png (excluido de las redirecciones en vercel.json).
const trialEmailLogoUrl = (): string | null => {
  const base = process.env.FRONTEND_URL?.replace(/\/$/, '');
  return base ? `${base}/email/logo-gymhour.png` : null;
};

type ContextTenant = TrialTenant & Pick<Tenant, 'name' | 'lastActivityAt'>;

export function trialEmailContext(
  tenant: ContextTenant, recipient: Recipient, stats: TrialStats, now = new Date(),
): TrialEmailContext {
  const trialEndsAt = tenant.trialEndsAt ?? tenant.createdAt;
  const ended = now >= trialEndsAt;
  const lastActivity = tenant.lastActivityAt ?? tenant.createdAt;
  return {
    adminName: recipient.nombre?.trim() || null,
    gymName: tenant.name,
    hasTrial: hadTrial(tenant),
    trialEndsAt,
    daysLeft: ended ? -1 : argentinaDay(trialEndsAt) - argentinaDay(now),
    inactive: now.getTime() - lastActivity.getTime() >= INACTIVE_AFTER_MS,
    stats,
    frontendUrl: process.env.FRONTEND_URL ?? '',
    logoUrl: trialEmailLogoUrl(),
    unsubscribeUrl: trialUnsubscribeUrl(recipient.ID_Usuario),
  };
}

// --- Envío ---

// Reserva el paso antes de mandar: si el cron corre dos veces a la vez, solo uno lo envía.
async function claimStep(tenantId: number, step: TrialEmailStep): Promise<number | null> {
  try {
    const row = await systemPrisma.trialEmail.create({ data: { tenantId, step } });
    return row.id;
  } catch (error: any) {
    if (error?.code === 'P2002') return null;
    throw error;
  }
}

async function deliverStep(
  step: TrialEmailStep, tenant: ContextTenant, recipients: Recipient[], now: Date,
): Promise<number> {
  const stats = await trialStats(tenant.id);
  let delivered = 0;
  for (const recipient of recipients) {
    const ctx = trialEmailContext(tenant, recipient, stats, now);
    const email = renderTrialEmail(step, ctx);
    const headers = ctx.unsubscribeUrl
      ? { 'List-Unsubscribe': `<${ctx.unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
      : undefined;
    try {
      await sendEmail(recipient.email, email.subject, email.html, { text: email.text, headers });
      delivered += 1;
    } catch (error) {
      console.error(`[trial-email:${step}]`, recipient.email, error);
    }
  }
  return delivered;
}

// Devuelve cuántos mails salieron, o null si otra corrida ya tenía el paso. Si no salió ninguno, se libera
// el paso para reintentarlo en la próxima corrida.
async function sendClaimedStep(step: TrialEmailStep, tenant: ContextTenant, recipients: Recipient[], now: Date): Promise<number | null> {
  const claimId = await claimStep(tenant.id, step);
  if (claimId === null) return null;
  let delivered = 0;
  try {
    delivered = await deliverStep(step, tenant, recipients, now);
  } finally {
    if (delivered) await systemPrisma.trialEmail.update({ where: { id: claimId }, data: { recipients: delivered } });
    else await systemPrisma.trialEmail.delete({ where: { id: claimId } });
  }
  return delivered;
}

/** Bienvenida al verificar el email. Si ya salió (por el cron), no la repite. */
export async function sendTrialWelcomeEmail(userId: number): Promise<void> {
  const user = await systemPrisma.user.findUnique({
    where: { ID_Usuario: userId },
    select: { ID_Usuario: true, email: true, nombre: true, role: true, tenantId: true, trialEmailsOptOutAt: true },
  });
  if (!user || user.role !== 'ADMIN' || user.trialEmailsOptOutAt) return;
  const tenant = await systemPrisma.tenant.findUnique({ where: { id: user.tenantId } });
  if (!tenant || tenant.status !== 'ACTIVE') return;
  await sendClaimedStep('WELCOME', tenant, [user], new Date());
}

export type TrialEmailRunResult = { revisados: number; enviados: Partial<Record<TrialEmailStep, number>>; errores: string[] };

export async function runTrialEmails(now = new Date()): Promise<TrialEmailRunResult> {
  const tenants = await systemPrisma.tenant.findMany({
    where: {
      status: 'ACTIVE', billingExempt: false, paidUntil: null,
      // La secuencia termina 6 días después de la prueba: margen de sobra para el filtro de la base.
      trialEndsAt: { gt: new Date(now.getTime() - (LAST_SEQUENCE_DAY - TRIAL_DAYS + 2) * DAY_MS) },
    },
    orderBy: { id: 'asc' },
  });
  const result: TrialEmailRunResult = { revisados: tenants.length, enviados: {}, errores: [] };

  // Secuencial a propósito, como el resto del cron: evita ráfagas al servidor SMTP.
  for (const tenant of tenants) {
    try {
      const sent = await systemPrisma.trialEmail.findMany({ where: { tenantId: tenant.id }, select: { step: true, sentAt: true } });
      const step = dueTrialStep(tenant, sent, now);
      if (!step) continue;
      const recipients = await recipientsFor(tenant.id);
      if (!recipients.length) continue;
      const delivered = await sendClaimedStep(step, tenant, recipients, now);
      if (delivered === null) continue;
      if (delivered) result.enviados[step] = (result.enviados[step] ?? 0) + 1;
      else result.errores.push(`${tenant.slug}: no salió el mail ${step}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[trial-email:${tenant.slug}]`, error);
      result.errores.push(`${tenant.slug}: ${message}`);
    }
  }
  return result;
}
