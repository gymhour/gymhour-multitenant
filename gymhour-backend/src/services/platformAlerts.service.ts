import { systemPrisma } from '../models/Prisma.js';
import { sendPlatformAlertEmail } from './email.service.js';

// Alertas para el equipo de Gymhour (no para los gimnasios): problemas que solo puede arreglar Gymhour, como las
// credenciales de la app de Mercado Pago mal cargadas. Cada alerta:
// - Queda registrada en Auditoría del panel de plataforma (PlatformAuditLog, resultado FAILURE).
// - Se escribe en los logs con el prefijo [ALERTA GYMHOUR], para buscarla en Railway.
// - Se manda por mail a PLATFORM_ALERT_EMAILS (separados por coma) o, si no está, a los usuarios activos del panel.
// Una misma alerta se registra y se manda como mucho una vez por ventana (`repeatAfterMs`): los logs la muestran
// siempre. Nunca lanza errores: avisar no puede frenar el cobro de un socio ni la tarea diaria.

const HOUR_MS = 60 * 60 * 1000;

async function alertRecipients(): Promise<string[]> {
  const configured = (process.env.PLATFORM_ALERT_EMAILS ?? '').split(',').map(email => email.trim()).filter(Boolean);
  if (configured.length) return configured;
  const users = await systemPrisma.platformUser.findMany({ where: { active: true }, select: { email: true } });
  return users.map(user => user.email);
}

// Última entrada de la alerta: FAILURE si sigue activa, SUCCESS si se marcó resuelta.
export async function latestPlatformAlert(action: string) {
  return systemPrisma.platformAuditLog.findFirst({
    where: { action, platformUserId: null }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
}

export async function raisePlatformAlert(input: {
  action: string; subject: string; reason: string; details?: string[]; metadata?: Record<string, unknown>; repeatAfterMs?: number;
}): Promise<boolean> {
  console.error(`[ALERTA GYMHOUR] ${input.action}: ${input.reason}`, input.metadata ?? '');
  try {
    const latest = await latestPlatformAlert(input.action);
    const repeatAfterMs = input.repeatAfterMs ?? 6 * HOUR_MS;
    if (latest?.outcome === 'FAILURE' && Date.now() - latest.createdAt.getTime() < repeatAfterMs) return false;
    await systemPrisma.platformAuditLog.create({ data: {
      action: input.action, outcome: 'FAILURE', reason: input.reason.slice(0, 500), metadata: input.metadata as any,
    } });
    const recipients = await alertRecipients();
    if (!recipients.length) console.error('[ALERTA GYMHOUR] no hay a quién mandarle el mail: cargá PLATFORM_ALERT_EMAILS');
    for (const email of recipients) {
      await sendPlatformAlertEmail(email, { subject: input.subject, reason: input.reason, details: input.details ?? [] })
        .catch(error => console.error('[ALERTA GYMHOUR] no se pudo mandar el mail', email, (error as Error).message));
    }
    return true;
  } catch (error) {
    console.error('[ALERTA GYMHOUR] no se pudo registrar la alerta', input.action, (error as Error).message);
    return false;
  }
}

// Marca la alerta como resuelta, solo si estaba activa: así Auditoría no se llena de entradas "todo bien".
export async function resolvePlatformAlert(action: string, reason: string): Promise<boolean> {
  try {
    const latest = await latestPlatformAlert(action);
    if (latest?.outcome !== 'FAILURE') return false;
    await systemPrisma.platformAuditLog.create({ data: { action, outcome: 'SUCCESS', reason: reason.slice(0, 500) } });
    console.log(`[gymhour] alerta resuelta ${action}: ${reason}`);
    return true;
  } catch (error) {
    console.error('[ALERTA GYMHOUR] no se pudo marcar la alerta resuelta', action, (error as Error).message);
    return false;
  }
}
