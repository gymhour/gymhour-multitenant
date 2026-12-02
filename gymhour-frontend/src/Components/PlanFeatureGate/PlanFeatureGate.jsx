import React from 'react';
import { Link } from 'react-router-dom';
import { LockKeyhole, ArrowUpRight, Check } from 'lucide-react';
import SidebarMenu from '../SidebarMenu/SidebarMenu';
import './PlanFeatureGate.css';

// Abre los planes con Pro ya elegido, para ver el proporcional de la suba sin pasos extra.
export const PRO_UPGRADE_PATH = '/admin/suscripcion?plan=PRO_MONTHLY';

export const featureForPath = path => {
  if (/^\/(admin|entrenador)\/asistente-ia\/?$/.test(path)) return 'AI';
  if (path === '/admin/predictor-bajas') return 'CHURN';
  if (path === '/admin/ingreso') return 'CHECK_IN';
  if (path === '/admin/asistencias' || path === '/alumno/mis-asistencias') return 'ATTENDANCE';
  return null;
};

export const featureDetails = {
  AI: {
    title: 'Asistente con IA',
    description: 'Consultá información de tu gimnasio, encontrá socios y prepará borradores de rutinas con ayuda de un asistente que responde a tus preguntas.',
    benefits: ['Respuestas sobre socios, cuotas y asistencias', 'Borradores de rutinas en segundos', 'Disponible para administradores y entrenadores'],
  },
  CHURN: {
    title: 'Predictor de bajas',
    description: 'Identificá socios que podrían dejar de asistir y anticipate con promociones o un seguimiento personalizado para ayudar a retenerlos.',
    benefits: ['Socios en riesgo según su asistencia', 'Contacto por email desde la misma pantalla', 'Menos bajas, más ingresos recurrentes'],
  },
  CHECK_IN: {
    title: 'Ingreso por QR y DNI',
    description: 'Agilizá el ingreso de tus socios con un código QR o su DNI y registrá su asistencia al llegar al gimnasio.',
    benefits: ['Ingreso con QR o DNI en la recepción', 'Sin acceso si la cuota está vencida', 'Cada ingreso queda registrado como asistencia'],
  },
  ATTENDANCE: {
    title: 'Registro de asistencias',
    description: 'Consultá las visitas de tus socios y seguí su frecuencia de asistencia para conocer su actividad en el gimnasio.',
    benefits: ['Historial de visitas de cada socio', 'Frecuencia y actividad del gimnasio', 'Base para detectar socios en riesgo'],
  },
  MEMBER_PAYMENTS: {
    title: 'Cobros con Mercado Pago',
    description: 'Tus socios pagan sus cuotas online o se adhieren al débito automático, y la plata llega directo a tu cuenta de Mercado Pago.',
    benefits: ['Botón de pago en cada cuota', 'Débito automático mensual', 'Cada pago se registra solo en la cuota'],
  },
};

// Vista difuminada de una función Pro: explica para qué sirve e invita a mejorar el plan.
// `inline` la muestra dentro de una sección (por ejemplo, Ajustes) en lugar de ocupar la página.
export function PlanLockedPanel({ feature, role, inline = false, headingLevel = inline ? 'h3' : 'h1' }) {
  const details = featureDetails[feature];
  const description = feature === 'ATTENDANCE' && role === 'STUDENT'
    ? 'Consultá tu historial de visitas y seguí tu frecuencia de asistencia al gimnasio.' : details?.description;
  const Heading = headingLevel;
  const titleId = `plan-locked-title-${feature}`;
  return <div className={`plan-locked${inline ? ' plan-locked--inline' : ''}`} role="region" aria-labelledby={titleId}>
    <div className="plan-locked__preview" aria-hidden="true">
      <div className="plan-locked__preview-top"><span /><span /><span /></div>
      <div className="plan-locked__preview-title" /><div className="plan-locked__preview-subtitle" />
      <div className="plan-locked__preview-grid"><span /><span /><span /></div>
      <div className="plan-locked__preview-table"><span /><span /><span /><span /></div>
    </div>
    <div className="plan-locked__veil" />
    <section className="plan-locked__card">
      <span className="plan-locked__eyebrow"><LockKeyhole size={14} strokeWidth={1.8} aria-hidden="true" /> Disponible en Pro</span>
      <Heading id={titleId}>{details?.title}</Heading>
      <p>{description}</p>
      {role !== 'STUDENT' && details?.benefits && <ul className="plan-locked__benefits">
        {details.benefits.map(benefit => <li key={benefit}><Check size={15} strokeWidth={1.8} aria-hidden="true" />{benefit}</li>)}
      </ul>}
      {role === 'ADMIN' ? <Link to={PRO_UPGRADE_PATH} className="plan-locked__action">Mejorar a Pro <ArrowUpRight size={17} strokeWidth={1.8} aria-hidden="true" /></Link>
        : <p className="plan-locked__staff-note">Pedile al administrador que active el plan Pro.</p>}
    </section>
  </div>;
}

export default function PlanFeatureGate({ feature, billing, role, children }) {
  if (!feature || billing?.features?.[feature] !== false) return children;
  return <div className="page-layout"><SidebarMenu isAdmin={role === 'ADMIN'} isEntrenador={role === 'TRAINER'} />
    <main className="content-layout plan-locked-page">
      <PlanLockedPanel feature={feature} role={role} />
    </main></div>;
}
