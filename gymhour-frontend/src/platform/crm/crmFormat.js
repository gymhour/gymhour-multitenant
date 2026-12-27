import { buildWhatsappLink } from '../../utils/arWhatsapp';

export const STAGE_LABELS = {
  TRIAL: 'En prueba', PAID: 'Pago', TRIAL_ENDED: 'Prueba vencida', LAPSED: 'Pago vencido', EXEMPT: 'Acceso conservado',
};
export const MAIL_LABELS = {
  WELCOME: 'Bienvenida', MEMBERS: 'Cargar socios', CHECK_IN: 'Pantalla de ingreso', PAYMENTS: 'Cobros y cuotas',
  LAST_DAYS: 'Últimos días', EXPIRED: 'Prueba terminada', FEEDBACK: 'Qué le faltó',
};
export const MAIL_STOP_LABELS = {
  SUSPENDED: 'El gimnasio está suspendido: no recibe más mails.',
  EXEMPT: 'Conserva el acceso sin prueba: no recibe estos mails.',
  PAID: 'Ya pagó: la secuencia de la prueba se cortó.',
  NO_TRIAL: 'Se registró sin prueba gratuita: no recibe estos mails.',
  UNSUBSCRIBED: 'Se dio de baja de los mails de la prueba.',
};
export const PLAN_LABELS = { ESSENTIAL: 'Esencial', PRO: 'Pro' };
export const LABEL_COLORS = {
  gray: 'Gris', red: 'Rojo', amber: 'Ámbar', green: 'Verde', teal: 'Turquesa', blue: 'Azul', violet: 'Violeta', pink: 'Rosa',
};

const DAY_MS = 86400000;
export const plural = (count, one, many) => `${new Intl.NumberFormat('es-AR').format(count)} ${count === 1 ? one : many}`;

// Las fechas sin hora ("2026-12-30") se leen como hora local: si no, en Argentina mostrarían el día anterior.
const toDate = value => new Date(typeof value === 'string' && value.length === 10 ? `${value}T00:00:00` : value);

export const shortDate = value => {
  if (!value) return '—';
  const day = toDate(value);
  const sameYear = day.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat('es-AR', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) }).format(day);
};
export const fullDate = value => (value
  ? new Intl.DateTimeFormat('es-AR', { dateStyle: 'medium', timeStyle: 'short' }).format(toDate(value)) : '');

const calendarDaysAgo = value => {
  const start = day => new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  return Math.round((start(new Date()) - start(toDate(value))) / DAY_MS);
};

export const relativeDate = value => {
  if (!value) return 'Nunca';
  const days = calendarDaysAgo(value);
  if (days <= 0) return 'Hoy';
  if (days === 1) return 'Ayer';
  return days < 30 ? `Hace ${days} días` : shortDate(value);
};

/** Fecha local en el formato de los campos de fecha, a tantos días de hoy. */
export const dayFromToday = (days = 0) => {
  const now = new Date();
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
};

/** Qué dice la suscripción en la segunda línea, y si hay que mirarla ya. */
export const subscriptionDetail = ({ stage, endsAt, daysLeft, hadTrial, inGrace }) => {
  if (stage === 'EXEMPT' || daysLeft === null) return { text: '', urgent: false };
  if (stage === 'TRIAL') {
    return { text: daysLeft <= 0 ? 'Termina hoy' : daysLeft === 1 ? 'Queda 1 día' : `Quedan ${daysLeft} días`, urgent: daysLeft <= 3 };
  }
  if (stage === 'PAID') return { text: inGrace ? 'Cobro pendiente' : `Hasta el ${shortDate(endsAt)}`, urgent: inGrace };
  if (stage === 'TRIAL_ENDED' && !hadTrial) return { text: 'Se registró sin prueba', urgent: false };
  return { text: daysLeft >= 0 ? 'Venció hoy' : `Hace ${plural(-daysLeft, 'día', 'días')}`, urgent: false };
};

export const followUpText = followUp => {
  if (!followUp) return '';
  const { daysUntil, on } = followUp;
  if (daysUntil < 0) return daysUntil === -1 ? 'Era ayer' : `Atrasado ${-daysUntil} días`;
  return daysUntil === 0 ? 'Hoy' : daysUntil === 1 ? 'Mañana' : shortDate(on);
};

/** Título de la fila. Hasta que el gimnasio elige un nombre, el mail identifica mejor que "Mi gimnasio". */
export const gymTitle = row => (row.named ? row.name : row.contact.email || row.name);
export const gymSubtitle = row => (row.named ? row.contact.email : 'Sin configurar');

export const whatsappLink = phone => {
  const argentine = buildWhatsappLink(phone);
  if (argentine) return argentine;
  // Números de otros países: solo si vienen con el código internacional.
  const digits = String(phone ?? '').replace(/\D/g, '');
  return /^\s*\+/.test(phone ?? '') && !digits.startsWith('54') && digits.length >= 8 && digits.length <= 15
    ? `https://wa.me/${digits}` : '';
};

// --- Filtros ---

const YES_NO = (yes, no) => [{ value: 'yes', label: yes }, { value: 'no', label: no }];
const mailOptions = Object.entries(MAIL_LABELS).map(([value, label]) => ({ value, label }));

export const filterFields = labels => {
  const options = kind => labels.filter(label => label.kind === kind)
    .map(label => ({ value: String(label.id), label: label.name, color: label.color }));
  return [
    { key: 'tag', label: 'Tiene la etiqueta', options: [...options('TAG'), { value: 'none', label: 'Sin etiquetas' }] },
    { key: 'notTag', label: 'No tiene la etiqueta', options: options('TAG') },
    { key: 'owner', label: 'Responsable', options: [...options('OWNER'), { value: 'none', label: 'Sin responsable' }] },
    { key: 'followUp', label: 'Próximo contacto', options: [
      { value: 'overdue', label: 'Atrasado' }, { value: 'today', label: 'Hoy' },
      { value: 'week', label: 'En los próximos 7 días' }, { value: 'none', label: 'Sin fecha' },
    ] },
    { key: 'stage', label: 'Suscripción', options: Object.entries(STAGE_LABELS).map(([value, label]) => ({ value, label })) },
    { key: 'trialDays', label: 'La prueba termina', single: true, options: [
      { value: '0', label: 'Hoy' }, { value: '3', label: 'En 3 días o menos' }, { value: '7', label: 'En 7 días o menos' },
    ] },
    { key: 'createdFrom', to: 'createdTo', type: 'dates', label: 'Fecha de registro' },
    { key: 'activity', label: 'Última actividad', options: [
      { value: 'recent', label: 'En los últimos 3 días' }, { value: 'idle', label: 'Hace más de 7 días' }, { value: 'never', label: 'Nunca entró' },
    ] },
    { key: 'mail', label: 'Mail enviado', options: [
      ...mailOptions, { value: 'none', label: 'Ninguno' }, { value: 'unsubscribed', label: 'Se dio de baja' },
    ] },
    { key: 'notMail', label: 'Mail sin enviar', options: mailOptions },
    { key: 'students', label: 'Socios activos', options: [
      { value: '0', label: 'Ninguno' }, { value: '1-30', label: '1 a 30' }, { value: '31-100', label: '31 a 100' }, { value: '101+', label: 'Más de 100' },
    ] },
    { key: 'location', type: 'text', label: 'Ubicación', placeholder: 'Ciudad, provincia o dirección' },
    { key: 'phone', label: 'Teléfono', options: YES_NO('Con teléfono', 'Sin teléfono') },
    { key: 'onboarding', label: 'Configuración inicial', options: YES_NO('Completa', 'Pendiente') },
    { key: 'verified', label: 'Email verificado', options: YES_NO('Sí', 'No') },
    { key: 'source', label: 'Origen', options: [{ value: 'meta', label: 'Anuncio de Meta' }, { value: 'other', label: 'Otro' }] },
    { key: 'status', label: 'Cuenta', options: [{ value: 'ACTIVE', label: 'Activa' }, { value: 'SUSPENDED', label: 'Suspendida' }] },
  ];
};

export const splitValues = value => (value ? value.split(',').filter(Boolean) : []);

/** Texto del filtro aplicado, o null si no está en uso. */
export const filterSummary = (field, params) => {
  if (field.type === 'dates') {
    const from = params.get(field.key); const to = params.get(field.to);
    if (!from && !to) return null;
    if (from && to) return from === to ? shortDate(from) : `${shortDate(from)} al ${shortDate(to)}`;
    return from ? `desde el ${shortDate(from)}` : `hasta el ${shortDate(to)}`;
  }
  const value = params.get(field.key);
  if (!value) return null;
  if (field.type === 'text') return value;
  return splitValues(value).map(item => field.options.find(option => option.value === item)?.label ?? 'eliminada').join(', ');
};
