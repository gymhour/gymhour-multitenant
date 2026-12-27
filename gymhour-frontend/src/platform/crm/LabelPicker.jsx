import React, { useState } from 'react';
import { ArrowLeft, Check, Pencil, Plus } from 'lucide-react';
import { toast } from 'react-toastify';
import platformApi, { errorMessage } from '../platformApi';
import { Avatar } from './CrmBits';
import Popover from './Popover';
import { LABEL_COLORS, plural } from './crmFormat';

const normalize = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const COPY = {
  TAG: { title: 'Etiquetas', search: 'Buscar o crear etiqueta', empty: 'Escribí para crear la primera etiqueta.', edit: 'Editar etiqueta', remove: 'Eliminar etiqueta' },
  OWNER: { title: 'Responsable', search: 'Buscar o agregar persona', empty: 'Escribí un nombre para agregarlo.', edit: 'Editar responsable', remove: 'Eliminar responsable' },
};

function LabelEditor({ label, copy, onBack, onSaved }) {
  const [name, setName] = useState(label.name);
  const [color, setColor] = useState(label.color);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async request => {
    setBusy(true);
    try { await request(); await onSaved(); onBack(); } catch (error) { toast.error(errorMessage(error)); setBusy(false); }
  };
  const save = event => { event.preventDefault(); run(() => platformApi.patch(`/platform/crm/labels/${label.id}`, { name, color })); };
  return <form className="crm-label-editor" onSubmit={save}>
    <button type="button" className="crm-menu-back" onClick={onBack}><ArrowLeft size={14} />{copy.edit}</button>
    <label>Nombre<input data-autofocus autoFocus value={name} maxLength={40} required onChange={event => setName(event.target.value)} /></label>
    <fieldset><legend>Color</legend><div className="crm-swatches">
      {Object.entries(LABEL_COLORS).map(([key, title]) => <button type="button" key={key} title={title} aria-label={title}
        aria-pressed={color === key} onClick={() => setColor(key)}><i className="crm-dot" data-color={key} /></button>)}
    </div></fieldset>
    {confirming
      ? <div className="crm-confirm"><p>{label.uses ? `Se quita de ${plural(label.uses, 'gimnasio', 'gimnasios')}.` : 'Ningún gimnasio la usa.'} El historial no cambia.</p>
        <div><button type="button" className="crm-button" onClick={() => setConfirming(false)}>Volver</button>
          <button type="button" className="crm-button danger" disabled={busy} onClick={() => run(() => platformApi.delete(`/platform/crm/labels/${label.id}`))}>Eliminar</button></div></div>
      : <div className="crm-editor-actions"><button type="button" className="crm-text-button danger" onClick={() => setConfirming(true)}>{copy.remove}</button>
        <button className="crm-button primary" disabled={busy || !name.trim()}>Guardar</button></div>}
  </form>;
}

/** Elige, crea, renombra y borra etiquetas o responsables sin salir de la tabla. */
export default function LabelPicker({ kind, labels, selected, anchor, onToggle, onLabelsChanged, onClose }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [editing, setEditing] = useState(null);
  const [creating, setCreating] = useState(false);
  const copy = COPY[kind];
  const own = labels.filter(label => label.kind === kind);
  const term = normalize(query);
  const matches = own.filter(label => normalize(label.name).includes(term));
  const canCreate = Boolean(term) && !own.some(label => normalize(label.name) === term);
  const optionCount = matches.length + (canCreate ? 1 : 0);

  const choose = label => { onToggle(label); setQuery(''); if (kind === 'OWNER') onClose(); };
  const create = async () => {
    if (creating) return;
    setCreating(true);
    try {
      // Un color que todavía no se use, para que las etiquetas nuevas se distingan solas.
      const colors = Object.keys(LABEL_COLORS).slice(1);
      const color = colors.find(item => !own.some(label => label.color === item)) ?? colors[own.length % colors.length];
      const { data } = await platformApi.post('/platform/crm/labels', { kind, name: query, color });
      await onLabelsChanged();
      choose(data);
    } catch (error) { toast.error(errorMessage(error)); } finally { setCreating(false); }
  };
  const onKeyDown = event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (optionCount) setActive(current => (current + (event.key === 'ArrowDown' ? 1 : -1) + optionCount) % optionCount);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (matches[active]) choose(matches[active]); else if (canCreate) create();
    }
  };

  return <Popover anchor={anchor} label={copy.title} onClose={onClose}>
    {editing ? <LabelEditor label={editing} copy={copy} onBack={() => setEditing(null)} onSaved={() => onLabelsChanged(true)} /> : <>
      <input data-autofocus className="crm-menu-search" value={query} maxLength={40} placeholder={copy.search} aria-label={copy.search}
        onChange={event => { setQuery(event.target.value); setActive(0); }} onKeyDown={onKeyDown} />
      <ul className="crm-menu">
        {matches.map((label, index) => {
          const checked = selected.includes(label.id);
          return <li key={label.id} className={index === active && term ? 'is-active' : ''}>
            <button type="button" className="crm-menu-item" aria-pressed={checked} onClick={() => choose(label)}>
              {kind === 'OWNER' ? <Avatar label={label} /> : <i className="crm-dot" data-color={label.color} />}
              <span>{label.name}</span>{checked && <Check size={15} />}
            </button>
            <button type="button" className="crm-icon-button" aria-label={`Editar ${label.name}`} onClick={() => setEditing(label)}><Pencil size={13} /></button>
          </li>;
        })}
        {canCreate && <li className={active === matches.length ? 'is-active' : ''}>
          <button type="button" className="crm-menu-item" disabled={creating} onClick={create}><Plus size={15} /><span>Crear “{query.trim()}”</span></button>
        </li>}
      </ul>
      {!own.length && !term && <p className="crm-menu-empty">{copy.empty}</p>}
      {kind === 'OWNER' && selected.length > 0 && <button type="button" className="crm-menu-item crm-menu-footer" onClick={() => choose(null)}>Quitar responsable</button>}
    </>}
  </Popover>;
}
