import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, ArrowUpDown, Check, ChevronRight, Columns3, ListFilter, Search, X } from 'lucide-react';
import Popover from './Popover';
import { dayFromToday, filterFields, filterSummary, splitValues } from './crmFormat';

/** Abre y cierra un panel flotante desde un botón. */
export function useAnchor() {
  const [anchor, setAnchor] = useState(null);
  return { anchor, open: event => { const target = event.currentTarget; setAnchor(current => (current ? null : target)); }, close: () => setAnchor(null) };
}

function DateRange({ field, params, onApply }) {
  const from = params.get(field.key) || ''; const to = params.get(field.to) || '';
  return <div className="crm-label-editor">
    <div className="crm-shortcuts">{[['Hoy', 0], ['Últimos 7 días', -6], ['Últimos 30 días', -29]].map(([label, days]) => <button type="button" key={label}
      aria-pressed={from === dayFromToday(days) && !to} onClick={() => onApply({ [field.key]: dayFromToday(days), [field.to]: '' })}>{label}</button>)}</div>
    <label>Desde<input type="date" value={from} max={to || undefined} onChange={event => onApply({ [field.key]: event.target.value })} /></label>
    <label>Hasta<input type="date" value={to} min={from || undefined} onChange={event => onApply({ [field.to]: event.target.value })} /></label>
  </div>;
}

function TextFilter({ field, params, onApply, onClose }) {
  const [value, setValue] = useState(params.get(field.key) || '');
  return <form className="crm-label-editor" onSubmit={event => { event.preventDefault(); onApply({ [field.key]: value.trim() }); onClose(); }}>
    <label>{field.label}<input data-autofocus autoFocus value={value} placeholder={field.placeholder} maxLength={100} onChange={event => setValue(event.target.value)} /></label>
    <div className="crm-editor-actions"><span /><button className="crm-button primary">Aplicar</button></div>
  </form>;
}

function FilterOptions({ field, params, onApply }) {
  const selected = splitValues(params.get(field.key));
  const toggle = value => {
    const next = selected.includes(value) ? selected.filter(item => item !== value) : field.single ? [value] : [...selected, value];
    onApply({ [field.key]: next.join(',') });
  };
  if (!field.options.length) return <p className="crm-menu-empty">Todavía no hay etiquetas.</p>;
  return <ul className="crm-menu">{field.options.map(option => <li key={option.value}>
    <button type="button" className="crm-menu-item" aria-pressed={selected.includes(option.value)} onClick={() => toggle(option.value)}>
      {option.color && <i className="crm-dot" data-color={option.color} />}<span>{option.label}</span>{selected.includes(option.value) && <Check size={15} />}
    </button></li>)}</ul>;
}

function FilterMenu({ fields, params, initial, anchor, onApply, onClose }) {
  const [fieldKey, setFieldKey] = useState(initial);
  const field = fields.find(item => item.key === fieldKey);
  return <Popover anchor={anchor} label="Filtros" onClose={onClose}>
    {!field ? <ul className="crm-menu">{fields.map(item => <li key={item.key}>
      <button type="button" className="crm-menu-item" onClick={() => setFieldKey(item.key)}><span>{item.label}</span>
        {filterSummary(item, params) ? <Check size={15} /> : <ChevronRight size={15} className="crm-faint" />}</button></li>)}</ul>
      : <>
        {field.type !== 'text' && <button type="button" className="crm-menu-back" onClick={() => setFieldKey(null)}><ArrowLeft size={14} />{field.label}</button>}
        {field.type === 'dates' ? <DateRange field={field} params={params} onApply={onApply} />
          : field.type === 'text' ? <TextFilter field={field} params={params} onApply={onApply} onClose={onClose} />
            : <FilterOptions field={field} params={params} onApply={onApply} />}
      </>}
  </Popover>;
}

function SearchBox({ value, onChange }) {
  const [draft, setDraft] = useState(value);
  // Volver atrás o limpiar los filtros también actualiza el campo.
  useEffect(() => { setDraft(value); }, [value]);
  useEffect(() => {
    if (draft.trim() === value) return undefined;
    const timer = setTimeout(() => onChange(draft.trim()), 250);
    return () => clearTimeout(timer);
  }, [draft, value, onChange]);
  return <label className="crm-search"><Search size={16} aria-hidden="true" />
    <input type="search" value={draft} maxLength={100} placeholder="Buscar gimnasio, contacto, teléfono o nota" aria-label="Buscar" onChange={event => setDraft(event.target.value)} /></label>;
}

export default function CrmToolbar({ params, labels, columns, hidden, sort, onApply, onSearch, onSort, onToggleColumn, onClear }) {
  const filterMenu = useAnchor(); const sortMenu = useAnchor(); const columnMenu = useAnchor();
  const [editing, setEditing] = useState(null);
  const fields = filterFields(labels);
  const applied = fields.map(field => ({ field, summary: filterSummary(field, params) })).filter(item => item.summary);
  const sortLabel = columns.find(column => column.key === sort.field)?.label;
  return <>
    <div className="crm-toolbar">
      <SearchBox value={params.get('search') || ''} onChange={onSearch} />
      <button type="button" className="crm-button" aria-expanded={Boolean(filterMenu.anchor)} onClick={filterMenu.open}><ListFilter size={15} />Filtrar</button>
      <button type="button" className="crm-button" aria-expanded={Boolean(sortMenu.anchor)} onClick={sortMenu.open}><ArrowUpDown size={15} /><span>Orden: {sortLabel}</span></button>
      <button type="button" className="crm-button crm-only-table" aria-expanded={Boolean(columnMenu.anchor)} onClick={columnMenu.open}><Columns3 size={15} />Columnas</button>
    </div>
    {applied.length > 0 && <div className="crm-chips">
      {applied.map(({ field, summary }) => <span className="crm-chip" key={field.key}>
        <button type="button" onClick={event => setEditing({ key: field.key, anchor: event.currentTarget })}>{field.label}: <b>{summary}</b></button>
        <button type="button" aria-label={`Quitar filtro ${field.label}`} onClick={() => onApply({ [field.key]: '', ...(field.to ? { [field.to]: '' } : {}) })}><X size={13} /></button>
      </span>)}
      <button type="button" className="crm-text-button" onClick={onClear}>Limpiar filtros</button>
    </div>}
    {filterMenu.anchor && <FilterMenu fields={fields} params={params} initial={null} anchor={filterMenu.anchor} onApply={onApply} onClose={filterMenu.close} />}
    {editing && <FilterMenu key={editing.key} fields={fields} params={params} initial={editing.key} anchor={editing.anchor} onApply={onApply} onClose={() => setEditing(null)} />}
    {sortMenu.anchor && <Popover anchor={sortMenu.anchor} label="Orden" onClose={sortMenu.close}><ul className="crm-menu">
      {columns.map(column => <li key={column.key}><button type="button" className="crm-menu-item" aria-pressed={sort.field === column.key} onClick={() => onSort(column.key)}>
        <span>{column.label}</span>{sort.field === column.key && (sort.direction === 'asc' ? <ArrowUp size={15} aria-label="Ascendente" /> : <ArrowDown size={15} aria-label="Descendente" />)}</button></li>)}
    </ul></Popover>}
    {columnMenu.anchor && <Popover anchor={columnMenu.anchor} label="Columnas" onClose={columnMenu.close}><ul className="crm-menu">
      {columns.filter(column => !column.locked).map(column => <li key={column.key}><button type="button" className="crm-menu-item" aria-pressed={!hidden.includes(column.key)} onClick={() => onToggleColumn(column.key)}>
        <span>{column.label}</span>{!hidden.includes(column.key) && <Check size={15} />}</button></li>)}
    </ul></Popover>}
  </>;
}
