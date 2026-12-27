import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Building2, X } from 'lucide-react';
import { toast } from 'react-toastify';
import platformApi, { errorMessage } from '../platformApi';
import Popover from '../crm/Popover';
import { fullDate } from '../crm/crmFormat';
import ErrorPanel from './ErrorPanel';
import { errorSubtitle, timeAgo } from './errorsFormat';
import '../crm/Crm.css';
import './Errors.css';

const VIEWS = [
  ['fallas', 'Fallas', 'No hay fallas abiertas.'],
  ['mensajes', 'Con mensajes', 'Todavía no escribió nadie.'],
  ['validaciones', 'Validaciones', 'No hay validaciones registradas.'],
  ['resueltas', 'Resueltas', 'Todavía no se resolvió ninguna.'],
];
const HINTS = {
  validaciones: 'La API rechazó el pedido y explicó por qué. No son fallas: muestran dónde se traba la gente.',
};

function TenantPicker({ anchor, onChoose, onClose }) {
  const [search, setSearch] = useState('');
  const [items, setItems] = useState(null);
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => platformApi.get('/platform/tenants', { params: { search, pageSize: 25 } })
      .then(({ data }) => { if (current) setItems(data.items); }).catch(error => toast.error(errorMessage(error))), search ? 250 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [search]);
  return <Popover anchor={anchor} label="Filtrar por gimnasio" onClose={onClose}>
    <div className="crm-menu-search"><input data-autofocus type="search" aria-label="Buscar gimnasio" placeholder="Buscar gimnasio" value={search} onChange={event => setSearch(event.target.value)} /></div>
    {items?.length === 0 && <p className="crm-menu-empty">Ningún gimnasio coincide.</p>}
    <ul className="crm-menu">{items?.map(item => <li key={item.id}><button type="button" className="crm-menu-item" onClick={() => onChoose(item)}><span>{item.named ? item.name : item.contact.email || item.name}</span></button></li>)}</ul>
  </Popover>;
}

export default function ErrorsPage() {
  const [params, setParams] = useSearchParams();
  const view = VIEWS.some(([key]) => key === params.get('vista')) ? params.get('vista') : 'fallas';
  const tenantId = params.get('gimnasio');
  const page = Math.max(1, Number(params.get('pagina')) || 1);
  const openId = Number(params.get('id')) || null;
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState(null);
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState(null);
  const [tenantName, setTenantName] = useState('');

  const apply = useCallback(changes => setParams(current => {
    const next = new URLSearchParams(current);
    Object.entries(changes).forEach(([key, value]) => (value ? next.set(key, String(value)) : next.delete(key)));
    return next;
  }), [setParams]);

  // Si se cambia rápido de vista o de error, una respuesta vieja no pisa a la nueva.
  const listRequest = useRef(0);
  const loadList = useCallback(async () => {
    const request = ++listRequest.current;
    try {
      const { data } = await platformApi.get('/platform/errors', { params: { view, page, ...(tenantId ? { tenantId } : {}) } });
      if (request === listRequest.current) { setList(data); setError(''); }
    } catch (requestError) { if (request === listRequest.current) { setList(null); setError(errorMessage(requestError)); } }
  }, [view, page, tenantId]);
  useEffect(() => { setList(null); loadList(); }, [loadList]);

  const detailRequest = useRef(0);
  const loadDetail = useCallback(async id => {
    const request = ++detailRequest.current;
    try {
      const { data } = await platformApi.get(`/platform/errors/${id}`);
      if (request !== detailRequest.current) return;
      setDetail(data);
      if (!data.unread) return;
      await platformApi.patch(`/platform/errors/${id}`, { read: true });
      setList(current => current && { ...current, items: current.items.map(item => (item.id === id ? { ...item, unread: 0 } : item)) });
    } catch (requestError) { if (request === detailRequest.current) setDetail(current => (current?.id === id ? current : { id, failed: errorMessage(requestError) })); }
  }, []);
  useEffect(() => { setDetail(null); if (openId) loadDetail(openId); else detailRequest.current += 1; }, [openId, loadDetail]);

  const changeState = async state => {
    setBusy(true);
    try {
      await platformApi.patch(`/platform/errors/${openId}`, { state });
      toast.success(state === 'RESOLVED' ? 'Marcado como resuelto.' : 'El error volvió a Fallas.');
      await Promise.all([loadDetail(openId), loadList()]);
    } catch (requestError) { toast.error(errorMessage(requestError)); }
    finally { setBusy(false); }
  };
  const filterTenant = tenant => { setTenantName(tenant.named === false ? tenant.contact?.email || tenant.name : tenant.name); setPicker(null); apply({ gimnasio: tenant.id, pagina: '', id: '' }); };

  const items = list?.items ?? [];
  const pages = list ? Math.max(1, Math.ceil(list.total / list.pageSize)) : 1;
  const [, , emptyText] = VIEWS.find(([key]) => key === view);

  return <div className={`crm errors ${openId ? 'has-panel' : ''}`}>
    <header className="crm-header"><h1>Errores</h1><p>Lo que falló en la app y lo que contaron los usuarios.</p></header>
    <div className="crm-views" role="group" aria-label="Vistas">{VIEWS.map(([key, label]) => <button type="button" key={key} aria-pressed={view === key}
      onClick={() => apply({ vista: key === 'fallas' ? '' : key, pagina: '' })}>{label}</button>)}</div>
    <div className="crm-toolbar">
      {tenantId ? <span className="crm-chip"><button type="button" onClick={event => setPicker(event.currentTarget)}>Gimnasio: <b>{tenantName || `ID ${tenantId}`}</b></button>
        <button type="button" aria-label="Quitar el filtro de gimnasio" onClick={() => apply({ gimnasio: '', pagina: '' })}><X size={13} /></button></span>
        : <button type="button" className="crm-button" aria-expanded={Boolean(picker)} onClick={event => setPicker(event.currentTarget)}><Building2 size={15} />Gimnasio</button>}
      {HINTS[view] && <p className="errors-hint">{HINTS[view]}</p>}
    </div>
    {error && <p className="crm-error" role="alert">{error} <button type="button" className="crm-text-button" onClick={loadList}>Reintentar</button></p>}
    {!error && <div className="crm-table-wrap" aria-busy={!list}>
      <table className="crm-table">
        <thead><tr><th data-column="error">Error</th><th data-column="messages">Mensajes</th><th data-column="count" className="is-numeric">Veces</th>
          <th data-column="tenants" className="is-numeric">Gimnasios</th><th data-column="last">Última vez</th></tr></thead>
        <tbody>
          {!list && Array.from({ length: 6 }, (_, index) => <tr key={index} className="crm-skeleton">{['error', 'messages', 'count', 'tenants', 'last'].map(key => <td key={key} data-column={key}><i /></td>)}</tr>)}
          {items.map(row => <tr key={row.id} className={row.id === openId ? 'is-open' : ''} onClick={event => { if (!event.target.closest('button,a')) apply({ id: row.id }); }}>
            <td data-column="error"><button type="button" className="crm-name" onClick={() => apply({ id: row.id })}><span>{row.message}</span><small>{errorSubtitle(row)}</small></button></td>
            <td data-column="messages">{row.unread > 0 ? <span className="errors-unread">{row.unread} sin leer</span> : row.messages || <span className="crm-faint">—</span>}</td>
            <td data-column="count" className="is-numeric">{new Intl.NumberFormat('es-AR').format(row.occurrences)}</td>
            <td data-column="tenants" className="is-numeric">{row.tenants}</td>
            <td data-column="last"><span title={fullDate(row.lastSeen)}>{timeAgo(row.lastSeen)}</span></td>
          </tr>)}
        </tbody>
      </table>
      {list && !items.length && <div className="crm-empty"><p>{tenantId ? 'Este gimnasio no tiene errores en esta vista.' : emptyText}</p></div>}
    </div>}
    {list && pages > 1 && <div className="crm-pagination"><span>{list.total} en total</span><div>
      <button type="button" className="crm-button" disabled={page <= 1} onClick={() => apply({ pagina: page - 1 })}>Anterior</button>
      <span>Página {page} de {pages}</span>
      <button type="button" className="crm-button" disabled={page >= pages} onClick={() => apply({ pagina: page + 1 })}>Siguiente</button></div></div>}
    {picker && <TenantPicker anchor={picker} onChoose={filterTenant} onClose={() => setPicker(null)} />}
    {openId && <ErrorPanel key={openId} detail={detail?.id === openId ? detail : null} preview={items.find(item => item.id === openId)} busy={busy}
      onClose={() => apply({ id: '' })} onRetry={() => { setDetail(null); loadDetail(openId); }} onChangeState={changeState} onFilterTenant={filterTenant} />}
  </div>;
}
