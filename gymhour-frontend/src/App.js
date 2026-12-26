import './App.css';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ToastContainer } from 'react-toastify'; // Importa el ToastContainer
import ProtectedRoute from './ProtectedRoute';
import Login from './Pages/Auth/Login/Login';
import SignUp from './Pages/Auth/SignUp/SignUp';
import VerifyEmail from './Pages/Auth/SignUp/VerifyEmail';
import Onboarding from './Pages/Auth/Onboarding/Onboarding';
import NotFound from './Pages/NotFound/NotFound';
import AlumnoInicio from './Pages/Alumno/Inicio/AlumnoInicio';
import ClasesActividades from './Pages/Alumno/ClasesActividades/ClasesActividades';
import AdminInicio from './Pages/Admin/Inicio/AdminInicio';
import ClasesActividadesAdmin from './Pages/Admin/ClasesActividadesAdmin/ClasesActividadesAdmin';
import MisTurnos from './Pages/Alumno/MisTurnos/MisTurnos';
import AgendarTurno from './Pages/Alumno/AgendarTurno/AgendarTurno';
import ClasesActividadesDetalle from './Pages/Alumno/ClasesActividadesDetalle/ClasesActividadesDetalle';
import ClasesActividadesForm from './Pages/Admin/ClasesActividadesForm/ClasesActividadesForm';
import ClasesActividadesAdminDetalle from './Pages/Admin/ClasesActividadesAdminDetalle/ClasesActividadesAdminDetalle';
import CrearUsuario from './Pages/Admin/CrearUsuario/CrearUsuario';
import UsuariosList from './Pages/Admin/UsuariosList/UsuariosList';
import ForgotPassword from './Pages/Auth/ForgotPassword/ForgotPassword';
import MiRutina from './Pages/Alumno/MiRutina/MiRutina';
import CrearRutina from './Pages/Alumno/CrearRutina/CrearRutina';
import MedicionResultados from './Pages/Alumno/MediciónResultados/MedicionResultados';
import Entrenadores from './Pages/Alumno/Entrenadores/Entrenadores';
import RutinasRecomendadas from './Pages/Alumno/RutinasRecomendadas/RutinasRecomendadas';
import NuevaMedicion from './Pages/Alumno/NuevaMedicion/NuevaMedicion';
import MedicionResultadosDetalle from './Pages/Alumno/MedicionResultadosDetalle/MedicionResultadosDetalle';
import EditarUsuario from './Pages/Admin/EditarUsuario/EditarUsuario';
import RutinasAdmin from './Pages/Admin/RutinasAdmin/RutinasAdmin';
import CuotasUsuarios from './Pages/Admin/CuotasUsuarios/CuotasUsuarios';
import ResetPassword from './Pages/Auth/ResetPassword/ResetPassword';
import ChangePassword from './Pages/Auth/ChangePassword/ChangePassword';
import Cuotas from './Pages/Alumno/Cuotas/Cuotas';
import InicioEntrenador from './Pages/Entrenador/InicioEntrenador/InicioEntrenador';
import RutinasAsignadas from './Pages/Entrenador/RutinasAsignadas/RutinasAsignadas';
import PlanesAdmin from './Pages/Admin/PlanesAdmin/PlanesAdmin';
import TurnosAdmin from './Pages/Admin/TurnosAdmin/TurnosAdmin';
import Ejercicios from './Pages/Shared/Ejercicios/Ejercicios';
import EjercicioForm from './Pages/Shared/EjercicioForm/EjercicioForm';
import EjercicioDetail from './Pages/Shared/EjercicioDetail/EjercicioDetail';
import RutinaDetail from './Pages/Shared/RutinaDetail/RutinaDetail';
import CrearRutinaRecomendada from './Pages/Admin/CrearRutinaRecomendada/CrearRutinaRecomendada';
import RutinasAsignadasAdmin from './Pages/Admin/RutinasAsignadasAdmin/RutinasAsignadasAdmin';
import GruposUsuarios from './Pages/Admin/GruposUsuarios/GruposUsuarios';
import AdminAttendancePage from './Pages/Admin/Attendances/AdminAttendancePage';
import AdminCheckInPage from './Pages/Admin/CheckIn/AdminCheckInPage';
import ChurnRiskPage from './Pages/Admin/ChurnRisk/ChurnRiskPage';
import Gastos from './Pages/Admin/Gastos/Gastos';
import UserMyAttendancesPage from './Pages/Alumno/MisAsistencias/UserMyAttendancesPage';
import PublicCheckInPage from './Pages/Public/CheckIn/PublicCheckInPage';
import TenantSettings from './Pages/Admin/TenantSettings/TenantSettings';
import GuiaDeUso from './Pages/Admin/GuiaDeUso/GuiaDeUso';
import { GUIA_DE_USO_PATH } from './Components/AdminHomeBanner/AdminHomeBanner';
import AIAssistant from './Pages/Shared/AIAssistant/AIAssistant';
import SupportWhatsAppButton from './Components/utils/SupportWhatsAppButton/SupportWhatsAppButton';
import { useAuth } from './context/AuthContext';
import SubscriptionExpired, { rememberSubscriptionReturnPath } from './Components/SubscriptionExpired/SubscriptionExpired';
import SubscriptionRenewalStatusBar, { PaymentIssueStatusBar, renewalDaysRemaining } from './Components/SubscriptionExpired/SubscriptionRenewalStatusBar';
import TrialStatusBar from './Components/TrialStatusBar/TrialStatusBar';
import { trackPageView } from './services/metaPixel';
import React, { useState, useEffect, useRef, useCallback } from 'react';

function App() {
  const { user, tenant } = useAuth();
  const { pathname, search } = useLocation();
  const expired = tenant?.billing?.state === 'EXPIRED';
  // Tras pagar, el modal sigue abierto con la confirmación hasta que el admin lo cierra.
  const [paymentConfirmed, setPaymentConfirmed] = useState(false);
  const showPaywall = expired || paymentConfirmed;
  const handlePaid = useCallback(() => setPaymentConfirmed(true), []);
  const handlePaymentClosed = useCallback(() => setPaymentConfirmed(false), []);
  const appContentRef = useRef(null);
  // Página a la que vuelve el botón "Volver" de la suscripción.
  useEffect(() => { rememberSubscriptionReturnPath(`${pathname}${search}`); }, [pathname, search]);
  // Píxel de Meta: solo mide el registro y el onboarding.
  useEffect(() => { trackPageView(pathname); }, [pathname]);
  const appPath = /^\/(admin|entrenador|alumno)(\/|$)/.test(pathname);
  const reminderDays = renewalDaysRemaining(tenant?.billing);
  const showRenewalBar = Boolean(user?.role === 'ADMIN' && appPath && reminderDays !== null);
  const showPaymentIssue = Boolean(user?.role === 'ADMIN' && appPath && tenant?.billing?.inGrace);
  const showTrial = Boolean(user && tenant?.billing?.state === 'TRIAL'
    && appPath);


  // Theme logic
  const [theme, setTheme] = useState(localStorage.getItem('theme') || 'dark');

  useEffect(() => {
    document.body.setAttribute('data-theme', theme);
    localStorage.setItem('theme', theme);
  }, [theme]);

  useEffect(() => {
    if (appContentRef.current) appContentRef.current.inert = showPaywall;
  }, [showPaywall]);

  // Expose toggle function globally for temporary testing or pass down if needed
  window.toggleTheme = () => setTheme(prev => prev === 'dark' ? 'light' : 'dark');

  return (
    <>
      {!expired && <ToastContainer
        position="top-right"
        autoClose={1500}
        hideProgressBar={false}
        newestOnTop={false}
        closeOnClick
        closeButton
        rtl={false}
        pauseOnFocusLoss={false}
        draggable
        pauseOnHover={false}
        theme={theme}
      />}
      {showTrial && <TrialStatusBar billing={tenant.billing} admin={user?.role === 'ADMIN'} tenant={tenant} />}
      {showRenewalBar && <SubscriptionRenewalStatusBar days={reminderDays} />}
      {showPaymentIssue && <PaymentIssueStatusBar />}
      <div ref={appContentRef} aria-hidden={showPaywall} className={showTrial || showRenewalBar || showPaymentIssue ? 'trial-app-shell' : undefined}>
      <Routes>
        {/* Rutas públicas */}
        <Route path="/" element={<Login />} />
        <Route path="/:slug/login" element={<Login />} />
        <Route path="/g/:slug/login" element={<Login />} />
        <Route path="/sign-up" element={<SignUp />} />
        <Route path="/verify-email" element={<VerifyEmail />} />
        <Route path="/onboarding" element={<ProtectedRoute roles={['ADMIN']}><Onboarding /></ProtectedRoute>} />
        <Route path='/forgot-password' element={<ForgotPassword />} />
        <Route path='/:slug/forgot-password' element={<ForgotPassword />} />
        <Route path='/g/:slug/forgot-password' element={<ForgotPassword />} />
        <Route path='/reset-password' element={<ResetPassword />} />
        <Route path='/:slug/reset-password' element={<ResetPassword />} />
        <Route path='/g/:slug/reset-password' element={<ResetPassword />} />
        <Route path='/ingreso' element={<PublicCheckInPage />} />
        <Route path='/:slug/ingreso' element={<PublicCheckInPage />} />

        {/* Rutas protegidas */}
        {/* Admin */}
        <Route path="/admin/suscripcion" element={<ProtectedRoute roles={['ADMIN']}><SubscriptionExpired plansPage /></ProtectedRoute>} />
        <Route path="/admin/inicio"
          element={
            <ProtectedRoute>
              <AdminInicio />
            </ProtectedRoute>
          }
        />
        <Route path="/guia-de-uso" element={<Navigate to={GUIA_DE_USO_PATH} replace />} />
        <Route path={GUIA_DE_USO_PATH}
          element={
            <ProtectedRoute>
              <GuiaDeUso />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/asistente-ia"
          element={
            <ProtectedRoute roles={['ADMIN']}>
              <AIAssistant role="ADMIN" />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/clases-actividades"
          element={
            <ProtectedRoute>
              <ClasesActividadesAdmin fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/turnos"
          element={
            <ProtectedRoute>
              <TurnosAdmin fromAdmin={true} fromEntrenador={false} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/clases-actividades/:id"
          element={
            <ProtectedRoute>
              <ClasesActividadesAdminDetalle fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/agregar-clase"
          element={
            <ProtectedRoute>
              <ClasesActividadesForm isEditing={false} fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/editar-clase/:id"
          element={
            <ProtectedRoute>
              <ClasesActividadesForm isEditing={true} fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/usuarios"
          element={
            <ProtectedRoute>
              <UsuariosList fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/grupos-usuarios"
          element={
            <ProtectedRoute>
              <GruposUsuarios />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/crear-usuario"
          element={
            <ProtectedRoute>
              <CrearUsuario fromAdmin={true}/>
            </ProtectedRoute>
          }
        />
        <Route path="/admin/editar-usuario/:id"
          element={
            <ProtectedRoute>
              <EditarUsuario fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/ejercicios"
          element={
            <ProtectedRoute>
              <Ejercicios fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/ejercicios/:id"
          element={
            <ProtectedRoute>
              <EjercicioDetail fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/ejercicios/form/:id?"
          element={
            <ProtectedRoute>
              <EjercicioForm fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/rutinas"
          element={
            <ProtectedRoute>
              <RutinasAdmin />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/asignar-rutinas"
          element={
            <ProtectedRoute>
              <CrearRutina fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/admin/rutinas-asignadas"
          element={
            <ProtectedRoute>
              <RutinasAsignadasAdmin fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/rutinas/:id"
          element={
            <ProtectedRoute>
              <RutinaDetail fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/crear-rutina"
          element={
            <ProtectedRoute>
              <CrearRutinaRecomendada fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/editar-rutina/:rutinaId"
          element={
            <ProtectedRoute>
              <CrearRutina fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/planes"
          element={
            <ProtectedRoute>
              <PlanesAdmin />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/cuotas"
          element={
            <ProtectedRoute>
              <CuotasUsuarios fromAdmin={true}/>
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/asistencias"
          element={
            <ProtectedRoute>
              <AdminAttendancePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/predictor-bajas"
          element={
            <ProtectedRoute>
              <ChurnRiskPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/salidas-dinero"
          element={
            <ProtectedRoute>
              <Gastos />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/ingreso"
          element={
            <ProtectedRoute>
              <AdminCheckInPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/configuracion"
          element={
            <ProtectedRoute>
              <TenantSettings />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin/cambiar-contrasena"
          element={
            <ProtectedRoute>
              <ChangePassword fromAdmin={true} />
            </ProtectedRoute>
          }
        />
        {/* Entrenador */}
        <Route path="/entrenador/inicio"
          element={
            <ProtectedRoute>
              <InicioEntrenador />
            </ProtectedRoute>
          }
        />
        <Route path="/entrenador/asistente-ia"
          element={
            <ProtectedRoute roles={['TRAINER']}>
              <AIAssistant role="TRAINER" />
            </ProtectedRoute>
          }
        />
        <Route path="/entrenador/turnos"
          element={
            <ProtectedRoute>
              <TurnosAdmin fromEntrenador={true} fromAdmin={false} />
            </ProtectedRoute>
          }
        />
        <Route path="/entrenador/asignar-rutinas"
          element={
            <ProtectedRoute>
              <CrearRutina fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/entrenador/rutinas/:id"
          element={
            <ProtectedRoute>
              <RutinaDetail fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/entrenador/editar-rutina/:rutinaId"
          element={
            <ProtectedRoute>
              <CrearRutina fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/entrenador/rutinas-asignadas"
          element={
            <ProtectedRoute>
              <RutinasAsignadas />
            </ProtectedRoute>
          }
        />
        <Route
          path="/entrenador/ejercicios"
          element={
            <ProtectedRoute>
              <Ejercicios fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/entrenador/ejercicios/:id"
          element={
            <ProtectedRoute>
              <EjercicioDetail fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/entrenador/ejercicios/form/:id?"
          element={
            <ProtectedRoute>
              <EjercicioForm fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/entrenador/crear-usuario"
          element={
            <ProtectedRoute>
              <CrearUsuario fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/entrenador/editar-usuario/:id"
          element={
            <ProtectedRoute>
              <EditarUsuario fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/entrenador/usuarios"
          element={
            <ProtectedRoute>
              <UsuariosList fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route path="/entrenador/clases-actividades"
          element={
            <ProtectedRoute>
              <ClasesActividadesAdmin fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/entrenador/clases-actividades/:id"
          element={
            <ProtectedRoute>
              <ClasesActividadesAdminDetalle fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/entrenador/editar-clase/:id"
          element={
            <ProtectedRoute>
              <ClasesActividadesForm isEditing={true} fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/entrenador/cambiar-contrasena"
          element={
            <ProtectedRoute>
              <ChangePassword fromAdmin={false} fromEntrenador={true} />
            </ProtectedRoute>
          }
        />
        {/* Alumno */}
        <Route path="/alumno/inicio"
          element={
            <ProtectedRoute>
              <AlumnoInicio />
            </ProtectedRoute>
          }
        />
        <Route path="/alumno/turnos"
          element={
            <ProtectedRoute>
              <MisTurnos />
            </ProtectedRoute>
          }
        />
        <Route path="/alumno/agendar-turno"
          element={
            <ProtectedRoute>
              <AgendarTurno />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/clases-actividades"
          element={
            <ProtectedRoute>
              <ClasesActividades />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/clases-actividades/:id"
          element={
            <ProtectedRoute>
              <ClasesActividadesDetalle />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/mi-rutina"
          element={
            <ProtectedRoute>
              <MiRutina />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/rutinas/:id"
          element={
            <ProtectedRoute>
              <RutinaDetail fromAlumno={true} />
            </ProtectedRoute>
          }
        />
        {/* <Route
          path="/alumno/crear-rutina"
          element={
            <ProtectedRoute>
              <CrearRutina fromAlumno={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/editar-rutina/:rutinaId"
          element={
            <ProtectedRoute>
              <CrearRutina fromAlumno={true} />
            </ProtectedRoute>
          }
        /> */}
        <Route
          path="/alumno/ejercicios"
          element={
            <ProtectedRoute>
              <Ejercicios fromAlumno={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/ejercicios/:id"
          element={
            <ProtectedRoute>
              <EjercicioDetail fromAlumno={true} />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/medicion-resultados"
          element={
            <ProtectedRoute>
              <MedicionResultados />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/medicion-resultados/nueva-medicion"
          element={
            <ProtectedRoute>
              <NuevaMedicion />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/medicion-resultados/ejercicio/:id"
          element={
            <ProtectedRoute>
              <MedicionResultadosDetalle />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/entrenadores"
          element={
            <ProtectedRoute>
              <Entrenadores />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/rutinas-recomendadas"
          element={
            <ProtectedRoute>
              <RutinasRecomendadas />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/cuotas"
          element={
            <ProtectedRoute>
              <Cuotas />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/mis-asistencias"
          element={
            <ProtectedRoute>
              <UserMyAttendancesPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/alumno/cambiar-contrasena"
          element={
            <ProtectedRoute>
              <ChangePassword fromAdmin={false} />
            </ProtectedRoute>
          }
        />

        {/* Ruta de error */}
        <Route path="*" element={<NotFound />} />
      </Routes>
      {!expired && <SupportWhatsAppButton />}
      </div>
      {showPaywall && <SubscriptionExpired onPaid={handlePaid} onClose={handlePaymentClosed} />}
    </>
  );
}

export default App;
