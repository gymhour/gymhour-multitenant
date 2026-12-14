import { systemPrisma } from '../models/Prisma.js';
import { getTenantLogoUrl } from './cloudinary.service.js';
import { escapeHtml, sendEmail } from './email.service.js';

// Comprobante de una cuota pagada, por cualquier medio. Lo ven el socio (solo los suyos) y el admin, y se puede
// enviar al email del socio. Es un comprobante de pago del gimnasio, no una factura. Ver DOCUMENTACION_BASE.md,
// sección 9.

export class FeeReceiptError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export type ReceiptViewer = { userId: number; role: string };

const DEFAULT_COLOR = '#DA4632';
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Los datos de cobro sin cargar vienen con el prefijo COMPLETAR_ (ver setup del frontend).
const configured = (value: string | null | undefined): value is string =>
  Boolean(value && value.trim() && !value.startsWith('COMPLETAR_'));

export async function buildFeeReceipt(tenantId: number, cuotaId: number, viewer: ReceiptViewer) {
  const cuota = await systemPrisma.cuota.findFirst({ where: { tenantId, ID_Cuota: cuotaId } });
  // Para un socio, la cuota de otro es como si no existiera.
  if (!cuota || (viewer.role === 'STUDENT' && cuota.ID_Usuario !== viewer.userId)) {
    throw new FeeReceiptError(404, 'CUOTA_NO_ENCONTRADA', 'No encontramos esa cuota.');
  }
  if (!cuota.pagada) {
    throw new FeeReceiptError(409, 'CUOTA_IMPAGA', 'La cuota todavía no está pagada: el comprobante aparece cuando se registra el pago.');
  }
  const viaMercadoPago = Boolean(cuota.formaPago?.startsWith('Mercado Pago'));
  const [tenant, settings, user, plan, payment] = await Promise.all([
    systemPrisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
    systemPrisma.tenantSettings.findUnique({ where: { tenantId } }),
    systemPrisma.user.findFirst({
      where: { tenantId, ID_Usuario: cuota.ID_Usuario }, select: { nombre: true, apellido: true, email: true, dni: true },
    }),
    !cuota.planNombreSnapshot && cuota.ID_Plan
      ? systemPrisma.plan.findFirst({ where: { tenantId, ID_Plan: cuota.ID_Plan }, select: { nombre: true } })
      : null,
    // El pago de Mercado Pago que saldó la cuota: su número de operación es la referencia de la cuota.
    viaMercadoPago && cuota.referenciaPago
      ? systemPrisma.cuotaPago.findFirst({ where: { tenantId, ID_Cuota: cuota.ID_Cuota, mpPaymentId: cuota.referenciaPago } })
      : null,
  ]);
  const planName = cuota.planNombreSnapshot || plan?.nombre || null;
  const socioName = [user?.nombre, user?.apellido].filter(Boolean).join(' ').trim();
  return {
    numero: String(cuota.ID_Cuota).padStart(8, '0'),
    emitidoEn: new Date(),
    gimnasio: {
      nombre: tenant?.name || 'Gimnasio',
      logoUrl: settings?.logoPublicId ? getTenantLogoUrl(settings.logoPublicId) : null,
      color: settings?.primaryColor && HEX_COLOR.test(settings.primaryColor) ? settings.primaryColor : DEFAULT_COLOR,
      direccion: settings?.location?.trim() || null,
      telefono: settings?.contactPhone?.trim() || null,
      email: settings?.contactEmail?.trim() || null,
      titular: configured(settings?.paymentAccountHolder) ? settings!.paymentAccountHolder!.trim() : null,
      cuit: configured(settings?.paymentTaxId) ? settings!.paymentTaxId!.trim() : null,
    },
    socio: { nombre: socioName || 'Socio', email: user?.email?.trim() || '', dni: user?.dni?.trim() || null },
    concepto: planName ? `Cuota · ${planName}` : 'Cuota',
    periodo: { desde: cuota.fechaInicio, hasta: cuota.fechaFin, mes: cuota.mes },
    importe: cuota.importe,
    recargo: cuota.recargo || 0,
    total: cuota.importe + (cuota.recargo || 0),
    moneda: settings?.currency || 'ARS',
    pago: {
      // Día del pago (fecha del gimnasio, guardada en UTC) y, si fue con Mercado Pago, el momento exacto.
      fecha: cuota.fechaPago,
      aprobadoEn: payment?.approvedAt ?? null,
      medio: cuota.formaPago?.trim() || 'Sin especificar',
      detalleMedio: payment?.paymentMethod ?? null,
      referencia: cuota.referenciaPago ?? null,
      mercadoPago: viaMercadoPago,
    },
    zonaHoraria: settings?.timezone || 'America/Argentina/Cordoba',
  };
}

export type FeeReceipt = Awaited<ReturnType<typeof buildFeeReceipt>>;

// --- Email ---

const feeDay = (date: Date | null) => date
  ? `${String(date.getUTCDate()).padStart(2, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${date.getUTCFullYear()}`
  : '';
const timeOf = (date: Date, timeZone: string) =>
  date.toLocaleTimeString('es-AR', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const localDay = (date: Date, timeZone: string) =>
  date.toLocaleDateString('es-AR', { timeZone, day: '2-digit', month: '2-digit', year: 'numeric' });

export function receiptPaidAt(receipt: FeeReceipt): string {
  const { aprobadoEn, fecha } = receipt.pago;
  if (aprobadoEn) return `Pagado el ${localDay(aprobadoEn, receipt.zonaHoraria)} a las ${timeOf(aprobadoEn, receipt.zonaHoraria)} hs`;
  return fecha ? `Pagado el ${feeDay(fecha)}` : 'Pagado';
}

export function feeReceiptEmailHtml(receipt: FeeReceipt): string {
  const money = (value: number) => {
    try {
      return new Intl.NumberFormat('es-AR', { style: 'currency', currency: receipt.moneda }).format(value);
    } catch {
      return `$ ${value.toLocaleString('es-AR')}`;
    }
  };
  const e = (value: string) => escapeHtml(value);
  const { gimnasio, socio, pago, periodo } = receipt;
  const color = HEX_COLOR.test(gimnasio.color) ? gimnasio.color : DEFAULT_COLOR;
  const row = (label: string, value: string, strong = false) => `
          <tr>
            <td style="padding:7px 0;font-size:13px;color:#737373;vertical-align:top;">${label}</td>
            <td style="padding:7px 0 7px 16px;font-size:14px;color:#1f1f1f;text-align:right;${strong ? 'font-weight:700;' : ''}">${value}</td>
          </tr>`;
  const section = (title: string, rows: string) => `
      <tr><td style="padding:16px 28px 0;"><div style="border-top:1px solid #ececec;"></div></td></tr>
      <tr><td style="padding:14px 28px 0;">
        <p style="margin:0 0 4px;font-size:12px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#a3a3a3;">${title}</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}
        </table>
      </td></tr>`;

  const periodText = periodo.desde && periodo.hasta ? `${feeDay(periodo.desde)} al ${feeDay(periodo.hasta)}` : periodo.mes;
  const detail = row('Concepto', e(receipt.concepto))
    + row('Período', e(periodText))
    + row('Importe de la cuota', e(money(receipt.importe)))
    + (receipt.recargo > 0 ? row('Recargo por atraso', e(money(receipt.recargo))) : '')
    + row('Total', e(money(receipt.total)), true);
  const from = row('Socio', e(socio.nombre))
    + (socio.dni ? row('DNI', e(socio.dni)) : '')
    + (socio.email ? row('Email', e(socio.email)) : '');
  const to = row('Gimnasio', e(gimnasio.nombre))
    + (gimnasio.titular ? row('Titular', e(gimnasio.titular)) : '')
    + (gimnasio.cuit ? row('CUIT/CUIL', e(gimnasio.cuit)) : '');
  const payment = row('Medio de pago', e(pago.detalleMedio ? `${pago.medio} · ${pago.detalleMedio}` : pago.medio))
    + (pago.referencia ? row(pago.mercadoPago ? 'N° de operación de Mercado Pago' : 'N° de referencia', e(pago.referencia)) : '')
    + row('N° de comprobante', e(receipt.numero));
  const logo = gimnasio.logoUrl
    ? `<img src="${e(gimnasio.logoUrl)}" alt="${e(gimnasio.nombre)}" height="56" style="display:block;margin:0 auto;max-height:56px;max-width:220px;height:auto;border:0;">`
    : `<p style="margin:0;font-size:20px;font-weight:700;color:${color};">${e(gimnasio.nombre)}</p>`;
  const contact = [gimnasio.direccion, gimnasio.telefono, gimnasio.email].filter(Boolean).map(value => e(value!)).join(' · ');

  return `<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="color-scheme" content="light">
    <title>Comprobante de pago</title>
  </head>
  <body style="margin:0;padding:0;background:#f0f0f0;font-family:Arial,Helvetica,sans-serif;color:#1f1f1f;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f0f0f0;">
      <tr><td align="center" style="padding:28px 12px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background:#ffffff;border-radius:12px;border-top:6px solid ${color};">
          <tr><td align="center" style="padding:28px 28px 0;">${logo}</td></tr>
          <tr><td align="center" style="padding:22px 28px 0;">
            <div style="display:inline-block;width:46px;height:46px;line-height:46px;border-radius:23px;background:#e6f6ec;color:#00a650;font-size:26px;font-weight:700;text-align:center;">&#10003;</div>
            <p style="margin:12px 0 2px;font-size:14px;color:#737373;">Comprobante de pago</p>
            <p style="margin:0;font-size:34px;line-height:1.2;font-weight:700;color:#1f1f1f;">${e(money(receipt.total))}</p>
            <p style="margin:6px 0 0;font-size:13px;color:#737373;">${e(receiptPaidAt(receipt))}</p>
          </td></tr>
          ${section('Detalle', detail)}
          ${section('De', from)}
          ${section('Para', to)}
          ${section('Pago', payment)}
          <tr><td style="padding:22px 28px 26px;">
            <p style="margin:0;padding:12px 14px;background:#f7f7f7;border-radius:8px;font-size:12px;line-height:1.5;color:#737373;text-align:center;">
              Comprobante emitido por ${e(gimnasio.nombre)} con Gymhour. No válido como factura.
            </p>
          </td></tr>
        </table>
        ${contact ? `<p style="margin:14px 0 0;font-size:12px;color:#a3a3a3;">${contact}</p>` : ''}
      </td></tr>
    </table>
  </body>
</html>`;
}

// Se envía siempre al email registrado del socio, nunca a otra dirección. Las respuestas van al gimnasio.
export async function sendFeeReceipt(tenantId: number, cuotaId: number, viewer: ReceiptViewer) {
  const receipt = await buildFeeReceipt(tenantId, cuotaId, viewer);
  const to = receipt.socio.email;
  if (!EMAIL.test(to)) {
    throw new FeeReceiptError(409, 'SOCIO_SIN_EMAIL', 'El socio no tiene un email válido cargado.');
  }
  const replyTo = receipt.gimnasio.email && EMAIL.test(receipt.gimnasio.email) ? receipt.gimnasio.email : undefined;
  await sendEmail(to, `Comprobante de pago · ${receipt.gimnasio.nombre}`, feeReceiptEmailHtml(receipt), { replyTo });
  return { enviadoA: to };
}
