import React, { useEffect, useRef } from 'react';
import { Check, Mail, MessageCircle, RotateCcw, X } from 'lucide-react';
import { fullDate, plural } from '../crm/crmFormat';
import { browserName, errorSubtitle, replyLinks, reporterText, timeAgo } from './errorsFormat';

function Message({ item }) {
  const { whatsapp, email } = replyLinks(item);
  return <li className="crm-note">
    <p>{item.message}</p>
    <footer className="errors-meta"><small>{reporterText(item)}</small><small title={fullDate(item.createdAt)}>{timeAgo(item.createdAt)}</small></footer>
    {item.contact && <small>Dejó como contacto: {item.contact}</small>}
    {(whatsapp || email) && <div className="errors-reply">
      {whatsapp && <a className="crm-text-button" href={whatsapp} target="_blank" rel="noopener noreferrer"><MessageCircle size={14} />WhatsApp</a>}
      {email && <a className="crm-text-button" href={`mailto:${email}`}><Mail size={14} />Email</a>}
    </div>}
  </li>;
}

function Occurrence({ item, onFilterTenant }) {
  const facts = [
    ['Cuándo', fullDate(item.occurredAt)],
    ['Pantalla', item.screen],
    ['Pedido', item.path],
    ['Mensaje', item.message],
    ['Navegador', browserName(item.userAgent)],
    ['Versión', item.release?.slice(0, 7)],
    // Se busca tal cual en los logs HTTP de Railway.
    ['ID en Railway', item.requestId],
  ].filter(([, value]) => value);
  return <li><details className="errors-occurrence">
    <summary><span>{reporterText(item)}</span><small>{item.repeats > 1 ? `${item.repeats} veces · ` : ''}{timeAgo(item.occurredAt)}</small></summary>
    <dl>{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {item.stack && <pre>{item.stack}</pre>}
    {item.tenant && <button type="button" className="crm-text-button" onClick={() => onFilterTenant(item.tenant)}>Ver los errores de {item.tenant.name}</button>}
  </details></li>;
}

export default function ErrorPanel({ detail, preview, busy, onClose, onRetry, onChangeState, onFilterTenant }) {
  const panel = useRef(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    panel.current.focus({ preventScroll: true });
    const onKeyDown = event => { if (event.key === 'Escape') close.current(); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);
  const loaded = detail && !detail.failed;
  const row = loaded ? detail : preview;
  const resolved = row?.state === 'RESOLVED';

  return <aside className="crm-panel" ref={panel} tabIndex={-1} aria-label="Detalle del error">
    <div className="crm-panel-bar errors-panel-bar"><button type="button" className="crm-icon-button" aria-label="Cerrar detalle" onClick={onClose}><X size={17} /></button></div>
    {!row && !detail?.failed && <p className="crm-section-note" role="status">Cargando error…</p>}
    {detail?.failed && <p className="crm-error" role="alert">{detail.failed} <button type="button" className="crm-text-button" onClick={onRetry}>Reintentar</button></p>}
    {row && <>
      <header><h2>{row.message}</h2><p>{errorSubtitle(row)}</p>
        <div className="crm-panel-actions">
          <button type="button" className={`crm-button ${resolved ? '' : 'primary'}`} disabled={busy || !loaded} onClick={() => onChangeState(resolved ? 'OPEN' : 'RESOLVED')}>
            {resolved ? <><RotateCcw size={15} />Volver a abrir</> : <><Check size={15} />Marcar como resuelto</>}</button>
        </div>
        {resolved && <p className="crm-section-note">Resuelto {timeAgo(row.resolvedAt).toLowerCase()}{row.resolvedBy ? ` por ${row.resolvedBy.split('@')[0]}` : ''}. Si vuelve a ocurrir, se abre solo.</p>}
      </header>
      <section><dl className="crm-facts">
        <div><dt>Veces</dt><dd>{new Intl.NumberFormat('es-AR').format(row.occurrences)}</dd></div>
        <div><dt>Gimnasios</dt><dd>{row.tenants}</dd></div>
        <div><dt>Primera vez</dt><dd title={fullDate(row.firstSeen)}>{timeAgo(row.firstSeen)}</dd></div>
        <div><dt>Última vez</dt><dd title={fullDate(row.lastSeen)}>{timeAgo(row.lastSeen)}</dd></div>
      </dl></section>
    </>}
    {loaded && <>
      {detail.feedback.length > 0 && <section><h3>{plural(detail.messages, 'mensaje', 'mensajes')}</h3>
        <ul className="crm-history">{detail.feedback.map(item => <Message key={item.id} item={item} />)}</ul></section>}
      <section><h3>Últimas veces que pasó</h3>
        {detail.events.length ? <ul className="errors-occurrences">{detail.events.map(item => <Occurrence key={item.id} item={item} onFilterTenant={onFilterTenant} />)}</ul>
          : <p className="crm-section-note">El detalle se borra a los 90 días.</p>}</section>
    </>}
  </aside>;
}
