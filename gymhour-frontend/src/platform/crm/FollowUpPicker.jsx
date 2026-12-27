import React, { useState } from 'react';
import Popover from './Popover';
import { dayFromToday } from './crmFormat';

const SHORTCUTS = [['Hoy', 0], ['Mañana', 1], ['3 días', 3], ['1 semana', 7]];

export default function FollowUpPicker({ followUp, anchor, onSave, onClose }) {
  const [on, setOn] = useState(followUp?.on ?? '');
  const [note, setNote] = useState(followUp?.note ?? '');
  const save = value => { onSave(value); onClose(); };
  return <Popover anchor={anchor} label="Próximo contacto" width={300} onClose={onClose}>
    <form className="crm-label-editor" onSubmit={event => { event.preventDefault(); save({ followUpOn: on, followUpNote: note }); }}>
      <div className="crm-shortcuts">{SHORTCUTS.map(([label, days]) => <button type="button" key={label} aria-pressed={on === dayFromToday(days)}
        onClick={() => setOn(dayFromToday(days))}>{label}</button>)}</div>
      <label>Fecha<input type="date" value={on} required onChange={event => setOn(event.target.value)} /></label>
      <label>Qué hay que hacer<input value={note} maxLength={200} placeholder="Ej.: reunión a las 15, llamar por precio" onChange={event => setNote(event.target.value)} /></label>
      <div className="crm-editor-actions">
        {followUp ? <button type="button" className="crm-text-button" onClick={() => save({ followUpOn: null })}>Quitar</button> : <span />}
        <button className="crm-button primary" disabled={!on}>Guardar</button>
      </div>
    </form>
  </Popover>;
}
