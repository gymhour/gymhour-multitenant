import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const GAP = 6;
const MARGIN = 8;

/**
 * Panel flotante junto a un botón. Va en el body para que la tabla, que tiene scroll propio, no lo recorte.
 * Se cierra con Escape o al hacer clic afuera, y devuelve el foco al botón que lo abrió.
 */
export default function Popover({ anchor, label, width = 280, onClose, children }) {
  const panel = useRef(null);
  const close = useRef(onClose);
  const [position, setPosition] = useState(null);
  close.current = onClose;

  // Corre antes de pintar, así que el panel nunca se ve en la posición inicial.
  useLayoutEffect(() => {
    const place = () => {
      if (!panel.current || !anchor) return;
      const box = anchor.getBoundingClientRect();
      const { offsetHeight: height, offsetWidth: actualWidth } = panel.current;
      const below = window.innerHeight - box.bottom - GAP - MARGIN;
      const top = below >= height || below >= box.top ? box.bottom + GAP : box.top - GAP - height;
      const next = {
        top: Math.max(MARGIN, Math.min(top, window.innerHeight - height - MARGIN)),
        left: Math.max(MARGIN, Math.min(box.left, window.innerWidth - actualWidth - MARGIN)),
      };
      setPosition(current => (current?.top === next.top && current?.left === next.left ? current : next));
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(panel.current);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [anchor]);

  useEffect(() => {
    const onPointerDown = event => {
      if (!panel.current?.contains(event.target) && !anchor?.contains(event.target)) close.current();
    };
    const onKeyDown = event => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      close.current();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      if (anchor?.isConnected) anchor.focus({ preventScroll: true });
    };
  }, [anchor]);

  // El foco entra cuando el panel ya está en su lugar: antes, el navegador haría scroll hasta el borde.
  const placed = Boolean(position);
  useEffect(() => {
    if (!placed || panel.current.contains(document.activeElement)) return;
    (panel.current.querySelector('[data-autofocus]') ?? panel.current.querySelector('input,button'))?.focus({ preventScroll: true });
  }, [placed]);

  return createPortal(
    <div ref={panel} role="dialog" aria-label={label} className="crm-popover" onClick={event => event.stopPropagation()}
      style={{ width, ...(position ?? { top: 0, left: 0 }) }}>
      {children}
    </div>,
    document.body,
  );
}
