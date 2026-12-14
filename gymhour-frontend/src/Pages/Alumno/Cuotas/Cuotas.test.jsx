import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'react-toastify';
import apiService from '../../../services/apiService';
import Cuotas from './Cuotas';

jest.mock('../../../Components/SidebarMenu/SidebarMenu', () => () => null);
jest.mock('../../../authSession', () => ({ getCurrentUserId: () => 1 }));
jest.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({
    user: { email: 'socio@gym.test' },
    tenant: { name: 'Gym', settings: { currency: 'ARS', paymentAlias: 'MI.GYM' }, billing: { features: { MEMBER_PAYMENTS: true } } },
  }),
}));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock('../../../services/apiService', () => ({
  __esModule: true,
  default: {
    getCuotasUsuario: jest.fn(), getMyPaymentState: jest.fn(), startCuotaCheckout: jest.fn(), verifyPaymentAttempt: jest.fn(),
    adhereAutomaticDebit: jest.fn(), verifyMyAutomaticDebit: jest.fn(), cancelMyAutomaticDebit: jest.fn(),
    getFeeReceipt: jest.fn(), sendFeeReceipt: jest.fn(),
  },
}));

const plan = { nombre: 'Mensual', precio: 25000, duracion: 'MONTHS:1' };
const cuota = (overrides = {}) => ({
  ID_Cuota: 10, mes: '2026-11', importe: 25000, vence: '2026-11-18T23:59:59.999Z', fechaInicio: '2026-11-18T00:00:00.000Z',
  fechaFin: '2026-12-17T00:00:00.000Z', pagada: false, vencida: true, formaPago: null, fechaPago: null,
  recargo: 0, recargoSugerido: { monto: 1500, dias: 6 }, User: { plan }, pagoEnLinea: null, cubiertaPorDebito: false, ...overrides,
});
const renderCuotas = (path = '/alumno/cuotas') => render(<MemoryRouter initialEntries={[path]}><Cuotas /></MemoryRouter>);

beforeEach(() => {
  jest.clearAllMocks();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign: jest.fn() } });
  // Por defecto el navegador no deja abrir otra ventana: Mercado Pago se abre en la misma.
  window.open = jest.fn(() => null);
  apiService.getCuotasUsuario.mockResolvedValue([cuota(), cuota({ ID_Cuota: 11, vencida: false, recargoSugerido: null })]);
  apiService.getMyPaymentState.mockResolvedValue({ disponible: true, intentoActivo: null, debito: null });
});

it('el socio paga con Mercado Pago el total con el recargo del día', async () => {
  apiService.startCuotaCheckout.mockResolvedValue({ initPoint: 'https://www.mercadopago.com.ar/checkout/x' });
  renderCuotas();
  fireEvent.click(await screen.findByRole('button', { name: /Pagar \$\s?26\.500/ }));
  await waitFor(() => expect(apiService.startCuotaCheckout).toHaveBeenCalledWith(10));
  await waitFor(() => expect(window.location.assign).toHaveBeenCalledWith('https://www.mercadopago.com.ar/checkout/x'));
  expect(screen.getByText(/de recargo por atraso al día de hoy/)).toBeTruthy();
});

it('con un pago en curso muestra el aviso y bloquea las demás cuotas', async () => {
  apiService.getMyPaymentState.mockResolvedValue({ disponible: true, debito: null, intentoActivo: {
    ref: 'ref-1', cuotaId: 10, status: 'INICIADO', amount: 26500, expiresAt: new Date(Date.now() + 5 * 60000).toISOString(),
    initPoint: 'https://www.mercadopago.com.ar/checkout/x',
  } });
  apiService.verifyPaymentAttempt.mockResolvedValue({ status: 'APROBADO', mpPaymentId: '1001' });
  renderCuotas();
  expect(await screen.findByText(/Tenés un pago en curso/)).toBeTruthy();
  expect(screen.getByText('Tenés otro pago en curso')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Continuar el pago' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Ya pagué, verificar/ }));
  await waitFor(() => expect(apiService.verifyPaymentAttempt).toHaveBeenCalledWith('ref-1'));
});

it('una cuota cubierta por el débito automático no se paga con el botón', async () => {
  apiService.getCuotasUsuario.mockResolvedValue([cuota({ cubiertaPorDebito: true })]);
  renderCuotas();
  expect(await screen.findByText('Se cobra con débito automático')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Pagar/ })).toBeNull();
});

it('al volver de Mercado Pago verifica el pago y avisa el resultado', async () => {
  apiService.verifyPaymentAttempt.mockResolvedValue({ status: 'APROBADO', mpPaymentId: '1001' });
  renderCuotas('/alumno/cuotas?pago=ref-1&collection_status=approved');
  await waitFor(() => expect(apiService.verifyPaymentAttempt).toHaveBeenCalledWith('ref-1'));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Pago acreditado. Op. N° 1001'));
});

it('el socio se adhiere al débito automático con su email de Mercado Pago', async () => {
  apiService.adhereAutomaticDebit.mockResolvedValue({ initPoint: 'https://www.mercadopago.com.ar/subscriptions/x' });
  renderCuotas();
  const email = await screen.findByLabelText(/Email de tu cuenta de Mercado Pago/);
  expect(email.value).toBe('socio@gym.test');
  fireEvent.change(email, { target: { value: 'otro@mp.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Adherirme al débito automático' }));
  await waitFor(() => expect(apiService.adhereAutomaticDebit).toHaveBeenCalledWith('otro@mp.com'));
  await waitFor(() => expect(window.location.assign).toHaveBeenCalledWith('https://www.mercadopago.com.ar/subscriptions/x'));
});

describe('autorización del débito en otra ventana', () => {
  const initPoint = 'https://www.mercadopago.com.ar/subscriptions/x';
  const pending = { id: 'deb_1', status: 'PENDIENTE', amount: 25000, startDate: '2026-12-18T00:00:00.000Z', nextChargeDate: null, initPoint };
  const fakeWindow = () => ({ closed: false, close: jest.fn(), location: { href: '' }, document: { title: '', body: { textContent: '' } } });

  it('abre Mercado Pago en otra ventana y, cuando se autoriza, la cierra y avisa la cuota que se paga aparte', async () => {
    const popup = fakeWindow();
    window.open = jest.fn(() => popup);
    apiService.adhereAutomaticDebit.mockResolvedValue({ initPoint });
    apiService.getMyPaymentState
      .mockResolvedValueOnce({ disponible: true, intentoActivo: null, debito: null })
      .mockResolvedValue({ disponible: true, intentoActivo: null, debito: pending });
    renderCuotas();
    fireEvent.click(await screen.findByRole('button', { name: 'Adherirme al débito automático' }));
    await waitFor(() => expect(popup.location.href).toBe(initPoint));
    expect(window.open).toHaveBeenCalledWith('', 'gymhour-mercadopago', expect.any(String));
    expect(window.location.assign).not.toHaveBeenCalled();
    expect(await screen.findByText(/Autorizá el débito en la ventana de Mercado Pago/)).toBeTruthy();

    // Mercado Pago lo autoriza, aunque su ventana termine en una pantalla de error. Al volver a esta pestaña se ve.
    // El aviso de foco se repite hasta que React registra el listener, que se agrega después de pintar la pantalla.
    apiService.getMyPaymentState.mockResolvedValue({ disponible: true, intentoActivo: null, debito: { ...pending, status: 'ACTIVO' } });
    await waitFor(() => {
      act(() => { window.dispatchEvent(new Event('focus')); });
      expect(popup.close).toHaveBeenCalled();
    });
    expect(toast.success).toHaveBeenCalledWith('Tu débito automático quedó activo.', { toastId: 'debito-activo' });
    expect(await screen.findByText(/Tenés 2 cuotas impagas/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pagar ahora' }));
    await waitFor(() => expect(apiService.startCuotaCheckout).toHaveBeenCalledWith(10));
  });

  it('si Mercado Pago rechaza el débito al crearlo, cierra la ventana que había abierto', async () => {
    const popup = fakeWindow();
    window.open = jest.fn(() => popup);
    apiService.adhereAutomaticDebit.mockRejectedValue(new Error('Mercado Pago no aceptó el débito.'));
    renderCuotas();
    fireEvent.click(await screen.findByRole('button', { name: 'Adherirme al débito automático' }));
    await waitFor(() => expect(popup.close).toHaveBeenCalled());
    expect(toast.error).toHaveBeenCalledWith('Mercado Pago no aceptó el débito.');
  });

  it('con el débito pendiente, "Autorizar en Mercado Pago" lo abre en otra ventana', async () => {
    const popup = fakeWindow();
    window.open = jest.fn(() => popup);
    apiService.getMyPaymentState.mockResolvedValue({ disponible: true, intentoActivo: null, debito: pending });
    renderCuotas();
    fireEvent.click(await screen.findByRole('button', { name: 'Autorizar en Mercado Pago' }));
    expect(window.open).toHaveBeenCalledWith(initPoint, 'gymhour-mercadopago', expect.any(String));
    expect(await screen.findByRole('button', { name: 'Volver a abrir Mercado Pago' })).toBeTruthy();
  });

  it('si vuelve por el back_url en la ventana que abrió Cuotas, verifica y la cierra', async () => {
    const close = jest.spyOn(window, 'close').mockImplementation(() => {});
    Object.defineProperty(window, 'opener', { configurable: true, value: {
      closed: false, location: { origin: window.location.origin, pathname: '/alumno/cuotas' },
    } });
    try {
      apiService.verifyMyAutomaticDebit.mockResolvedValue({ status: 'ACTIVO' });
      renderCuotas('/alumno/cuotas?debito=deb-ref');
      await waitFor(() => expect(apiService.verifyMyAutomaticDebit).toHaveBeenCalled());
      await waitFor(() => expect(close).toHaveBeenCalled());
    } finally {
      Object.defineProperty(window, 'opener', { configurable: true, value: null });
      close.mockRestore();
    }
  });
});

it('con un débito rechazado ofrece actualizar la tarjeta o pagar por otro medio, cancelando el débito', async () => {
  apiService.getMyPaymentState.mockResolvedValue({ disponible: true, intentoActivo: null, debito: {
    id: 'deb_1', status: 'CON_RECHAZO', amount: 25000, initPoint: 'https://www.mercadopago.com.ar/subscriptions/x',
  } });
  apiService.cancelMyAutomaticDebit.mockResolvedValue({ status: 'CANCELADO' });
  renderCuotas();
  expect(await screen.findByText(/No pudimos cobrar tu débito automático/)).toBeTruthy();
  expect(screen.getByRole('link', { name: /Actualizar mi tarjeta/ }).getAttribute('href')).toContain('subscriptions');
  fireEvent.click(screen.getByRole('button', { name: 'Pagar por otro medio' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Cancelar débito y pagar' }));
  await waitFor(() => expect(apiService.cancelMyAutomaticDebit).toHaveBeenCalledWith('El socio eligió pagar por otro medio.'));
});

it('muestra los días de la cuota igual que el admin, sin correrlos por la zona horaria', async () => {
  apiService.getCuotasUsuario.mockResolvedValue([cuota({
    pagada: true, vencida: false, recargoSugerido: null, formaPago: 'Mercado Pago', referenciaPago: '1001',
    fechaPago: '2026-11-23T00:00:00.000Z',
  })]);
  renderCuotas();
  expect(await screen.findByText('18/11/2026 – 17/12/2026')).toBeTruthy();
  expect(screen.getByText('23/11/2026')).toBeTruthy();
});

it('antes de adherirse muestra el primer cobro y la cuota actual que se paga aparte', async () => {
  apiService.getMyPaymentState.mockResolvedValue({ disponible: true, intentoActivo: null, debito: null,
    debitoPropuesto: { primerCobro: '2026-12-18T00:00:00.000Z', monto: 25000, cuotasAparte: [10] } });
  renderCuotas();
  expect(await screen.findByText(/El primer cobro es el 18\/12\/2026\./)).toBeTruthy();
  expect(screen.getByText(/Tu cuota actual \(\$\s?26\.500,00, vence el 18\/11\/2026\) se paga aparte\. El débito empieza el 18\/12\/2026\./)).toBeTruthy();
});

it('al volver de adherirse avisa la cuota que el débito no cubre y permite pagarla', async () => {
  apiService.getCuotasUsuario.mockResolvedValue([cuota(), cuota({ ID_Cuota: 11, vencida: false, recargoSugerido: null, cubiertaPorDebito: true })]);
  apiService.getMyPaymentState.mockResolvedValue({ disponible: true, intentoActivo: null, debitoPropuesto: null, debito: {
    id: 'deb_1', status: 'ACTIVO', amount: 25000, startDate: '2026-12-18T00:00:00.000Z', nextChargeDate: null,
    initPoint: 'https://www.mercadopago.com.ar/subscriptions/x',
  } });
  apiService.verifyMyAutomaticDebit.mockResolvedValue({ status: 'ACTIVO' });
  apiService.startCuotaCheckout.mockResolvedValue({ initPoint: 'https://www.mercadopago.com.ar/checkout/x' });
  renderCuotas('/alumno/cuotas?debito=deb-ref');
  expect(await screen.findByText(/Tu débito automático empieza el 18\/12\/2026\. La cuota actual \(\$\s?26\.500,00, vence el 18\/11\/2026\) no la cubre: pagala aparte\./)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Pagar ahora' }));
  await waitFor(() => expect(apiService.startCuotaCheckout).toHaveBeenCalledWith(10));
});

it('sin volver de Mercado Pago no muestra el aviso de la cuota que el débito no cubre', async () => {
  apiService.getMyPaymentState.mockResolvedValue({ disponible: true, intentoActivo: null, debitoPropuesto: null, debito: {
    id: 'deb_1', status: 'ACTIVO', amount: 25000, startDate: '2026-12-18T00:00:00.000Z', nextChargeDate: null,
  } });
  renderCuotas();
  expect(await screen.findByText(/Activo\./)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Pagar ahora' })).toBeNull();
});

it('en una cuota pagada muestra el comprobante con el logo del gimnasio y lo envía al email del socio', async () => {
  apiService.getCuotasUsuario.mockResolvedValue([
    cuota({ pagada: true, vencida: false, recargoSugerido: null, recargo: 500, formaPago: 'Mercado Pago', fechaPago: '2026-11-18T00:00:00.000Z', referenciaPago: '1325998877' }),
    cuota({ ID_Cuota: 11, vencida: false, recargoSugerido: null }),
  ]);
  apiService.getFeeReceipt.mockResolvedValue({
    numero: '00000010',
    gimnasio: { nombre: 'Pedro 2', logoUrl: 'https://res.cloudinary.com/gymhour/logo.png', color: '#1A73E8', titular: 'Pedro Gómez', cuit: '20-12345678-9' },
    socio: { nombre: 'Valen Casesi', email: 'socio@gym.test', dni: '40111222' },
    concepto: 'Cuota · Mensual', periodo: { desde: '2026-11-18T00:00:00.000Z', hasta: '2026-12-17T00:00:00.000Z', mes: '2026-11' },
    importe: 25000, recargo: 500, total: 25500, moneda: 'ARS',
    pago: { fecha: '2026-11-18T00:00:00.000Z', aprobadoEn: '2026-11-18T13:32:00.000Z', medio: 'Mercado Pago', detalleMedio: 'Visa crédito', referencia: '1325998877', mercadoPago: true },
    zonaHoraria: 'America/Argentina/Cordoba',
  });
  apiService.sendFeeReceipt.mockResolvedValue({ enviadoA: 'socio@gym.test' });
  renderCuotas();

  // Solo la cuota pagada tiene comprobante.
  const buttons = await screen.findAllByRole('button', { name: /Ver Comprobante/ });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  const dialog = await screen.findByRole('dialog', { name: 'Comprobante de pago' });
  expect(apiService.getFeeReceipt).toHaveBeenCalledWith(10);
  expect(await within(dialog).findByAltText('Logo de Pedro 2')).toHaveProperty('src', 'https://res.cloudinary.com/gymhour/logo.png');
  expect(within(dialog).getByText('Pagado el 18/11/2026 a las 10:32 hs')).toBeTruthy();
  expect(within(dialog).getAllByText(/25\.500,00/).length).toBeGreaterThan(0);
  expect(within(dialog).getByText('Mercado Pago · Visa crédito')).toBeTruthy();
  expect(within(dialog).getByText('1325998877')).toBeTruthy();
  expect(within(dialog).getByText(/No válido como factura/)).toBeTruthy();

  fireEvent.click(within(dialog).getByRole('button', { name: /Enviar por email/ }));
  await waitFor(() => expect(apiService.sendFeeReceipt).toHaveBeenCalledWith(10));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Enviamos el comprobante a socio@gym.test.'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cerrar' }));
  expect(screen.queryByRole('dialog', { name: 'Comprobante de pago' })).toBeNull();
});

it('sin Mercado Pago conectado, solo muestra los datos para transferir', async () => {
  apiService.getMyPaymentState.mockResolvedValue({ disponible: false, intentoActivo: null, debito: null });
  renderCuotas();
  expect(await screen.findByText('Datos de cuenta')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Pagar/ })).toBeNull();
  expect(screen.queryByText('Débito automático')).toBeNull();
});

it('si Mercado Pago ya cobró el débito y la cuota sigue impaga, el socio lo verifica', async () => {
  apiService.getMyPaymentState.mockResolvedValue({ disponible: true, intentoActivo: null, debito: {
    id: 'deb_1', status: 'ACTIVO', amount: 25000, initPoint: 'https://www.mercadopago.com.ar/subscriptions/x',
  } });
  apiService.verifyMyAutomaticDebit.mockResolvedValue({ status: 'ACTIVO', cobrosRegistrados: 1 });
  renderCuotas();
  fireEvent.click(await screen.findByRole('button', { name: /Ya me cobraron, verificar/ }));
  await waitFor(() => expect(apiService.verifyMyAutomaticDebit).toHaveBeenCalled());
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Encontramos tu pago en Mercado Pago y ya quedó registrado.'));
});
