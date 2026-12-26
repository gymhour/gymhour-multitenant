import { featureForPath } from '../../../Components/PlanFeatureGate/PlanFeatureGate';
// Duración y pasos de cada video. Lo genera gymhour-videos/tutoriales/publicar.mjs: no editar a mano.
import grabados from './tutoriales.generado.json';

// Los videos y sus miniaturas viven en public/tutoriales/<slug>.mp4 y <slug>.jpg.
// El orden importa: el cierre de cada video invita a seguir con el siguiente de esta lista.
const SECCIONES = [
  {
    titulo: 'Para empezar',
    videos: [
      { slug: 'primeros-pasos', nombre: 'Primeros pasos', descripcion: 'Creá un plan, sumá a tu primer socio y registrá su primera cuota.', ruta: '/admin/planes', pantalla: 'Planes del gym' },
      { slug: 'inicio', nombre: 'Panel de inicio', descripcion: 'Ingresos, gastos, deuda y crecimiento del mes.', ruta: '/admin/inicio', pantalla: 'Inicio' },
    ],
  },
  {
    titulo: 'Personas',
    videos: [
      { slug: 'usuarios', nombre: 'Usuarios', descripcion: 'Buscá socios con filtros e importalos desde un Excel.', ruta: '/admin/usuarios' },
      { slug: 'grupos', nombre: 'Grupos de socios', descripcion: 'Armá grupos para asignarles la misma rutina.', ruta: '/admin/grupos-usuarios' },
    ],
  },
  {
    titulo: 'Clases y turnos',
    videos: [
      { slug: 'clases', nombre: 'Clases y actividades', descripcion: 'Creá una clase con sus días, horarios y cupos.', ruta: '/admin/clases-actividades' },
      { slug: 'turnos', nombre: 'Turnos', descripcion: 'Mirá quién reservó y cargá turnos a mano.', ruta: '/admin/turnos' },
    ],
  },
  {
    titulo: 'Rutinas',
    videos: [
      { slug: 'ejercicios', nombre: 'Ejercicios', descripcion: 'Cargá ejercicios con instrucciones y equipamiento.', ruta: '/admin/ejercicios' },
      { slug: 'rutinas', nombre: 'Rutinas', descripcion: 'Creá una rutina y asignala a un socio.', ruta: '/admin/asignar-rutinas', pantalla: 'Asignar rutinas' },
      { slug: 'rutinas-generales', nombre: 'Rutinas generales', descripcion: 'Publicá rutinas que puede ver cualquier socio.', ruta: '/admin/rutinas' },
    ],
  },
  {
    titulo: 'Negocio',
    videos: [
      { slug: 'planes', nombre: 'Planes del gym', descripcion: 'Definí precio, duración y condiciones de cada plan.', ruta: '/admin/planes' },
      { slug: 'cuotas', nombre: 'Cuotas', descripcion: 'Encontrá las vencidas, registrá pagos y enviá comprobantes.', ruta: '/admin/cuotas' },
      { slug: 'mercado-pago', nombre: 'Mercado Pago', descripcion: 'Conectá tu cuenta y dejá que tus socios paguen online.', ruta: '/admin/configuracion', pantalla: 'Configuración del gym', feature: 'MEMBER_PAYMENTS' },
      { slug: 'salidas-de-dinero', nombre: 'Salidas de dinero', descripcion: 'Anotá los gastos para conocer tu ganancia neta.', ruta: '/admin/salidas-dinero' },
    ],
  },
  {
    titulo: 'Control',
    videos: [
      { slug: 'ingreso', nombre: 'Ingreso de alumnos', descripcion: 'Controlá la entrada con DNI o código QR.', ruta: '/admin/ingreso' },
      { slug: 'asistencias', nombre: 'Asistencias', descripcion: 'Revisá cada ingreso permitido o rechazado.', ruta: '/admin/asistencias', pantalla: 'Asistencias de alumnos' },
      { slug: 'riesgo-de-baja', nombre: 'Riesgo de baja', descripcion: 'Detectá a quienes dejaron de venir y escribiles.', ruta: '/admin/predictor-bajas' },
    ],
  },
  {
    titulo: 'Más herramientas',
    videos: [
      { slug: 'asistente-ia', nombre: 'Asistente IA', descripcion: 'Consultá datos de tu gimnasio y pedile borradores de rutinas.', ruta: '/admin/asistente-ia' },
      { slug: 'configuracion', nombre: 'Configuración', descripcion: 'Logo, color, datos de cobro y recargo por atraso.', ruta: '/admin/configuracion', pantalla: 'Configuración del gym' },
    ],
  },
];

export const secciones = SECCIONES.map(seccion => ({
  ...seccion,
  videos: seccion.videos.map(video => ({
    pantalla: video.nombre,
    ...video,
    ...grabados[video.slug],
    esPro: Boolean(video.feature || featureForPath(video.ruta)),
    src: `${process.env.PUBLIC_URL || ''}/tutoriales/${video.slug}.mp4`,
    poster: `${process.env.PUBLIC_URL || ''}/tutoriales/${video.slug}.jpg`,
  })),
}));

export const videos = secciones.flatMap(seccion => seccion.videos);

export const formatearDuracion = segundos => {
  const total = Math.round(segundos);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};
