import type { Request, RequestHandler, Response } from 'express';
import {
  addCrmNote, addCrmTag, createCrmLabel, CrmError, crmTenantDetail, deleteCrmLabel, deleteCrmNote, listCrmLabels,
  listCrmTenants, parseCrmQuery, removeCrmTag, updateCrmLabel, updateCrmNote, updateCrmTenant,
} from '../services/crm.service.js';

const idParam = (req: Request, name: string): number => {
  const id = Number(req.params[name]);
  if (!Number.isSafeInteger(id) || id < 1) throw new CrmError(400, 'Identificador inválido.');
  return id;
};
const author = (req: Request): string => req.platformUser!.email;

// Los errores esperados responden su mensaje; el resto sigue al manejador de errores de la plataforma.
const handle = (work: (req: Request, res: Response) => Promise<void>): RequestHandler => async (req, res, next) => {
  try {
    await work(req, res);
  } catch (error) {
    if (error instanceof CrmError) res.status(error.status).json({ message: error.message });
    else next(error);
  }
};
// Después de cada cambio se devuelve la ficha completa, así la pantalla queda igual que la base.
const withDetail = (change: (tenantId: number, req: Request) => Promise<void>) => handle(async (req, res) => {
  const tenantId = idParam(req, 'id');
  await change(tenantId, req);
  res.json(await crmTenantDetail(tenantId));
});

export const crmMethods = {
  list: handle(async (req, res) => { res.json(await listCrmTenants(parseCrmQuery(req.query))); }),
  detail: withDetail(async () => undefined),
  update: withDetail((tenantId, req) => updateCrmTenant(tenantId, req.body ?? {}, author(req))),
  addTag: withDetail((tenantId, req) => addCrmTag(tenantId, idParam(req, 'labelId'), author(req))),
  removeTag: withDetail((tenantId, req) => removeCrmTag(tenantId, idParam(req, 'labelId'), author(req))),
  addNote: withDetail((tenantId, req) => addCrmNote(tenantId, req.body?.body, author(req))),
  updateNote: handle(async (req, res) => { await updateCrmNote(idParam(req, 'id'), req.body?.body); res.status(204).end(); }),
  deleteNote: handle(async (req, res) => { await deleteCrmNote(idParam(req, 'id')); res.status(204).end(); }),
  labels: handle(async (_req, res) => { res.json({ items: await listCrmLabels() }); }),
  createLabel: handle(async (req, res) => { res.status(201).json(await createCrmLabel(req.body ?? {})); }),
  updateLabel: handle(async (req, res) => { await updateCrmLabel(idParam(req, 'id'), req.body ?? {}); res.status(204).end(); }),
  deleteLabel: handle(async (req, res) => { await deleteCrmLabel(idParam(req, 'id')); res.status(204).end(); }),
};
