import apiClient, { authClient } from '../axiosConfig';
import { ATTENDANCE_REJECT_REASON, ATTENDANCE_STATUS } from '../types/attendanceTypes';
import { getCurrentUserId } from '../authSession';
import CLIENT_SETUP from '../setup';

const isCurrentUser = id => Number(id) === Number(getCurrentUserId());

const attendanceReasonMap = {
    DENEGADO_NO_EXISTE: ATTENDANCE_REJECT_REASON.STUDENT_NOT_FOUND,
    DENEGADO_INACTIVO: ATTENDANCE_REJECT_REASON.USER_INACTIVE,
    DENEGADO_CUOTA: ATTENDANCE_REJECT_REASON.MEMBERSHIP_EXPIRED,
    DENEGADO_DUPLICADO: ATTENDANCE_REJECT_REASON.DUPLICATE_ATTENDANCE,
    DENEGADO_SIN_TURNO: ATTENDANCE_REJECT_REASON.NO_ACTIVE_PLAN,
    DENEGADO_LIMITE_SEMANAL: ATTENDANCE_REJECT_REASON.WEEKLY_LIMIT_REACHED,
};

const normalizeAttendanceMethod = method => (
    String(method || 'DNI').toLowerCase() === 'qr' ? 'qr' : 'dni'
);

const mapCheckInResponse = data => {
    const allowed = Boolean(data?.permitido);
    const fullName = [data?.alumno?.nombre, data?.alumno?.apellido].filter(Boolean).join(' ');

    return {
        allowed,
        status: allowed ? ATTENDANCE_STATUS.ALLOWED : ATTENDANCE_STATUS.REJECTED,
        message: data?.motivo || data?.message || (allowed ? 'Ingreso permitido.' : 'Ingreso rechazado.'),
        reason: attendanceReasonMap[data?.resultado],
        student: data?.alumno ? {
            id: data.alumno.id ? String(data.alumno.id) : '',
            name: fullName || '-',
            dni: data.alumno.dni || '',
        } : undefined,
        attendance: data?.asistencia ? {
            id: String(data.asistencia.id),
            date: data.asistencia.fechaIngreso,
            method: normalizeAttendanceMethod(data.asistencia.metodo),
        } : undefined,
    };
};

const mapAttendanceHistoryItem = item => {
    const fullName = [item?.User?.nombre, item?.User?.apellido].filter(Boolean).join(' ');

    return {
        id: String(item?.ID_Asistencia),
        student: item?.User ? {
            id: item?.ID_Usuario ? String(item.ID_Usuario) : '',
            name: fullName || '-',
            dni: item.User.dni || '',
        } : undefined,
        date: item?.fechaIngreso,
        method: normalizeAttendanceMethod(item?.metodo),
        status: item?.permitido ? ATTENDANCE_STATUS.ALLOWED : ATTENDANCE_STATUS.REJECTED,
        reason: attendanceReasonMap[item?.resultado],
        rejectionReason: item?.permitido ? '' : item?.motivo,
        plan: item?.Cuota?.planNombreSnapshot
            ? { name: item.Cuota.planNombreSnapshot }
            : undefined,
    };
};

const getApiErrorData = error => {
    if (error?.response?.data) return error.response.data;
    return null;
};

// El backend explica el motivo del error en `message`. El texto que se pasa como respaldo
// sólo se usa cuando no hubo respuesta del servidor (sin conexión, timeout): si lo
// devolviéramos siempre, el usuario nunca vería el motivo real.
const getApiErrorMessage = (error, fallback) => (
    error?.response?.data?.message || error?.response?.data?.error || fallback
);

// Clases
const getClases = async () => {
    try {
        const response = await apiClient.get(`/clase/horario`);
        return response.data;
    } catch (err) {
        throw new Error(getApiErrorMessage(err, "No pudimos cargar las clases. Revisá tu conexión e intentá de nuevo."));
    }
};

// Disponibilidad de cupos de un horario para una fecha concreta (ISO sin zona, ej: "2026-07-27T11:00:00")
const getHorarioCupos = async (idHorario, fechaISO) => {
    try {
        const response = await apiClient.get(`/clase/horario/${idHorario}/cupos`, {
            params: { fecha: fechaISO },
        });
        return response.data;
    } catch (err) {
        throw new Error(getApiErrorMessage(err, "No pudimos cargar los lugares disponibles. Revisá tu conexión e intentá de nuevo."));
    }
};

// Turnos
const getTurnos = async (filters = {}) => {
    try {
        const params = {};
        if (filters.fechaDesde) params.fechaDesde = filters.fechaDesde;
        if (filters.fechaHasta) params.fechaHasta = filters.fechaHasta;

        const response = await apiClient.get(`/turnos`, { params });
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar los turnos. Revisá tu conexión e intentá de nuevo."));
    }
}

const getTurnosUsuario = async (usuarioId) => {
    try {
        const response = await apiClient.get(isCurrentUser(usuarioId) ? '/turnos/me' : `/turnos/usuario/${usuarioId}`)
        return response.data.turnos;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar tus turnos. Revisá tu conexión e intentá de nuevo."));
    }
}

const getTurnoById = async (id) => {
    try {
        const response = await apiClient.get(`/turnos/${id}`);
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar el turno. Revisá tu conexión e intentá de nuevo."));
    }
}
// services/apiService.js
const postTurno = async (body) => {
    try {
        const response = await apiClient.post("/turnos", body);
        return response.data;
    } catch (error) {
        const apiMsg = error.response?.data?.message;
        throw new Error(apiMsg || "No pudimos agendar el turno. Revisá tu conexión e intentá de nuevo.");
    }
};


// Borrado FÍSICO (solo admin): elimina definitivamente un turno AUSENTE/CANCELADO
const deleteTurnoFisico = async (id) => {
    try {
        const response = await apiClient.delete(`/turnos/${id}/fisico`);
        return response.data;
    } catch (error) {
        const apiMsg = error.response?.data?.message;
        throw new Error(apiMsg || 'No se pudo eliminar el turno.');
    }
};

const deleteTurno = async (id) => {
    try {
        const response = await apiClient.delete(`/turnos/${id}`);
        return response.data
    } catch (error) {
        const apiMsg = error.response?.data?.message;
        throw new Error(apiMsg || "No pudimos cancelar el turno. Revisá tu conexión e intentá de nuevo.")
    }
}

// Rutinas
const getRutinas = async () => {
    try {
        const response = await apiClient.get("/rutinas");
        return response.data
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar las rutinas. Revisá tu conexión e intentá de nuevo."));
    }
}

const getRutinaById = async (rutinaId) => {
    try {
        const response = await apiClient.get(`/rutinas/${rutinaId}`);
        return response.data.rutina;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar la rutina. Revisá tu conexión e intentá de nuevo."));
    }
}

const getUserRutinas = async (id) => {
    try {
        const response = await apiClient.get(isCurrentUser(id) ? '/rutinas/me' : `/rutinas/usuario/${id}`);
        return response.data
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar tus rutinas. Revisá tu conexión e intentá de nuevo."));
    }
}

const createRutina = async (data) => {
    try {
        const response = await apiClient.post("/rutinas", data);
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos crear la rutina. Revisá tu conexión e intentá de nuevo."));
    }
};

const createRutinaSimple = async (data) => {
    try {
        const response = await apiClient.post("/rutinas/simple", data);
        return response.data;
    } catch (error) {
        throw new Error(error.response?.data?.message || "No pudimos crear la rutina. Revisá tu conexión e intentá de nuevo.");
    }
};

const editRutina = async (idRutina, data) => {
    try {
        const response = await apiClient.put(`/rutinas/${idRutina}`, data);
        return response.data
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos guardar la rutina. Revisá tu conexión e intentá de nuevo."));
    }
}

const deleteRutina = async (id) => {
    try {
        const response = await apiClient.delete(`/rutinas/${id}`);
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos eliminar la rutina. Revisá tu conexión e intentá de nuevo."));
    }
}

const getRutinasAsignadas = async ({ page = 1, take = 6, grupoId, usuarioId, asignadasPorMi } = {}) => {
    try {
        const params = { page, take };
        if (grupoId) params.grupoId = grupoId;
        if (usuarioId) params.usuarioId = usuarioId;
        if (asignadasPorMi) params.asignadasPorMi = true;
        const response = await apiClient.get("/rutinas/asignadas", { params });
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar las rutinas asignadas. Revisá tu conexión e intentá de nuevo."));
    }
}

const getRutinasEntrenadores = async (idEntrenador) => {
    try {
        const response = await apiClient.get(`/rutinas/entrenador/${idEntrenador}`)
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar las rutinas del entrenador. Revisá tu conexión e intentá de nuevo."));
    }
}

const getRutinasAdmins = async () => {
    try {
        const response = await apiClient.get(`/rutinas/admins`)
        return response.data;
    } catch (error) {
        const apiMessage = error.response?.data?.message;
        if (error.response?.status === 404 && apiMessage === 'No se encontraron rutinas creadas por admins') {
            return { rutinas: [] };
        }

        throw new Error(getApiErrorMessage(error, "No pudimos cargar las rutinas. Revisá tu conexión e intentá de nuevo."));
    }
}

// Grupos de usuarios
const getGruposUsuarios = async () => {
    try {
        const response = await apiClient.get('/grupos-usuarios');
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar los grupos. Revisá tu conexión e intentá de nuevo."));
    }
}

const getGrupoUsuarioById = async (id) => {
    try {
        const response = await apiClient.get(`/grupos-usuarios/${id}`);
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar el grupo. Revisá tu conexión e intentá de nuevo."));
    }
}

const createGrupoUsuario = async (body) => {
    try {
        const response = await apiClient.post('/grupos-usuarios', body);
        return response.data;
    } catch (error) {
        throw new Error(error.response?.data?.message || "No pudimos crear el grupo. Revisá tu conexión e intentá de nuevo.");
    }
}

const updateGrupoUsuario = async (id, body) => {
    try {
        const response = await apiClient.put(`/grupos-usuarios/${id}`, body);
        return response.data;
    } catch (error) {
        throw new Error(error.response?.data?.message || "No pudimos guardar el grupo. Revisá tu conexión e intentá de nuevo.");
    }
}

const deleteGrupoUsuario = async (id) => {
    try {
        const response = await apiClient.delete(`/grupos-usuarios/${id}`);
        return response.data;
    } catch (error) {
        throw new Error(error.response?.data?.message || "No pudimos eliminar el grupo. Revisá tu conexión e intentá de nuevo.");
    }
}

/* TRAINERes */
const getEntrenadores = async () => {
    try {
        const response = await apiClient.get('/usuarios/entrenadores');
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar los entrenadores. Revisá tu conexión e intentá de nuevo."));
    }
};

const addEntrenadorToClase = async (idClase, idEntrenador) => {
    try {
        const response = await apiClient.post(`/clase/${idClase}/entrenador/${idEntrenador}`)
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos asignar el entrenador a la clase. Revisá tu conexión e intentá de nuevo."));
    }
}

const removeEntrenadorFromClase = async (idClase, idEntrenador) => {
    try {
        const response = await apiClient.delete(`/clase/${idClase}/entrenador/${idEntrenador}`)
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos quitar el entrenador de la clase. Revisá tu conexión e intentá de nuevo."));
    }
}

const getAllUsuarios = async ({ page = 1, take = 15, role, estado, search, nombre, apellido, email, dni, planId, sinPlan } = {}) => {
    try {
        const params = { page, take };
        if (role) params.role = role;
        if (estado !== undefined) params.estado = estado;
        if (search?.trim()) params.search = search.trim();
        if (nombre?.trim()) params.nombre = nombre.trim();
        if (apellido?.trim()) params.apellido = apellido.trim();
        if (email?.trim()) params.email = email.trim();
        if (dni?.trim()) params.dni = dni.trim();
        if (planId) params.planId = planId;
        if (sinPlan) params.sinPlan = true;

        const response = await apiClient('/usuarios', {
            params,
        });
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar los usuarios. Revisá tu conexión e intentá de nuevo."));
    }
};

const getUsuariosStats = async () => {
    try {
        const response = await apiClient.get('/usuarios/stats');
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar las estadísticas de usuarios. Revisá tu conexión e intentá de nuevo."));
    }
};


const getUserById = async (id) => {
    try {
        const response = await apiClient.get(isCurrentUser(id) ? '/usuarios/me' : `/usuarios/${id}`);
        return response.data
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar el usuario. Revisá tu conexión e intentá de nuevo."));
    }
}

const updateUserById = async (id, body) => {
    try {
        const response = await apiClient.put(`/usuarios/${id}`, body);
        return response.data
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos guardar los cambios del usuario. Revisá tu conexión e intentá de nuevo."));
    }
}

const updateUserHealthById = async (id, body) => {
    try {
        const response = await apiClient.put(`/usuarios/${id}/salud`, body);
        return response.data;
    } catch (error) {
        throw new Error(error.response?.data?.message || "No pudimos guardar la ficha médica. Revisá tu conexión e intentá de nuevo.");
    }
}

const getUsuariosAdmins = async () => {
    try {
        const response = await apiClient.get(`/usuarios/admins`);
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar los administradores. Revisá tu conexión e intentá de nuevo."));
    }
}

// Contraseñas
const forgotPassword = async (slug, body) => {
    try {
        const response = await authClient.post(`/auth/tenants/${encodeURIComponent(slug)}/forgot-password`, body);
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos enviar el mail de recuperación. Revisá tu conexión e intentá de nuevo."));
    }
}

const resetPassword = async (body) => {
    try {
        const response = await apiClient.post('/auth/reset-password', body);
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cambiar la contraseña. Revisá tu conexión e intentá de nuevo."));
    }
}

const changePassword = async (body) => {
    try {
        const response = await apiClient.put("/auth/change-password", body);
        return response.data;
    } catch (error) {
        return error
    }
}

// Medicion resultado
const getEjerciciosResultados = async () => {
    try {
        const response = await apiClient.get('/ejercicios-resultados');
        return response.data;
    } catch (err) {
        throw new Error(getApiErrorMessage(err, "No pudimos cargar los ejercicios y resultados. Revisá tu conexión e intentá de nuevo."));
    }
}

const getEjercicioResultado = async (id) => {
    try {
        const response = await apiClient.get(`/ejercicios-resultados/${id}`);
        return response.data;
    } catch (err) {
        throw new Error(getApiErrorMessage(err, "No pudimos cargar el ejercicio. Revisá tu conexión e intentá de nuevo."));
    }
}

const getEjerciciosResultadosUsuario = async (usuarioId) => {
    try {
        const response = await apiClient.get(isCurrentUser(usuarioId) ? '/ejercicios-resultados/me' : `/ejercicios-resultados/usuario/${usuarioId}`);
        return response.data.ejercicios;
    } catch (err) {
        throw new Error(getApiErrorMessage(err, "No pudimos cargar tus ejercicios y resultados. Revisá tu conexión e intentá de nuevo."));
    }
}

const deleteEjerciciosResultados = async (id) => {
    try {
        const response = await apiClient.delete(`/historicoEjercicio/${id}`);
        return response.data;
    } catch (err) {
        throw new Error(getApiErrorMessage(err, "No pudimos eliminar el resultado. Revisá tu conexión e intentá de nuevo."));
    }
}

const putEjercicioResultado = async (id, body) => {
    try {
        const response = await apiClient.put(`/historicoEjercicio/${id}`, body);
        return response.data;
    } catch (err) {
        throw new Error(getApiErrorMessage(err, "No pudimos guardar el resultado. Revisá tu conexión e intentá de nuevo."));
    }
}

// Ejercicio
const postEjercicio = async (body) => {
    try {
        const response = await apiClient.post(`/ejercicios-resultados`, body);
        return response;
    } catch (err) {
        throw new Error(getApiErrorMessage(err, "No pudimos guardar el ejercicio. Revisá tu conexión e intentá de nuevo."));
    }
}

const postEjercicioResultado = async (body) => {
    try {
        const response = await apiClient.post("/historicoEjercicio", body);
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos guardar el resultado. Revisá tu conexión e intentá de nuevo."));
    }
}

const deleteEjercicio = async (ejercicioId) => {
    try {
        const response = await apiClient.delete(`/ejercicios-resultados/${ejercicioId}`);
        return response.data;
    } catch (err) {
        throw new Error(getApiErrorMessage(err, "No pudimos eliminar el ejercicio. Revisá tu conexión e intentá de nuevo."));
    }
}

// Admin dashboard
const getKPIs = async () => {
    try {
        const response = await apiClient.get("/admin/dashboard");
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar las estadísticas. Revisá tu conexión e intentá de nuevo."));
    }
}

const setSetupGuideDismissed = async (dismissed) => {
    try {
        const response = await apiClient.patch('/admin/setup-guide/preference', { dismissed });
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, 'No pudimos actualizar la guía de inicio.'));
    }
}

const completeSetupGuide = async () => {
    try {
        const response = await apiClient.post('/admin/setup-guide/complete');
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, 'No pudimos completar la guía de inicio.'));
    }
}

const getChurnRisk = async ({ page = 1, take = 20, riskLevel = '', search = '' } = {}) => {
    try {
        const params = { page, take };
        if (riskLevel) params.riskLevel = riskLevel;
        if (search?.trim()) params.search = search.trim();

        const response = await apiClient.get("/admin/churn-risk", { params });
        return response.data;
    } catch (error) {
        const apiMsg = error.response?.data?.message;
        throw new Error(apiMsg || "No pudimos cargar el predictor de bajas. Revisá tu conexión e intentá de nuevo.");
    }
}

const sendChurnContactEmail = async ({ ID_Usuario, asunto, mensaje, plantilla }) => {
    try {
        const response = await apiClient.post("/admin/churn-risk/contact", { ID_Usuario, asunto, mensaje, plantilla });
        return response.data;
    } catch (error) {
        const apiMsg = error.response?.data?.message;
        throw new Error(apiMsg || "No se pudo enviar el mail.");
    }
}

// Asistente IA
const getAiHome = async () => {
    try { return (await apiClient.get('/ai/home')).data; }
    catch (error) { throw new Error(getApiErrorMessage(error, 'No pudimos cargar el inicio inteligente.')); }
};

const getAiConversations = async ({ page = 1, take = 20 } = {}) => {
    try { return (await apiClient.get('/ai/conversations', { params: { page, take } })).data; }
    catch (error) { throw new Error(getApiErrorMessage(error, 'No pudimos cargar tus conversaciones.')); }
};

const createAiConversation = async () => {
    try { return (await apiClient.post('/ai/conversations')).data; }
    catch (error) { throw new Error(getApiErrorMessage(error, 'No pudimos crear la conversación.')); }
};

const getAiConversation = async id => {
    try { return (await apiClient.get(`/ai/conversations/${id}`)).data; }
    catch (error) { throw new Error(getApiErrorMessage(error, 'No pudimos cargar la conversación.')); }
};

const deleteAiConversation = async id => {
    try { await apiClient.delete(`/ai/conversations/${id}`); }
    catch (error) { throw new Error(getApiErrorMessage(error, 'No pudimos eliminar la conversación.')); }
};

const getAiRoutineDraft = async messageId => {
    try { return (await apiClient.get(`/ai/drafts/${messageId}`)).data; }
    catch (error) { throw new Error(getApiErrorMessage(error, 'No pudimos cargar el borrador de rutina.')); }
};

const createAiRoutineDraft = async messageId => {
    try { return (await apiClient.post(`/ai/drafts/${messageId}/create`)).data; }
    catch (error) { throw new Error(getApiErrorMessage(error, 'No pudimos crear y asignar la rutina.')); }
};

const streamAiMessage = async ({ conversationId, content, signal, onEvent }) => {
    const response = await fetch(`${CLIENT_SETUP.apiUrl}/ai/conversations/${conversationId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('token') || ''}` },
        body: JSON.stringify({ content }), signal,
    });
    if (!response.ok || !response.body) {
        let message = 'No pudimos consultar la IA.';
        try { message = (await response.json())?.message || message; } catch { /* respuesta sin JSON */ }
        throw new Error(message);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const dispatch = frame => {
        let event = 'message';
        let data = null;
        frame.split('\n').forEach(line => {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            if (line.startsWith('data:')) {
                try { data = JSON.parse(line.slice(5).trim()); } catch { data = null; }
            }
        });
        if (data !== null) onEvent?.(event, data);
    };
    while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';
        frames.filter(Boolean).forEach(dispatch);
        if (done) break;
    }
    if (buffer.trim()) dispatch(buffer);
};

// Admin planes
const getPlanes = async () => {
    try {
        const response = await apiClient.get("/planes");
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar los planes. Revisá tu conexión e intentá de nuevo."));
    }
}

const postPlanes = async (body) => {
    try {
        const response = await apiClient.post("/planes", body);
        return response;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos crear el plan. Revisá tu conexión e intentá de nuevo."));
    }
}

const deletePlanes = async (id) => {
    try {
        const response = await apiClient.delete(`/planes/${id}`);
        return response;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos eliminar el plan. Revisá tu conexión e intentá de nuevo."));
    }
}

const putPlanes = async (id, body) => {
    try {
        const response = await apiClient.put(`/planes/${id}`, body)
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos guardar el plan. Revisá tu conexión e intentá de nuevo."));
    }
}

// Cuotas
const postCuotasMasivas = async (body) => {
    try {
        const response = await apiClient.post("cuotas/generate-cuotas", body);
        return response;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos generar las cuotas. Revisá tu conexión e intentá de nuevo."));
    }
}

const postValidarTurnosFijos = async (body) => {
    try {
        const response = await apiClient.post("cuotas/validate-turnos-fijos", body);
        return response;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos validar los turnos fijos. Revisá tu conexión e intentá de nuevo."));
    }
}

// Generación masiva por lotes (paso 1: valida cupos globales y devuelve los IDs pendientes).
// No envolvemos el error: re-lanzamos el de axios para que el orquestador lea err.response.
const prepararCuotasMasivas = async (body) => {
    const response = await apiClient.post("cuotas/generate-cuotas/preparar", body);
    return response.data;
}

// Generación masiva por lotes (paso 2: procesa un chunk de IDs en una transacción corta).
const generarCuotasLote = async (body) => {
    const response = await apiClient.post("cuotas/generate-cuotas/lote", body);
    return response.data;
}

const getCuotaManualPreview = async (idUsuario, mes) => {
    const response = await apiClient.get(`cuotas/usuario/${idUsuario}/preview`, {
        params: { mes },
    });
    return response.data;
}

const prepararCuotaUsuarioLotes = async (idUsuario, body) => {
    const response = await apiClient.post(`cuotas/usuario/${idUsuario}/preparar-lotes`, body);
    return response.data;
}

const generarTurnosCuotaUsuarioLote = async (idUsuario, body) => {
    const response = await apiClient.post(`cuotas/usuario/${idUsuario}/turnos-fijos/lote`, body);
    return response.data;
}

const regenerateTurnosFijosUsuario = async (idUsuario) => {
    try {
        const response = await apiClient.post(`cuotas/usuario/${idUsuario}/regenerate-turnos-fijos`);
        return response.data;
    } catch (error) {
        const apiMsg = error?.response?.data?.message;
        throw new Error(apiMsg || "No pudimos regenerar los turnos fijos. Revisá tu conexión e intentá de nuevo.");
    }
}

const getCuotasUsuario = async (id) => {
    try {
        const response = await apiClient.get(isCurrentUser(id) ? 'cuotas/me' : `cuotas/usuario/${id}/cuotas`);
        return response;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar tus cuotas. Revisá tu conexión e intentá de nuevo."));
    }
}

const getCuotasReminder = async (idUsuario) => {
    try {
        const response = await apiClient.get(isCurrentUser(idUsuario) ? '/cuotas/me/reminder' : `/cuotas/reminder/${idUsuario}`);
        return response.data;
    } catch (error) {
        const apiMsg = error?.response?.data?.message;
        throw new Error(apiMsg || "No pudimos cargar tus recordatorios de cuotas. Revisá tu conexión e intentá de nuevo.");
    }
}

// Gastos (Salidas de dinero)
const getGastos = async ({ page = 1, categoria, mes, fechaDesde, fechaHasta } = {}) => {
    try {
        const params = { page };
        if (categoria) params.categoria = categoria;
        if (mes) params.mes = mes;
        if (fechaDesde) params.fechaDesde = fechaDesde;
        if (fechaHasta) params.fechaHasta = fechaHasta;
        const response = await apiClient.get('/gastos', { params });
        return response.data; // { meta, data }
    } catch (error) {
        const apiMsg = error?.response?.data?.message;
        throw new Error(apiMsg || 'No se pudieron cargar los gastos.');
    }
}

const createGasto = async (payload) => {
    try {
        const response = await apiClient.post('/gastos', payload);
        return response.data;
    } catch (error) {
        const apiMsg = error?.response?.data?.message;
        throw new Error(apiMsg || 'No se pudo crear el gasto.');
    }
}

const updateGasto = async (id, payload) => {
    try {
        const response = await apiClient.put(`/gastos/${id}`, payload);
        return response.data;
    } catch (error) {
        const apiMsg = error?.response?.data?.message;
        throw new Error(apiMsg || 'No se pudo actualizar el gasto.');
    }
}

const deleteGasto = async (id) => {
    try {
        const response = await apiClient.delete(`/gastos/${id}`);
        return response.data;
    } catch (error) {
        const apiMsg = error?.response?.data?.message;
        throw new Error(apiMsg || 'No se pudo eliminar el gasto.');
    }
}

// Asistencias
const registerAttendance = async ({ dni, method = 'DNI', kioskToken = null, tenantSlug = null }) => {
    try {
        const isPublicTenantCheckIn = Boolean(tenantSlug);
        const client = kioskToken || isPublicTenantCheckIn ? authClient : apiClient;
        const path = kioskToken
            ? '/usuarios/asistencias/kiosk/registrar'
            : isPublicTenantCheckIn
                ? `/usuarios/asistencias/public/${encodeURIComponent(tenantSlug)}/registrar`
                : '/usuarios/asistencias/registrar';
        const response = await client.post(path, {
            dni,
            metodo: method,
        }, kioskToken ? { headers: { 'X-Kiosk-Token': kioskToken } } : undefined);
        return mapCheckInResponse(response.data);
    } catch (error) {
        const apiData = getApiErrorData(error);
        if (apiData) {
            return mapCheckInResponse(apiData);
        }
        throw new Error(error.message || 'No se pudo registrar la asistencia');
    }
}

const getTenantBranding = async slug => {
    try {
        const response = await authClient.get(`/auth/tenants/${encodeURIComponent(slug)}/branding`);
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, 'No pudimos identificar el gimnasio.'));
    }
};

const getAttendances = async (filters = {}, { page = 1, take = 20 } = {}) => {
    try {
        const params = {
            page,
            limit: take,
        };

        if (filters.dni?.trim()) {
            params.dni = filters.dni.trim();
        }
        if (filters.student?.trim()) {
            params.student = filters.student.trim();
        }
        if (filters.method?.trim()) {
            params.metodo = filters.method.trim().toUpperCase();
        }
        if (filters.fromDate) {
            params.fechaInicio = filters.fromDate;
        }
        if (filters.toDate) {
            params.fechaFin = `${filters.toDate}T23:59:59`;
        }
        if (filters.status === ATTENDANCE_STATUS.ALLOWED) {
            params.permitido = true;
        }
        if (filters.status === ATTENDANCE_STATUS.REJECTED) {
            params.permitido = false;
        }

        const response = await apiClient.get('/usuarios/asistencias/historial', { params });
        const data = Array.isArray(response.data?.data) ? response.data.data : [];

        return {
            items: data.map(mapAttendanceHistoryItem),
            pagination: response.data?.pagination || { total: data.length, pages: 1, page, limit: take },
        };
    } catch (error) {
        const apiMsg = error.response?.data?.message;
        throw new Error(apiMsg || 'No se pudieron cargar las asistencias.');
    }
}

const getMyAttendances = async () => {
    try {
        const response = await apiClient.get('/usuarios/asistencias/mis-asistencias');
        const data = Array.isArray(response.data?.data) ? response.data.data : [];

        return {
            summary: response.data?.summary || null,
            attendances: data.map(mapAttendanceHistoryItem),
        };
    } catch (error) {
        const apiMsg = error.response?.data?.message;
        throw new Error(apiMsg || 'No se pudieron cargar tus asistencias.');
    }
}

const getKioskCredentials = async () => {
    const response = await apiClient.get('/tenant/kiosks');
    return response.data.kiosks;
};

const createKioskCredential = async (label) => {
    const response = await apiClient.post('/tenant/kiosks', { label });
    return response.data;
};

const revokeKioskCredential = async (id) => {
    await apiClient.delete(`/tenant/kiosks/${id}`);
};

const rotateKioskCredential = async id => {
    const response = await apiClient.post(`/tenant/kiosks/${id}/rotate`);
    return response.data;
};

const updateTenantSettings = async settings => {
    const response = await apiClient.patch('/tenant/settings', settings);
    return response.data.settings;
};

const updateTenantProfile = async profile => {
    const response = await apiClient.patch('/tenant/profile', profile);
    return response.data;
};

// Cobro de cuotas con Mercado Pago (ver gymhour-backend/MERCADOPAGO.md).
// Los errores conservan el código del backend (PAGO_EN_CURSO, DEBITOS_ACTIVOS, etc.).
const paymentsRequest = async (request, fallback) => {
    try {
        return (await request()).data;
    } catch (error) {
        const data = error?.response?.data || {};
        const failure = new Error(data.message || fallback);
        failure.code = data.code;
        failure.status = error?.response?.status;
        failure.details = data;
        throw failure;
    }
};

const getMercadoPagoConnection = () => paymentsRequest(() => apiClient.get('/pagos/mercadopago'), 'No pudimos cargar la conexión con Mercado Pago.');
const connectMercadoPago = () => paymentsRequest(() => apiClient.post('/pagos/mercadopago/conectar'), 'No pudimos iniciar la conexión con Mercado Pago.');
const disconnectMercadoPago = (cancelarDebitos = false) => paymentsRequest(
    () => apiClient.delete('/pagos/mercadopago', { params: cancelarDebitos ? { cancelarDebitos: true } : {} }),
    'No pudimos desconectar Mercado Pago.');
const getPaymentAlerts = () => paymentsRequest(() => apiClient.get('/pagos/avisos'), 'No pudimos cargar los avisos de Mercado Pago.');
const reviewPaymentAlert = id => paymentsRequest(() => apiClient.post(`/pagos/avisos/${encodeURIComponent(id)}/revisado`), 'No pudimos marcar el aviso.');
const getAutomaticDebits = () => paymentsRequest(() => apiClient.get('/pagos/debitos'), 'No pudimos cargar los débitos automáticos.');
const verifyAutomaticDebit = id => paymentsRequest(
    () => apiClient.post(`/pagos/debitos/${encodeURIComponent(id)}/verificar`), 'No pudimos verificar los cobros del débito automático.');
const cancelAutomaticDebit = (id, motivo) => paymentsRequest(
    () => apiClient.post(`/pagos/debitos/${encodeURIComponent(id)}/cancelar`, { motivo }), 'No pudimos cancelar el débito automático.');
const getMyPaymentState = () => paymentsRequest(() => apiClient.get('/pagos/mi-estado'), 'No pudimos cargar el estado de tus pagos.');
const startCuotaCheckout = cuotaId => paymentsRequest(() => apiClient.post(`/pagos/cuotas/${cuotaId}/checkout`), 'No pudimos iniciar el pago.');
const verifyPaymentAttempt = ref => paymentsRequest(() => apiClient.post(`/pagos/intentos/${encodeURIComponent(ref)}/verificar`), 'No pudimos verificar el pago.');
const adhereAutomaticDebit = email => paymentsRequest(() => apiClient.post('/pagos/debito', { email }), 'No pudimos crear el débito automático.');
const verifyMyAutomaticDebit = () => paymentsRequest(() => apiClient.post('/pagos/debito/verificar'), 'No pudimos verificar el débito automático.');
const cancelMyAutomaticDebit = motivo => paymentsRequest(() => apiClient.post('/pagos/debito/cancelar', { motivo }), 'No pudimos dar de baja el débito automático.');
// Comprobante de una cuota pagada (socio: las suyas; admin: las del gimnasio). Se envía al email del socio.
const getFeeReceipt = cuotaId => paymentsRequest(() => apiClient.get(`/cuotas/${cuotaId}/comprobante`), 'No pudimos cargar el comprobante.');
const sendFeeReceipt = cuotaId => paymentsRequest(() => apiClient.post(`/cuotas/${cuotaId}/comprobante/enviar`), 'No pudimos enviar el comprobante.');


// Ejercicios
const getEjercicios = async () => {
    try {
        const response = await apiClient.get("/ejercicios");
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar los ejercicios. Revisá tu conexión e intentá de nuevo."));
    }
}

// Ejercicios
const getEjercicioById = async (id) => {
    try {
        const response = await apiClient.get(`/ejercicios/${id}`);
        return response;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos cargar el ejercicio. Revisá tu conexión e intentá de nuevo."));
    }
}

const postEjercicios = async (body) => {
    try {
        const response = await apiClient.post("/ejercicios", body);
        return response;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos crear el ejercicio. Revisá tu conexión e intentá de nuevo."));
    }
}

const deleteEjercicios = async (id) => {
    try {
        const response = await apiClient.delete(`/ejercicios/${id}`);
        return response;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos eliminar el ejercicio. Revisá tu conexión e intentá de nuevo."));
    }
}

const putEjercicios = async (id, body) => {
    try {
        const response = await apiClient.put(`/ejercicios/${id}`, body)
        return response.data;
    } catch (error) {
        throw new Error(getApiErrorMessage(error, "No pudimos guardar el ejercicio. Revisá tu conexión e intentá de nuevo."));
    }
}

// Helpers
export async function fetchAllClientsActive(apiService, { take = 100 } = {}) {
    let page = 1;
    let totalPages = 1;

    const byId = new Map();

    do {
        const resp = await apiService.getAllUsuarios({ page, take });
        const data = Array.isArray(resp?.data) ? resp.data : [];

        // Filtrar solo clientes activos
        data.forEach(u => {
            const isSTUDENT = String(u?.role ?? '').toUpperCase() === 'STUDENT';
            const isActivo = u?.estado === true;
            if (isSTUDENT && isActivo) {
                byId.set(u.ID_Usuario, u);
            }
        });

        totalPages = Number(resp?.meta?.totalPages || 1);
        page += 1;
    } while (page <= totalPages);

    return Array.from(byId.values());
}

export default {
    // Clases
    getClases,
    getHorarioCupos,
    // Turnos
    getTurnos,
    getTurnosUsuario,
    getTurnoById,
    postTurno,
    deleteTurno,
    deleteTurnoFisico,
    // Rutinas
    getRutinas,
    getRutinaById,
    getUserRutinas,
    createRutina,
    createRutinaSimple,
    editRutina,
    deleteRutina,
    getRutinasEntrenadores,
    getRutinasAdmins,
    getRutinasAsignadas,
    getGruposUsuarios,
    getGrupoUsuarioById,
    createGrupoUsuario,
    updateGrupoUsuario,
    deleteGrupoUsuario,
    // TRAINERes
    getEntrenadores,
    addEntrenadorToClase,
    removeEntrenadorFromClase,
    // Usuario
    getAllUsuarios,
    getUsuariosStats,
    getUserById,
    updateUserById,
    updateUserHealthById,
    getUsuariosAdmins,
    // Contraseña
    forgotPassword,
    resetPassword,
    changePassword,
    // Medicion resultado
    getEjerciciosResultados,
    getEjercicioResultado,
    getEjerciciosResultadosUsuario,
    deleteEjerciciosResultados,
    putEjercicioResultado,
    postEjercicio,
    deleteEjercicio,
    postEjercicioResultado,
    // Admin dashboard
    getKPIs,
    setSetupGuideDismissed,
    completeSetupGuide,
    getChurnRisk,
    sendChurnContactEmail,
    getAiHome,
    getAiConversations,
    createAiConversation,
    getAiConversation,
    deleteAiConversation,
    getAiRoutineDraft,
    createAiRoutineDraft,
    streamAiMessage,
    // Planes
    getPlanes,
    postPlanes,
    deletePlanes,
    putPlanes,
    // Cuotas
    getCuotasUsuario,
    postCuotasMasivas,
    prepararCuotasMasivas,
    generarCuotasLote,
    getCuotaManualPreview,
    prepararCuotaUsuarioLotes,
    generarTurnosCuotaUsuarioLote,
    postValidarTurnosFijos,
    regenerateTurnosFijosUsuario,
    getCuotasReminder,
    // Gastos
    getGastos,
    createGasto,
    updateGasto,
    deleteGasto,
    // Asistencias
    getTenantBranding,
    registerAttendance,
    getAttendances,
    getMyAttendances,
    getKioskCredentials,
    createKioskCredential,
    revokeKioskCredential,
    rotateKioskCredential,
    updateTenantSettings,
    updateTenantProfile,
    // Cobros con Mercado Pago
    getMercadoPagoConnection,
    connectMercadoPago,
    disconnectMercadoPago,
    getPaymentAlerts,
    reviewPaymentAlert,
    getAutomaticDebits,
    verifyAutomaticDebit,
    cancelAutomaticDebit,
    getMyPaymentState,
    startCuotaCheckout,
    verifyPaymentAttempt,
    adhereAutomaticDebit,
    verifyMyAutomaticDebit,
    cancelMyAutomaticDebit,
    getFeeReceipt,
    sendFeeReceipt,
    // Ejercicios
    getEjercicios,
    getEjercicioById,
    postEjercicios,
    putEjercicios,
    deleteEjercicios,
    // Helpers
    fetchAllClientsActive
};
