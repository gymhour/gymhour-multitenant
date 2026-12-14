import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
vi.mock('../src/services/cloudinary.service.js', () => ({
  getTenantLogoUrl: vi.fn((publicId: string) => `https://res.cloudinary.com/gymhour/image/authenticated/${publicId}.png`),
}));
const email = vi.hoisted(() => ({ sendEmail: vi.fn() }));
vi.mock('../src/services/email.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...email }));

import { FeeReceiptError, buildFeeReceipt, feeReceiptEmailHtml, sendFeeReceipt } from '../src/services/feeReceipt.service.js';

const admin = { userId: 99, role: 'ADMIN' };
const socio = { userId: 1, role: 'STUDENT' };

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  email.sendEmail.mockResolvedValue(undefined);
  await db.tenant.create({ data: { id: 7, name: 'Pedro 2', slug: 'pedro2', status: 'ACTIVE' } });
  await db.tenantSettings.create({ data: {
    tenantId: 7, timezone: 'America/Argentina/Cordoba', currency: 'ARS', logoPublicId: 'tenants/7/logo', primaryColor: '#1A73E8',
    contactEmail: 'hola@pedro2.test', location: 'Av. Siempre Viva 742', paymentAccountHolder: 'Pedro Gómez',
    paymentTaxId: '20-12345678-9',
  } });
  await db.user.create({ data: { ID_Usuario: 1, tenantId: 7, role: 'STUDENT', nombre: 'Valen', apellido: 'Casesi', email: 'socio@gym.test', dni: '40111222' } });
  await db.user.create({ data: { ID_Usuario: 2, tenantId: 7, role: 'STUDENT', nombre: 'Otro', apellido: 'Socio', email: 'otro@gym.test' } });
  await db.cuota.create({ data: {
    ID_Cuota: 123, tenantId: 7, ID_Usuario: 1, ID_Plan: 3, mes: '2026-12', importe: 15000, recargo: 500, pagada: true,
    fechaInicio: new Date('2026-12-14T00:00:00.000Z'), fechaFin: new Date('2027-01-13T00:00:00.000Z'),
    vence: new Date('2026-12-14T23:59:59.999Z'), fechaPago: new Date('2026-12-14T00:00:00.000Z'),
    formaPago: 'Mercado Pago', referenciaPago: '1325998877', planNombreSnapshot: 'Plan Mensual',
  } });
  await db.cuotaPago.create({ data: {
    tenantId: 7, ID_Cuota: 123, ID_Usuario: 1, status: 'APROBADO', externalReference: 'ref-1', amount: 15500,
    mpPaymentId: '1325998877', paymentMethod: 'Visa crédito', approvedAt: new Date('2026-12-14T13:32:00.000Z'),
  } });
});

describe('comprobante de una cuota pagada', () => {
  it('trae los datos del gimnasio con su logo, del socio y del pago con Mercado Pago', async () => {
    const receipt = await buildFeeReceipt(7, 123, socio);
    expect(receipt).toMatchObject({
      numero: '00000123',
      gimnasio: {
        nombre: 'Pedro 2', logoUrl: 'https://res.cloudinary.com/gymhour/image/authenticated/tenants/7/logo.png', color: '#1A73E8',
        email: 'hola@pedro2.test', direccion: 'Av. Siempre Viva 742', titular: 'Pedro Gómez', cuit: '20-12345678-9',
      },
      socio: { nombre: 'Valen Casesi', email: 'socio@gym.test', dni: '40111222' },
      concepto: 'Cuota · Plan Mensual',
      importe: 15000, recargo: 500, total: 15500,
      pago: { medio: 'Mercado Pago', detalleMedio: 'Visa crédito', referencia: '1325998877', mercadoPago: true },
    });
    expect(receipt.pago.aprobadoEn).toEqual(new Date('2026-12-14T13:32:00.000Z'));
  });

  it('un pago registrado a mano no busca el pago en línea; sin snapshot, toma el nombre del plan', async () => {
    await db.plan.create({ data: { ID_Plan: 3, tenantId: 7, nombre: 'Musculación' } });
    Object.assign(db.cuota.rows[0], { formaPago: 'Transferencia', referenciaPago: 'TRF-55', planNombreSnapshot: null });
    const receipt = await buildFeeReceipt(7, 123, admin);
    expect(receipt.concepto).toBe('Cuota · Musculación');
    expect(receipt.pago).toMatchObject({ medio: 'Transferencia', detalleMedio: null, aprobadoEn: null, referencia: 'TRF-55', mercadoPago: false });
  });

  it('los datos de cobro sin completar y un color inválido no se muestran', async () => {
    Object.assign(db.tenantSettings.rows[0], { paymentTaxId: 'COMPLETAR_CUIL', paymentAccountHolder: null, primaryColor: 'red;x', logoPublicId: null });
    const receipt = await buildFeeReceipt(7, 123, admin);
    expect(receipt.gimnasio).toMatchObject({ cuit: null, titular: null, color: '#DA4632', logoUrl: null });
  });

  it('el socio solo ve sus comprobantes, el admin los de cualquier socio; una cuota impaga no tiene', async () => {
    await expect(buildFeeReceipt(7, 123, { userId: 2, role: 'STUDENT' })).rejects.toMatchObject({ status: 404, code: 'CUOTA_NO_ENCONTRADA' });
    await expect(buildFeeReceipt(8, 123, admin)).rejects.toMatchObject({ status: 404 });
    await expect(buildFeeReceipt(7, 123, admin)).resolves.toMatchObject({ numero: '00000123' });
    db.cuota.rows[0].pagada = false;
    await expect(buildFeeReceipt(7, 123, socio)).rejects.toBeInstanceOf(FeeReceiptError);
    await expect(buildFeeReceipt(7, 123, socio)).rejects.toMatchObject({ status: 409, code: 'CUOTA_IMPAGA' });
  });
});

describe('envío por email', () => {
  it('lo manda al email registrado del socio, con respuesta al email del gimnasio', async () => {
    await expect(sendFeeReceipt(7, 123, admin)).resolves.toEqual({ enviadoA: 'socio@gym.test' });
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, html, options] = email.sendEmail.mock.calls[0];
    expect(to).toBe('socio@gym.test');
    expect(subject).toBe('Comprobante de pago · Pedro 2');
    expect(options).toEqual({ replyTo: 'hola@pedro2.test' });
    expect(html).toContain('https://res.cloudinary.com/gymhour/image/authenticated/tenants/7/logo.png');
    expect(html).toMatch(/\$\s15\.500,00/);
    expect(html).toContain('Pagado el 14/12/2026 a las 10:32 hs');
    expect(html).toContain('1325998877');
    expect(html).toContain('No válido como factura');
  });

  it('escapa los datos cargados por el gimnasio o el socio', async () => {
    db.cuota.rows[0].planNombreSnapshot = '<script>alert(1)</script>';
    const html = feeReceiptEmailHtml(await buildFeeReceipt(7, 123, admin));
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('sin un email válido del socio no se envía nada', async () => {
    db.user.rows[0].email = 'sin-email';
    await expect(sendFeeReceipt(7, 123, socio)).rejects.toMatchObject({ status: 409, code: 'SOCIO_SIN_EMAIL' });
    expect(email.sendEmail).not.toHaveBeenCalled();
  });
});
