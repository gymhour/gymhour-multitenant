import React, { useCallback, useEffect, useState } from 'react';
import { Link, Navigate, NavLink, Route, Routes, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Activity, Building2, CirclePause, CreditCard, LayoutDashboard, LogOut, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ToastContainer, toast } from 'react-toastify';
import platformApi from './platformApi';
import { PlatformProvider, usePlatformAuth } from './PlatformContext';
import './Platform.css';

const errorMessage = error => error.response?.data?.message || 'No pudimos completar la operación.';
const number = value => new Intl.NumberFormat('es-AR').format(value || 0);
const date = value => value ? new Intl.DateTimeFormat('es-AR', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : 'Sin actividad';
const billingDate = value => value ? date(value) : '—';
const money = value => new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 }).format(value || 0);

function Login() {
  const { user, completeLogin } = usePlatformAuth();
  const navigate = useNavigate();
  const [step, setStep] = useState('password');
  const [form, setForm] = useState({ email: '', password: '', code: '' });
  const [busy, setBusy] = useState(false);
  if (user) return <Navigate to="/dashboard" replace />;
  const submit = async event => {
    event.preventDefault(); setBusy(true);
    try {
      if (step === 'password') {
        await platformApi.post('/platform/auth/login', { email: form.email, password: form.password });
        setStep('mfa');
      } else {
        const { data } = await platformApi.post('/platform/auth/mfa', { code: form.code });
        completeLogin(data); navigate('/dashboard', { replace: true });
      }
    } catch (error) { toast.error(errorMessage(error)); }
    finally { setBusy(false); }
  };
  return <main className="platform-login">
    <form className="platform-login-card" onSubmit={submit}>
      <div className="platform-mark"><ShieldCheck size={28} /></div>
      <p className="platform-eyebrow">GYMHOUR PLATFORM</p>
      <h1>Administración segura</h1>
      <p className="platform-muted">{step === 'password' ? 'Ingresá con la cuenta privada de plataforma.' : 'Confirmá el segundo factor o un código de recuperación.'}</p>
      {step === 'password' ? <>
        <label>Email<input autoFocus type="email" autoComplete="username" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} required /></label>
        <label>Contraseña<input type="password" autoComplete="current-password" value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} required /></label>
      </> : <label>Código MFA<input autoFocus inputMode="numeric" autoComplete="one-time-code" value={form.code} onChange={e => setForm({ ...form, code: e.target.value })} required /></label>}
      <button disabled={busy}>{busy ? 'Verificando…' : step === 'password' ? 'Continuar' : 'Ingresar'}</button>
      {step === 'mfa' && <button type="button" className="platform-link-button" onClick={() => setStep('password')}>Volver</button>}
    </form>
  </main>;
}

function Guard({ children }) {
  const { user, loading } = usePlatformAuth();
  if (loading) return <div className="platform-loading">Validando sesión…</div>;
  return user ? children : <Navigate to="/login" replace />;
}

function Shell({ children }) {
  const { user, logout } = usePlatformAuth();
  return <div className="platform-shell">
    <aside>
      <div className="platform-brand"><ShieldCheck /><span>Gymhour<br/><small>Platform</small></span></div>
      <nav>
        <NavLink to="/dashboard"><LayoutDashboard size={19}/>Dashboard</NavLink>
        <NavLink to="/tenants"><Building2 size={19}/>Tenants</NavLink>
        <NavLink to="/pagos-sin-vincular"><CreditCard size={19}/>Pagos sin vincular</NavLink>
        <NavLink to="/audit"><Activity size={19}/>Auditoría</NavLink>
      </nav>
      <div className="platform-account"><small>{user?.email}</small><button onClick={logout}><LogOut size={17}/>Salir</button></div>
    </aside>
    <section className="platform-content">{children}</section>
  </div>;
}

function Page({ title, subtitle, children }) {
  return <><header className="platform-page-header"><div><h1>{title}</h1><p>{subtitle}</p></div></header>{children}</>;
}

function Dashboard() {
  const [data, setData] = useState(null);
  useEffect(() => { platformApi.get('/platform/dashboard').then(r => setData(r.data)).catch(e => toast.error(errorMessage(e))); }, []);
  if (!data) return <Page title="Dashboard" subtitle="Cargando información operativa…" />;
  const { summary } = data;
  const cards = [
    ['Tenants totales', summary.tenants.total, 'Gimnasios registrados', Building2],
    ['Tenants activos', summary.tenants.active, 'Con acceso a la plataforma', ShieldCheck],
    ['Tenants suspendidos', summary.tenants.suspended, 'Con acceso restringido', CirclePause],
    ['Altas en 30 días', summary.tenants.createdLast30Days, 'Nuevos registros', Activity],
  ];
  const chartData = data.trends.map(item => ({
    ...item,
    label: new Intl.DateTimeFormat('es-AR', { month: 'short' }).format(new Date(`${item.month}-01T00:00:00Z`)).replace('.', ''),
  }));
  return <Page title="Dashboard" subtitle="Estado de los tenants y evolución de registros durante los últimos 12 meses.">
    {summary.mercadoPago?.credentialsAlert && <div className="platform-warning" role="alert"><strong>Mercado Pago rechazó las credenciales de la app.</strong> No se pueden conectar gimnasios ni renovar tokens hasta corregir MP_CLIENT_ID y MP_CLIENT_SECRET en Railway (API y cron). Las conexiones de los gimnasios no quedaron en error. <Link to="/audit">Ver en Auditoría</Link></div>}
    {summary.mercadoPago?.expiringSoon > 0 && <div className="platform-warning" role="alert"><strong>{summary.mercadoPago.expiringSoon === 1 ? '1 conexión de Mercado Pago vence' : `${summary.mercadoPago.expiringSoon} conexiones de Mercado Pago vencen`} en menos de 7 días sin haberse renovado.</strong> Revisá los errores de renovación en los logs del cron de Railway.</div>}
    {summary.unlinkedPayments > 0 && <div className="platform-warning"><strong>{summary.unlinkedPayments === 1 ? 'Hay 1 pago con tarjeta sin vincular.' : `Hay ${summary.unlinkedPayments} pagos con tarjeta sin vincular.`}</strong> Rebill los cobró, pero el gimnasio todavía no tiene acceso. <Link to="/pagos-sin-vincular">Revisarlos</Link></div>}
    <div className="platform-cards">{cards.map(([label, value, hint, Icon]) => <article key={label}><Icon/><span>{label}</span><strong>{value}</strong><small>{hint}</small></article>)}</div>
    {summary.mercadoPago && (summary.mercadoPago.configured || summary.mercadoPago.connected > 0) && <MercadoPagoHealth health={summary.mercadoPago}/>}
    <section className="platform-panel platform-chart-panel">
      <div className="platform-section-heading"><div><h2>Evolución mensual</h2><p>Tenants registrados por mes</p></div><span>Últimos 12 meses</span></div>
      <div className="platform-chart"><ResponsiveContainer width="100%" height="100%"><AreaChart data={chartData} margin={{ top: 12, right: 12, left: -18, bottom: 0 }}>
        <defs><linearGradient id="tenantChartFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#c84b38" stopOpacity={0.2}/><stop offset="100%" stopColor="#c84b38" stopOpacity={0.01}/></linearGradient></defs>
        <CartesianGrid stroke="#edf0f3" vertical={false}/><XAxis dataKey="label" axisLine={false} tickLine={false}/><YAxis allowDecimals={false} axisLine={false} tickLine={false}/>
        <Tooltip cursor={{ stroke: '#d9dee4', strokeDasharray: '4 4' }} content={({ active, payload, label }) => active && payload?.length ? <div className="platform-chart-tooltip"><span>{label}</span><strong>{number(payload[0].value)} tenants registrados</strong></div> : null}/>
        <Area type="monotone" dataKey="tenantsCreated" stroke="#c84b38" strokeWidth={2} fill="url(#tenantChartFill)" activeDot={{ r: 4, fill: '#c84b38', stroke: '#fff', strokeWidth: 2 }}/>
      </AreaChart></ResponsiveContainer></div>
    </section>
  </Page>;
}

// Conexiones de los gimnasios con Mercado Pago. Los tokens se renuevan solos desde 30 días antes de vencer: el equipo
// solo tiene que actuar si aparece una alerta (ver gymhour-backend/MERCADOPAGO.md, "Alertas para el equipo de Gymhour").
function MercadoPagoHealth({ health }) {
  const day = value => value ? new Intl.DateTimeFormat('es-AR', { dateStyle: 'medium' }).format(new Date(value)) : '—';
  return <section className="platform-panel platform-mp-health">
    <div className="platform-section-heading"><div><h2>Cobros con Mercado Pago</h2><p>Los tokens de los gimnasios se renuevan solos desde 30 días antes de vencer.</p></div></div>
    <dl>
      <dt>Credenciales de la app</dt><dd>{health.credentialsAlert ? `Rechazadas desde el ${day(health.credentialsAlert.at)}` : 'Sin alertas'}</dd>
      <dt>Gimnasios conectados</dt><dd>{health.connected}</dd>
      <dt>Para reconectar</dt><dd>{health.needReconnect === 0 ? 'Ninguno' : `${health.needReconnect} (al gimnasio ya le llegó el aviso)`}</dd>
      <dt>Próxima renovación</dt><dd>{health.nextRenewalAt ? `${day(health.nextRenewalAt)} · el token vence el ${day(health.nextExpiryAt)}` : 'Sin conexiones'}</dd>
    </dl>
  </section>;
}

function StatusPill({ status }) { return <span className={`platform-status ${status.toLowerCase()}`}>{status === 'ACTIVE' ? 'Activo' : 'Suspendido'}</span>; }
// Conexión del gimnasio con Mercado Pago para cobrar cuotas a sus socios (ver gymhour-backend/MERCADOPAGO.md).
const MP_STATUS_LABELS = { CONNECTED: 'Conectado', ERROR: 'Hay que reconectar', DISCONNECTED: 'Desconectado' };
const BILLING_LABELS = { TRIAL: 'Prueba', PAID: 'Pago', EXPIRED: 'Vencido', EXEMPT: 'Acceso conservado' };
function BillingPill({ billing }) { return <span className={`platform-status billing-${(billing?.state || 'expired').toLowerCase()}`}>{BILLING_LABELS[billing?.state] || 'Sin estado'}</span>; }

function Tenants() {
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState(null);
  const search = params.get('search') || ''; const status = params.get('status') || ''; const sort = params.get('sort') || 'createdAt';
  useEffect(() => {
    const timer = setTimeout(() => platformApi.get('/platform/tenants', { params: Object.fromEntries(params) }).then(r => setData(r.data)).catch(e => toast.error(errorMessage(e))), 250);
    return () => clearTimeout(timer);
  }, [params]);
  const update = (key, value) => { const next = new URLSearchParams(params); value ? next.set(key, value) : next.delete(key); next.set('page', '1'); setParams(next); };
  return <Page title="Tenants" subtitle="Información operativa y administración del ciclo de vida.">
    <div className="platform-toolbar"><label className="platform-search"><Search size={18}/><input placeholder="Nombre, slug o email" value={search} onChange={e => update('search', e.target.value)} /></label><select value={status} onChange={e => update('status', e.target.value)}><option value="">Todos los estados</option><option value="ACTIVE">Activos</option><option value="SUSPENDED">Suspendidos</option></select><select value={sort} onChange={e => update('sort', e.target.value)}><option value="createdAt">Más recientes</option><option value="name">Nombre</option><option value="lastActivityAt">Última actividad</option></select></div>
    <div className="platform-table-wrap"><table><thead><tr><th>Gimnasio</th><th>Estado</th><th>Suscripción</th><th>Administradores</th><th>Actividad</th><th></th></tr></thead><tbody>{data?.items?.map(item => <tr key={item.id}><td><strong>{item.name}</strong><small>{item.slug}</small></td><td><StatusPill status={item.status}/></td><td><BillingPill billing={item.billing}/></td><td>{item.users.map(admin => <small key={admin.ID_Usuario}>{admin.email}</small>)}</td><td><small>{date(item.lastActivityAt)}</small></td><td><Link className="platform-row-link" to={`/tenants/${item.id}`}>Ver detalle</Link></td></tr>)}</tbody></table></div>
    {data && <div className="platform-pagination"><button disabled={data.pagination.page <= 1} onClick={() => update('page', data.pagination.page - 1)}>Anterior</button><span>Página {data.pagination.page} de {Math.max(1, data.pagination.pages)}</span><button disabled={data.pagination.page >= data.pagination.pages} onClick={() => update('page', data.pagination.page + 1)}>Siguiente</button></div>}
  </Page>;
}

function ConfirmDialog({ tenant, action, onClose, onDone }) {
  const destructive = action === 'delete';
  const deletionReasons = [
    'Falta de pago',
    'No continuó después de la prueba gratuita',
    'Solicitud del cliente',
    'Cierre del gimnasio',
    'Cuenta duplicada',
    'Otro motivo',
  ];
  const [form, setForm] = useState({ reason: '', mfaCode: '', slug: '', password: '' });
  const [armed, setArmed] = useState(!destructive);
  const [busy, setBusy] = useState(false);
  const submit = async event => {
    event.preventDefault(); setBusy(true);
    try {
      if (destructive) {
        const response = await platformApi.post(`/platform/tenants/${tenant.id}/purge`, form);
        toast.success(response.status === 202 ? 'Tenant eliminado; la limpieza de archivos seguirá automáticamente.' : 'Tenant eliminado definitivamente.');
      } else {
        await platformApi.patch(`/platform/tenants/${tenant.id}/status`, { status: action === 'suspend' ? 'SUSPENDED' : 'ACTIVE', reason: form.reason, mfaCode: form.mfaCode });
        toast.success(action === 'suspend' ? 'Tenant suspendido.' : 'Tenant reactivado.');
      }
      onDone(destructive);
    } catch (error) { toast.error(errorMessage(error)); }
    finally { setBusy(false); }
  };
  if (destructive && !armed) return <div className="platform-modal-backdrop"><section className="platform-modal danger"><Trash2/><h2>Eliminación irreversible</h2><p>Se eliminarán todos los usuarios, cuotas, turnos, rutinas, archivos y configuraciones de <strong>{tenant.name}</strong>.</p><div className="platform-modal-actions"><button className="secondary" onClick={onClose}>Cancelar</button><button className="danger-button" onClick={() => setArmed(true)}>Entiendo, continuar</button></div></section></div>;
  return <div className="platform-modal-backdrop"><form className={`platform-modal ${destructive ? 'danger' : ''}`} onSubmit={submit}><h2>{destructive ? 'Confirmación final' : action === 'suspend' ? 'Suspender tenant' : 'Reactivar tenant'}</h2><label>Motivo{destructive ? <select value={form.reason} onChange={e => setForm({ ...form, reason: e.target.value })} required><option value="" disabled>Seleccioná un motivo de baja</option>{deletionReasons.map(reason => <option key={reason} value={reason}>{reason}</option>)}</select> : <input value={form.reason} minLength={5} onChange={e => setForm({ ...form, reason: e.target.value })} required />}</label>{destructive && <><label>Escribí el slug <strong>{tenant.slug}</strong><input value={form.slug} onChange={e => setForm({ ...form, slug: e.target.value })} required /></label><label>Contraseña<input type="password" autoComplete="current-password" value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} required /></label></>}<label>Código MFA<input inputMode="numeric" autoComplete="one-time-code" value={form.mfaCode} onChange={e => setForm({ ...form, mfaCode: e.target.value })} required /></label><div className="platform-modal-actions"><button type="button" className="secondary" onClick={onClose}>Cancelar</button><button disabled={busy || (destructive && form.slug !== tenant.slug)} className={destructive ? 'danger-button' : ''}>{busy ? 'Procesando…' : 'Confirmar'}</button></div></form></div>;
}

function BillingDialog({ tenant, onClose, onDone }) {
  const [form, setForm] = useState({ paidUntil: '', reason: '', mfaCode: '' });
  const [busy, setBusy] = useState(false);
  const submit = async event => {
    event.preventDefault(); setBusy(true);
    try {
      await platformApi.patch(`/platform/tenants/${tenant.id}/billing`, {
        paidUntil: new Date(form.paidUntil).toISOString(), reason: form.reason, mfaCode: form.mfaCode,
      });
      toast.success('Período pago registrado.'); onDone();
    } catch (error) { toast.error(errorMessage(error)); }
    finally { setBusy(false); }
  };
  return <div className="platform-modal-backdrop"><form className="platform-modal" onSubmit={submit}>
    <h2>Registrar período pago</h2>
    <p>Elegí hasta cuándo tendrá acceso {tenant.name}. Al llegar esa fecha y hora, se bloqueará automáticamente.</p>
    {tenant.billing?.state === 'EXEMPT' && <p>Este gimnasio conserva el acceso por ser anterior al trial. Al registrar un período pago, pasará a tener vencimiento.</p>}
    <label>Vencimiento (fecha y hora local)<input type="datetime-local" value={form.paidUntil} onChange={e => setForm({ ...form, paidUntil: e.target.value })} required /></label>
    <label>Motivo o referencia de pago<input value={form.reason} minLength={5} onChange={e => setForm({ ...form, reason: e.target.value })} required /></label>
    <label>Código MFA<input inputMode="numeric" autoComplete="one-time-code" value={form.mfaCode} onChange={e => setForm({ ...form, mfaCode: e.target.value })} required /></label>
    <div className="platform-modal-actions"><button type="button" className="secondary" onClick={onClose}>Cancelar</button><button disabled={busy}>{busy ? 'Guardando…' : 'Confirmar pago'}</button></div>
  </form></div>;
}

function CancelSubscriptionDialog({ tenant, onClose, onDone }) {
  const [form, setForm] = useState({ reason: '', mfaCode: '' });
  const [busy, setBusy] = useState(false);
  const submit = async event => {
    event.preventDefault(); setBusy(true);
    try {
      await platformApi.post(`/platform/tenants/${tenant.id}/subscription/cancel`, form);
      toast.success('Suscripción cancelada.'); onDone();
    } catch (error) { toast.error(errorMessage(error)); }
    finally { setBusy(false); }
  };
  return <div className="platform-modal-backdrop"><form className="platform-modal" onSubmit={submit}>
    <h2>Cancelar suscripción</h2>
    <p>Se corta el débito automático de {tenant.name}. El gimnasio conserva el acceso hasta el vencimiento ya pago.</p>
    <label>Motivo<input value={form.reason} minLength={5} onChange={e => setForm({ ...form, reason: e.target.value })} required /></label>
    <label>Código MFA<input inputMode="numeric" autoComplete="one-time-code" value={form.mfaCode} onChange={e => setForm({ ...form, mfaCode: e.target.value })} required /></label>
    <div className="platform-modal-actions"><button type="button" className="secondary" onClick={onClose}>Volver</button><button disabled={busy} className="danger-button">{busy ? 'Cancelando…' : 'Confirmar cancelación'}</button></div>
  </form></div>;
}

function BillingOrders({ tenant }) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    platformApi.get(`/platform/tenants/${tenant.id}/billing-orders`)
      .then(({ data }) => setItems(data.items)).catch(error => toast.error(errorMessage(error)));
  }, [tenant.id]);
  return <section className="platform-panel platform-billing-orders">
    <h2>Solicitudes de pago</h2>
    {items.length === 0 && <p>No hay solicitudes todavía.</p>}
    {items.map(item => <div className="platform-billing-order" key={item.id}>
      <div><strong>{item.method === 'TRANSFER' ? 'Transferencia' : 'Tarjeta'} · {item.planCode}</strong>
        <small>{new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 }).format(item.amountArs)} · {date(item.createdAt)} · {item.status}</small>
        {item.rebillSubscriptionStatus && <small>Suscripción: {item.rebillSubscriptionStatus}{item.cancelReason ? ` · ${item.cancelReason}` : ''}{item.cancelledBy ? ` · por ${item.cancelledBy}` : ''}</small>}
        <small>Referencia: {item.id}</small></div>
    </div>)}
  </section>;
}

const ROLE_LABELS = { ADMIN: 'Administrador', TRAINER: 'Entrenador', STUDENT: 'Socio' };

function TrialLogins({ tenantId }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setData(null);
    setError('');
    platformApi.get(`/platform/tenants/${tenantId}/trial-logins`, { params: { page, pageSize: 25 } })
      .then(({ data: result }) => { if (active) setData(result); })
      .catch(requestError => { if (active) setError(errorMessage(requestError)); });
    return () => { active = false; };
  }, [tenantId, page, retry]);
  return <section className="platform-panel platform-trial-logins" aria-label="Ingresos durante la prueba">
    <div className="platform-section-heading"><div><h2>Ingresos durante la prueba</h2><p>Accesos exitosos desde que se activó el registro.</p></div>{data && <span>{number(data.total)} ingresos</span>}</div>
    {!data && !error && <p className="platform-muted" role="status">Cargando ingresos…</p>}
    {error && <p className="platform-warning" role="alert">{error} <button type="button" className="platform-row-link" onClick={() => setRetry(current => current + 1)}>Reintentar</button></p>}
    {data && <>
      {data.users.length > 0 && <div className="platform-trial-summary"><h3>Por usuario</h3><div className="platform-table-wrap"><table><thead><tr><th>Usuario</th><th>Rol</th><th>Ingresos</th><th>Último ingreso</th></tr></thead><tbody>{data.users.map(user => <tr key={user.userId}><td data-label="Usuario"><strong>{user.name || user.email}</strong>{user.name && <small>{user.email}</small>}</td><td data-label="Rol">{ROLE_LABELS[user.role] || '—'}</td><td data-label="Ingresos">{number(user.count)}</td><td data-label="Último ingreso">{date(user.lastLoginAt)}</td></tr>)}</tbody></table></div></div>}
      <h3>Todos los ingresos</h3>
      {data.items.length === 0 ? <p className="platform-muted">Todavía no hay ingresos registrados durante la prueba.</p> : <div className="platform-table-wrap"><table><thead><tr><th>Fecha y hora</th><th>Usuario</th><th>Rol</th></tr></thead><tbody>{data.items.map(item => <tr key={item.id}><td data-label="Fecha y hora">{date(item.createdAt)}</td><td data-label="Usuario"><strong>{item.userName || item.userEmail}</strong>{item.userName && <small>{item.userEmail}</small>}</td><td data-label="Rol">{ROLE_LABELS[item.role] || item.role}</td></tr>)}</tbody></table></div>}
      {data.pagination.pages > 1 && <div className="platform-pagination"><button disabled={page <= 1} onClick={() => setPage(current => current - 1)}>Anterior</button><span>Página {page} de {data.pagination.pages}</span><button disabled={page >= data.pagination.pages} onClick={() => setPage(current => current + 1)}>Siguiente</button></div>}
    </>}
  </section>;
}

function TenantDetail() {
  const { id } = useParams(); const navigate = useNavigate();
  const [tenant, setTenant] = useState(null); const [dialog, setDialog] = useState(null);
  const load = useCallback(() => {
    platformApi.get(`/platform/tenants/${id}`).then(r => setTenant(r.data)).catch(e => toast.error(errorMessage(e)));
  }, [id]);
  useEffect(() => { load(); }, [load]);
  if (!tenant) return <Page title="Tenant" subtitle="Cargando detalle…"/>;
  const done = deleted => { setDialog(null); if (deleted) navigate('/tenants'); else load(); };
  return <Page title={tenant.name} subtitle={tenant.slug}>
    <div className="platform-detail-head"><StatusPill status={tenant.status}/><BillingPill billing={tenant.billing}/><span>Creado {date(tenant.createdAt)}</span><span>Última actividad {date(tenant.lastActivityAt)}</span></div>
    {tenant.status === 'SUSPENDED' && <div className="platform-warning"><strong>Suspendido:</strong> {tenant.suspensionReason} · {date(tenant.suspendedAt)}</div>}
    <div className="platform-grid"><section className="platform-panel"><h2>Contacto y configuración</h2><dl><dt>Email</dt><dd>{tenant.settings?.contactEmail || '—'}</dd><dt>Teléfono</dt><dd>{tenant.settings?.contactPhone || '—'}</dd><dt>Ubicación</dt><dd>{tenant.settings?.location || '—'}</dd><dt>Onboarding</dt><dd>{tenant.settings?.onboardingCompleted ? 'Completo' : 'Pendiente'}</dd></dl></section><section className="platform-panel"><h2>Administradores del gimnasio</h2>{tenant.users.map(admin => <div className="platform-event" key={admin.ID_Usuario}><strong>{[admin.nombre, admin.apellido].filter(Boolean).join(' ') || 'Sin nombre'}</strong><span>{admin.email}</span><small>{admin.estado ? 'Activo' : 'Inactivo'}</small></div>)}</section></div>
    {tenant.billing?.state === 'TRIAL' && <TrialLogins tenantId={tenant.id} />}
    <section className="platform-panel platform-billing-panel"><div><h2>Suscripción</h2><p>Estado: {BILLING_LABELS[tenant.billing?.state] || 'Sin estado'}</p><p>Fin de prueba: {billingDate(tenant.billing?.trialEndsAt)}</p><p>Acceso pago hasta: {billingDate(tenant.billing?.paidUntil)}</p><p>Débito automático: {tenant.liveSubscriptionStatus || 'No'}</p><p>Cobros a socios con Mercado Pago: {tenant.mercadoPago ? `${MP_STATUS_LABELS[tenant.mercadoPago.status] || tenant.mercadoPago.status}${tenant.mercadoPago.nickname ? ` como ${tenant.mercadoPago.nickname}` : ''} · ${tenant.mercadoPago.activeDebits} débitos de socios${tenant.mercadoPago.liveMode === false ? ' · cuenta de prueba' : ''}` : 'No conectado'}</p></div><div>{tenant.liveSubscriptionStatus && <button onClick={() => setDialog('cancel-subscription')}>Cancelar suscripción</button>} <button onClick={() => setDialog('billing')}>Registrar período pago</button></div></section>
    <BillingOrders tenant={tenant} />
    <section className="platform-danger-zone"><div><h2>Administración del estado</h2><p>Estas acciones afectan inmediatamente el acceso del gimnasio.</p></div><div>{tenant.status === 'ACTIVE' ? <button onClick={() => setDialog('suspend')}>Suspender</button> : <button onClick={() => setDialog('activate')}>Reactivar</button>}<button className="danger-button" onClick={() => setDialog('delete')}><Trash2 size={17}/>Eliminar definitivamente</button></div></section>
    {dialog === 'billing' && <BillingDialog tenant={tenant} onClose={() => setDialog(null)} onDone={() => done(false)} />}
    {dialog === 'cancel-subscription' && <CancelSubscriptionDialog tenant={tenant} onClose={() => setDialog(null)} onDone={() => done(false)} />}
    {dialog && !['billing', 'cancel-subscription'].includes(dialog) && <ConfirmDialog tenant={tenant} action={dialog} onClose={() => setDialog(null)} onDone={done}/>}
  </Page>;
}

function LinkPaymentDialog({ payment, onClose, onDone }) {
  const [orderId, setOrderId] = useState(payment.suggestions[0]?.orderId || '');
  const [search, setSearch] = useState('');
  const [tenants, setTenants] = useState([]);
  const [orders, setOrders] = useState([]);
  const [form, setForm] = useState({ reason: '', mfaCode: '' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (search.trim().length < 2) { setTenants([]); return undefined; }
    const timer = setTimeout(() => platformApi.get('/platform/tenants', { params: { search, pageSize: 10 } })
      .then(({ data }) => setTenants(data.items)).catch(error => toast.error(errorMessage(error))), 250);
    return () => clearTimeout(timer);
  }, [search]);
  // Sin sugerencia, el operador elige el gimnasio y una de sus compras con tarjeta pendientes.
  const chooseTenant = tenantId => {
    setOrders([]); setOrderId('');
    platformApi.get(`/platform/tenants/${tenantId}/billing-orders`)
      .then(({ data }) => setOrders(data.items.filter(item => item.method === 'CARD' && item.status === 'PENDING')))
      .catch(error => toast.error(errorMessage(error)));
  };
  const submit = async event => {
    event.preventDefault(); setBusy(true);
    try {
      const { data } = await platformApi.post(`/platform/billing/unlinked-payments/${payment.id}/link`, { orderId, ...form });
      toast.success(`Pago vinculado. Acceso hasta ${date(data.paidUntil)}.${data.renewalsSkipped ? ` Quedaron ${data.renewalsSkipped} renovaciones sin acreditar: registralas como período pago.` : ''}`);
      onDone();
    } catch (error) { toast.error(errorMessage(error)); }
    finally { setBusy(false); }
  };
  return <div className="platform-modal-backdrop"><form className="platform-modal" onSubmit={submit}>
    <h2>Vincular pago</h2>
    <p>{money(payment.amountArs)} cobrados el {date(payment.paidAt)} a {payment.customerEmail || 'un email desconocido'}. Rebill vuelve a validar el pago contra la orden elegida.</p>
    {payment.suggestions.length > 0 && <fieldset className="platform-choice"><legend>Orden sugerida</legend>{payment.suggestions.map(suggestion => <label key={suggestion.orderId}>
      <input type="radio" name="order" checked={orderId === suggestion.orderId} onChange={() => setOrderId(suggestion.orderId)} />
      {suggestion.tenant.name} ({suggestion.tenant.slug}) · {suggestion.planCode} · {date(suggestion.createdAt)}
    </label>)}</fieldset>}
    <label>{payment.suggestions.length ? 'O buscá otro gimnasio' : 'Buscá el gimnasio'}<input value={search} placeholder="Nombre, slug o email" onChange={e => setSearch(e.target.value)} /></label>
    {tenants.length > 0 && <select defaultValue="" onChange={e => chooseTenant(e.target.value)}><option value="" disabled>Elegí el gimnasio</option>{tenants.map(item => <option key={item.id} value={item.id}>{item.name} ({item.slug})</option>)}</select>}
    {orders.length > 0 && <select value={orderId} onChange={e => setOrderId(e.target.value)}><option value="" disabled>Elegí la compra pendiente</option>{orders.map(item => <option key={item.id} value={item.id}>{item.planCode} · {money(item.amountArs)} · {date(item.createdAt)}</option>)}</select>}
    <label>Motivo<input value={form.reason} minLength={5} onChange={e => setForm({ ...form, reason: e.target.value })} required /></label>
    <label>Código MFA<input inputMode="numeric" autoComplete="one-time-code" value={form.mfaCode} onChange={e => setForm({ ...form, mfaCode: e.target.value })} required /></label>
    <div className="platform-modal-actions"><button type="button" className="secondary" onClick={onClose}>Cancelar</button><button disabled={busy || !orderId}>{busy ? 'Vinculando…' : 'Vincular y habilitar'}</button></div>
  </form></div>;
}

function UnlinkedPayments() {
  const [items, setItems] = useState(null);
  const [linking, setLinking] = useState(null);
  const load = useCallback(() => {
    platformApi.get('/platform/billing/unlinked-payments').then(({ data }) => setItems(data.items)).catch(error => toast.error(errorMessage(error)));
  }, []);
  useEffect(() => { load(); }, [load]);
  return <Page title="Pagos sin vincular" subtitle="Primeros pagos con tarjeta que Rebill cobró, pero que no se confirmaron desde el navegador.">
    {items?.length === 0 && <p className="platform-muted">No hay pagos pendientes de vincular.</p>}
    {items?.length > 0 && <div className="platform-table-wrap"><table><thead><tr><th>Pago</th><th>Email</th><th>Importe</th><th>Suscripción</th><th>Sugerencia</th><th></th></tr></thead><tbody>{items.map(item => <tr key={item.id}>
      <td><small>{date(item.paidAt)}</small></td>
      <td>{item.customerEmail || '—'}</td>
      <td>{money(item.amountArs)}</td>
      <td><small>{item.subscriptionId}</small>{item.payments > 1 && <small>{item.payments} pagos sin acreditar</small>}</td>
      <td>{item.suggestions.length ? item.suggestions.map(suggestion => <small key={suggestion.orderId}>{suggestion.tenant.name} · {suggestion.planCode}</small>) : <small>Sin sugerencia</small>}</td>
      <td><button className="platform-row-link" onClick={() => setLinking(item)}>Vincular</button></td>
    </tr>)}</tbody></table></div>}
    {linking && <LinkPaymentDialog payment={linking} onClose={() => setLinking(null)} onDone={() => { setLinking(null); load(); }} />}
  </Page>;
}

function Audit() {
  const [data, setData] = useState(null);
  const [filters, setFilters] = useState({ tenantId: '', action: '', outcome: '' });
  useEffect(() => { const timer = setTimeout(() => platformApi.get('/platform/audit', { params: filters }).then(r => setData(r.data)).catch(e => toast.error(errorMessage(e))), 200); return () => clearTimeout(timer); }, [filters]);
  return <Page title="Auditoría" subtitle="Registro inmutable de accesos y acciones críticas."><div className="platform-toolbar"><input placeholder="ID del tenant" inputMode="numeric" value={filters.tenantId} onChange={e => setFilters({ ...filters, tenantId: e.target.value })}/><input placeholder="Acción exacta" value={filters.action} onChange={e => setFilters({ ...filters, action: e.target.value })}/><select value={filters.outcome} onChange={e => setFilters({ ...filters, outcome: e.target.value })}><option value="">Todos los resultados</option><option value="SUCCESS">Exitosos</option><option value="FAILURE">Fallidos</option></select></div><div className="platform-table-wrap"><table><thead><tr><th>Fecha</th><th>Acción</th><th>Resultado</th><th>Tenant</th><th>Motivo</th><th>IP</th></tr></thead><tbody>{data?.items?.map(item => <tr key={item.id}><td><small>{date(item.createdAt)}</small></td><td><strong>{item.action}</strong></td><td>{item.outcome}</td><td>{item.targetTenantSlug || '—'}</td><td>{item.reason || '—'}</td><td><small>{item.ipAddress || '—'}</small></td></tr>)}</tbody></table></div></Page>;
}

function PlatformRoutes() {
  return <Routes><Route path="/login" element={<Login/>}/><Route path="/*" element={<Guard><Shell><Routes><Route path="/dashboard" element={<Dashboard/>}/><Route path="/tenants" element={<Tenants/>}/><Route path="/tenants/:id" element={<TenantDetail/>}/><Route path="/pagos-sin-vincular" element={<UnlinkedPayments/>}/><Route path="/audit" element={<Audit/>}/><Route path="*" element={<Navigate to="/dashboard" replace/>}/></Routes></Shell></Guard>}/></Routes>;
}

export default function PlatformApp() { return <PlatformProvider><ToastContainer position="top-right" theme="light" autoClose={3000} closeButton pauseOnFocusLoss={false} pauseOnHover={false}/><PlatformRoutes/></PlatformProvider>; }
