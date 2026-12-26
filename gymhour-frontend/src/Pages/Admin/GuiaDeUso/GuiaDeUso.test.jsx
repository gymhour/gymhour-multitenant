import React from 'react';
import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import fs from 'fs';
import path from 'path';
import GuiaDeUso from './GuiaDeUso';
import { formatearDuracion, videos } from './tutoriales';

jest.mock('../../../Components/SidebarMenu/SidebarMenu', () => () => null);

const renderPage = (entry = '/admin/guia-de-uso') => render(
  <MemoryRouter initialEntries={[entry]}><GuiaDeUso /></MemoryRouter>
);
const player = () => screen.getByLabelText(/^Video: /);

describe('GuiaDeUso', () => {
  let play;
  beforeEach(() => {
    window.scrollTo = jest.fn();
    play = jest.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue();
    jest.spyOn(window.HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('empieza con los primeros pasos, en pausa', () => {
    renderPage();
    expect(player()).toHaveAttribute('src', '/tutoriales/primeros-pasos.mp4');
    expect(play).not.toHaveBeenCalled();
    expect(player()).not.toHaveAttribute('controls');
    expect(screen.getAllByRole('button', { name: /^Ver video:/ })).toHaveLength(videos.length);
  });

  it('empieza al tocar el botón y muestra los controles', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Reproducir Primeros pasos' }));
    expect(play).toHaveBeenCalledTimes(1);
    expect(player()).toHaveAttribute('controls');
    expect(player()).toHaveFocus();
    expect(screen.queryByRole('button', { name: /^Reproducir/ })).not.toBeInTheDocument();
  });

  it('reproduce el video elegido y enlaza a su pantalla', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^Ver video: Cuotas/ }));
    expect(player()).toHaveAttribute('src', '/tutoriales/cuotas.mp4');
    expect(play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('link', { name: 'Ir a Cuotas' })).toHaveAttribute('href', '/admin/cuotas');
    expect(screen.getByRole('button', { name: /^Ver video: Cuotas/ })).toHaveAttribute('aria-current', 'true');
  });

  it('abre el video indicado en la dirección y avanza al siguiente', () => {
    renderPage('/admin/guia-de-uso?video=turnos');
    expect(player()).toHaveAttribute('src', '/tutoriales/turnos.mp4');
    fireEvent.click(screen.getByRole('button', { name: /^Siguiente: Ejercicios/ }));
    expect(player()).toHaveAttribute('src', '/tutoriales/ejercicios.mp4');
  });

  it('ignora un video que no existe y no ofrece siguiente en el último', () => {
    const { unmount } = renderPage('/admin/guia-de-uso?video=no-existe');
    expect(player()).toHaveAttribute('src', '/tutoriales/primeros-pasos.mp4');
    unmount();
    renderPage(`/admin/guia-de-uso?video=${videos[videos.length - 1].slug}`);
    expect(screen.queryByRole('button', { name: /^Siguiente:/ })).not.toBeInTheDocument();
  });

  it('avisa si el video no carga y permite reintentar', () => {
    renderPage();
    fireEvent.error(player());
    const alerta = screen.getByRole('alert');
    fireEvent.click(within(alerta).getByRole('button', { name: /reintentar/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('marca como Pro los videos de funciones Pro', () => {
    expect(videos.filter(video => video.esPro).map(video => video.slug).sort())
      .toEqual(['asistencias', 'asistente-ia', 'ingreso', 'mercado-pago', 'riesgo-de-baja']);
  });

  it('tiene archivo, miniatura, duración y pasos para cada video', () => {
    videos.forEach(({ slug, duracion, pasos }) => {
      ['mp4', 'jpg'].forEach(ext => {
        expect([slug, ext, fs.existsSync(path.resolve('public/tutoriales', `${slug}.${ext}`))]).toEqual([slug, ext, true]);
      });
      expect(duracion).toBeGreaterThan(0);
      expect(pasos.length).toBeGreaterThan(0);
    });
    expect(formatearDuracion(39.6)).toBe('0:40');
  });
});
