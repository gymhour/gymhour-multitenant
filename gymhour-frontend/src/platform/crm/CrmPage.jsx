import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowDown, ArrowUp, MessageCircle, Plus } from 'lucide-react';
import { toast } from 'react-toastify';
import platformApi, { errorMessage } from '../platformApi';
import { Avatar, Subscription, Tag } from './CrmBits';
import CrmPanel from './CrmPanel';
import CrmToolbar from './CrmToolbar';
import FollowUpPicker from './FollowUpPicker';
import LabelPicker from './LabelPicker';
import {
  followUpText, fullDate, gymSubtitle, gymTitle, MAIL_LABELS, relativeDate, shortDate, whatsappLink,
} from './crmFormat';
import './Crm.css';

const VIEWS = [
  ['todos', 'Todos'], ['seguimiento', 'Para hoy'], ['prueba', 'En prueba'], ['por-vencer', 'Por vencer'],
  ['prueba-vencida', 'Prueba vencida'], ['pagos', 'Pagos'],
];
const PAGE_SIZES = [25, 50, 100];
const HIDDEN_KEY = 'gh_crm_hidden_columns';

function MailProgress({ emails }) {
  const steps = Object.keys(MAIL_LABELS);
  const summary = `${emails.steps.length} de ${emails.total} mails enviados`;
  return <span className="crm-mails" title={emails.steps.length ? emails.steps.map(step => MAIL_LABELS[step] ?? step).join(', ') : 'Todavía no se envió ninguno'}>
    <span className="crm-mail-bar" role="img" aria-label={summary}>{steps.map(step => <i key={step} className={emails.steps.includes(step) ? 'is-sent' : ''} />)}</span>
    <small>{emails.unsubscribed ? 'Se dio de baja' : `${emails.steps.length} de ${emails.total}`}</small>
  </span>;
}

const Add = ({ children }) => <span className="crm-add"><Plus size={13} />{children}</span>;
const Empty = () => <span className="crm-faint">—</span>;

// Las columnas con `edit` abren su editor al hacer clic en la celda. `key` es también el campo de orden de la API.
const COLUMNS = [
  { key: 'name', label: 'Gimnasio', locked: true },
  { key: 'subscription', label: 'Suscripción', render: row => <Subscription value={row.subscription} /> },
  { key: 'tags', label: 'Etiquetas', edit: 'TAG', render: row => (row.tags.length
    ? <span className="crm-tags">{row.tags.map(tag => <Tag key={tag.id} label={tag} />)}</span> : <Add>Etiqueta</Add>) },
  { key: 'owner', label: 'Responsable', edit: 'OWNER', render: row => (row.owner
    ? <span className="crm-owner"><Avatar label={row.owner} />{row.owner.name}</span> : <Add>Asignar</Add>) },
  { key: 'followUp', label: 'Próximo contacto', edit: 'FOLLOW_UP', render: row => (row.followUp
    ? <span className="crm-two-lines"><span className={row.followUp.daysUntil < 0 ? 'is-urgent' : ''}>{followUpText(row.followUp)}</span>{row.followUp.note && <small>{row.followUp.note}</small>}</span>
    : <Add>Fecha</Add>) },
  { key: 'contact', label: 'Contacto', render: row => {
    const { name, phone, email } = row.contact;
    const whatsapp = whatsappLink(phone);
    if (!name && !phone) return <Empty />;
    return <span className="crm-two-lines"><span>{name || email}</span>{phone && <small>{whatsapp
      ? <a href={whatsapp} target="_blank" rel="noopener noreferrer" title="Abrir WhatsApp"><MessageCircle size={12} aria-hidden="true" />{phone}</a> : phone}</small>}</span>;
  } },
  { key: 'location', label: 'Ubicación', render: row => row.location || <Empty /> },
  { key: 'createdAt', label: 'Registro', render: row => <span title={fullDate(row.createdAt)}>{shortDate(row.createdAt)}</span> },
  { key: 'emails', label: 'Mails', render: row => <MailProgress emails={row.emails} /> },
  { key: 'students', label: 'Socios', numeric: true, render: row => row.students },
  { key: 'activity', label: 'Última actividad', render: row => <span title={fullDate(row.lastActivityAt)}>{relativeDate(row.lastActivityAt)}</span> },
  { key: 'lastNote', label: 'Última nota', render: row => (row.lastNote
    ? <span className="crm-two-lines crm-note-cell" title={row.lastNote.body}><span>{row.lastNote.body}</span><small>{relativeDate(row.lastNote.createdAt)}</small></span> : <Empty />) },
  { key: 'onboarding', label: 'Configuración', hidden: true, render: row => (row.onboardingCompleted ? 'Completa' : 'Pendiente') },
  { key: 'source', label: 'Origen', hidden: true, render: row => (row.source ? 'Anuncio de Meta' : <Empty />) },
];

const readHidden = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(HIDDEN_KEY));
    if (Array.isArray(saved)) return saved;
  } catch { /* Sin acceso al almacenamiento se usan las columnas por defecto. */ }
  return COLUMNS.filter(column => column.hidden).map(column => column.key);
};

export default function CrmPage() {
  const [params, setParams] = useSearchParams();
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState(null);
  const [labels, setLabels] = useState([]);
  const [editor, setEditor] = useState(null);
  const [hidden, setHidden] = useState(readHidden);
  const openId = Number(params.get('gimnasio')) || null;
  // Abrir una ficha cambia la URL, pero no la lista.
  const query = useMemo(() => { const next = new URLSearchParams(params); next.delete('gimnasio'); return next.toString(); }, [params]);

  const listRequest = useRef(0);
  const loadList = useCallback(async () => {
    const request = ++listRequest.current;
    setLoading(true);
    try {
      const { data } = await platformApi.get(`/platform/tenants?${query}`);
      if (request === listRequest.current) { setList(data); setError(''); }
    } catch (requestError) {
      if (request === listRequest.current) setError(errorMessage(requestError));
    } finally { if (request === listRequest.current) setLoading(false); }
  }, [query]);
  useEffect(() => { loadList(); }, [loadList]);

  const detailRequest = useRef(0);
  const loadDetail = useCallback(async id => {
    const request = ++detailRequest.current;
    try {
      const { data } = await platformApi.get(`/platform/tenants/${id}/crm`);
      if (request === detailRequest.current) setDetail(data);
    } catch (requestError) {
      if (request !== detailRequest.current) return;
      toast.error(errorMessage(requestError));
      setDetail({ id, failed: true });
    }
  }, []);
  useEffect(() => { if (openId) loadDetail(openId); else { detailRequest.current += 1; setDetail(null); } }, [openId, loadDetail]);

  const loadLabels = useCallback(async () => {
    try { setLabels((await platformApi.get('/platform/crm/labels')).data.items); } catch (requestError) { toast.error(errorMessage(requestError)); }
  }, []);
  useEffect(() => { loadLabels(); }, [loadLabels]);

  // --- Cambios sobre un gimnasio ---
  // Se ven al instante y se mandan de a uno, en orden. La fila no se mueve ni desaparece mientras se edita:
  // la lista se vuelve a filtrar y ordenar recién al cerrar el editor o la ficha.
  const queue = useRef(Promise.resolve());
  const versions = useRef(new Map());
  const dirty = useRef(false);
  const patchRow = useCallback((id, change) => {
    setList(current => current && { ...current, items: current.items.map(item => (item.id === id ? { ...item, ...change(item) } : item)) });
    setDetail(current => (current?.id === id && !current.failed ? { ...current, ...change(current) } : current));
  }, []);
  const mutate = useCallback((id, request, optimistic) => {
    const version = (versions.current.get(id) ?? 0) + 1;
    versions.current.set(id, version);
    if (optimistic) patchRow(id, optimistic);
    const run = queue.current.then(async () => {
      try {
        const response = await platformApi.request(request);
        dirty.current = true;
        const data = response.status === 204 ? (await platformApi.get(`/platform/tenants/${id}/crm`)).data : response.data;
        // Con otro cambio en camino, su respuesta trae el estado final.
        if (versions.current.get(id) === version) patchRow(id, () => data);
        return true;
      } catch (requestError) {
        toast.error(errorMessage(requestError));
        loadList();
        if (openId === id) loadDetail(id);
        return false;
      }
    });
    queue.current = run;
    return run;
  }, [patchRow, loadList, loadDetail, openId]);
  const settle = useCallback(() => {
    queue.current.then(() => { if (dirty.current) { dirty.current = false; loadList(); } });
  }, [loadList]);

  const toggleTag = useCallback((row, label) => {
    const remove = row.tags.some(tag => tag.id === label.id);
    return mutate(row.id, { method: remove ? 'delete' : 'put', url: `/platform/tenants/${row.id}/crm/tags/${label.id}` },
      item => ({ tags: remove ? item.tags.filter(tag => tag.id !== label.id) : [...item.tags, label] }));
  }, [mutate]);
  const setOwner = useCallback((row, label) => mutate(row.id,
    { method: 'patch', url: `/platform/tenants/${row.id}/crm`, data: { ownerId: label?.id ?? null } }, () => ({ owner: label })), [mutate]);
  const update = useCallback((row, data) => mutate(row.id, { method: 'patch', url: `/platform/tenants/${row.id}/crm`, data }), [mutate]);
  const labelsChanged = useCallback(async renamed => {
    await loadLabels();
    if (renamed) { loadList(); if (openId) loadDetail(openId); }
  }, [loadLabels, loadList, loadDetail, openId]);

  const openEditor = useCallback((type, rowId, anchor) => setEditor({ type, rowId, anchor }), []);
  const closeEditor = () => { setEditor(null); if (!openId) settle(); };
  const editedRow = editor && (list?.items.find(item => item.id === editor.rowId) ?? (detail?.id === editor.rowId ? detail : null));

  // --- Filtros, orden y página: viven en la URL, así se pueden guardar o compartir ---
  const apply = useCallback((changes, { keepPage = false, replace = false } = {}) => {
    setParams(current => {
      const next = new URLSearchParams(current);
      Object.entries(changes).forEach(([key, value]) => (value ? next.set(key, value) : next.delete(key)));
      if (!keepPage) next.delete('page');
      return next;
    }, { replace });
  }, [setParams]);
  const search = useCallback(value => apply({ search: value }, { replace: true }), [apply]);
  const sort = list?.sort ?? { field: 'createdAt', direction: 'desc' };
  // Primer clic: el sentido más útil de esa columna. Segundo clic: lo invierte.
  const sortBy = field => apply({ sort: field, direction: field === sort.field ? (sort.direction === 'asc' ? 'desc' : 'asc') : '' });
  const clear = () => setParams(current => {
    const next = new URLSearchParams();
    ['view', 'sort', 'direction', 'pageSize'].forEach(key => { if (current.get(key)) next.set(key, current.get(key)); });
    return next;
  });
  const goToPage = page => { apply({ page: String(page) }, { keepPage: true }); window.scrollTo({ top: 0 }); };
  const openRecord = useCallback(id => {
    settle();
    apply({ gimnasio: id ? String(id) : '' }, { keepPage: true, replace: Boolean(openId) });
  }, [apply, settle, openId]);
  const toggleColumn = key => setHidden(current => {
    const next = current.includes(key) ? current.filter(item => item !== key) : [...current, key];
    try { localStorage.setItem(HIDDEN_KEY, JSON.stringify(next)); } catch { /* La elección dura hasta recargar. */ }
    return next;
  });

  const view = VIEWS.some(([key]) => key === params.get('view')) ? params.get('view') : 'todos';
  const visible = COLUMNS.filter(column => !hidden.includes(column.key));
  const filtered = [...params.keys()].some(key => !['view', 'sort', 'direction', 'page', 'pageSize', 'gimnasio'].includes(key));
  const items = list?.items ?? [];
  const { page = 1, pages = 1, pageSize = 25, total = 0 } = list?.pagination ?? {};
  const openIndex = items.findIndex(item => item.id === openId);

  return <div className={`crm ${openId ? 'has-panel' : ''}`}>
    <header className="crm-header"><h1>CRM</h1><p>Seguimiento de los gimnasios registrados en Gymhour.</p></header>
    <div className="crm-views" role="group" aria-label="Vistas">{VIEWS.map(([key, label]) => <button type="button" key={key} aria-pressed={view === key}
      onClick={() => apply({ view: key === 'todos' ? '' : key })}>{label}{list && <span>{list.views[key]}</span>}</button>)}</div>
    <CrmToolbar params={params} labels={labels} columns={COLUMNS} hidden={hidden} sort={sort} onApply={apply} onSearch={search} onSort={sortBy} onToggleColumn={toggleColumn} onClear={clear} />
    {error && <p className="crm-error" role="alert">{error} <button type="button" className="crm-text-button" onClick={loadList}>Reintentar</button></p>}
    {(list || !error) && <div className="crm-table-wrap" aria-busy={loading}>
      <table className="crm-table">
        <thead><tr>{visible.map(column => <th key={column.key} data-column={column.key} className={column.numeric ? 'is-numeric' : ''}
          aria-sort={sort.field === column.key ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>
          <button type="button" onClick={() => sortBy(column.key)}>{column.label}{sort.field === column.key && (sort.direction === 'asc' ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}</button></th>)}</tr></thead>
        <tbody>
          {!list && Array.from({ length: 8 }, (_, index) => <tr key={index} className="crm-skeleton">{visible.map(column => <td key={column.key} data-column={column.key}><i /></td>)}</tr>)}
          {items.map(row => <tr key={row.id} className={row.id === openId ? 'is-open' : ''}
            onClick={event => { if (!event.target.closest('button,a')) openRecord(row.id); }}>
            {visible.map(column => <td key={column.key} data-column={column.key} className={column.numeric ? 'is-numeric' : ''}>
              {column.key === 'name' ? <button type="button" className="crm-name" onClick={() => openRecord(row.id)}>
                <span>{gymTitle(row)}{row.status === 'SUSPENDED' && <em>Suspendido</em>}</span><small>{gymSubtitle(row)}</small></button>
                : column.edit ? <button type="button" className="crm-cell-button" aria-label={`${column.label} de ${gymTitle(row)}`} onClick={event => openEditor(column.edit, row.id, event.currentTarget)}>{column.render(row)}</button>
                  : column.render(row)}
            </td>)}
          </tr>)}
        </tbody>
      </table>
      {list && !items.length && <div className="crm-empty"><p>{filtered || view !== 'todos' ? 'Ningún gimnasio coincide con esta búsqueda.' : 'Todavía no hay gimnasios registrados.'}</p>
        {filtered && <button type="button" className="crm-button" onClick={clear}>Limpiar filtros</button>}</div>}
    </div>}
    {list && total > 0 && <div className="crm-pagination">
      <span>{(page - 1) * pageSize + 1} a {Math.min(page * pageSize, total)} de {total}</span>
      <label>Por página<select value={pageSize} onChange={event => apply({ pageSize: event.target.value })}>{[...new Set([...PAGE_SIZES, pageSize])].sort((a, b) => a - b).map(size => <option key={size} value={size}>{size}</option>)}</select></label>
      <div><button type="button" className="crm-button" disabled={page <= 1} onClick={() => goToPage(page - 1)}>Anterior</button>
        <span>Página {page} de {pages}</span>
        <button type="button" className="crm-button" disabled={page >= pages} onClick={() => goToPage(page + 1)}>Siguiente</button></div>
    </div>}
    {openId && <CrmPanel key={openId} id={openId} detail={detail?.id === openId ? detail : null} preview={items[openIndex]}
      previous={items[openIndex - 1]} next={openIndex >= 0 ? items[openIndex + 1] : undefined}
      onNavigate={openRecord} onClose={() => openRecord(null)} onEdit={openEditor} onUpdate={update} mutate={mutate} onRetry={() => loadDetail(openId)} />}
    {editedRow && ['TAG', 'OWNER'].includes(editor.type) && <LabelPicker kind={editor.type} labels={labels} anchor={editor.anchor}
      selected={editor.type === 'TAG' ? editedRow.tags.map(tag => tag.id) : editedRow.owner ? [editedRow.owner.id] : []}
      onToggle={label => (editor.type === 'TAG' ? toggleTag(editedRow, label) : setOwner(editedRow, label))} onLabelsChanged={labelsChanged} onClose={closeEditor} />}
    {editedRow && editor.type === 'FOLLOW_UP' && <FollowUpPicker followUp={editedRow.followUp} anchor={editor.anchor} onSave={data => update(editedRow, data)} onClose={closeEditor} />}
  </div>;
}
