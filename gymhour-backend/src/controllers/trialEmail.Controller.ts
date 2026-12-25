import type { Request, Response } from 'express';
import { escapeHtml } from '../services/email.service.js';
import { isValidTrialUnsubscribeToken, unsubscribeFromTrialEmails } from '../services/trialEmails.service.js';

// Baja de los mails de la prueba gratuita, desde el link del pie del mail.
// GET muestra una confirmación y POST da la baja: así los antivirus que abren los links no la dan solos.
// Gmail y otros clientes mandan POST directo desde su botón "Anular suscripción" (List-Unsubscribe-Post).

const page = (title: string, body: string, form = ''): string => `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${escapeHtml(title)} · Gymhour</title>
  <style>
    body { margin:0; background:#f6f6f5; color:#202124; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    main { max-width:480px; margin:64px auto; padding:0 16px; }
    .brand { margin:0 0 16px 4px; font-size:17px; font-weight:600; color:#C23B28; }
    .card { background:#fff; border:1px solid #e7e7e7; border-radius:12px; padding:32px; }
    h1 { margin:0 0 12px; font-size:22px; line-height:1.3; font-weight:500; letter-spacing:-0.01em; }
    p { margin:0 0 16px; font-size:15px; line-height:1.6; color:#3c4043; }
    p:last-child { margin-bottom:0; }
    button { font:inherit; font-size:15px; font-weight:500; color:#fff; background:#C23B28; border:0; border-radius:6px; padding:12px 20px; cursor:pointer; }
    button:focus-visible { outline:2px solid #202124; outline-offset:2px; }
  </style>
</head>
<body>
  <main>
    <p class="brand">Gymhour</p>
    <div class="card">
      <h1>${escapeHtml(title)}</h1>
      <p>${body}</p>
      ${form}
    </div>
  </main>
</body>
</html>`;

const invalidPage = () => page('El enlace no es válido', 'Puede que esté incompleto. Probá abrirlo de nuevo desde el mail.');

const readParams = (req: Request) => ({
  userId: Number(req.query.u),
  token: typeof req.query.t === 'string' ? req.query.t : '',
});

export function showTrialUnsubscribe(req: Request, res: Response): void {
  const { userId, token } = readParams(req);
  if (!isValidTrialUnsubscribeToken(userId, token)) {
    res.status(400).type('html').send(invalidPage());
    return;
  }
  const action = `?u=${userId}&t=${encodeURIComponent(token)}`;
  res.type('html').send(page(
    'Dejar de recibir estos consejos',
    'Son los mails que te mandamos durante la prueba gratuita para ayudarte a configurar tu gimnasio. Los avisos sobre tu suscripción y tus pagos te van a seguir llegando.',
    `<form method="post" action="${escapeHtml(action)}"><button type="submit">Dejar de recibirlos</button></form>`,
  ));
}

export async function confirmTrialUnsubscribe(req: Request, res: Response): Promise<void> {
  const { userId, token } = readParams(req);
  if (!isValidTrialUnsubscribeToken(userId, token)) {
    res.status(400).type('html').send(invalidPage());
    return;
  }
  try {
    await unsubscribeFromTrialEmails(userId);
    res.type('html').send(page(
      'Listo, no te vamos a escribir más',
      'Ya no vas a recibir los consejos de la prueba gratuita. Los avisos sobre tu suscripción y tus pagos te van a seguir llegando.',
    ));
  } catch (error) {
    console.error('[trial-email:unsubscribe]', error);
    res.status(500).type('html').send(page('No pudimos darte de baja', 'Probá de nuevo en unos minutos.'));
  }
}
