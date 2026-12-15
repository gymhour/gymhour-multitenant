import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'react-toastify';
import apiClient from '../../../axiosConfig';
import apiService from '../../../services/apiService';
import CuotasUsuarios from './CuotasUsuarios';

// date-fns publica sus locales como ESM y el Jest de CRA no los transforma: se usa su versión CommonJS.
jest.mock('date-fns/locale', () => jest.requireActual('date-fns/locale.cjs'));
jest.mock('../../../Components/SidebarMenu/SidebarMenu', () => () => null);
jest.mock('../../../context/AuthContext', () => ({
  useAuth: () => ({ tenant: { name: 'Pedro 2', billing: { features: { MEMBER_PAYMENTS: false } } } }),
}));
jest.mock('../../../axiosConfig', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() } }));
jest.mock('react-toastify', () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock('../../../services/apiService', () => ({
  __esModule: true,
  default: { getFeeReceipt: jest.fn(), sendFeeReceipt: jest.fn(), getPaymentAlerts: jest.fn(), getAutomaticDebits: jest.fn(), getAllUsuarios: jest.fn() },
}));

const fee = (overrides = {}) => ({
  ID_Cuota: 10, ID_Usuario: 1, mes: '2026-12', importe: 15000, recargo: 0, vence: '2026-12-14T23:59:59.999Z',
  fechaInicio: '2026-12-14T00:00:00.000Z', fechaFin: '2027-01-13T00:00:00.000Z', pagada: true, vencida: false,
  formaPago: 'Transferencia', fechaPago: '2026-12-14T00:00:00.000Z', referenciaPago: 'TRF-55', planNombreSnapshot: 'Plan Mensual',
  User: { nombre: 'Valen', apellido: 'Casesi' }, pagoEnLinea: null, cubiertaPorDebito: false, recargoSugerido: null, ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  apiClient.get.mockResolvedValue({ data: { data: [fee(), fee({ ID_Cuota: 11, pagada: false, formaPago: null, fechaPago: null, referenciaPago: null })], meta: { totalItems: 2, totalPages: 1 } } });
  apiService.getFeeReceipt.mockResolvedValue({
    numero: '00000010',
    gimnasio: { nombre: 'Pedro 2', logoUrl: null, color: '#1A73E8', titular: null, cuit: null },
    socio: { nombre: 'Valen Casesi', email: 'socio@gym.test', dni: null },
    concepto: 'Cuota · Plan Mensual', periodo: { desde: '2026-12-14T00:00:00.000Z', hasta: '2027-01-13T00:00:00.000Z', mes: '2026-12' },
    importe: 15000, recargo: 0, total: 15000, moneda: 'ARS',
    pago: { fecha: '2026-12-14T00:00:00.000Z', aprobadoEn: null, medio: 'Transferencia', detalleMedio: null, referencia: 'TRF-55', mercadoPago: false },
    zonaHoraria: 'America/Argentina/Cordoba',
  });
  apiService.sendFeeReceipt.mockResolvedValue({ enviadoA: 'socio@gym.test' });
});

it('en una cuota pagada el admin abre el comprobante y lo envía al email del socio', async () => {
  render(<MemoryRouter><CuotasUsuarios fromAdmin /></MemoryRouter>);
  const buttons = await screen.findAllByRole('button', { name: /Ver comprobante de Valen Casesi/ });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);

  const dialog = await screen.findByRole('dialog', { name: 'Comprobante de pago' });
  expect(apiService.getFeeReceipt).toHaveBeenCalledWith(10);
  expect(await within(dialog).findByText('Pagado el 14/12/2026')).toBeTruthy();
  expect(within(dialog).getByText('N° de referencia')).toBeTruthy();
  expect(within(dialog).getByText('TRF-55')).toBeTruthy();
  expect(within(dialog).getByText('Se envía a socio@gym.test')).toBeTruthy();

  fireEvent.click(within(dialog).getByRole('button', { name: /Enviar por email/ }));
  await waitFor(() => expect(apiService.sendFeeReceipt).toHaveBeenCalledWith(10));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Enviamos el comprobante a socio@gym.test.'));
});

it('al eliminar la última cuota de un socio con débito, avisa que también se da de baja y pide confirmarlo', async () => {
  apiClient.delete
    .mockRejectedValueOnce({ response: { status: 409, data: { code: 'ULTIMA_CUOTA_CON_DEBITO', message: 'Es la última cuota del socio.' } } })
    .mockResolvedValueOnce({ data: {} });
  render(<MemoryRouter><CuotasUsuarios fromAdmin /></MemoryRouter>);
  fireEvent.click((await screen.findAllByRole('button', { name: 'Eliminar cuota de Valen Casesi' }))[0]);
  fireEvent.click(await screen.findByRole('button', { name: 'Eliminar cuota' }));

  expect(await screen.findByText(/Es la última cuota de Valen Casesi y tiene débito automático con Mercado Pago/)).toBeTruthy();
  expect(apiClient.delete).toHaveBeenLastCalledWith('/cuotas/10', undefined);
  expect(toast.error).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Eliminar y dar de baja el débito' }));
  await waitFor(() => expect(apiClient.delete).toHaveBeenLastCalledWith('/cuotas/10', { params: { cancelarDebito: 1 } }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Cuota eliminada. También dimos de baja el débito automático del socio.'));
});

it('si el comprobante no se puede cargar, lo avisa en la ventana', async () => {
  apiService.getFeeReceipt.mockRejectedValue(new Error('La cuota todavía no está pagada.'));
  render(<MemoryRouter><CuotasUsuarios fromAdmin /></MemoryRouter>);
  fireEvent.click((await screen.findAllByRole('button', { name: /Ver comprobante de/ }))[0]);
  const dialog = await screen.findByRole('dialog', { name: 'Comprobante de pago' });
  expect(await within(dialog).findByText('La cuota todavía no está pagada.')).toBeTruthy();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Comprobante de pago' })).toBeNull();
});
