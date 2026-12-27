import React from 'react';
import ReactDOM from 'react-dom/client';
import SignalWidget from './SignalWidget';
import { isSignalEnabled, startReporter } from './reporter';

/** Monta el botón fuera de #root: si la app se rompe o queda bloqueada por un modal, sigue funcionando. */
export const mountSignal = () => {
  if (!isSignalEnabled()) return;
  try {
    startReporter();
    const container = document.createElement('div');
    container.id = 'gymhour-signal';
    document.body.appendChild(container);
    ReactDOM.createRoot(container).render(<SignalWidget />);
  } catch (error) { console.warn('[signal] no se pudo montar', error); }
};
