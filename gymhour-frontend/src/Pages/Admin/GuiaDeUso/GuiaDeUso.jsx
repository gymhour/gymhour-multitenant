import React, { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, ChevronRight, Play, RotateCw } from 'lucide-react';
import SidebarMenu from '../../../Components/SidebarMenu/SidebarMenu';
import { formatearDuracion, secciones, videos } from './tutoriales';
import './GuiaDeUso.css';

const ProTag = () => <span className="guia-pro">Pro</span>;

const Reproductor = ({ video, reproducir }) => {
  const videoRef = useRef(null);
  // Antes de empezar se ve solo la portada con el botón; los controles aparecen al reproducir.
  const [iniciado, setIniciado] = useState(reproducir);
  const [error, setError] = useState(false);

  // Arranca solo si el usuario eligió el video: al entrar a la página queda en pausa.
  useEffect(() => {
    if (reproducir) videoRef.current?.play?.()?.catch(() => {});
  }, [reproducir]);

  const empezar = () => {
    setIniciado(true);
    videoRef.current?.focus();
    videoRef.current?.play?.()?.catch(() => {});
  };

  const reintentar = () => {
    setError(false);
    videoRef.current?.load();
    empezar();
  };

  return (
    <div className="guia-player">
      <video
        ref={videoRef}
        className="guia-player__video"
        src={video.src}
        poster={video.poster}
        controls={iniciado}
        playsInline
        preload="none"
        tabIndex={iniciado ? 0 : -1}
        aria-label={`Video: ${video.nombre}`}
        onError={() => setError(true)}
      />
      {!iniciado && (
        <button type="button" className="guia-player__inicio" onClick={empezar} aria-label={`Reproducir ${video.nombre}`}>
          <span className="guia-player__play"><Play size={20} strokeWidth={1.75} aria-hidden="true" /></span>
        </button>
      )}
      {error && (
        <div className="guia-player__error" role="alert">
          <p>No pudimos cargar el video. Revisá tu conexión e intentá de nuevo.</p>
          <button type="button" className="guia-button" onClick={reintentar}>
            <RotateCw size={16} strokeWidth={1.75} aria-hidden="true" /> Reintentar
          </button>
        </div>
      )}
    </div>
  );
};

const GuiaDeUso = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const actual = videos.find(video => video.slug === searchParams.get('video')) || videos[0];
  const siguiente = videos[videos.indexOf(actual) + 1];
  const [elegido, setElegido] = useState(null);
  const tituloRef = useRef(null);

  const elegir = slug => {
    setElegido(slug);
    setSearchParams({ video: slug }, { replace: true });
    const reducirMovimiento = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    window.scrollTo({ top: 0, behavior: reducirMovimiento ? 'auto' : 'smooth' });
    tituloRef.current?.focus({ preventScroll: true });
  };

  return (
    <div className="page-layout">
      <SidebarMenu isAdmin={true} />
      <main className="content-layout guia-page">
        <div className="guia-contenido">
          <header className="guia-header">
            <h1>Guía de uso</h1>
            <p>Aprendé a usar cada pantalla de Gymhour en menos de un minuto.</p>
          </header>

          <section className="guia-actual" aria-labelledby="guia-actual-titulo">
            <Reproductor key={actual.slug} video={actual} reproducir={elegido === actual.slug} />

            <div className="guia-actual__info">
              <div>
                <h2 id="guia-actual-titulo" ref={tituloRef} tabIndex={-1}>
                  {actual.nombre}{actual.esPro && <ProTag />}
                </h2>
                <p>{actual.descripcion}</p>
              </div>
              <div className="guia-actual__acciones">
                <Link className="guia-button" to={actual.ruta}>Ir a {actual.pantalla}</Link>
                {siguiente && (
                  <button type="button" className="guia-button" onClick={() => elegir(siguiente.slug)} aria-label={`Siguiente: ${siguiente.nombre}`}>
                    Siguiente <ArrowRight size={16} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>

            <details className="guia-pasos" key={`pasos-${actual.slug}`}>
              <summary><ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" /> Ver los pasos por escrito</summary>
              <ol>{actual.pasos.map(paso => <li key={paso}>{paso}</li>)}</ol>
            </details>
          </section>

          <div className="guia-indice">
            {secciones.map(seccion => (
              <section className="guia-seccion" key={seccion.titulo} aria-label={seccion.titulo}>
                <h2>{seccion.titulo}</h2>
                <ul>
                  {seccion.videos.map(video => {
                    const activo = video.slug === actual.slug;
                    return (
                      <li key={video.slug}>
                        <button
                          type="button"
                          className={`guia-item${activo ? ' is-active' : ''}`}
                          onClick={() => elegir(video.slug)}
                          aria-current={activo ? 'true' : undefined}
                          aria-label={`Ver video: ${video.nombre}${video.esPro ? ' (plan Pro)' : ''}, ${Math.round(video.duracion)} segundos`}
                        >
                          <Play className="guia-item__icono" size={16} strokeWidth={1.75} aria-hidden="true" />
                          <span className="guia-item__texto">
                            <span className="guia-item__nombre">{video.nombre}{video.esPro && <ProTag />}</span>
                            <span className="guia-item__descripcion">{video.descripcion}</span>
                          </span>
                          <span className="guia-item__duracion">{formatearDuracion(video.duracion)}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
};

export default GuiaDeUso;
