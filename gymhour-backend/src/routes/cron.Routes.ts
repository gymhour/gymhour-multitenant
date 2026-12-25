import express, { Request, Response } from "express";
import { runAllTenantNightlyTasks, runAllTenantReminderTasks } from '../services/tenantJobs.service.js';
import { runMercadoPagoMaintenance } from '../services/mercadoPagoMaintenance.service.js';
import { runRebillMaintenance } from '../services/rebillMaintenance.service.js';
import { retryPendingTenantDeletions } from '../services/tenantDeletion.service.js';
import { cleanupExpiredPlatformAuth } from '../services/platformSecurity.service.js';
import { runTrialEmails } from '../services/trialEmails.service.js';

const cronRouter = express.Router();

// Protegido por CRON_SECRET (header: Authorization: Bearer <secret>).
// Se agenda desde hPanel -> Cron Jobs con, por ejemplo:
//   curl -s -H "Authorization: Bearer <CRON_SECRET>" https://<tu-api>/cron/nightly
const requireCronSecret = (req: Request, res: Response): boolean => {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    res.status(500).json({ error: "CRON_SECRET no está configurado en el servidor" });
    return false;
  }
  if (req.headers["authorization"] !== `Bearer ${secret}`) {
    res.status(401).json({ error: "No autorizado" });
    return false;
  }
  return true;
};

cronRouter.get("/nightly", async (req: Request, res: Response) => {
  if (!requireCronSecret(req, res)) return;
  try {
    // Pagos de Rebill que no llegaron por aviso: primero, para que un gimnasio que pagó no se saltee por vencido.
    const rebill = await runRebillMaintenance();
    const tenants = await runAllTenantNightlyTasks();
    // Cobros con Mercado Pago: corre para todos los gimnasios conectados, también los bloqueados.
    const mercadoPago = await runMercadoPagoMaintenance();
    res.status(200).json({ ok: true, rebill, tenants, mercadoPago });
  } catch (e: any) {
    console.error("[cron/nightly] error:", e);
    res.status(500).json({ ok: false, error: e?.message ?? String(e) });
  }
});

// Recordatorios por email (turno del día · cuota por vencer · inactividad) y mails de la prueba gratuita.
// Agendar 1 vez al día a la mañana en hPanel:
//   curl -s -H "Authorization: Bearer <CRON_SECRET>" https://<tu-api>/cron/reminders
cronRouter.get("/reminders", async (req: Request, res: Response) => {
  if (!requireCronSecret(req, res)) return;
  try {
    const tenants = await runAllTenantReminderTasks();
    // Mails de la prueba gratuita. Si dailyCron.ts ya los mandó hoy, la tabla TrialEmail evita repetirlos.
    const trialEmails = await runTrialEmails();
    res.status(200).json({ ok: true, tenants, trialEmails });
  } catch (e: any) {
    console.error("[cron/reminders] error:", e);
    res.status(500).json({ ok: false, error: e?.message ?? String(e) });
  }
});

cronRouter.post('/platform-maintenance', async (req: Request, res: Response) => {
  if (!requireCronSecret(req, res)) return;
  try {
    const [deletionCleanup, authCleanup] = await Promise.all([
      retryPendingTenantDeletions(), cleanupExpiredPlatformAuth(),
    ]);
    res.json({ ok: true, deletionCleanup, authCleanup });
  } catch (error: any) {
    console.error('[cron/platform-maintenance] error:', error);
    res.status(500).json({ ok: false, error: error?.message ?? String(error) });
  }
});

export default cronRouter;
