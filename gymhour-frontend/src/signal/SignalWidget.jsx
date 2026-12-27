import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CircleAlert, X } from 'lucide-react';
import { isKioskPath } from '../utils/kioskPaths';
import { supportWhatsAppLink } from '../utils/supportWhatsApp';
import { sendFeedback, subscribeToFailures } from './reporter';
import './SignalWidget.css';

const SNOOZE_MS = 30 * 60 * 1000;
const MAX_MESSAGE = 2000;

const RESULTS = {
  sent: { title: 'Gracias, recibimos tu mensaje', text: 'Lo vamos a revisar.' },
  queued: { title: 'Guardamos tu mensaje', text: 'Ahora no pudimos enviarlo. Se manda solo cuando vuelva la conexión.' },
};

/** Botón que aparece cuando algo falla. Vive en su propia raíz de React para seguir andando si la app se rompe. */
export default function SignalWidget() {
  const [failure, setFailure] = useState(null);
  const [step, setStep] = useState('button');
  const [form, setForm] = useState({ message: '', contact: '' });
  const [busy, setBusy] = useState(false);
  const snoozed = useRef(new Map());
  const busyWith = useRef(false);
  const trigger = useRef(null);
  const field = useRef(null);
  const result = useRef(null);

  // Con el panel abierto, otro error no cambia sobre cuál se está escribiendo.
  busyWith.current = step !== 'button';

  useEffect(() => subscribeToFailures(next => {
    if (busyWith.current || isKioskPath(window.location.pathname)) return;
    if (Date.now() - (snoozed.current.get(next.key) ?? -Infinity) < SNOOZE_MS) return;
    setFailure(next);
  }), []);

  const dismiss = useCallback(() => {
    setFailure(current => { if (current) snoozed.current.set(current.key, Date.now()); return null; });
    setStep('button');
    setForm({ message: '', contact: '' });
  }, []);
  // Cancelar conserva lo escrito: solo vuelve al botón.
  const collapse = useCallback(() => {
    setStep('button');
    window.requestAnimationFrame(() => trigger.current?.focus());
  }, []);

  useEffect(() => { if (step === 'form') field.current?.focus(); }, [step]);
  useEffect(() => {
    if (!RESULTS[step]) return undefined;
    result.current?.focus();
    const timer = setTimeout(dismiss, 8000);
    return () => clearTimeout(timer);
  }, [step, dismiss]);

  if (!failure) return null;

  if (step === 'button') {
    return <div className="signal-button" role="status">
      <button ref={trigger} type="button" className="signal-button-main" onClick={() => setStep('form')}>
        <CircleAlert size={20} strokeWidth={1.75} aria-hidden="true" />
        <span><span className="signal-button-title">Detectamos un error</span><span className="signal-button-hint">Contanos qué pasó</span></span>
      </button>
      <button type="button" className="signal-button-close" onClick={dismiss} aria-label="Cerrar el aviso de error"><X size={18} strokeWidth={1.75} aria-hidden="true" /></button>
    </div>;
  }

  if (RESULTS[step]) {
    return <section className="signal-panel" ref={result} tabIndex={-1} role="status">
      <h2>{RESULTS[step].title}</h2>
      <p>{RESULTS[step].text}</p>
      <div className="signal-actions"><button type="button" className="signal-secondary" onClick={dismiss}>Cerrar</button></div>
    </section>;
  }

  const submit = async event => {
    event.preventDefault();
    const message = form.message.trim();
    if (!message || busy) return;
    setBusy(true);
    setStep(await sendFeedback(failure.event, { message, contact: form.contact.trim() }));
    setBusy(false);
  };
  const onKeyDown = event => { if (event.key === 'Escape') { event.stopPropagation(); collapse(); } };

  return <section className="signal-panel" role="dialog" aria-labelledby="signal-title" onKeyDown={onKeyDown}>
    <h2 id="signal-title">Contanos qué pasó</h2>
    <p>Vamos a revisar el error. Si nos decís qué estabas haciendo, lo encontramos más rápido.</p>
    <form onSubmit={submit}>
      <label htmlFor="signal-message">¿Qué estabas haciendo?</label>
      <textarea id="signal-message" ref={field} rows={4} maxLength={MAX_MESSAGE} required value={form.message}
        onChange={event => setForm({ ...form, message: event.target.value })} />
      <label htmlFor="signal-contact">Teléfono o email para responderte (opcional)</label>
      <input id="signal-contact" type="text" maxLength={120} autoComplete="off" value={form.contact}
        onChange={event => setForm({ ...form, contact: event.target.value })} />
      {step === 'failed' && <p className="signal-error" role="alert">No pudimos enviar tu mensaje. <a href={supportWhatsAppLink(`¡Hola! Tuve un error en Gymhour: ${form.message.trim().slice(0, 500)}`)} target="_blank" rel="noopener noreferrer">Mandalo por WhatsApp</a>.</p>}
      <div className="signal-actions">
        <button type="button" className="signal-secondary" onClick={collapse}>Cancelar</button>
        <button type="submit" className="signal-primary" disabled={busy || !form.message.trim()}>{busy ? 'Enviando…' : 'Enviar'}</button>
      </div>
    </form>
  </section>;
}
