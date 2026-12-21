// Registro y onboarding: cuándo se informa a Meta y con qué datos.
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import apiClient, { authClient } from '../../axiosConfig';
import { useAuth } from '../../context/AuthContext';
import { adTracking, identifyAccount, trackAccountEvent } from '../../services/metaPixel';
import Onboarding from './Onboarding/Onboarding';
import SignUp from './SignUp/SignUp';

jest.mock('../../axiosConfig', () => ({ __esModule: true, default: { put: jest.fn() }, authClient: { post: jest.fn() } }));
jest.mock('../../context/AuthContext', () => ({ useAuth: jest.fn() }));
jest.mock('../../services/metaPixel', () => ({ adTracking: jest.fn(), identifyAccount: jest.fn(), trackAccountEvent: jest.fn() }));

const TRACKING = { fbp: 'fb.1.1797785256101.123', fbc: 'fb.1.1797785256101.IwAR0' };
const created = { name: 'CuentaCreada', eventId: 'id-alta' };
const completed = { name: 'CompleteRegistration', eventId: 'id-registro' };

beforeEach(() => {
  adTracking.mockReturnValue(TRACKING);
  useAuth.mockReturnValue({ login: jest.fn(async () => ({})), refresh: jest.fn(async () => ({})),
    user: { email: 'ana@gym.test' }, tenant: { id: 35 } });
  URL.createObjectURL = jest.fn(() => 'blob:logo');
  URL.revokeObjectURL = jest.fn();
});

describe('alta de la cuenta', () => {
  const signUp = () => {
    render(<MemoryRouter initialEntries={['/sign-up']}><Routes>
      <Route path="/sign-up" element={<SignUp />} /><Route path="/onboarding" element={<p>Pantalla de onboarding</p>} />
    </Routes></MemoryRouter>);
    fireEvent.change(screen.getByPlaceholderText('tu@email.com'), { target: { value: 'ana@gym.test' } });
    fireEvent.change(screen.getByPlaceholderText('Mínimo 8 caracteres'), { target: { value: 'clave-larga' } });
    fireEvent.change(screen.getByPlaceholderText('Repetí tu contraseña'), { target: { value: 'clave-larga' } });
    fireEvent.submit(screen.getByPlaceholderText('tu@email.com').closest('form'));
  };

  it('informa CuentaCreada recién cuando el backend creó la cuenta, con su event_id', async () => {
    let respond;
    authClient.post.mockReturnValue(new Promise(resolve => { respond = resolve; }));
    signUp();
    await waitFor(() => expect(authClient.post).toHaveBeenCalledWith('/auth/tenants', { email: 'ana@gym.test', password: 'clave-larga', ...TRACKING }));
    expect(trackAccountEvent).not.toHaveBeenCalled();

    respond({ data: { token: 't', user: { email: 'ana@gym.test' }, tenant: { id: 35 }, trialAvailable: true, metaEvent: created } });
    await screen.findByText('Pantalla de onboarding');
    expect(identifyAccount).toHaveBeenCalledWith({ email: 'ana@gym.test', accountId: 35 });
    expect(trackAccountEvent).toHaveBeenCalledTimes(1);
    expect(trackAccountEvent).toHaveBeenCalledWith(created);
  });

  it('también cuenta si la cuenta se creó sin prueba gratuita', async () => {
    authClient.post.mockResolvedValue({ data: { token: 't', user: { email: 'ana@gym.test' }, tenant: { id: 36 }, trialAvailable: false, metaEvent: created } });
    signUp();
    await waitFor(() => expect(trackAccountEvent).toHaveBeenCalledWith(created));
    expect(screen.queryByText('Pantalla de onboarding')).toBeNull();
  });

  it('si el alta falla, no informa nada', async () => {
    authClient.post.mockRejectedValue({ response: { data: { message: 'No se pudo crear.' } } });
    signUp();
    await screen.findByText('No se pudo crear.');
    expect(trackAccountEvent).not.toHaveBeenCalled();
  });
});

describe('"Finalizar configuración"', () => {
  const finish = async () => {
    const { container } = render(<MemoryRouter initialEntries={['/onboarding']}><Routes>
      <Route path="/onboarding" element={<Onboarding />} /><Route path="/admin/inicio" element={<p>Panel</p>} />
    </Routes></MemoryRouter>);
    const fill = (name, value) => fireEvent.change(container.querySelector(`input[name="${name}"]`), { target: { name, value } });
    fill('name', 'Distrito Fitness');
    fill('fullName', 'Ana Pérez');
    fill('contactPhone', '+54 9 341 123 4567');
    fireEvent.click(screen.getByRole('button', { name: /Continuar/ }));
    fireEvent.change(container.querySelector('#onboarding-logo'), { target: { files: [new File(['x'], 'logo.png', { type: 'image/png' })] } });
    fill('paymentAccountHolder', 'Ana Pérez');
    fill('paymentAlias', 'distrito.fit');
    fireEvent.submit(screen.getByRole('button', { name: /Finalizar configuración/ }).closest('form'));
    await waitFor(() => expect(apiClient.put).toHaveBeenCalledTimes(1));
  };

  it('informa CompleteRegistration con el event_id del backend y manda las cookies del anuncio', async () => {
    apiClient.put.mockResolvedValue({ data: { metaEvent: completed } });
    await finish();
    await screen.findByText('Panel');
    const [url, body] = apiClient.put.mock.calls[0];
    expect(url).toBe('/tenant/onboarding');
    expect([body.get('fbp'), body.get('fbc'), body.get('contactPhone')]).toEqual([TRACKING.fbp, TRACKING.fbc, '+54 9 341 123 4567']);
    expect(identifyAccount).toHaveBeenCalledWith({ email: 'ana@gym.test', accountId: 35 });
    expect(trackAccountEvent).toHaveBeenCalledTimes(1);
    expect(trackAccountEvent).toHaveBeenCalledWith(completed);
  });

  it('si el backend rechaza la configuración, no informa nada', async () => {
    apiClient.put.mockRejectedValue({ response: { data: { message: 'Subí el logo de tu gimnasio.' } } });
    await finish();
    await screen.findByText('Subí el logo de tu gimnasio.');
    expect(trackAccountEvent).not.toHaveBeenCalled();
  });
});
