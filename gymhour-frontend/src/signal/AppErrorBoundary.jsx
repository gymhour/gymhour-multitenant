import React from 'react';
import { reportCrash } from './reporter';
import './AppErrorBoundary.css';

/** Si una pantalla se rompe, React desmonta toda la app y queda en blanco. Esto muestra cómo seguir. */
export default class AppErrorBoundary extends React.Component {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidCatch(error, info) { reportCrash(error, info?.componentStack); }

  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="app-crash" role="alert">
      <h1>No pudimos mostrar esta pantalla</h1>
      <p>Recargá la página para volver a intentar. Si sigue pasando, volvé al inicio.</p>
      <div>
        <button type="button" onClick={() => window.location.reload()}>Recargar</button>
        <a href="/">Volver al inicio</a>
      </div>
    </main>;
  }
}
