import { buildWhatsappLink } from '../../utils/arWhatsapp';
import { shortDate } from '../crm/crmFormat';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const ROLE_LABELS = { ADMIN: 'Administrador', TRAINER: 'Entrenador', STUDENT: 'Socio' };

/** Los errores recientes importan al minuto; los viejos, con la fecha alcanza. */
export const timeAgo = (value, now = Date.now()) => {
  const elapsed = now - new Date(value).getTime();
  if (elapsed < MINUTE) return 'Recién';
  if (elapsed < HOUR) return `Hace ${Math.floor(elapsed / MINUTE)} min`;
  if (elapsed < DAY) return `Hace ${Math.floor(elapsed / HOUR)} h`;
  if (elapsed < 2 * DAY) return 'Hace 1 día';
  return elapsed < 30 * DAY ? `Hace ${Math.floor(elapsed / DAY)} días` : shortDate(value);
};

/** Segunda línea: el dato técnico. La primera es lo que vio la persona. */
export const errorSubtitle = ({ kind, method, endpoint, status }) => ({
  http: `${method} ${endpoint} · ${status}`,
  network: 'Los pedidos no reciben respuesta',
  crash: 'Pantalla rota',
  js: 'Error de JavaScript, la pantalla siguió andando',
}[kind]);

/** Quién lo sufrió. Sin sesión (login, registro) no hay a quién mostrar. */
export const reporterText = ({ tenant, tenantId, tenantName, user, userId, role }) => {
  const gym = tenant?.name ?? tenantName ?? (tenantId ? `Gimnasio ${tenantId}` : null);
  const person = user?.name ?? user?.email ?? (userId ? `Usuario ${userId}` : null);
  return [gym, person, ROLE_LABELS[user?.role ?? role]].filter(Boolean).join(' · ') || 'Sin sesión iniciada';
};

/** Cómo responderle: primero el contacto que dejó, después los datos de su cuenta. */
export const replyLinks = ({ contact, user }) => {
  const typed = contact?.trim() ?? '';
  const email = typed.match(/[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+/)?.[0] ?? user?.email ?? null;
  return { whatsapp: buildWhatsappLink(typed.includes('@') ? '' : typed) || buildWhatsappLink(user?.phone) || null, email };
};

export const browserName = userAgent => {
  if (!userAgent) return null;
  const device = /iPhone/.test(userAgent) ? 'iPhone' : /iPad/.test(userAgent) ? 'iPad' : /Android/.test(userAgent) ? 'Android'
    : /Macintosh/.test(userAgent) ? 'Mac' : /Windows/.test(userAgent) ? 'Windows' : /Linux/.test(userAgent) ? 'Linux' : null;
  // El orden importa: Edge, Opera y Samsung también dicen Chrome, y Chrome también dice Safari.
  const browser = [['Edg', 'Edge'], ['OPR', 'Opera'], ['SamsungBrowser', 'Samsung Internet'], ['CriOS', 'Chrome'], ['FxiOS', 'Firefox'],
    ['Firefox', 'Firefox'], ['Chrome', 'Chrome'], ['Safari', 'Safari']].find(([token]) => userAgent.includes(token))?.[1];
  return [browser, device].filter(Boolean).join(' en ') || null;
};
