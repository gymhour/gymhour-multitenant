import type { Request, Response } from 'express';
import { respondError, respondUnexpected } from '../services/apiError.service.js';
import { FeeReceiptError, buildFeeReceipt, sendFeeReceipt } from '../services/feeReceipt.service.js';

// Comprobante de una cuota pagada (socio: solo los suyos; admin: los del gimnasio). Ver feeReceipt.service.ts.

const cuotaIdOf = (req: Request, res: Response): number | null => {
  const id = Number.parseInt(req.params.id, 10);
  if (Number.isInteger(id) && id > 0) return id;
  respondError(res, 400, 'No pudimos identificar la cuota. Actualizá la página e intentá de nuevo.');
  return null;
};

const viewerOf = (req: Request) => ({ userId: req.user!.id, role: req.user!.role });

const respondReceiptError = (res: Response, error: unknown, accion: string) => {
  if (error instanceof FeeReceiptError) {
    respondError(res, error.status, error.message, { code: error.code });
    return;
  }
  respondUnexpected(res, error, accion);
};

export async function getFeeReceipt(req: Request, res: Response): Promise<void> {
  const id = cuotaIdOf(req, res);
  if (id === null) return;
  try {
    res.json(await buildFeeReceipt(req.tenant!.id, id, viewerOf(req)));
  } catch (error) {
    respondReceiptError(res, error, 'cargar el comprobante');
  }
}

export async function emailFeeReceipt(req: Request, res: Response): Promise<void> {
  const id = cuotaIdOf(req, res);
  if (id === null) return;
  try {
    res.json(await sendFeeReceipt(req.tenant!.id, id, viewerOf(req)));
  } catch (error) {
    respondReceiptError(res, error, 'enviar el comprobante');
  }
}
