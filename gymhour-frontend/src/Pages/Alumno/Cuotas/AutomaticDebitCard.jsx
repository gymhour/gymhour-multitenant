import React, { useState } from 'react';
import { CalendarClock, CreditCard, RefreshCw } from 'lucide-react';
import { toast } from 'react-toastify';
import apiService from '../../../services/apiService';
import ConfirmationPopup from '../../../Components/utils/ConfirmationPopUp/ConfirmationPopUp';
import { feeDurationLabel } from '../../../utils/feeDuration';

// Débito automático de la cuota con Mercado Pago. Ver gymhour-backend/MERCADOPAGO.md.
const formatDate = value => value ? new Date(value).toLocaleDateString('es-AR', { timeZone: 'UTC' }) : '';

// El socio autoriza el débito en otra ventana. Mercado Pago solo vuelve a Gymhour (back_url) si todo sale bien: si
// falla el cobro de validación que hace al suscribirse, termina en una pantalla de error aunque la suscripción quede
// autorizada. Con otra ventana, la pantalla de Cuotas sigue abierta, ve la autorización por su cuenta y la cierra.
const MP_WINDOW_NAME = 'gymhour-mercadopago';
const MP_WINDOW_FEATURES = 'popup,width=520,height=760';

// Se llama en el mismo clic: si se abre después de esperar al backend, el navegador la bloquea. Sin url queda en
// blanco hasta tener el link. Devuelve null si el navegador no deja abrir ventanas.
const openMercadoPagoWindow = (url = '') => {
  let popup = null;
  try {
    popup = window.open(url, MP_WINDOW_NAME, MP_WINDOW_FEATURES);
  } catch (error) {
    return null;
  }
  if (popup && !url) {
    try {
      popup.document.title = 'Mercado Pago';
      popup.document.body.textContent = 'Abriendo Mercado Pago…';
    } catch (error) {
      // Es la ventana de un intento anterior, que ya está en Mercado Pago.
    }
  }
  return popup || null;
};

const closeWindow = popup => {
  try { popup?.close(); } catch (error) { /* ya estaba cerrada */ }
};

// `preview`: primer cobro y monto calculados por el backend antes de adherirse (`debitoPropuesto`).
// `separateFees`: las cuotas impagas que el débito no cubre, con su total a pagar y su vencimiento.
// `onAuthorizationOpened(ventana)`: se abrió Mercado Pago en otra ventana; `awaitingAuthorization`: la pantalla
// está esperando que el socio autorice ahí.
export default function AutomaticDebitCard({
  debit, plan, preview, separateFees = [], awaitingAuthorization = false, onAuthorizationOpened,
  defaultEmail, formatCurrency, onChange,
}) {
  const [email, setEmail] = useState(defaultEmail || '');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const status = debit && debit.status !== 'CANCELADO' ? debit.status : null;

  // Si queda una cuota impaga de antes del primer cobro, el socio tiene que saber que la paga aparte:
  // Mercado Pago muestra ese tiempo como "días gratis".
  const separateNotice = (() => {
    if (!preview?.primerCobro || !separateFees.length) return null;
    const start = formatDate(preview.primerCobro);
    if (separateFees.length === 1) {
      const [fee] = separateFees;
      return `Tu cuota actual (${formatCurrency(fee.total)}, vence el ${formatDate(fee.vence)}) se paga aparte. El débito empieza el ${start}.`;
    }
    const total = separateFees.reduce((sum, fee) => sum + fee.total, 0);
    return `Tenés ${separateFees.length} cuotas impagas (${formatCurrency(total)}) que se pagan aparte. El débito empieza el ${start}.`;
  })();

  const run = async (action, success) => {
    setBusy(true);
    try {
      const result = await action();
      if (success) toast.success(success);
      await onChange?.();
      return result;
    } catch (error) {
      toast.error(error.message);
      return null;
    } finally { setBusy(false); setConfirm(null); }
  };

  // Si el navegador no deja abrir otra ventana, se va a Mercado Pago en esta misma (como antes).
  const adhere = async event => {
    event.preventDefault();
    const popup = openMercadoPagoWindow();
    const result = await run(() => apiService.adhereAutomaticDebit(email));
    if (!result?.initPoint) {
      closeWindow(popup);
      return;
    }
    if (!popup || popup.closed) {
      window.location.assign(result.initPoint);
      return;
    }
    popup.location.href = result.initPoint;
    onAuthorizationOpened?.(popup);
  };

  const authorize = () => {
    const popup = openMercadoPagoWindow(debit.initPoint);
    if (!popup) {
      window.location.assign(debit.initPoint);
      return;
    }
    onAuthorizationOpened?.(popup);
  };

  const cancel = reason => run(() => apiService.cancelMyAutomaticDebit(reason), 'Diste de baja el débito automático.');

  // Si Mercado Pago ya le cobró y la cuota sigue impaga (se perdió el aviso), la busca y la registra.
  const verifyCharges = async () => {
    const result = await run(() => apiService.verifyMyAutomaticDebit());
    if (!result) return;
    if (result.cobrosRegistrados > 0) toast.success('Encontramos tu pago en Mercado Pago y ya quedó registrado.');
    else toast.info('No encontramos cobros nuevos en Mercado Pago.');
  };

  return (
    <div className="cuotas-debito">
      <div className="cuotas-debito-head">
        <CalendarClock size={18} />
        <div>
          <h2>Débito automático</h2>
          <p>Mercado Pago te cobra la cuota en cada período, sin que tengas que entrar a pagar.</p>
        </div>
      </div>

      {!status && (plan?.precio > 0 ? (
        <form className="cuotas-debito-body" onSubmit={adhere}>
          <p>
            Se cobran {formatCurrency(preview?.monto ?? plan.precio)} cada {feeDurationLabel(plan.duracion)}
            {preview?.primerCobro ? `. El primer cobro es el ${formatDate(preview.primerCobro)}.` : ', a partir del próximo período que todavía no pagaste.'}
            {' '}Podés darte de baja cuando quieras desde acá.
          </p>
          {separateNotice && <p className="cuotas-debito-warning">{separateNotice}</p>}
          <label>
            Email de tu cuenta de Mercado Pago
            <input type="email" required value={email} onChange={e => setEmail(e.target.value)} />
            <small>Tiene que ser el mismo con el que vas a autorizar el débito en Mercado Pago.</small>
          </label>
          <button className="cuotas-pay-btn" disabled={busy}>{busy ? 'Abriendo Mercado Pago…' : 'Adherirme al débito automático'}</button>
        </form>
      ) : <p className="cuotas-debito-body">Para adherirte necesitás tener un plan con costo asignado. Consultalo con el gimnasio.</p>)}

      {status === 'PENDIENTE' && (
        <div className="cuotas-debito-body">
          {awaitingAuthorization
            ? <p>Autorizá el débito en la ventana de Mercado Pago. Cuando lo autorices, la cerramos y te confirmamos acá que quedó activo.</p>
            : <p>Falta que autorices el débito en Mercado Pago. Hasta entonces no se cobra nada.</p>}
          <div className="cuotas-debito-actions">
            {debit.initPoint && (
              <button type="button" className="cuotas-pay-btn" onClick={authorize}>
                {awaitingAuthorization ? 'Volver a abrir Mercado Pago' : 'Autorizar en Mercado Pago'}
              </button>
            )}
            <button type="button" className="cuotas-secondary-btn" disabled={busy} onClick={() => run(() => apiService.verifyMyAutomaticDebit())}>
              <RefreshCw size={14} /> Ya lo autoricé, verificar
            </button>
            <button type="button" className="cuotas-link-btn" disabled={busy} onClick={() => setConfirm('cancelar')}>Cancelar</button>
          </div>
        </div>
      )}

      {(status === 'ACTIVO' || status === 'CON_RECHAZO' || status === 'PAUSADO') && (
        <div className="cuotas-debito-body">
          {status === 'ACTIVO' && <p><strong>Activo.</strong> {formatCurrency(debit.amount)} por período{debit.nextChargeDate ? ` · próximo cobro el ${formatDate(debit.nextChargeDate)}` : ''}.</p>}
          {status === 'CON_RECHAZO' && <p className="cuotas-debito-warning"><strong>No pudimos cobrar tu débito automático.</strong> Mercado Pago lo reintenta hasta 4 veces en 10 días. Podés actualizar tu tarjeta, o pagar por otro medio dando de baja el débito.</p>}
          {status === 'PAUSADO' && <p className="cuotas-debito-warning"><strong>Tu débito está pausado en Mercado Pago.</strong> Reactivalo desde Mercado Pago o dalo de baja para pagar de otra forma.</p>}
          <div className="cuotas-debito-actions">
            {debit.initPoint && <a className="cuotas-secondary-btn" href={debit.initPoint}><CreditCard size={14} /> Actualizar mi tarjeta</a>}
            {status === 'CON_RECHAZO' && <button type="button" className="cuotas-pay-btn" disabled={busy} onClick={() => setConfirm('otro-medio')}>Pagar por otro medio</button>}
            <button type="button" className="cuotas-secondary-btn" disabled={busy} onClick={verifyCharges}>
              <RefreshCw size={14} /> Ya me cobraron, verificar
            </button>
            <button type="button" className="cuotas-link-btn" disabled={busy} onClick={() => setConfirm('baja')}>Dar de baja el débito automático</button>
          </div>
        </div>
      )}

      <ConfirmationPopup
        isOpen={Boolean(confirm)}
        isLoading={busy}
        confirmText={confirm === 'otro-medio' ? 'Cancelar débito y pagar' : 'Dar de baja'}
        message={confirm === 'otro-medio'
          ? 'Para pagar de otra forma vamos a cancelar tu débito automático en Mercado Pago. Después te podés volver a adherir.'
          : '¿Dar de baja el débito automático? Mercado Pago no te va a cobrar más la cuota. Te podés volver a adherir cuando quieras.'}
        onClose={() => setConfirm(null)}
        onConfirm={() => cancel(confirm === 'otro-medio' ? 'El socio eligió pagar por otro medio.' : 'Baja pedida por el socio.')}
      />
    </div>
  );
}
