import React from 'react';
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AppErrorBoundary from './AppErrorBoundary';
import SignalWidget from './SignalWidget';
import * as reporter from './reporter';

jest.mock('./reporter', () => ({ sendFeedback: jest.fn(), reportCrash: jest.fn(), subscribeToFailures: jest.fn() }));

let fail;
beforeEach(() => {
  window.history.pushState({}, '', '/admin/cuotas');
  reporter.subscribeToFailures.mockImplementation(listener => {
    fail = (key = 'a') => act(() => listener({ key, event: { id: `evento-${key}` } }));
    return () => undefined;
  });
});
const openButton = () => screen.queryByRole('button', { name: /detectamos un error/i });
const write = text => {
  fireEvent.click(openButton());
  fireEvent.change(screen.getByLabelText(/qué estabas haciendo/i), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Enviar' }));
};

it('no muestra nada hasta que algo falla', () => {
  render(<SignalWidget />);
  expect(openButton()).not.toBeInTheDocument();
  fail();
  expect(openButton()).toBeInTheDocument();
});

it('en el kiosco de ingreso no aparece', () => {
  window.history.pushState({}, '', '/box-sur/ingreso');
  render(<SignalWidget />);
  fail();
  expect(openButton()).not.toBeInTheDocument();
});

it('cerrado, el mismo error no vuelve a mostrarlo pero otro sí', () => {
  render(<SignalWidget />);
  fail('a');
  fireEvent.click(screen.getByRole('button', { name: /cerrar el aviso/i }));
  fail('a');
  expect(openButton()).not.toBeInTheDocument();
  fail('b');
  expect(openButton()).toBeInTheDocument();
});

it('manda el mensaje del error que se estaba reportando, aunque ocurra otro mientras se escribe', async () => {
  reporter.sendFeedback.mockResolvedValue('sent');
  render(<SignalWidget />);
  fail('a');
  fireEvent.click(openButton());
  fail('b');
  fireEvent.change(screen.getByLabelText(/qué estabas haciendo/i), { target: { value: '  Cobraba una cuota ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Enviar' }));
  expect(await screen.findByText(/recibimos tu mensaje/i)).toBeInTheDocument();
  expect(reporter.sendFeedback).toHaveBeenCalledWith({ id: 'evento-a' }, { message: 'Cobraba una cuota', contact: '' });
});

it('avisa cuando el mensaje queda guardado para después', async () => {
  reporter.sendFeedback.mockResolvedValue('queued');
  render(<SignalWidget />);
  fail();
  write('Hola');
  expect(await screen.findByText(/se manda solo cuando vuelva la conexión/i)).toBeInTheDocument();
});

it('si se rechaza, conserva lo escrito y ofrece WhatsApp', async () => {
  reporter.sendFeedback.mockResolvedValue('failed');
  render(<SignalWidget />);
  fail();
  write('Hola');
  expect(await screen.findByRole('link', { name: /whatsapp/i })).toHaveAttribute('href', expect.stringContaining('Hola'));
  expect(screen.getByLabelText(/qué estabas haciendo/i)).toHaveValue('Hola');
});

it('Escape vuelve al botón sin perder lo escrito', async () => {
  render(<SignalWidget />);
  fail();
  fireEvent.click(openButton());
  fireEvent.change(screen.getByLabelText(/qué estabas haciendo/i), { target: { value: 'A medias' } });
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  await waitFor(() => expect(openButton()).toHaveFocus());
  fireEvent.click(openButton());
  expect(screen.getByLabelText(/qué estabas haciendo/i)).toHaveValue('A medias');
});

it('una pantalla rota muestra cómo seguir y se registra', () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const Broken = () => { throw new Error('x is undefined'); };
  render(<AppErrorBoundary><Broken /></AppErrorBoundary>);
  expect(screen.getByRole('button', { name: 'Recargar' })).toBeInTheDocument();
  expect(reporter.reportCrash).toHaveBeenCalledWith(expect.objectContaining({ message: 'x is undefined' }), expect.stringContaining('Broken'));
});
