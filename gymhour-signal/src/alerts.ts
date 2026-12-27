import nodemailer from 'nodemailer';
import type { Report } from './report.js';
import type { AlertReason } from './store.js';

export type Mail = { to: string; subject: string; text: string; html: string };
export type SendMail = (mail: Mail) => Promise<void>;

const escapeHtml = (value: string): string => value
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
const ROLE = { ADMIN: 'Administrador', TRAINER: 'Entrenador', STUDENT: 'Socio' } as Record<string, string>;
const TITLES: Record<AlertReason, string> = {
  message: 'Mensaje de un usuario', new: 'Falla nueva', reopened: 'Volvió una falla resuelta', again: 'Volvió una falla abierta',
};

export function buildAlert(reason: AlertReason, { event, feedback }: Report, groupId: number, env = process.env): Omit<Mail, 'to'> {
  const what = event.kind === 'http' ? `${event.method} ${event.endpoint} (${event.status})`
    : event.kind === 'network' ? 'La API no responde' : `Pantalla rota: ${event.message}`;
  const rows: [string, string | null][] = [
    ['Qué falló', what],
    ['Detalle', event.kind === 'http' ? event.message : null],
    ['Gimnasio', event.tenantId ? `${event.tenantName ?? 'Sin nombre'} (ID ${event.tenantId})` : 'Sin sesión iniciada'],
    ['Usuario', event.userId ? `${ROLE[event.role ?? ''] ?? 'Usuario'} (ID ${event.userId})` : null],
    ['Pantalla', event.screen],
    ['Contacto', feedback?.contact ?? null],
    ['Cuándo', new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'America/Argentina/Buenos_Aires' }).format(event.occurredAt)],
  ];
  const shown = rows.filter((row): row is [string, string] => Boolean(row[1]));
  const link = env.BACKOFFICE_URL ? `${env.BACKOFFICE_URL.replace(/\/$/, '')}/errores?id=${groupId}` : null;
  const text = [
    ...(feedback ? [`"${feedback.message}"`, ''] : []), ...shown.map(([label, value]) => `${label}: ${value}`), ...(link ? ['', `Ver en el backoffice: ${link}`] : []),
  ].join('\n');
  const html = `<div style="font-family:-apple-system,'Segoe UI',sans-serif;color:#202124;font-size:14px;line-height:1.55;max-width:560px">
    <h1 style="font-size:18px;font-weight:500;margin:0 0 16px">${escapeHtml(TITLES[reason])}</h1>
    ${feedback ? `<p style="margin:0 0 16px;padding:12px 16px;border-left:3px solid #c2410c;background:#f5f5f5;white-space:pre-wrap">${escapeHtml(feedback.message)}</p>` : ''}
    <table style="border-collapse:collapse">${shown.map(([label, value]) => `<tr><td style="padding:4px 16px 4px 0;color:#6b7280;vertical-align:top">${label}</td><td style="padding:4px 0">${escapeHtml(value)}</td></tr>`).join('')}</table>
    ${link ? `<p style="margin:20px 0 0"><a href="${escapeHtml(link)}" style="color:#c2410c">Ver en el backoffice</a></p>` : ''}
  </div>`;
  // Un salto de línea en el asunto permitiría agregar encabezados al mail.
  const subject = `[Gymhour] ${TITLES[reason]}: ${what}`.replace(/\s+/g, ' ').slice(0, 150);
  return { subject, text, html };
}

export const alertRecipients = (env = process.env): string[] => (env.ALERT_EMAILS ?? '').split(',').map(item => item.trim()).filter(Boolean);

export const smtpMail: SendMail | null = process.env.SMTP_HOST ? async mail => {
  const port = Number(process.env.SMTP_PORT) || 587;
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port, secure: port === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    connectionTimeout: 8_000, greetingTimeout: 8_000, socketTimeout: 12_000,
  });
  await transport.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, ...mail });
} : null;
