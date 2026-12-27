import type { Request, RequestHandler, Response } from 'express';
import { errorDetail, listErrors, SignalError, signalSummary, updateError } from '../services/signal.service.js';

const idParam = (req: Request): number => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) throw new SignalError(400, 'Identificador inválido.');
  return id;
};

// Los errores esperados responden su mensaje; el resto sigue al manejador de errores de la plataforma.
const handle = (work: (req: Request, res: Response) => Promise<void>): RequestHandler => async (req, res, next) => {
  try {
    await work(req, res);
  } catch (error) {
    if (error instanceof SignalError) res.status(error.status).json({ message: error.message });
    else next(error);
  }
};

export const signalMethods = {
  summary: handle(async (_req, res) => { res.json(await signalSummary()); }),
  list: handle(async (req, res) => { res.json(await listErrors(req.query)); }),
  detail: handle(async (req, res) => { res.json(await errorDetail(idParam(req))); }),
  update: handle(async (req, res) => { await updateError(idParam(req), req.body ?? {}, req.platformUser!.email); res.status(204).end(); }),
};
