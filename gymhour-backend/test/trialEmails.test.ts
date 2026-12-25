import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeModel, resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
const email = vi.hoisted(() => ({ sendEmail: vi.fn(async () => undefined) }));
vi.mock('../src/services/email.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...email }));

import {
  dueTrialStep, isValidTrialUnsubscribeToken, runTrialEmails, sendTrialWelcomeEmail, trialUnsubscribeToken,
  unsubscribeFromTrialEmails,
} from '../src/services/trialEmails.service.js';
import { confirmTrialUnsubscribe, showTrialUnsubscribe } from '../src/controllers/trialEmail.Controller.js';
import { renderTrialEmail, TRIAL_EMAIL_STEPS, type TrialEmailContext, type TrialStats } from '../src/services/trialEmailTemplates.service.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
// Alta el 1/12 a las 15:00 de Argentina. El cron corre todos los días a las 07:00 de Argentina (10:00 UTC).
const CREATED = new Date('2026-12-01T18:00:00.000Z');
const cronRun = (day: number) => new Date(Date.UTC(2026, 11, 1 + day, 10, 0, 0));
const trialTenant = (overrides: Record<string, unknown> = {}) => ({
  id: 1, slug: 'gym-uno', name: 'Gym Uno', status: 'ACTIVE', createdAt: CREATED,
  trialEndsAt: new Date(CREATED.getTime() + 14 * DAY), paidUntil: null, billingExempt: false, lastActivityAt: null,
  ...overrides,
}) as any;

// La tabla TrialEmail tiene clave única (tenantId, step): el modelo en memoria la simula.
db.trialEmail = fakeModel();
const createTrialEmail = db.trialEmail.create;
db.trialEmail.create = async (args: any) => {
  if (db.trialEmail.rows.some((row: any) => row.tenantId === args.data.tenantId && row.step === args.data.step)) {
    throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
  }
  return createTrialEmail({ data: { recipients: 0, sentAt: new Date(), ...args.data } });
};
db.asistencia = fakeModel({ idField: 'ID_Asistencia' });
db.clase = fakeModel({ idField: 'ID_Clase' });

beforeEach(() => {
  vi.clearAllMocks();
  resetFakePrisma();
  process.env.JWT_SECRET = 'test-only-jwt-secret-with-at-least-32-characters';
  process.env.API_PUBLIC_URL = 'https://api.gymhour.test';
  process.env.FRONTEND_URL = 'https://app.gymhour.test';
});

describe('calendario de la secuencia', () => {
  it('con el cron diario, manda cada paso una sola vez y en su día', () => {
    const tenant = trialTenant();
    const sent: Array<{ step: string; sentAt: Date }> = [];
    const log: string[] = [];
    for (let day = 0; day <= 25; day += 1) {
      const now = cronRun(day);
      const step = dueTrialStep(tenant, sent, now);
      if (step) { sent.push({ step, sentAt: now }); log.push(`${day}:${step}`); }
    }
    // La prueba termina el día 14 a las 15:00, después del cron de ese día: el aviso sale el 15.
    expect(log).toEqual(['1:WELCOME', '3:MEMBERS', '6:CHECK_IN', '9:PAYMENTS', '12:LAST_DAYS', '15:EXPIRED', '17:FEEDBACK']);
  });

  it('no manda la bienvenida por cron antes de las 12 horas del alta', () => {
    const tenant = trialTenant({ createdAt: new Date('2026-12-02T07:00:00.000Z'), trialEndsAt: new Date('2026-12-16T07:00:00.000Z') });
    expect(dueTrialStep(tenant, [], new Date('2026-12-02T10:00:00.000Z'))).toBeNull();
    expect(dueTrialStep(tenant, [], new Date('2026-12-03T10:00:00.000Z'))).toBe('WELCOME');
  });

  it('si la bienvenida salió hace poco al verificar, el paso siguiente espera al día siguiente', () => {
    const tenant = trialTenant();
    const sent = [{ step: 'WELCOME', sentAt: new Date(cronRun(3).getTime() - 2 * HOUR) }];
    expect(dueTrialStep(tenant, sent, cronRun(3))).toBeNull();
    expect(dueTrialStep(tenant, sent, cronRun(4))).toBe('MEMBERS');
  });

  it('si llega tarde, manda solo el último paso vencido y no repasa los anteriores', () => {
    const tenant = trialTenant();
    expect(dueTrialStep(tenant, [], cronRun(10))).toBe('PAYMENTS');
    expect(dueTrialStep(tenant, [{ step: 'PAYMENTS', sentAt: cronRun(10) }], cronRun(12))).toBe('LAST_DAYS');
    expect(dueTrialStep(tenant, [{ step: 'FEEDBACK', sentAt: cronRun(17) }], cronRun(18))).toBeNull();
  });

  it('no manda nada a gimnasios que pagaron, exentos, suspendidos, sin prueba o que terminaron hace tiempo', () => {
    expect(dueTrialStep(trialTenant({ paidUntil: new Date('2027-01-10T00:00:00.000Z') }), [], cronRun(6))).toBeNull();
    expect(dueTrialStep(trialTenant({ billingExempt: true }), [], cronRun(6))).toBeNull();
    expect(dueTrialStep(trialTenant({ status: 'SUSPENDED' }), [], cronRun(6))).toBeNull();
    expect(dueTrialStep(trialTenant({ trialEndsAt: CREATED }), [], cronRun(6))).toBeNull();
    expect(dueTrialStep(trialTenant(), [], cronRun(21))).toBeNull();
  });
});

const seedGym = async (overrides: Record<string, unknown> = {}) => {
  await db.tenant.create({ data: trialTenant(overrides) });
  await db.tenantSettings.create({ data: { tenantId: 1, onboardingCompleted: true } });
  await db.user.create({ data: { ID_Usuario: 10, tenantId: 1, role: 'ADMIN', estado: true, email: 'admin@gym.test', nombre: 'Laura', trialEmailsOptOutAt: null } });
};

describe('envío desde el cron', () => {
  it('manda el paso al admin, lo registra y no lo repite en una segunda corrida', async () => {
    await seedGym();
    await db.user.create({ data: { ID_Usuario: 11, tenantId: 1, role: 'STUDENT', estado: true, email: 'socio@gym.test', ID_Plan: 3 } });

    const first = await runTrialEmails(cronRun(3));
    expect(first.enviados).toEqual({ MEMBERS: 1 });
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, html, options] = email.sendEmail.mock.calls[0] as any[];
    expect(to).toBe('admin@gym.test');
    expect(subject).toBe('¡Ya cargaste 1 socio! 💪');
    expect(html).toContain('<img src="https://app.gymhour.test/email/logo-gymhour.png"');
    expect(html).toContain('¡Hola, Laura!');
    expect(html).toContain('/auth/trial-emails/unsubscribe?u=10&amp;t=');
    expect(options.text).toContain('Armar mis clases: https://app.gymhour.test/admin/clases-actividades');
    expect(options.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(db.trialEmail.rows).toMatchObject([{ tenantId: 1, step: 'MEMBERS', recipients: 1 }]);

    await runTrialEmails(cronRun(3));
    await runTrialEmails(cronRun(4));
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('no le escribe al admin que se dio de baja', async () => {
    await seedGym();
    await unsubscribeFromTrialEmails(10);
    await runTrialEmails(cronRun(6));
    expect(email.sendEmail).not.toHaveBeenCalled();
    expect(db.trialEmail.rows).toHaveLength(0);
  });

  it('si el mail falla, libera el paso para reintentarlo al día siguiente', async () => {
    await seedGym();
    email.sendEmail.mockRejectedValueOnce(new Error('SMTP caído'));
    const failed = await runTrialEmails(cronRun(6));
    expect(failed.errores).toEqual(['gym-uno: no salió el mail CHECK_IN']);
    expect(db.trialEmail.rows).toHaveLength(0);
    const retry = await runTrialEmails(cronRun(7));
    expect(retry.enviados).toEqual({ CHECK_IN: 1 });
  });

  it('le escribe al gimnasio vencido que nunca pagó', async () => {
    await seedGym();
    const result = await runTrialEmails(cronRun(15));
    expect(result.enviados).toEqual({ EXPIRED: 1 });
    expect(email.sendEmail.mock.calls[0][1]).toBe('Tu prueba terminó, ¡pero tus datos siguen acá!');
  });
});

describe('bienvenida al verificar el email', () => {
  it('sale una sola vez, aunque después corra el cron', async () => {
    await seedGym();
    await sendTrialWelcomeEmail(10);
    await sendTrialWelcomeEmail(10);
    await runTrialEmails(cronRun(1));
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
    expect(email.sendEmail.mock.calls[0][1]).toBe('¡Tu gimnasio ya está en Gymhour! 🎉');
    expect(db.trialEmail.rows).toMatchObject([{ step: 'WELCOME', recipients: 1 }]);
  });

  it('no se la manda a quien no es admin', async () => {
    await seedGym();
    await db.user.create({ data: { ID_Usuario: 12, tenantId: 1, role: 'STUDENT', estado: true, email: 'socio@gym.test' } });
    await sendTrialWelcomeEmail(12);
    expect(email.sendEmail).not.toHaveBeenCalled();
  });
});

describe('link de baja', () => {
  it('acepta solo el token de ese usuario', () => {
    const token = trialUnsubscribeToken(10);
    expect(isValidTrialUnsubscribeToken(10, token)).toBe(true);
    expect(isValidTrialUnsubscribeToken(11, token)).toBe(false);
    expect(isValidTrialUnsubscribeToken(10, `${token}x`)).toBe(false);
    expect(isValidTrialUnsubscribeToken(10, '')).toBe(false);
  });
});

describe('página de baja', () => {
  const response = () => {
    const res: any = { status: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
    return res;
  };

  it('el GET solo pide confirmar, y el POST da la baja', async () => {
    await seedGym();
    const query = { u: '10', t: trialUnsubscribeToken(10) };
    const shown = response();
    showTrialUnsubscribe({ query } as any, shown);
    expect(shown.send.mock.calls[0][0]).toContain('<form method="post"');
    expect(db.user.rows[0].trialEmailsOptOutAt).toBeNull();

    const confirmed = response();
    await confirmTrialUnsubscribe({ query } as any, confirmed);
    expect(confirmed.send.mock.calls[0][0]).toContain('no te vamos a escribir más');
    expect(db.user.rows[0].trialEmailsOptOutAt).toBeInstanceOf(Date);
  });

  it('con un token ajeno no da la baja', async () => {
    await seedGym();
    const res = response();
    await confirmTrialUnsubscribe({ query: { u: '10', t: trialUnsubscribeToken(11) } } as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.user.rows[0].trialEmailsOptOutAt).toBeNull();
  });
});

describe('plantillas', () => {
  const stats: TrialStats = {
    activeStudents: 0, studentsWithPlan: 0, plans: 0, classes: 0, attendances: 0, paidFees: 0, mpConnected: false, onboardingCompleted: true,
  };
  const context = (overrides: Partial<TrialEmailContext> = {}): TrialEmailContext => ({
    adminName: 'Laura', gymName: 'Gym <Uno>', hasTrial: true, trialEndsAt: new Date('2026-12-15T18:00:00.000Z'),
    daysLeft: 2, inactive: false, stats, frontendUrl: 'https://app.gymhour.test', logoUrl: null, unsubscribeUrl: 'https://api.gymhour.test/baja',
    ...overrides,
  });

  it.each(TRIAL_EMAIL_STEPS)('%s sale completo, escapado y con link de baja', step => {
    const email = renderTrialEmail(step, context());
    expect(email.subject.length).toBeGreaterThan(10);
    expect(email.html).not.toMatch(/undefined|null|NaN|\*\*/);
    expect(email.text).not.toMatch(/undefined|NaN|\*\*/);
    expect(email.html).toContain('Gym &lt;Uno&gt;');
    expect(email.html).toContain('https://api.gymhour.test/baja');
    expect(email.html).not.toMatch(/box-shadow|gradient|uppercase/);
  });

  it('el resumen del día 12 muestra lo que usó y sugiere Pro si usó funciones Pro', () => {
    const email = renderTrialEmail('LAST_DAYS', context({ stats: { ...stats, activeStudents: 84, attendances: 320, paidFees: 51 } }));
    expect(email.subject).toBe('Te quedan 2 días de prueba en Gymhour ⏳');
    expect(email.text).toContain('Socios activos: 84');
    expect(email.text).toContain('Ingresos registrados: 320');
    expect(email.text).toContain('Usaste el control de ingreso, que es del plan Pro.');
    expect(email.text).toContain('$49.999');
    expect(email.text).toContain('$99.999');
    expect(email.html).toContain('el martes 15 de diciembre a las 15:00');
  });

  it('con más de 200 socios ofrece el plan A medida por WhatsApp', () => {
    const email = renderTrialEmail('EXPIRED', context({ daysLeft: -1, stats: { ...stats, activeStudents: 240 } }));
    expect(email.text).toContain('plan A medida');
    expect(email.text).toContain('Hablar por WhatsApp: https://wa.me/');
  });

  it('sin nombre ni prueba, la bienvenida no inventa datos', () => {
    const email = renderTrialEmail('WELCOME', context({ adminName: null, gymName: 'Mi gimnasio', hasTrial: false }));
    expect(email.text).toContain('¡Te damos la bienvenida a Gymhour! 👋');
    expect(email.text).not.toContain('14 días');
    expect(email.text).not.toContain('Hola, ');
    expect(email.text).toContain('Te escribimos porque creaste tu gimnasio en Gymhour');
  });
});
