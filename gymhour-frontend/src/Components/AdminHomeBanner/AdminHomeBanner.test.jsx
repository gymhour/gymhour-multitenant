import React from 'react';
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AdminHomeBanner, { GUIA_DE_USO_PATH, MOLINETES_WHATSAPP_URL } from './AdminHomeBanner';

const renderBanner = (props) => render(
  <MemoryRouter><AdminHomeBanner {...props} /></MemoryRouter>
);

describe('AdminHomeBanner', () => {
  it('muestra el banner de la guía con acceso a la guía de uso', () => {
    renderBanner();

    expect(screen.getByRole('heading', { name: /configurá gymhour en pocos minutos/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /empezar la guía/i })).toHaveAttribute('href', GUIA_DE_USO_PATH);
  });

  it('incluye el banner de molinetes con acceso a WhatsApp', () => {
    renderBanner();

    fireEvent.click(screen.getByRole('button', { name: 'Ver Integración con molinetes' }));

    expect(screen.getByRole('heading', { name: /integración con molinetes/i })).toBeInTheDocument();
    const cta = screen.getByRole('link', { name: /hablar por whatsapp/i });
    expect(cta).toHaveAttribute('href', MOLINETES_WHATSAPP_URL);
    expect(cta).toHaveAttribute('target', '_blank');
    expect(MOLINETES_WHATSAPP_URL).toMatch(/^https:\/\/wa\.me\/\d+\?text=.*molinetes/);
  });

  it('pasa al siguiente slide solo cada 8 segundos', () => {
    jest.useFakeTimers();
    try {
      renderBanner();
      const [first, second] = screen.getAllByRole('group', { hidden: true });
      expect(first).toHaveAttribute('aria-hidden', 'false');

      act(() => { jest.advanceTimersByTime(7999); });
      expect(first).toHaveAttribute('aria-hidden', 'false');

      act(() => { jest.advanceTimersByTime(1); });
      expect(second).toHaveAttribute('aria-hidden', 'false');

      act(() => { jest.advanceTimersByTime(8000); });
      expect(first).toHaveAttribute('aria-hidden', 'false');
    } finally {
      jest.useRealTimers();
    }
  });

  it('oculta los controles cuando hay un solo slide', () => {
    renderBanner({ slides: [{ id: 'a', label: 'Slide A', Component: () => <p>Contenido A</p> }] });

    expect(screen.queryByRole('button', { name: 'Siguiente' })).not.toBeInTheDocument();
  });

  it('navega entre slides cuando hay más de uno', () => {
    const slides = [
      { id: 'a', label: 'Slide A', Component: () => <p>Contenido A</p> },
      { id: 'b', label: 'Slide B', Component: () => <p>Contenido B</p> },
    ];
    renderBanner({ slides });

    const [first, second] = screen.getAllByRole('group', { hidden: true });
    expect(first).toHaveAttribute('aria-hidden', 'false');
    expect(second).toHaveAttribute('aria-hidden', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Siguiente' }));
    expect(second).toHaveAttribute('aria-hidden', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Ver Slide A' }));
    expect(first).toHaveAttribute('aria-hidden', 'false');
  });
});
