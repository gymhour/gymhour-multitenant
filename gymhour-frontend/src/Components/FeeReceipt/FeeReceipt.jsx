import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom';
import { Check, Mail, Printer, X } from 'lucide-react';
import { toast } from 'react-toastify';
import apiService from '../../services/apiService';
import './FeeReceipt.css';

// Comprobante de una cuota pagada, con el logo del gimnasio. Lo abren la pantalla de Cuotas del socio y la del admin.
// Los datos los arma el backend (gymhour-backend/src/services/feeReceipt.service.ts), que también manda el email.

// Las fechas de la cuota son días del gimnasio guardados en UTC.
const feeDay = value => (value
  ? new Date(value).toLocaleDateString('es-AR', { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' })
  : '');

const paidAtText = ({ pago, zonaHoraria }) => {
  if (pago.aprobadoEn) {
    const date = new Date(pago.aprobadoEn);
    const day = date.toLocaleDateString('es-AR', { timeZone: zonaHoraria, day: '2-digit', month: '2-digit', year: 'numeric' });
    const time = date.toLocaleTimeString('es-AR', { timeZone: zonaHoraria, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return `Pagado el ${day} a las ${time} hs`;
  }
  return pago.fecha ? `Pagado el ${feeDay(pago.fecha)}` : 'Pagado';
};

const initialsOf = name => name.split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0].toUpperCase()).join('');

const Section = ({ title, rows }) => (
  <section className="fee-receipt-section">
    <h3>{title}</h3>
    <dl>
      {rows.filter(([, value]) => value).map(([label, value, strong]) => (
        <div key={label} className={`fee-receipt-row${strong ? ' strong' : ''}`}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  </section>
);

export default function FeeReceipt({ cuotaId, onClose }) {
  const [receipt, setReceipt] = useState(null);
  const [error, setError] = useState(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    let current = true;
    setReceipt(null);
    setError(null);
    apiService.getFeeReceipt(cuotaId)
      .then(data => { if (current) setReceipt(data); })
      .catch(err => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [cuotaId]);

  // Escape cierra. La clase en el body hace que al imprimir solo salga el comprobante (ver FeeReceipt.css).
  useEffect(() => {
    const onKeyDown = event => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    document.body.classList.add('fee-receipt-open');
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.classList.remove('fee-receipt-open');
    };
  }, [onClose]);

  const send = async () => {
    setSending(true);
    try {
      const result = await apiService.sendFeeReceipt(cuotaId);
      toast.success(`Enviamos el comprobante a ${result.enviadoA}.`);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSending(false);
    }
  };

  const money = value => new Intl.NumberFormat('es-AR', { style: 'currency', currency: receipt?.moneda || 'ARS' }).format(value ?? 0);

  let content;
  if (error) content = <p className="fee-receipt-message">{error}</p>;
  else if (!receipt) content = <p className="fee-receipt-message">Cargando comprobante…</p>;
  else {
    const { gimnasio, socio, pago, periodo } = receipt;
    content = (
      <>
        <article className="fee-receipt">
          <header className="fee-receipt-brand">
            {gimnasio.logoUrl
              ? <img src={gimnasio.logoUrl} alt={`Logo de ${gimnasio.nombre}`} />
              : <span className="fee-receipt-initials" aria-hidden="true">{initialsOf(gimnasio.nombre)}</span>}
            <span className="fee-receipt-gym">{gimnasio.nombre}</span>
          </header>
          <div className="fee-receipt-hero">
            <span className="fee-receipt-check" aria-hidden="true"><Check size={26} strokeWidth={3} /></span>
            <p className="fee-receipt-title">Comprobante de pago</p>
            <p className="fee-receipt-amount">{money(receipt.total)}</p>
            <p className="fee-receipt-date">{paidAtText(receipt)}</p>
          </div>
          <Section title="Detalle" rows={[
            ['Concepto', receipt.concepto],
            ['Período', periodo.desde && periodo.hasta ? `${feeDay(periodo.desde)} al ${feeDay(periodo.hasta)}` : periodo.mes],
            ['Importe de la cuota', money(receipt.importe)],
            ['Recargo por atraso', receipt.recargo > 0 ? money(receipt.recargo) : null],
            ['Total', money(receipt.total), true],
          ]} />
          <Section title="De" rows={[['Socio', socio.nombre], ['DNI', socio.dni], ['Email', socio.email]]} />
          <Section title="Para" rows={[['Gimnasio', gimnasio.nombre], ['Titular', gimnasio.titular], ['CUIT/CUIL', gimnasio.cuit]]} />
          <Section title="Pago" rows={[
            ['Medio de pago', pago.detalleMedio ? `${pago.medio} · ${pago.detalleMedio}` : pago.medio],
            [pago.mercadoPago ? 'N° de operación de Mercado Pago' : 'N° de referencia', pago.referencia],
            ['N° de comprobante', receipt.numero],
          ]} />
          <p className="fee-receipt-legal">Comprobante emitido por {gimnasio.nombre} con Gymhour. No válido como factura.</p>
        </article>
        <div className="fee-receipt-actions">
          <button type="button" className="fee-receipt-secondary" onClick={() => window.print()}>
            <Printer size={16} /> Imprimir o guardar PDF
          </button>
          <button type="button" className="fee-receipt-primary" disabled={sending || !socio.email} onClick={send}>
            <Mail size={16} /> {sending ? 'Enviando…' : 'Enviar por email'}
          </button>
          <small className="fee-receipt-hint">
            {socio.email ? `Se envía a ${socio.email}` : 'El socio no tiene un email cargado.'}
          </small>
        </div>
      </>
    );
  }

  return ReactDOM.createPortal(
    <div className="fee-receipt-overlay" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="fee-receipt-dialog" role="dialog" aria-modal="true" aria-label="Comprobante de pago"
        style={{ '--fee-receipt-color': receipt?.gimnasio.color || '#DA4632' }}>
        <button type="button" className="fee-receipt-close" onClick={onClose} aria-label="Cerrar" autoFocus>
          <X size={18} />
        </button>
        {content}
      </div>
    </div>,
    document.body,
  );
}
