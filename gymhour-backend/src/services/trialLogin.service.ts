import type { User } from '@prisma/client';
import { systemPrisma } from '../models/Prisma.js';
import { getBillingAccess } from './billing.service.js';

// Solo se registra un acceso cuando se entrega una sesión de un gimnasio en prueba.
export async function recordTrialLogin(user: User): Promise<void> {
  const tenant = await systemPrisma.tenant.findUnique({ where: { id: user.tenantId } });
  if (!tenant || getBillingAccess(tenant).state !== 'TRIAL') return;
  await systemPrisma.trialLogin.create({
    data: {
      tenantId: user.tenantId,
      userId: user.ID_Usuario,
      userEmail: user.email,
      userName: [user.nombre, user.apellido].filter(Boolean).join(' ').slice(0, 191) || null,
      role: user.role,
    },
  });
}
