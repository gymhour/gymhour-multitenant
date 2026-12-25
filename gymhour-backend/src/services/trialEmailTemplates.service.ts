// Plantillas de los mails de la prueba gratuita, que reciben los admins de los gimnasios nuevos.
// Son funciones puras: reciben los datos del gimnasio y devuelven asunto, HTML y texto plano.
// Cuándo se manda cada una está en trialEmails.service.ts. Para verlas: node dist/scripts/previewTrialEmails.js
import { BILLING_TIERS } from './billingCatalog.service.js';

export const TRIAL_EMAIL_STEPS = ['WELCOME', 'MEMBERS', 'CHECK_IN', 'PAYMENTS', 'LAST_DAYS', 'EXPIRED', 'FEEDBACK'] as const;
export type TrialEmailStep = typeof TRIAL_EMAIL_STEPS[number];

export type TrialStats = {
  activeStudents: number;
  studentsWithPlan: number;
  plans: number;
  classes: number;
  attendances: number;
  paidFees: number;
  mpConnected: boolean;
  onboardingCompleted: boolean;
};

export type TrialEmailContext = {
  adminName: string | null;
  gymName: string | null;
  // false si el gimnasio se creó sin prueba (el email ya administraba otro). Solo cambia la bienvenida.
  hasTrial: boolean;
  trialEndsAt: Date;
  // Días de calendario hasta el fin de la prueba, en hora de Argentina. 0 = termina hoy; negativo = ya terminó.
  daysLeft: number;
  // Hace varios días que nadie del gimnasio entra a Gymhour.
  inactive: boolean;
  stats: TrialStats;
  frontendUrl: string;
  // Logo de Gymhour publicado en el frontend (public/email/logo-gymhour.png). Sin URL, va el nombre en texto.
  logoUrl: string | null;
  unsubscribeUrl: string | null;
};

export type RenderedEmail = { subject: string; preheader: string; html: string; text: string };

// Mismo número que el botón de soporte del frontend (SupportWhatsAppButton.jsx).
const SUPPORT_WHATSAPP = '5493415936396';
const TIMEZONE = 'America/Argentina/Buenos_Aires';
const DEFAULT_GYM_NAME = 'Mi gimnasio';

const COLOR = {
  page: '#f6f6f5',
  surface: '#ffffff',
  border: '#e7e7e7',
  muted: '#fafafa',
  text: '#202124',
  body: '#3c4043',
  soft: '#6b7280',
  // Rojo de Gymhour (#DA4632) un tono más oscuro, para que el texto blanco del botón tenga contraste AA.
  accent: '#C23B28',
};
const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif`;

type Link = { label: string; url: string };
type Block =
  | { kind: 'p'; text: string }
  | { kind: 'steps'; items: string[] }
  | { kind: 'stats'; rows: Array<[string, string]> }
  | { kind: 'note'; title: string; items: string[] }
  | { kind: 'plans'; highlight: string | null };

type EmailSpec = {
  subject: string;
  preheader: string;
  eyebrow: string;
  title: string;
  blocks: Block[];
  cta: Link;
  secondary?: Link;
};

const escapeHtml = (value: string): string => String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#039;');

// Los textos marcan énfasis con **así**: en HTML es <strong>, en texto plano se quita.
const inlineHtml = (text: string): string => escapeHtml(text)
  .replace(/\*\*(.+?)\*\*/g, `<strong style="font-weight:600; color:${COLOR.text};">$1</strong>`);
const inlineText = (text: string): string => text.replace(/\*\*(.+?)\*\*/g, '$1');

const count = (value: number): string => value.toLocaleString('es-AR');
const money = (value: number): string => `$${value.toLocaleString('es-AR')}`;
const plural = (value: number, one: string, many: string): string => `${count(value)} ${value === 1 ? one : many}`;

export const whatsappUrl = (message: string): string =>
  `https://wa.me/${SUPPORT_WHATSAPP}?text=${encodeURIComponent(message)}`;

const endDateLabel = (date: Date): string => {
  const day = date.toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: TIMEZONE }).replace(',', '');
  const time = date.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TIMEZONE });
  return `el ${day} a las ${time}`;
};

const trialEyebrow = (ctx: TrialEmailContext): string => {
  if (!ctx.hasTrial) return 'Primeros pasos';
  if (ctx.daysLeft < 0) return 'Tu prueba terminó';
  if (ctx.daysLeft === 0) return 'Tu prueba termina hoy';
  if (ctx.daysLeft === 1) return 'Te queda 1 día de prueba';
  return `Te quedan ${ctx.daysLeft} días de prueba`;
};

const esencial = BILLING_TIERS.find(tier => tier.code === 'ESSENTIAL')!;
const pro = BILLING_TIERS.find(tier => tier.code === 'PRO')!;
const PRO_FEATURES = 'control de ingreso, asistencias, predictor de bajas, asistente con IA y cobros con Mercado Pago';

// --- Contenido de cada mail ---
// Tono cercano: signos de exclamación y algún emoji, como mucho uno en el asunto y otro en el cuerpo.

const url = (ctx: TrialEmailContext, path: string): string => `${ctx.frontendUrl.replace(/\/$/, '')}${path}`;

const greeting = (ctx: TrialEmailContext): Block => ({
  kind: 'p', text: ctx.adminName?.trim() ? `¡Hola, ${ctx.adminName.trim()}!` : '¡Hola!',
});

const inactiveBlock = (ctx: TrialEmailContext): Block[] => (ctx.inactive ? [{
  kind: 'p',
  text: 'Vimos que hace unos días no entrás a Gymhour. ¿Te trabaste con algo? Escribinos por WhatsApp y lo dejamos configurado juntos.',
}] : []);

function welcome(ctx: TrialEmailContext): EmailSpec {
  const name = ctx.adminName?.trim();
  return {
    subject: '¡Tu gimnasio ya está en Gymhour! 🎉',
    preheader: ctx.hasTrial
      ? 'Tenés 14 días para probar todo, sin límite de socios.'
      : 'Te contamos los primeros pasos para dejarlo listo.',
    eyebrow: trialEyebrow(ctx),
    title: name ? `¡Hola, ${name}! 👋 Te damos la bienvenida a Gymhour` : '¡Te damos la bienvenida a Gymhour! 👋',
    blocks: [
      {
        kind: 'p',
        text: ctx.hasTrial
          ? '¡Qué bueno tenerte por acá! Durante 14 días tenés **todas las funciones habilitadas y sin límite de socios**. Para que les saques el jugo, te proponemos ir en este orden:'
          : '¡Qué bueno tenerte por acá! Para dejar tu gimnasio listo para trabajar, te proponemos ir en este orden:',
      },
      {
        kind: 'steps',
        items: [
          '**Cargá tus planes y tus socios.** Si ya los tenés en una planilla, los subís todos juntos con un Excel.',
          '**Registrá los ingresos.** Tus socios marcan la entrada con su DNI y Gymhour controla que tengan la cuota al día.',
          '**Cobrá las cuotas.** Las siguientes se generan solas y Gymhour les avisa a tus socios antes de que venzan.',
        ],
      },
      { kind: 'p', text: 'En los próximos días te vamos a ir escribiendo con tips para cada paso. Y si tenés cualquier duda, ¡escribinos cuando quieras!' },
    ],
    cta: { label: ctx.stats.onboardingCompleted ? 'Empezar a configurar' : 'Terminar de configurar mi gimnasio', url: url(ctx, '/admin/inicio') },
    secondary: { label: '¿Tenés dudas? Escribinos por WhatsApp', url: whatsappUrl('¡Hola! Estoy empezando con Gymhour y tengo una consulta.') },
  };
}

function members(ctx: TrialEmailContext): EmailSpec {
  const { stats } = ctx;
  if (stats.studentsWithPlan > 0) {
    const hasClasses = stats.classes > 0;
    return {
      subject: `¡Ya cargaste ${plural(stats.studentsWithPlan, 'socio', 'socios')}! 💪`,
      preheader: hasClasses ? 'Sigamos con las rutinas de tus socios.' : 'Sigamos con tus clases y horarios.',
      eyebrow: trialEyebrow(ctx),
      title: '¡Tus socios ya están en Gymhour!',
      blocks: [
        greeting(ctx),
        ...inactiveBlock(ctx),
        { kind: 'p', text: `¡Muy bien! Ya tenés **${plural(stats.studentsWithPlan, 'socio', 'socios')} con plan**. Con eso, Gymhour ya genera sus cuotas y les avisa antes de que venzan.` },
        hasClasses
          ? { kind: 'p', text: 'Si trabajás con rutinas, ahora toca asignarlas: cada socio ve la suya en el celular, con los ejercicios de cada día, y va registrando sus marcas.' }
          : { kind: 'p', text: 'Ahora sigamos con tus clases y horarios, con el cupo de cada una. Así tus socios reservan su turno desde el celular y vos sabés cuánta gente viene a cada clase.' },
      ],
      cta: hasClasses
        ? { label: 'Asignar una rutina', url: url(ctx, '/admin/asignar-rutinas') }
        : { label: 'Armar mis clases', url: url(ctx, '/admin/clases-actividades') },
    };
  }
  const needsPlan = stats.plans === 0;
  return {
    subject: 'Subí todos tus socios de una, con un Excel 📋',
    preheader: 'Es el paso que hace funcionar todo lo demás.',
    eyebrow: trialEyebrow(ctx),
    title: 'Empecemos por tus socios',
    blocks: [
      greeting(ctx),
      ...inactiveBlock(ctx),
      { kind: 'p', text: 'Cargar a tus socios es el primer gran paso: con ellos adentro, Gymhour ya puede controlar el ingreso, generar las cuotas y avisarles antes de que venzan.' },
      { kind: 'p', text: 'Y lo mejor: si los tenés en una planilla, **no hace falta cargarlos uno por uno.**' },
      {
        kind: 'steps',
        items: [
          ...(needsPlan ? ['**Creá los planes que ofrecés**, con su precio, duración y cantidad de sesiones.'] : []),
          'En **Socios**, tocá **Importar** y descargá la plantilla de Excel.',
          'Completala con tus socios. Si querés, indicá cuándo empieza su período y si ya pagaron.',
          'Subila: antes de importar ves una vista previa y Gymhour te marca las filas con errores.',
        ],
      },
    ],
    cta: needsPlan
      ? { label: 'Crear mi primer plan', url: url(ctx, '/admin/planes?action=create') }
      : { label: 'Importar mis socios', url: url(ctx, '/admin/usuarios?action=import') },
    secondary: { label: 'Prefiero cargar un socio a mano', url: url(ctx, '/admin/crear-usuario') },
  };
}

function checkIn(ctx: TrialEmailContext): EmailSpec {
  const { stats } = ctx;
  if (stats.attendances > 0) {
    return {
      subject: `¡Ya registraste ${plural(stats.attendances, 'ingreso', 'ingresos')}! 🙌`,
      preheader: 'Mirá quién viene y quién dejó de venir.',
      eyebrow: trialEyebrow(ctx),
      title: '¡Tu gimnasio ya registra los ingresos!',
      blocks: [
        greeting(ctx),
        ...inactiveBlock(ctx),
        { kind: 'p', text: `¡Excelente! Llevás **${plural(stats.attendances, 'ingreso registrado', 'ingresos registrados')}**. Cada uno queda guardado, así que te olvidás de la planilla en la recepción.` },
        { kind: 'p', text: 'En **Asistencias** ves cuánta gente viene cada día, los horarios con más movimiento y qué socios dejaron de venir, antes de que se den de baja.' },
      ],
      cta: { label: 'Ver asistencias', url: url(ctx, '/admin/asistencias') },
    };
  }
  if (stats.activeStudents === 0) {
    return {
      subject: 'Te falta un solo paso para arrancar',
      preheader: 'Cargá tus socios y en minutos registrás el primer ingreso.',
      eyebrow: trialEyebrow(ctx),
      title: 'Te falta un solo paso para arrancar',
      blocks: [
        greeting(ctx),
        ...inactiveBlock(ctx),
        { kind: 'p', text: 'Todavía no cargaste socios, ¡y son los que hacen funcionar todo lo demás! Con ellos adentro, ya podés registrar sus ingresos y sus cuotas.' },
        { kind: 'p', text: 'Si los tenés en una planilla, en **Socios → Importar** descargás la plantilla de Excel y los subís todos juntos.' },
      ],
      cta: { label: 'Importar mis socios', url: url(ctx, '/admin/usuarios?action=import') },
      secondary: { label: '¿Te damos una mano? Escribinos por WhatsApp', url: whatsappUrl('¡Hola! Necesito ayuda para cargar mis socios en Gymhour.') },
    };
  }
  return {
    subject: 'Que tus socios marquen el ingreso solos 📲',
    preheader: 'Una tablet en la entrada y Gymhour controla quién puede pasar.',
    eyebrow: trialEyebrow(ctx),
    title: 'Controlá el ingreso sin estar en la puerta',
    blocks: [
      greeting(ctx),
      ...inactiveBlock(ctx),
      { kind: 'p', text: '¿Te imaginás no tener que estar pendiente de quién entra? Poné una tablet o una computadora en la entrada con la pantalla de ingreso de Gymhour. Cada socio escribe su DNI y Gymhour lo deja pasar **si tiene la cuota al día y le quedan sesiones**. Si no, le avisa por qué.' },
      { kind: 'p', text: 'Cada ingreso queda registrado, y en Asistencias ves quién viene y quién dejó de venir.' },
      { kind: 'note', title: 'Para dejarla funcionando', items: [
        'Abrí la pantalla de ingreso en el dispositivo de la entrada.',
        'Probala con tu DNI o el de un socio.',
        'Dejala abierta: queda lista para el día siguiente.',
      ] },
      { kind: 'p', text: 'El control de ingreso es parte del plan Pro. Durante la prueba lo tenés habilitado, ¡así que aprovechalo!' },
    ],
    cta: { label: 'Abrir la pantalla de ingreso', url: url(ctx, '/admin/ingreso') },
  };
}

function payments(ctx: TrialEmailContext): EmailSpec {
  const { stats } = ctx;
  return {
    subject: 'Dejá que Gymhour cobre y avise por vos 💸',
    preheader: 'Cuotas que se generan solas, avisos automáticos y cobros con Mercado Pago.',
    eyebrow: trialEyebrow(ctx),
    title: 'Tus cuotas, en piloto automático',
    blocks: [
      greeting(ctx),
      ...inactiveBlock(ctx),
      { kind: 'p', text: 'Esto te va a ahorrar mucho tiempo: después de la primera cuota de cada socio, **las siguientes se generan solas** al empezar cada período. Y Gymhour les escribe por vos:' },
      { kind: 'steps', items: [
        'Cuando su cuota está por vencer.',
        'Cuando hace dos semanas que no vienen.',
        'El día de su cumpleaños 🎂',
      ] },
      stats.mpConnected
        ? { kind: 'p', text: '¡Y ya conectaste Mercado Pago! Tus socios pagan desde su cuenta y el pago se registra solo.' }
        : { kind: 'p', text: 'Y si conectás tu cuenta de Mercado Pago, tus socios pagan desde el celular o se adhieren al débito automático, y **el pago se registra solo**, sin que tengas que cargarlo. La plata va directo a tu cuenta.' },
      { kind: 'note', title: 'También en el plan Pro', items: [
        '**Predictor de bajas:** te muestra qué socios están por dejar y te ayuda a escribirles a tiempo.',
        '**Asistente con IA:** arma rutinas y responde preguntas sobre tu gimnasio.',
      ] },
      { kind: 'p', text: 'Los cobros con Mercado Pago también son del plan Pro. Durante la prueba tenés todo habilitado, ¡probalo!' },
    ],
    cta: stats.mpConnected
      ? { label: 'Ver el predictor de bajas', url: url(ctx, '/admin/predictor-bajas') }
      : { label: 'Conectar Mercado Pago', url: url(ctx, '/admin/configuracion') },
    secondary: stats.mpConnected ? undefined : { label: 'Ver el predictor de bajas', url: url(ctx, '/admin/predictor-bajas') },
  };
}

const usageRows = (stats: TrialStats): Array<[string, string]> => [
  ['Socios activos', count(stats.activeStudents)],
  ['Ingresos registrados', count(stats.attendances)],
  ['Cuotas cobradas', count(stats.paidFees)],
];
const hasUsage = (stats: TrialStats): boolean => stats.activeStudents + stats.attendances + stats.paidFees > 0;

// Qué plan le corresponde según lo que usó durante la prueba.
function planHighlight(stats: TrialStats): string | null {
  if (stats.activeStudents > pro.maxUsers) return null;
  const proFeatures = [
    stats.attendances > 0 ? 'el control de ingreso' : null,
    stats.mpConnected ? 'los cobros con Mercado Pago' : null,
  ].filter(Boolean);
  if (stats.activeStudents > esencial.maxUsers) return `Con ${count(stats.activeStudents)} socios activos, tu plan es el Pro.`;
  if (proFeatures.length) return `Usaste ${proFeatures.join(' y ')}, ${proFeatures.length === 1 ? 'que es' : 'que son'} del plan Pro.`;
  return null;
}

function lastDays(ctx: TrialEmailContext): EmailSpec {
  const { stats } = ctx;
  const subject = ctx.daysLeft <= 0 ? 'Tu prueba de Gymhour termina hoy ⏳'
    : ctx.daysLeft === 1 ? '¡Tu prueba de Gymhour termina mañana! ⏳'
      : `Te quedan ${ctx.daysLeft} días de prueba en Gymhour ⏳`;
  const enterprise = stats.activeStudents > pro.maxUsers;
  const used = hasUsage(stats);
  return {
    subject,
    preheader: 'Elegí tu plan y tu gimnasio sigue funcionando sin cortes.',
    eyebrow: trialEyebrow(ctx),
    title: `Tu prueba termina ${endDateLabel(ctx.trialEndsAt)}`,
    blocks: [
      greeting(ctx),
      used
        ? { kind: 'p', text: '¡Mirá todo lo que hiciste en Gymhour hasta ahora!' }
        : { kind: 'p', text: 'Vimos que todavía no llegaste a cargar tu gimnasio, ¡pero estás a tiempo! Si te falta tiempo o no sabés por dónde empezar, escribinos por WhatsApp y te ayudamos a configurarlo.' },
      ...(used ? [{ kind: 'stats', rows: usageRows(stats) } as Block] : []),
      { kind: 'p', text: 'Cuando termina la prueba, Gymhour queda en pausa hasta que elijas un plan: ni vos ni tus socios pueden entrar. Pero no te preocupes: **tus datos no se borran.**' },
      enterprise
        ? { kind: 'p', text: `Con ${count(stats.activeStudents)} socios activos, tu gimnasio necesita el plan A medida. ¡Escribinos y lo armamos con vos!` }
        : { kind: 'plans', highlight: planHighlight(stats) },
    ],
    cta: enterprise
      ? { label: 'Hablar por WhatsApp', url: whatsappUrl('¡Hola! Quiero el plan A medida de Gymhour.') }
      : used
        ? { label: 'Elegir mi plan', url: url(ctx, '/admin/suscripcion') }
        : { label: 'Hablar por WhatsApp', url: whatsappUrl('¡Hola! Necesito ayuda para configurar mi gimnasio en Gymhour.') },
    secondary: !enterprise && !used ? { label: 'Ver los planes', url: url(ctx, '/admin/suscripcion') } : undefined,
  };
}

function expired(ctx: TrialEmailContext): EmailSpec {
  const { stats } = ctx;
  const enterprise = stats.activeStudents > pro.maxUsers;
  const saved = stats.activeStudents > 0
    ? `Todo lo que cargaste sigue guardado: **${plural(stats.activeStudents, 'socio', 'socios')}**, sus cuotas y su historial.`
    : 'Todo lo que cargaste sigue guardado.';
  return {
    subject: 'Tu prueba terminó, ¡pero tus datos siguen acá!',
    preheader: 'Elegí un plan y seguí justo donde lo dejaste.',
    eyebrow: 'Tu prueba terminó',
    title: 'Tu prueba terminó, ¡pero tus datos siguen acá!',
    blocks: [
      greeting(ctx),
      { kind: 'p', text: `Por ahora, Gymhour quedó en pausa: ni vos ni tus socios pueden entrar hasta que elijas un plan. ${saved}` },
      { kind: 'p', text: 'Mientras tanto, tampoco se generan las cuotas nuevas ni se les mandan avisos a tus socios.' },
      enterprise
        ? { kind: 'p', text: `Con ${count(stats.activeStudents)} socios activos, tu gimnasio necesita el plan A medida. ¡Escribinos y lo armamos con vos!` }
        : { kind: 'p', text: `Lo activás en un minuto, con tarjeta o transferencia: **Esencial a ${money(esencial.monthlyArs)}** o **Pro a ${money(pro.monthlyArs)}** por mes. Vuelve a funcionar apenas se acredita el pago. ¡Te esperamos!` },
    ],
    cta: enterprise
      ? { label: 'Hablar por WhatsApp', url: whatsappUrl('¡Hola! Quiero el plan A medida de Gymhour.') }
      : { label: 'Elegir mi plan', url: url(ctx, '/admin/suscripcion') },
    secondary: enterprise ? undefined : { label: '¿Dudas con los planes? Escribinos por WhatsApp', url: whatsappUrl('¡Hola! Tengo una consulta sobre los planes de Gymhour.') },
  };
}

function feedback(ctx: TrialEmailContext): EmailSpec {
  return {
    subject: '¿Qué te faltó para seguir con Gymhour? 🤔',
    preheader: 'Una pregunta cortita. ¡Tu respuesta nos ayuda un montón!',
    eyebrow: 'Tu prueba terminó',
    title: '¿Nos contás qué te faltó?',
    blocks: [
      greeting(ctx),
      { kind: 'p', text: 'Hace unos días terminó tu prueba de Gymhour y no elegiste un plan. ¡Nos encantaría saber por qué!' },
      { kind: 'p', text: '¿Te faltó alguna función, fue el precio o no llegaste a probarlo? Mandanos un mensajito por WhatsApp: lo leemos nosotros y te respondemos.' },
      { kind: 'p', text: 'Y si algún día querés retomar, tus datos siguen guardados. 😉' },
    ],
    cta: { label: 'Responder por WhatsApp', url: whatsappUrl('¡Hola! Probé Gymhour y les cuento qué me faltó: ') },
    secondary: { label: 'Elegir un plan', url: url(ctx, '/admin/suscripcion') },
  };
}

const BUILDERS: Record<TrialEmailStep, (ctx: TrialEmailContext) => EmailSpec> = {
  WELCOME: welcome, MEMBERS: members, CHECK_IN: checkIn, PAYMENTS: payments,
  LAST_DAYS: lastDays, EXPIRED: expired, FEEDBACK: feedback,
};

// --- Maquetado ---

const P_STYLE = `margin:0 0 16px; font-size:15px; line-height:1.6; color:${COLOR.body};`;

function blockHtml(block: Block): string {
  switch (block.kind) {
    case 'p':
      return `<p style="${P_STYLE}">${inlineHtml(block.text)}</p>`;
    case 'steps':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 8px;">${block.items.map((item, index) => `
        <tr>
          <td width="32" valign="top" style="padding:2px 0 12px;">
            <div style="width:22px; height:22px; border:1px solid ${COLOR.border}; border-radius:11px; text-align:center; font-size:12px; line-height:22px; color:${COLOR.soft};">${index + 1}</div>
          </td>
          <td valign="top" style="padding:0 0 12px; font-size:15px; line-height:1.6; color:${COLOR.body};">${inlineHtml(item)}</td>
        </tr>`).join('')}
      </table>`;
    case 'stats':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px; border-top:1px solid ${COLOR.border};">${block.rows.map(([label, value]) => `
        <tr>
          <td style="padding:12px 0; border-bottom:1px solid ${COLOR.border}; font-size:15px; color:${COLOR.body};">${escapeHtml(label)}</td>
          <td align="right" style="padding:12px 0; border-bottom:1px solid ${COLOR.border}; font-size:15px; font-weight:500; color:${COLOR.text};">${escapeHtml(value)}</td>
        </tr>`).join('')}
      </table>`;
    case 'note':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;">
        <tr><td style="background:${COLOR.muted}; border:1px solid ${COLOR.border}; border-radius:8px; padding:16px 18px;">
          <p style="margin:0 0 8px; font-size:14px; font-weight:500; color:${COLOR.text};">${escapeHtml(block.title)}</p>
          ${block.items.map(item => `<p style="margin:0 0 6px; font-size:14px; line-height:1.55; color:${COLOR.body};">${inlineHtml(item)}</p>`).join('')}
        </td></tr>
      </table>`;
    case 'plans': {
      const plans = [
        { name: 'Esencial', price: esencial.monthlyArs, detail: `Hasta ${esencial.maxUsers} socios activos. Socios, planes, cuotas, clases, turnos y rutinas.` },
        { name: 'Pro', price: pro.monthlyArs, detail: `Hasta ${pro.maxUsers} socios activos. Todo lo de Esencial, más ${PRO_FEATURES}.` },
      ];
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 ${block.highlight ? '12' : '20'}px; border:1px solid ${COLOR.border}; border-radius:8px; border-collapse:separate;">${plans.map((plan, index) => `
        <tr><td style="padding:16px 18px;${index ? ` border-top:1px solid ${COLOR.border};` : ''}">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
            <td style="font-size:15px; font-weight:500; color:${COLOR.text};">${plan.name}</td>
            <td align="right" style="font-size:15px; color:${COLOR.text};"><span style="font-weight:500;">${money(plan.price)}</span><span style="color:${COLOR.soft};"> por mes</span></td>
          </tr></table>
          <p style="margin:6px 0 0; font-size:14px; line-height:1.55; color:${COLOR.soft};">${escapeHtml(plan.detail)}</p>
        </td></tr>`).join('')}
      </table>${block.highlight ? `<p style="${P_STYLE}">${inlineHtml(block.highlight)}</p>` : ''}`;
    }
  }
}

function blockText(block: Block): string {
  switch (block.kind) {
    case 'p': return inlineText(block.text);
    case 'steps': return block.items.map((item, index) => `${index + 1}. ${inlineText(item)}`).join('\n');
    case 'stats': return block.rows.map(([label, value]) => `${label}: ${value}`).join('\n');
    case 'note': return [block.title, ...block.items.map(item => `- ${inlineText(item)}`)].join('\n');
    case 'plans': return [
      `Esencial: ${money(esencial.monthlyArs)} por mes, hasta ${esencial.maxUsers} socios activos.`,
      `Pro: ${money(pro.monthlyArs)} por mes, hasta ${pro.maxUsers} socios activos. Suma ${PRO_FEATURES}.`,
      ...(block.highlight ? [inlineText(block.highlight)] : []),
    ].join('\n');
  }
}

const footerReason = (ctx: TrialEmailContext): string => {
  const gym = ctx.gymName?.trim();
  return gym && gym !== DEFAULT_GYM_NAME
    ? `Te escribimos porque creaste ${gym} en Gymhour con este email.`
    : 'Te escribimos porque creaste tu gimnasio en Gymhour con este email.';
};

// El archivo mide 602 × 142: se muestra a 119 × 28 (misma proporción), y se ve nítido en pantallas retina.
const LOGO_WIDTH = 119;
const LOGO_HEIGHT = 28;

function layout(spec: EmailSpec, ctx: TrialEmailContext): string {
  const logo = ctx.logoUrl
    ? `<img src="${escapeHtml(ctx.logoUrl)}" width="${LOGO_WIDTH}" height="${LOGO_HEIGHT}" alt="Gymhour" style="display:block; width:${LOGO_WIDTH}px; height:${LOGO_HEIGHT}px; border:0; outline:none; text-decoration:none; color:${COLOR.text}; font-size:17px; font-weight:600;">`
    : 'Gymhour';
  const unsubscribe = ctx.unsubscribeUrl
    ? ` <a href="${escapeHtml(ctx.unsubscribeUrl)}" style="color:${COLOR.soft}; text-decoration:underline;">Dejar de recibir estos consejos</a>.`
    : '';
  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <title>${escapeHtml(spec.subject)}</title>
  <style>
    body, table, td, a { -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
    a { color:${COLOR.accent}; }
    @media (max-width:520px) {
      .gh-card { padding:28px 22px !important; }
      .gh-title { font-size:21px !important; }
    }
  </style>
</head>
<body style="margin:0; padding:0; background:${COLOR.page}; font-family:${FONT};">
  <div style="display:none; max-height:0; overflow:hidden; opacity:0; color:transparent;">${escapeHtml(spec.preheader)}${'&#847;&zwnj;&nbsp;'.repeat(40)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${COLOR.page};">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
        <tr><td style="padding:0 4px 20px; font-family:${FONT}; font-size:17px; font-weight:600; color:${COLOR.text};">${logo}</td></tr>
        <tr><td class="gh-card" style="background:${COLOR.surface}; border:1px solid ${COLOR.border}; border-radius:12px; padding:36px 40px; font-family:${FONT};">
          <p style="margin:0 0 8px; font-size:13px; line-height:1.4; color:${COLOR.soft};">${escapeHtml(spec.eyebrow)}</p>
          <h1 class="gh-title" style="margin:0 0 20px; font-size:23px; line-height:1.3; font-weight:500; color:${COLOR.text}; letter-spacing:-0.01em;">${escapeHtml(spec.title)}</h1>
          ${spec.blocks.map(blockHtml).join('\n          ')}
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 ${spec.secondary ? '16' : '28'}px;">
            <tr><td style="border-radius:6px; background:${COLOR.accent};">
              <a href="${escapeHtml(spec.cta.url)}" target="_blank" rel="noopener noreferrer" style="display:inline-block; padding:12px 22px; font-family:${FONT}; font-size:15px; font-weight:500; line-height:1.2; color:#ffffff; text-decoration:none; border-radius:6px;">${escapeHtml(spec.cta.label)}</a>
            </td></tr>
          </table>
          ${spec.secondary ? `<p style="margin:0 0 28px; font-size:14px; line-height:1.5;"><a href="${escapeHtml(spec.secondary.url)}" target="_blank" rel="noopener noreferrer" style="color:${COLOR.accent}; text-decoration:none;">${escapeHtml(spec.secondary.label)}</a></p>` : ''}
          <p style="margin:0; padding-top:20px; border-top:1px solid ${COLOR.border}; font-size:15px; line-height:1.5; color:${COLOR.body};">¡Un abrazo!<br><span style="font-size:14px; color:${COLOR.soft};">El equipo de Gymhour</span></p>
        </td></tr>
        <tr><td style="padding:16px 4px 0; font-family:${FONT}; font-size:12px; line-height:1.6; color:${COLOR.soft};">${escapeHtml(footerReason(ctx))}${unsubscribe}</td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function plainText(spec: EmailSpec, ctx: TrialEmailContext): string {
  return [
    spec.eyebrow,
    spec.title,
    ...spec.blocks.map(blockText),
    `${spec.cta.label}: ${spec.cta.url}`,
    ...(spec.secondary ? [`${spec.secondary.label}: ${spec.secondary.url}`] : []),
    '¡Un abrazo!\nEl equipo de Gymhour',
    '--',
    footerReason(ctx),
    ...(ctx.unsubscribeUrl ? [`Dejar de recibir estos consejos: ${ctx.unsubscribeUrl}`] : []),
  ].join('\n\n');
}

export function renderTrialEmail(step: TrialEmailStep, ctx: TrialEmailContext): RenderedEmail {
  const spec = BUILDERS[step](ctx);
  return { subject: spec.subject, preheader: spec.preheader, html: layout(spec, ctx), text: plainText(spec, ctx) };
}
