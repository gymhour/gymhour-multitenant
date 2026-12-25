// Vista previa de los mails de la prueba gratuita, con datos de ejemplo. No usa la base ni manda nada.
//
//   npm run mails:preview -- [carpeta]
//
// Escribe un HTML por mail y un index.html para verlos todos, en ancho de computadora y de celular.
// La carpeta queda completa (incluye el logo): se puede mover o compartir.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderTrialEmail, type TrialEmailContext, type TrialEmailStep, type TrialStats } from '../services/trialEmailTemplates.service.js';

const outDir = resolve(process.argv[2] ?? 'trial-email-preview');
// El logo es el mismo archivo que se publica con el frontend en public/email/. Se copia junto a los mails.
const logoPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../gymhour-frontend/public/email/logo-gymhour.png');
mkdirSync(outDir, { recursive: true });
copyFileSync(logoPath, join(outDir, 'logo-gymhour.png'));

const now = new Date();
const DAY = 86_400_000;
const empty: TrialStats = {
  activeStudents: 0, studentsWithPlan: 0, plans: 0, classes: 0, attendances: 0, paidFees: 0, mpConnected: false, onboardingCompleted: true,
};
const active: TrialStats = { ...empty, activeStudents: 84, studentsWithPlan: 84, plans: 3, classes: 0, attendances: 320, paidFees: 51 };

const base = (overrides: Partial<TrialEmailContext> = {}): TrialEmailContext => ({
  adminName: 'Laura', gymName: 'Fuerza Gym', hasTrial: true, trialEndsAt: new Date(now.getTime() + 2 * DAY),
  daysLeft: 14, inactive: false, stats: empty, frontendUrl: 'https://app.gymhour.com', logoUrl: 'logo-gymhour.png',
  unsubscribeUrl: 'https://api.gymhour.com/auth/trial-emails/unsubscribe?u=1&t=ejemplo',
  ...overrides,
});

const variants: Array<{ file: string; day: string; step: TrialEmailStep; label: string; ctx: TrialEmailContext }> = [
  { file: '00-bienvenida', day: 'Día 0', step: 'WELCOME', label: 'Bienvenida', ctx: base() },
  { file: '03-socios-sin-cargar', day: 'Día 3', step: 'MEMBERS', label: 'Todavía no cargó socios', ctx: base({ daysLeft: 11 }) },
  { file: '03-socios-cargados', day: 'Día 3', step: 'MEMBERS', label: 'Ya cargó socios', ctx: base({ daysLeft: 11, stats: { ...active, attendances: 0, paidFees: 0 } }) },
  { file: '06-ingreso', day: 'Día 6', step: 'CHECK_IN', label: 'Tiene socios, sin ingresos', ctx: base({ daysLeft: 8, stats: { ...active, attendances: 0 } }) },
  { file: '06-ingreso-con-uso', day: 'Día 6', step: 'CHECK_IN', label: 'Ya registra ingresos', ctx: base({ daysLeft: 8, stats: active }) },
  { file: '06-sin-socios-inactivo', day: 'Día 6', step: 'CHECK_IN', label: 'Sin socios y sin entrar hace días', ctx: base({ daysLeft: 8, inactive: true }) },
  { file: '09-cobros', day: 'Día 9', step: 'PAYMENTS', label: 'Sin Mercado Pago', ctx: base({ daysLeft: 5, stats: active }) },
  { file: '12-ultimos-dias', day: 'Día 12', step: 'LAST_DAYS', label: 'Con uso', ctx: base({ daysLeft: 2, stats: active }) },
  { file: '12-ultimos-dias-sin-uso', day: 'Día 12', step: 'LAST_DAYS', label: 'Sin uso', ctx: base({ daysLeft: 2 }) },
  { file: '14-prueba-terminada', day: 'Día 14', step: 'EXPIRED', label: 'Prueba terminada', ctx: base({ daysLeft: -1, trialEndsAt: now, stats: active }) },
  { file: '17-que-te-falto', day: 'Día 17', step: 'FEEDBACK', label: 'Qué le faltó', ctx: base({ daysLeft: -1, trialEndsAt: new Date(now.getTime() - 3 * DAY) }) },
];

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const sections = variants.map(variant => {
  const email = renderTrialEmail(variant.step, variant.ctx);
  writeFileSync(join(outDir, `${variant.file}.html`), email.html);
  writeFileSync(join(outDir, `${variant.file}.txt`), `Asunto: ${email.subject}\n\n${email.text}\n`);
  return `<section id="${variant.file}">
    <header>
      <p class="meta">${escape(variant.day)} · ${escape(variant.label)}</p>
      <h2>${escape(email.subject)}</h2>
      <p class="preheader">${escape(email.preheader)}</p>
      <p class="links"><a href="${variant.file}.html" target="_blank">Abrir solo</a> · <a href="${variant.file}.txt" target="_blank">Versión en texto</a></p>
    </header>
    <div class="frames">
      <figure><figcaption>Computadora</figcaption><iframe src="${variant.file}.html" width="640" height="1000" loading="lazy" title="${escape(email.subject)} en computadora"></iframe></figure>
      <figure><figcaption>Celular</figcaption><iframe src="${variant.file}.html" width="375" height="1000" loading="lazy" title="${escape(email.subject)} en celular"></iframe></figure>
    </div>
  </section>`;
}).join('\n');

const nav = variants.map(variant => `<li><a href="#${variant.file}">${escape(variant.day)} · ${escape(variant.label)}</a></li>`).join('');

writeFileSync(join(outDir, 'index.html'), `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <title>Mails de la prueba gratuita · Vista previa</title>
  <style>
    body { margin:0; background:#fafafa; color:#202124; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
    .page { display:grid; grid-template-columns:240px 1fr; gap:32px; max-width:1180px; margin:0 auto; padding:32px 24px; }
    nav { position:sticky; top:32px; align-self:start; }
    nav h1 { font-size:17px; font-weight:500; margin:0 0 4px; }
    nav p { font-size:13px; color:#6b7280; margin:0 0 16px; line-height:1.5; }
    nav ol { list-style:none; margin:0; padding:0; }
    nav li a { display:block; padding:6px 8px; border-radius:6px; font-size:14px; color:#3c4043; text-decoration:none; }
    nav li a:hover { background:#f0f0f0; }
    section { padding:0 0 48px; margin:0 0 48px; border-bottom:1px solid #e7e7e7; }
    .meta { font-size:13px; color:#6b7280; margin:0 0 4px; }
    h2 { font-size:20px; font-weight:500; margin:0 0 4px; letter-spacing:-0.01em; }
    .preheader { font-size:14px; color:#6b7280; margin:0 0 8px; }
    .links { font-size:13px; margin:0 0 16px; }
    .links a { color:#C23B28; text-decoration:none; }
    .frames { display:flex; gap:24px; align-items:flex-start; flex-wrap:wrap; }
    figure { margin:0; }
    figcaption { font-size:12px; color:#6b7280; margin:0 0 8px; }
    iframe { border:1px solid #e7e7e7; border-radius:8px; background:#fff; }
  </style>
</head>
<body>
  <div class="page">
    <nav>
      <h1>Mails de la prueba gratuita</h1>
      <p>Datos de ejemplo. Debajo del asunto está el texto que se ve en la bandeja de entrada.</p>
      <ol>${nav}</ol>
    </nav>
    <main>${sections}</main>
  </div>
</body>
</html>`);

console.log(`Vista previa en ${join(outDir, 'index.html')}`);
