import React, { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { CheckCircle2, ChevronDown, ChevronUp, Circle, Clock, Mail, MessageCircle, Pencil, Plus, Settings2, Trash2, X } from 'lucide-react';
import { Avatar, Subscription, Tag } from './CrmBits';
import {
  followUpText, fullDate, gymTitle, MAIL_LABELS, MAIL_STOP_LABELS, PLAN_LABELS, relativeDate, shortDate, whatsappLink,
} from './crmFormat';

const HISTORY_PREVIEW = 6;

/** Dato editable en el lugar. Vacío vuelve a mostrar lo que cargó el gimnasio. */
function Field({ label, field, multiline = false, type = 'text', maxLength, placeholder = 'Agregar', onSave }) {
  const [draft, setDraft] = useState(null);
  const cancelled = useRef(false);
  const input = useRef(null);
  const shown = field.value ?? field.fallback;
  const save = async () => {
    if (cancelled.current) { cancelled.current = false; setDraft(null); return; }
    const value = draft.trim();
    const next = value === (field.fallback ?? '') ? '' : value;
    if (next === (field.value ?? '') || await onSave(next)) setDraft(null);
    // Si no se pudo guardar, lo escrito queda a mano para corregirlo.
    else input.current?.focus();
  };
  const onKeyDown = event => {
    if (event.key === 'Escape') { event.stopPropagation(); cancelled.current = true; event.currentTarget.blur(); }
    if (event.key === 'Enter' && (!multiline || event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.blur(); }
  };
  const Input = multiline ? 'textarea' : 'input';
  return <div className={`crm-field ${multiline ? 'is-multiline' : ''}`}>
    <span>{label}</span>
    {draft === null
      ? <button type="button" aria-label={`Editar ${label.toLowerCase()}`} onClick={() => setDraft(shown ?? '')}>{shown || <span className="crm-faint">{placeholder}</span>}</button>
      : <Input ref={input} autoFocus value={draft} maxLength={maxLength} aria-label={label} {...(multiline ? { rows: 4 } : { type })}
        onChange={event => setDraft(event.target.value)} onBlur={save} onKeyDown={onKeyDown} />}
    {draft === null && field.value && field.fallback && field.value !== field.fallback && <small>El gimnasio cargó: {field.fallback}</small>}
  </div>;
}

function NoteForm({ initial = '', submitLabel, onSubmit, onCancel }) {
  const [body, setBody] = useState(initial);
  const [busy, setBusy] = useState(false);
  const submit = async event => {
    event?.preventDefault();
    if (!body.trim() || busy) return;
    setBusy(true);
    const saved = await onSubmit(body.trim());
    setBusy(false);
    if (saved && !onCancel) setBody('');
  };
  return <form className="crm-note-form" onSubmit={submit}>
    <textarea value={body} rows={onCancel ? 4 : 2} maxLength={5000} autoFocus={Boolean(onCancel)} placeholder="Escribí una nota: qué hablaron, qué necesita…" aria-label="Nota"
      onChange={event => setBody(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit(event);
        if (event.key === 'Escape' && onCancel) { event.stopPropagation(); onCancel(); }
      }} />
    {(body.trim() || onCancel) && <div>{onCancel && <button type="button" className="crm-button" onClick={onCancel}>Cancelar</button>}
      <button className="crm-button primary" disabled={busy || !body.trim()}>{busy ? 'Guardando…' : submitLabel}</button></div>}
  </form>;
}

function History({ detail, mutate }) {
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const { activities } = detail;
  const shown = expanded ? activities : activities.slice(0, HISTORY_PREVIEW);
  // Con una sola cuenta de plataforma, el autor sería siempre el mismo: solo se muestra si hay más de uno.
  const showAuthor = new Set(activities.map(item => item.authorEmail)).size > 1;
  const meta = item => [relativeDate(item.createdAt), showAuthor && item.authorEmail?.split('@')[0], item.editedAt && 'editada'].filter(Boolean).join(' · ');
  return <section><h3>Notas e historial</h3>
    <NoteForm submitLabel="Guardar nota" onSubmit={body => mutate(detail.id, { method: 'post', url: `/platform/tenants/${detail.id}/crm/notes`, data: { body } })} />
    <ol className="crm-history">{shown.map(item => (item.kind !== 'NOTE'
      ? <li key={item.id} className="crm-event"><span>{item.body}</span><small title={fullDate(item.createdAt)}>{meta(item)}</small></li>
      : <li key={item.id} className="crm-note">{editing === item.id
        ? <NoteForm initial={item.body} submitLabel="Guardar" onCancel={() => setEditing(null)} onSubmit={async body => {
          const saved = await mutate(detail.id, { method: 'patch', url: `/platform/crm/notes/${item.id}`, data: { body } });
          if (saved) setEditing(null);
          return saved;
        }} />
        : <><p>{item.body}</p><footer><small title={fullDate(item.createdAt)}>{meta(item)}</small>
          {deleting === item.id
            ? <span className="crm-note-confirm">¿Borrar la nota? <button type="button" className="crm-text-button danger" onClick={() => { setDeleting(null); mutate(detail.id, { method: 'delete', url: `/platform/crm/notes/${item.id}` }); }}>Borrar</button>
              <button type="button" className="crm-text-button" onClick={() => setDeleting(null)}>Cancelar</button></span>
            : <span className="crm-note-actions"><button type="button" className="crm-icon-button" aria-label="Editar nota" onClick={() => setEditing(item.id)}><Pencil size={13} /></button>
              <button type="button" className="crm-icon-button" aria-label="Borrar nota" onClick={() => setDeleting(item.id)}><Trash2 size={13} /></button></span>}
        </footer></>}</li>))}</ol>
    {activities.length > HISTORY_PREVIEW && <button type="button" className="crm-text-button" onClick={() => setExpanded(current => !current)}>{expanded ? 'Ver menos' : `Ver todo el historial (${activities.length})`}</button>}
  </section>;
}

const MAIL_STATES = {
  SENT: { Icon: CheckCircle2, text: at => `Enviado el ${shortDate(at)}` },
  SCHEDULED: { Icon: Clock, text: at => `Sale el ${shortDate(at)}` },
  NOT_SENT: { Icon: Circle, text: () => 'No se envió' },
};

function Emails({ timeline }) {
  return <section><h3>Mails automáticos</h3>
    {timeline.stopReason && <p className="crm-section-note">{MAIL_STOP_LABELS[timeline.stopReason]}</p>}
    <ul className="crm-mail-list">{timeline.items.map(({ step, state, at }) => {
      const { Icon, text } = MAIL_STATES[state];
      return <li key={step} data-state={state}><Icon size={15} aria-hidden="true" /><span>{MAIL_LABELS[step]}</span><small title={state === 'SENT' ? fullDate(at) : undefined}>{text(at)}</small></li>;
    })}</ul>
  </section>;
}

function Usage({ detail }) {
  const { usage } = detail;
  const facts = [
    ['Última actividad', relativeDate(detail.lastActivityAt)],
    ['Ingresos en la prueba', usage.trialLogins],
    ['Socios activos', usage.activeStudents],
    ['Planes', usage.plans],
    ['Clases', usage.classes],
    ['Asistencias', usage.attendances],
    ['Cuotas cobradas', usage.paidFees],
    ['Mercado Pago', usage.mpConnected ? 'Conectado' : 'Sin conectar'],
  ];
  return <section><h3>Uso de Gymhour</h3><dl className="crm-facts">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{typeof value === 'number' ? new Intl.NumberFormat('es-AR').format(value) : value}</dd></div>)}</dl></section>;
}

export default function CrmPanel({ id, detail, preview, previous, next, onNavigate, onClose, onEdit, onUpdate, mutate, onRetry }) {
  const { search } = useLocation();
  const panel = useRef(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    panel.current.focus({ preventScroll: true });
    const onKeyDown = event => { if (event.key === 'Escape') close.current(); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);
  // Mientras carga la ficha, ya se puede ver lo que trae la fila.
  const row = detail && !detail.failed ? detail : preview;
  const whatsapp = whatsappLink(row?.contact.phone);
  const save = field => value => onUpdate(row, { [field]: value });
  return <aside className="crm-panel" ref={panel} tabIndex={-1} aria-label={row ? `Ficha de ${gymTitle(row)}` : 'Ficha del gimnasio'}>
    <div className="crm-panel-bar">
      <button type="button" className="crm-icon-button" aria-label="Gimnasio anterior" disabled={!previous} onClick={() => onNavigate(previous.id)}><ChevronUp size={17} /></button>
      <button type="button" className="crm-icon-button" aria-label="Gimnasio siguiente" disabled={!next} onClick={() => onNavigate(next.id)}><ChevronDown size={17} /></button>
      <Link className="crm-text-button" to={`/tenants/${id}`} state={{ crmSearch: search }}><Settings2 size={14} />Administrar cuenta</Link>
      <button type="button" className="crm-icon-button" aria-label="Cerrar ficha" onClick={onClose}><X size={17} /></button>
    </div>
    {!row && !detail?.failed && <p className="crm-section-note" role="status">Cargando ficha…</p>}
    {detail?.failed && <p className="crm-error" role="alert">No pudimos cargar la ficha. <button type="button" className="crm-text-button" onClick={onRetry}>Reintentar</button></p>}
    {row && <>
      <header><h2>{gymTitle(row)}</h2><p>Se registró el {shortDate(row.createdAt)}{row.source ? ' desde un anuncio de Meta' : ''}{row.status === 'SUSPENDED' ? ' · Suspendido' : ''}</p>
        <div className="crm-panel-actions">
          {whatsapp ? <a className="crm-button" href={whatsapp} target="_blank" rel="noopener noreferrer"><MessageCircle size={15} />WhatsApp</a>
            : <button type="button" className="crm-button" disabled title="Cargá un teléfono con código de área"><MessageCircle size={15} />WhatsApp</button>}
          {row.contact.email && <a className="crm-button" href={`mailto:${row.contact.email}`}><Mail size={15} />Email</a>}
        </div></header>
      <section className="crm-properties">
        <div><span>Suscripción</span><Subscription value={row.subscription} /></div>
        <div><span>Responsable</span><button type="button" className="crm-cell-button" onClick={event => onEdit('OWNER', id, event.currentTarget)}>
          {row.owner ? <span className="crm-owner"><Avatar label={row.owner} />{row.owner.name}</span> : <span className="crm-add"><Plus size={13} />Asignar</span>}</button></div>
        <div><span>Etiquetas</span><button type="button" className="crm-cell-button" onClick={event => onEdit('TAG', id, event.currentTarget)}>
          <span className="crm-tags">{row.tags.map(tag => <Tag key={tag.id} label={tag} />)}<span className="crm-add"><Plus size={13} />Etiqueta</span></span></button></div>
        <div><span>Próximo contacto</span><button type="button" className="crm-cell-button" onClick={event => onEdit('FOLLOW_UP', id, event.currentTarget)}>
          {row.followUp ? <span className="crm-two-lines"><span className={row.followUp.daysUntil < 0 ? 'is-urgent' : ''}>{followUpText(row.followUp)}</span>{row.followUp.note && <small>{row.followUp.note}</small>}</span>
            : <span className="crm-add"><Plus size={13} />Fecha</span>}</button></div>
      </section>
    </>}
    {detail && !detail.failed && <>
      <History detail={detail} mutate={mutate} />
      <section><h3>Información</h3><div className="crm-fields">
        <Field label="Gimnasio" field={detail.fields.gymName} maxLength={120} onSave={save('gymName')} />
        <Field label="Contacto" field={detail.fields.contactName} maxLength={120} onSave={save('contactName')} />
        <Field label="Teléfono" type="tel" field={detail.fields.contactPhone} maxLength={40} onSave={save('contactPhone')} />
        <Field label="Email" type="email" field={detail.fields.contactEmail} maxLength={191} onSave={save('contactEmail')} />
        <Field label="Ubicación" field={detail.fields.location} maxLength={191} onSave={save('location')} />
        <Field label="Sobre el gimnasio" field={detail.fields.summary} multiline maxLength={5000} placeholder="Sedes, cantidad de socios, qué sistema usa hoy…" onSave={save('summary')} />
        <div className="crm-field is-readonly"><span>Cuenta</span><span>{[detail.emailVerified ? 'Email verificado' : 'Email sin verificar',
          detail.onboardingCompleted ? 'configuración completa' : 'configuración pendiente', PLAN_LABELS[detail.planTier] && `plan ${PLAN_LABELS[detail.planTier]}`].filter(Boolean).join(', ')}</span></div>
      </div></section>
      <Emails timeline={detail.emailTimeline} />
      <Usage detail={detail} />
    </>}
  </aside>;
}
