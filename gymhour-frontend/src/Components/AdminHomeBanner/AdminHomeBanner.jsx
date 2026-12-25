import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ChevronLeft, ChevronRight, Clock } from 'lucide-react';
import { FaWhatsapp } from 'react-icons/fa';
import { supportWhatsAppLink } from '../../utils/supportWhatsApp';
import guiaPlanesScreenshot from '../../assets/gymhour/banners/guia-planes.webp';
import guiaSociosScreenshot from '../../assets/gymhour/banners/guia-socios.webp';
import guiaRutinasScreenshot from '../../assets/gymhour/banners/guia-rutinas.webp';
import guiaCuotasScreenshot from '../../assets/gymhour/banners/guia-cuotas.webp';
import './AdminHomeBanner.css';

const AUTOPLAY_MS = 8000;

// Ruta de la futura página "Guía de uso". Todavía no existe: cuando se cree,
// registrarla en App.js con este mismo path.
export const GUIA_DE_USO_PATH = '/admin/guia-de-uso';

// Pantallas que recorre la animación del banner de la guía (datos ficticios).
const GUIDE_SCREENS = [
  { src: guiaPlanesScreenshot, step: 'Paso 1 · Creá tus planes' },
  { src: guiaSociosScreenshot, step: 'Paso 2 · Sumá a tus socios' },
  { src: guiaRutinasScreenshot, step: 'Paso 3 · Asigná rutinas' },
  { src: guiaCuotasScreenshot, step: 'Paso 4 · Cobrá las cuotas' },
];

const GuideSlide = () => (
  <div className="admin-banner-slide__inner admin-banner-guide">
    <div className="admin-banner-bg__dots" aria-hidden="true" />
    <div className="admin-banner-bg__glow" aria-hidden="true" />

    <div className="admin-banner-guide__shot" aria-hidden="true">
      {GUIDE_SCREENS.map(({ src, step }) => (
        <img key={step} src={src} alt="" className="admin-banner-guide__screen" />
      ))}
      <div className="admin-banner-guide__steps">
        {GUIDE_SCREENS.map(({ step }) => (
          <span key={step} className="admin-banner-guide__step">
            <span className="admin-banner-guide__step-dot" />
            {step}
          </span>
        ))}
      </div>
    </div>

    <div className="admin-banner-slide__copy">
      <h2 className="admin-banner-slide__title">
        Configurá Gymhour<br />en pocos minutos
      </h2>
      <p className="admin-banner-slide__text">
        Te acompañamos página por página: planes, socios, rutinas, cuotas y cobros. Sin vueltas.
      </p>
      <div className="admin-banner-slide__actions">
        <Link to={GUIA_DE_USO_PATH} className="admin-banner-slide__cta">
          Empezar la guía
          <ArrowRight size={16} aria-hidden="true" />
        </Link>
      </div>
    </div>
  </div>
);

export const MOLINETES_WHATSAPP_URL = supportWhatsAppLink(
  '¡Hola! Quiero saber más sobre la integración de Gymhour con molinetes.'
);

// Ingresos ficticios para el registro animado del banner de molinetes.
const ACCESS_LOG = [
  ['07:42', 'Lucía Fernández', 'DNI', true],
  ['07:43', 'Tomás Aguirre', 'QR', true],
  ['07:45', 'Martín Sosa', 'DNI', false],
  ['07:47', 'Camila Benítez', 'QR', true],
  ['07:48', 'Joaquín Medina', 'DNI', true],
  ['07:51', 'Valentina Ríos', 'QR', false],
  ['07:52', 'Sofía Castro', 'DNI', true],
  ['07:55', 'Florencia Duarte', 'QR', true],
].map(([time, name, method, allowed]) => ({
  time,
  name,
  method,
  allowed,
  initials: name.split(' ').map((part) => part[0]).join(''),
}));

const AccessLogRow = ({ entry }) => (
  <div className="admin-banner-gates__row">
    <span className="admin-banner-gates__time">{entry.time}</span>
    <span className="admin-banner-gates__avatar">{entry.initials}</span>
    <span className="admin-banner-gates__name">{entry.name}</span>
    <span className="admin-banner-gates__method">{entry.method}</span>
    <span className={`admin-banner-gates__status ${entry.allowed ? 'is-allowed' : 'is-denied'}`}>
      {entry.allowed ? 'Habilitado' : 'Cuota vencida'}
    </span>
  </div>
);

const TurnstileSlide = () => (
  <div className="admin-banner-slide__inner admin-banner-gates">
    <div className="admin-banner-gates__glow" aria-hidden="true" />

    <div className="admin-banner-gates__log" aria-hidden="true">
      <div className="admin-banner-gates__log-header">
        <span className="admin-banner-gates__device">
          <span className="admin-banner-gates__live" />
          Molinete · Entrada principal
        </span>
        <span>Hoy</span>
      </div>
      <div className="admin-banner-gates__feed-window">
        {/* La lista va duplicada para que el desplazamiento sea continuo. */}
        <div className="admin-banner-gates__feed">
          {[...ACCESS_LOG, ...ACCESS_LOG].map((entry, index) => (
            <AccessLogRow key={`${entry.name}-${index}`} entry={entry} />
          ))}
        </div>
      </div>
    </div>

    <div className="admin-banner-slide__copy">
      <h2 className="admin-banner-slide__title">
        Integración con molinetes
      </h2>
      <p className="admin-banner-slide__text admin-banner-gates__text">
        Gymhour valida cada DNI o QR y abre el paso solo a quien tiene la cuota al día.
      </p>
      <div className="admin-banner-slide__actions">
        <a
          href={MOLINETES_WHATSAPP_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="admin-banner-slide__cta admin-banner-gates__cta"
        >
          <FaWhatsapp size={18} aria-hidden="true" />
          Hablar por WhatsApp
        </a>
      </div>
    </div>
  </div>
);

// Para sumar un banner nuevo (apps mobile, Mercado Pago, etc.) alcanza con
// agregar un objeto a este array.
const SLIDES = [
  { id: 'guia-de-uso', label: 'Guía de uso', Component: GuideSlide },
  { id: 'molinetes', label: 'Integración con molinetes', Component: TurnstileSlide },
];

const AdminHomeBanner = ({ slides = SLIDES }) => {
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  const total = slides.length;
  const hasMany = total > 1;

  const goTo = useCallback((index) => {
    setActive(((index % total) + total) % total);
  }, [total]);

  // Cambia de slide cada AUTOPLAY_MS. Solo se frena mientras el mouse está
  // encima; con "reducir movimiento" el cambio es instantáneo (ver CSS).
  useEffect(() => {
    if (!hasMany || paused) return undefined;
    const timer = setTimeout(() => goTo(active + 1), AUTOPLAY_MS);
    return () => clearTimeout(timer);
  }, [active, paused, hasMany, goTo]);

  if (!total) return null;

  return (
    <section
      className="admin-banner"
      aria-roledescription="carousel"
      aria-label="Novedades de Gymhour"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <div
        className="admin-banner__track"
        style={{ transform: `translateX(-${active * 100}%)` }}
      >
        {slides.map(({ id, Component }, index) => {
          const isActive = index === active;
          return (
            <div
              key={id}
              className="admin-banner-slide"
              role="group"
              aria-roledescription="slide"
              aria-label={`${index + 1} de ${total}`}
              aria-hidden={!isActive}
              inert={isActive ? undefined : ''}
            >
              <Component />
            </div>
          );
        })}
      </div>

      {hasMany && (
        <div className="admin-banner__controls">
          <div className="admin-banner__dots">
            {slides.map(({ id, label }, index) => (
              <button
                key={id}
                type="button"
                className={`admin-banner__dot${index === active ? ' is-active' : ''}`}
                onClick={() => goTo(index)}
                aria-label={`Ver ${label}`}
                aria-current={index === active ? 'true' : undefined}
              />
            ))}
          </div>
          <div className="admin-banner__arrows">
            <button
              type="button"
              className="admin-banner__arrow"
              onClick={() => goTo(active - 1)}
              aria-label="Anterior"
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              className="admin-banner__arrow"
              onClick={() => goTo(active + 1)}
              aria-label="Siguiente"
            >
              <ChevronRight size={16} />
            </button>
          </div>
        </div>
      )}
    </section>
  );
};

export default AdminHomeBanner;
