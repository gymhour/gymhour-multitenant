import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { cuotaMethods } from '../controllers/cuota.Controller.js';
import { createManualCycleFee, previewCycleFee } from '../controllers/cycleFee.Controller.js';
import { emailFeeReceipt, getFeeReceipt } from '../controllers/feeReceipt.Controller.js';
import { authenticateToken, isAdmin, isAdminOrEntrenador, requireRoles } from '../services/auth.service.js';

const cuotaRouter = express.Router();
// Cada envío del comprobante es un email al socio: se limita para que no se pueda usar para llenarle la casilla.
const receiptEmailLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: 'draft-7', legacyHeaders: false });


cuotaRouter.get("/", authenticateToken, isAdmin, cuotaMethods.getAllCuotas);
cuotaRouter.get("/me", authenticateToken, (req, res) => {
  req.params.idUsuario = String(req.user!.id);
  return cuotaMethods.getAllCuotasByUsuario(req, res);
});
cuotaRouter.get("/me/reminder", authenticateToken, (req, res) => {
  req.params.idUsuario = String(req.user!.id);
  return cuotaMethods.getCuotasVencenPronto(req, res);
});
cuotaRouter.get("/usuario/:idUsuario/cuotas", authenticateToken, isAdminOrEntrenador, cuotaMethods.getAllCuotasByUsuario);
cuotaRouter.get("/usuario/:idUsuario/preview", authenticateToken, isAdmin, previewCycleFee);
cuotaRouter.get("/reminder/:idUsuario", authenticateToken, isAdminOrEntrenador, cuotaMethods.getCuotasVencenPronto);
cuotaRouter.post("/usuario/:idUsuario", authenticateToken, isAdmin, createManualCycleFee);
cuotaRouter.post("/usuario/:idUsuario/regenerate-turnos-fijos", authenticateToken, isAdmin, cuotaMethods.regenerateTurnosFijosByUsuario);
cuotaRouter.put("/:id", authenticateToken, isAdmin, cuotaMethods.updateCuota);
cuotaRouter.put("/:id/pay", authenticateToken, isAdmin, cuotaMethods.payCuota);
cuotaRouter.get("/:id/recargo", authenticateToken, isAdmin, cuotaMethods.getRecargoCuota);
// Comprobante de una cuota pagada: el socio, de las suyas; el admin, de cualquiera del gimnasio.
cuotaRouter.get("/:id/comprobante", authenticateToken, requireRoles('ADMIN', 'STUDENT'), getFeeReceipt);
cuotaRouter.post("/:id/comprobante/enviar", authenticateToken, requireRoles('ADMIN', 'STUDENT'), receiptEmailLimiter, emailFeeReceipt);
cuotaRouter.delete("/:id", authenticateToken, isAdmin, cuotaMethods.deleteCuota);

export default cuotaRouter;
