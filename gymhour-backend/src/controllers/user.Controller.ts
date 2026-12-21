import { Prisma } from '@prisma/client';
import { respondUnexpected } from "../services/apiError.service.js";
import bcrypt from 'bcrypt';
import { Request, Response } from "express";
import prisma from "../models/Prisma.js";
import { getArgentinaDate, resolveSlots } from "../services/accessRules.service.js";
import { deleteImage, getImageUrl, getMedicalRecordUrl, uploadImageBuffer } from "../services/cloudinary.service.js";
import { sendWelcomeEmail } from "../services/email.service.js";
import { hashPassword } from "../services/password.service.js";
import { isForbiddenSelfRoleChange } from "../services/userRole.service.js";
import { feeDateString, feeNextDay, feePeriod, parseFeeDate } from '../services/feeDates.service.js';
import { buildImportedFeeCycle, localFeeToday } from '../services/feeCycle.service.js';
import { cancelDebitForUser, onUserPlanChange } from '../services/automaticDebit.service.js';
import { trackMembersLoaded } from '../services/metaEvents.service.js';

// Si el socio tiene débito automático, se da de baja en Mercado Pago antes de la baja o la eliminación
// en Gymhour. Si Mercado Pago no lo confirma, no se sigue: el socio no puede quedar con un débito activo.
const cancelMemberDebit = async (req: Request, res: Response, userId: number, reason: string): Promise<boolean> => {
    try {
        await cancelDebitForUser(req.tenant!.id, userId, { by: `Admin · ${req.user!.email}`, reason });
        return true;
    } catch (error) {
        console.error('[mercadopago] no se pudo cancelar el débito del socio', userId, error);
        const reconnect = ['MP_RECONNECT_REQUIRED', 'MP_NOT_CONNECTED'].includes((error as { code?: string })?.code ?? '');
        res.status(502).json({ message: reconnect
            ? 'El socio tiene débito automático y la conexión con Mercado Pago necesita reconectarse. Reconectala en Configuración para poder darlo de baja.'
            : 'No pudimos dar de baja el débito automático del socio en Mercado Pago. Probá de nuevo en unos minutos.' });
        return false;
    }
};

// Parsea la fecha de cumpleaños del import masivo. Acepta DD/MM/AAAA (formato del Excel) e ISO AAAA-MM-DD.
// Devuelve { date } (mediodía UTC para evitar drift de día), { date: null } si viene vacío, o { error }.
const parseFechaImport = (value: unknown): { date: Date | null } | { error: string } => {
    const raw = String(value ?? '').trim();
    if (!raw) return { date: null };

    let y: number, mo: number, d: number;
    let m: RegExpMatchArray | null;
    if ((m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) {
        // DD/MM/AAAA
        d = Number(m[1]); mo = Number(m[2]); y = Number(m[3]);
    } else if ((m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) {
        // AAAA-MM-DD (ISO)
        y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]);
    } else {
        return { error: 'Formato inválido. Usá DD/MM/AAAA (ej: 15/10/1999)' };
    }

    if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1900 || y > 2100) {
        return { error: 'Fecha fuera de rango. Usá DD/MM/AAAA (ej: 15/10/1999)' };
    }
    const date = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0));
    // Verifica que la fecha exista realmente (rechaza 31/02, 30/02, etc.)
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) {
        return { error: 'Fecha inexistente. Usá DD/MM/AAAA (ej: 15/10/1999)' };
    }
    return { date };
};

const parseImportPlanId = (value: unknown): { planId: number | null } | { error: string } => {
    const raw = String(value ?? '').trim();
    if (!raw) return { planId: null };

    const planId = Number(raw);
    if (!Number.isInteger(planId) || planId < 1) {
        return { error: 'ID_Plan debe ser un entero positivo' };
    }
    return { planId };
};

const parseCuotaPagaImport = (value: unknown): { paid: boolean } | { error: string } => {
    const raw = String(value ?? '').trim().toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    if (!raw || raw === 'NO') return { paid: false };
    if (raw === 'SI') return { paid: true };
    return { error: 'Usá SI o NO' };
};

// Las fechas de cuota van a medianoche UTC; parseFechaImport devuelve mediodía.
const toFeeDay = (date: Date | null): Date | null => (
    date && new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
);

const IMPORT_USERS_BATCH_SIZE = 100;

const chunkArray = <T>(items: T[], size: number): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
};

// Motivos de baja (whitelist). El front muestra el desplegable; el backend valida.
const MOTIVOS_BAJA = [
    'Falta de pago / cobranza',
    'Motivos económicos',
    'Falta de tiempo',
    'Mudanza',
    'Lesión o problema de salud',
    'Insatisfacción (servicio/instalaciones)',
    'Se cambió a otro gimnasio',
    'Objetivo cumplido',
    'Desmotivación',
    'Otros / Sin motivo',
] as const;
const MOTIVO_BAJA_DEFAULT = 'Otros / Sin motivo';

// Motivos de alta / reactivación (whitelist). Mismo criterio que MOTIVOS_BAJA.
const MOTIVOS_ALTA = [
    'Buenas instalaciones',
    'Precio competitivo / promoción',
    'Buena atención',
    'Cercanía / ubicación',
    'Recomendación de un conocido',
    'Redes sociales / publicidad',
    'Variedad de clases y horarios',
    'Calidad de los entrenadores',
    'Recomendación médica / salud',
    'Otro / Sin motivo',
] as const;
const MOTIVO_ALTA_DEFAULT = 'Otro / Sin motivo';

const parseMotivoAlta = (value: unknown): string | null => (
    typeof value === 'string' && (MOTIVOS_ALTA as readonly string[]).includes(value) ? value : null
);

const parseMonthRangeUTC = (value: unknown): { gte: Date; lt: Date } | null => {
    const match = String(value || '').match(/^(\d{4})-(\d{2})$/);
    if (!match) return null;

    const year = Number(match[1]);
    const month = Number(match[2]);
    if (!Number.isInteger(year) || month < 1 || month > 12) return null;

    return {
        gte: new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0)),
        lt: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    };
};

type UsuarioReturn = {
    ID_Usuario: number;
    email: string;
    dni: string | null;
    nombre: string | null;
    apellido: string | null;
    direc: string | null;
    tel: string | null;
    profesion: string | null;
    role: string;
    fechaCumple: Date | null;
    estado: boolean | null;
    imagenUsuario: string | null;
    observacionesSalud: string | null;
    fichaMedicaUrl: string | null;
    fechaRegistro: Date;
    usaTurnosFijos: boolean;
    plan: {
        ID_Plan: number;
        nombre: string;
        precio: number;
    } | null;
};

const parseBoolean = (value: unknown): boolean => (
    value === true || value === 'true' || value === '1' || value === 1
);

const parseTurnosFijosIds = (value: unknown): number[] => {
    if (!value) return [];
    const raw = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(raw)) return [];
    return raw
        .map((item: any) => Number(item?.ID_HorarioClase ?? item))
        .filter((id: number) => Number.isInteger(id) && id > 0);
};

const normalizeOptionalText = (value: unknown): string | null => {
    if (value === undefined || value === null) return null;
    const text = String(value).trim();
    return text || null;
};

const normalizeTenantRole = (value: unknown): 'ADMIN' | 'TRAINER' | 'STUDENT' => {
    const normalized = String(value ?? '').trim().toUpperCase();
    if (normalized === 'ADMIN' || normalized === 'TRAINER') return normalized;
    return 'STUDENT';
};

const normalizeSearchText = (value: unknown): string => (
    String(value ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
);

const levenshteinDistance = (a: string, b: string): number => {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;

    const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    const current = Array(b.length + 1).fill(0);

    for (let i = 1; i <= a.length; i += 1) {
        current[0] = i;
        for (let j = 1; j <= b.length; j += 1) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            current[j] = Math.min(
                current[j - 1] + 1,
                previous[j] + 1,
                previous[j - 1] + cost
            );
        }
        previous.splice(0, previous.length, ...current);
    }

    return previous[b.length];
};

const maxFuzzyDistance = (term: string): number => {
    if (term.length <= 3) return 0;
    if (term.length <= 5) return 1;
    if (term.length <= 9) return 2;
    return 3;
};

const tokenMatches = (valueToken: string, queryToken: string): boolean => (
    valueToken.includes(queryToken) ||
    queryToken.includes(valueToken) ||
    levenshteinDistance(valueToken, queryToken) <= maxFuzzyDistance(queryToken)
);

const approximateTextMatch = (value: unknown, query: unknown): boolean => {
    const normalizedValue = normalizeSearchText(value);
    const normalizedQuery = normalizeSearchText(query);
    if (!normalizedQuery) return true;
    if (!normalizedValue) return false;
    if (normalizedValue.includes(normalizedQuery)) return true;

    const compactValue = normalizedValue.replace(/\s/g, '');
    const compactQuery = normalizedQuery.replace(/\s/g, '');
    if (compactValue.includes(compactQuery)) return true;

    const valueTokens = normalizedValue.split(' ').filter(Boolean);
    const queryTokens = normalizedQuery.split(' ').filter(Boolean);

    return queryTokens.every(queryToken =>
        valueTokens.some(valueToken => tokenMatches(valueToken, queryToken)) ||
        tokenMatches(compactValue, queryToken)
    );
};

// No se permiten dos turnos fijos en el mismo día de la semana.
const assertNoDuplicateFixedDays = async (horarioIds: number[]): Promise<string | null> => {
    if (horarioIds.length < 2) return null;
    const horarios = await prisma.horarioClase.findMany({
        where: { ID_HorarioClase: { in: horarioIds } },
        select: { diaSemana: true },
    });
    const seen = new Set<string>();
    for (const h of horarios) {
        const dia = String(h.diaSemana).trim().toLowerCase();
        if (seen.has(dia)) return "No se pueden asignar dos turnos fijos el mismo día.";
        seen.add(dia);
    }
    return null;
};

const formatHorarioHora = (value: Date): string => (
    value.toISOString().slice(11, 16)
);

/* Traduce los horarios pedidos al horario VIGENTE de cada slot y deduplica: dos hermanos
   del mismo slot (uno desactivado y otro activo) son la misma sesión y deben quedar en un
   solo TurnoFijo, sobre el registro que está en uso. */
const normalizeHorariosToVigente = async (horarioIds: number[]): Promise<number[]> => {
    const uniqueHorarioIds = Array.from(new Set(horarioIds));
    if (uniqueHorarioIds.length === 0) return [];

    const slots = await resolveSlots(uniqueHorarioIds);
    return Array.from(new Set(
        uniqueHorarioIds.map(id => slots.get(id)?.vigente.ID_HorarioClase ?? id)
    ));
};

/* La capacidad de una sesión se mide sobre el slot completo: los turnos fijos repartidos
   entre hermanos ocupan lugares de la MISMA clase, y el cupo es el del horario vigente.
   Contar por ID_HorarioClase suelto permitía cargar fijos de más (así se llegó a slots con
   30 fijos para 26 lugares).

   Sólo cuentan las plantillas que realmente se van a materializar: la de un alumno dado de
   baja o con usaTurnosFijos apagado nunca genera un turno (lo exige generateFixedTurnosForCuota),
   así que no puede retener un asiento. */
const assertFixedSchedulesHaveCapacity = async (
    horarioIds: number[],
    excludeUsuarioId?: number
): Promise<string | null> => {
    const uniqueHorarioIds = Array.from(new Set(horarioIds));
    if (uniqueHorarioIds.length === 0) return null;

    const slots = await resolveSlots(uniqueHorarioIds);

    // Un pedido por slot: si vinieran dos hermanos, siguen siendo una sola sesión.
    const slotsPedidos = new Map<string, { vigenteId: number; horarioIds: number[] }>();
    for (const id of uniqueHorarioIds) {
        const slot = slots.get(id);
        if (!slot) continue;
        slotsPedidos.set(slot.slotKey, {
            vigenteId: slot.vigente.ID_HorarioClase,
            horarioIds: slot.horarioIds,
        });
    }
    if (slotsPedidos.size === 0) return null;

    const todosLosHermanos = Array.from(new Set(
        Array.from(slotsPedidos.values()).flatMap(slot => slot.horarioIds)
    ));

    const fijosActivos = await prisma.turnoFijo.findMany({
        where: {
            ID_HorarioClase: { in: todosLosHermanos },
            activo: true,
            User: { is: { estado: true, usaTurnosFijos: true } },
            ...(excludeUsuarioId ? { ID_Usuario: { not: excludeUsuarioId } } : {}),
        },
        select: { ID_HorarioClase: true, ID_Usuario: true },
    });

    const horarios = await prisma.horarioClase.findMany({
        where: { ID_HorarioClase: { in: Array.from(slotsPedidos.values()).map(s => s.vigenteId) } },
        select: {
            ID_HorarioClase: true,
            diaSemana: true,
            horaIni: true,
            cupos: true,
            Clase: { select: { nombre: true } },
        },
    });
    const horarioVigenteById = new Map(horarios.map(h => [h.ID_HorarioClase, h]));

    for (const slot of slotsPedidos.values()) {
        const hermanos = new Set(slot.horarioIds);
        // Un alumno con fijos en dos hermanos ocupa UN lugar, no dos.
        const alumnosConFijo = new Set(
            fijosActivos
                .filter(fijo => hermanos.has(fijo.ID_HorarioClase))
                .map(fijo => fijo.ID_Usuario)
        );
        const horario = horarioVigenteById.get(slot.vigenteId);
        if (!horario) continue;

        if (alumnosConFijo.size + 1 > Number(horario.cupos || 0)) {
            const clase = horario.Clase?.nombre || 'la clase';
            return `No hay cupo fijo disponible para ${clase} (${horario.diaSemana} ${formatHorarioHora(horario.horaIni)}).`;
        }
    }

    return null;
};

/** CREATE USER */
export const createUser = async (req: Request, res: Response): Promise<void> => {
    try {
        const {
            email, password, dni, nombre, apellido,
            profesion, direc, tel, role,
            fechaCumple, ID_Plan: rawPlanId, usaTurnosFijos, fechaInicioCobro,
            observacionesSalud, fichaMedicaUrl, motivoAlta
        } = req.body;

        if (!String(email || '').trim() || !String(nombre || '').trim() || !String(apellido || '').trim() || !String(password || '').trim()) {
            res.status(400).json({ message: 'Completá el email, nombre, apellido y contraseña.' });
            return;
        }
        // Convertir ID_Plan a número
        const planId = rawPlanId !== undefined
            ? Number.parseInt(rawPlanId as string, 10)
            : null;
        if (rawPlanId !== undefined && (!Number.isInteger(planId) || planId! < 1)) {
            res.status(400).json({ message: 'Elegí un plan válido.' });
            return;
        }
        const isStudentWithPlan = normalizeTenantRole(role) === 'STUDENT' && Boolean(planId);
        const cycleStart = fechaInicioCobro ? parseFeeDate(fechaInicioCobro) : await localFeeToday();
        if (isStudentWithPlan && !cycleStart) {
            res.status(400).json({ message: 'Elegí una fecha de inicio de cobro válida.' }); return;
        }
        // 1) Crear usuario sin imagen
        const hashedPassword = await hashPassword(password);
        // El front puede mandar un horario desactivado (slot fragmentado): se guarda el vigente.
        const turnosFijosIds = await normalizeHorariosToVigente(parseTurnosFijosIds(req.body.turnosFijos));
        if (parseBoolean(usaTurnosFijos) && turnosFijosIds.length > 0) {
            const dupError = await assertNoDuplicateFixedDays(turnosFijosIds);
            if (dupError) {
                res.status(400).json({ message: dupError });
                return;
            }
            const capacityError = await assertFixedSchedulesHaveCapacity(turnosFijosIds);
            if (capacityError) {
                res.status(400).json({ message: capacityError });
                return;
            }
        }
        const user = await prisma.user.create({
            data: {
                email,
                password: hashedPassword,
                dni: dni || null,
                nombre: nombre || null,
                apellido: apellido || null,
                profesion: profesion || null,
                direc: direc || null,
                tel: tel || null,
                role: normalizeTenantRole(role),
                observacionesSalud: normalizeOptionalText(observacionesSalud),
                fichaMedicaUrl: normalizeOptionalText(fichaMedicaUrl),
                fechaCumple: fechaCumple ? new Date(fechaCumple) : null,
                estado: true,
                motivoAlta: parseMotivoAlta(motivoAlta),
                // Registra el ALTA en el log de movimientos de socios
                movimientos: { create: { tipo: 'ALTA', esReactivacion: false, fecha: new Date() } },
                ID_Plan: planId,
                ...(isStudentWithPlan && cycleStart ? {
                    fechaInicioCobro: cycleStart,
                    proximoInicioCuota: cycleStart,
                    diaAnclaCobro: cycleStart.getUTCDate(),
                    cobroAutomaticoActivo: false,
                } : {}),
                usaTurnosFijos: parseBoolean(usaTurnosFijos),
                ...(parseBoolean(usaTurnosFijos) && turnosFijosIds.length > 0 ? {
                    TurnosFijos: {
                        create: turnosFijosIds.map(ID_HorarioClase => ({ ID_HorarioClase }))
                    }
                } : {})
            },
            include: {
                plan: true,
                TurnosFijos: true
            }
        });

        // 2) Si viene archivo, subirlo a la carpeta 'users'
        if (req.file) {
            const publicId = `user_${user.ID_Usuario}`;
            const result = await uploadImageBuffer(
                req.file.buffer as Buffer,
                publicId,
                'users'
            );
            await prisma.user.update({
                where: { ID_Usuario: user.ID_Usuario },
                data: { imagenUsuario: result.public_id }
            });
            user.imagenUsuario = result.public_id;
        }

        res.status(201).json(user);
        if (req.tenant && user.role === 'STUDENT') trackMembersLoaded(req, req.tenant.id, 1);
    } catch (error: any) {
        if (error.code === 'P2002') {
            if (error.meta?.target?.includes('email')) {
                res.status(400).json({ message: 'El email ya existe' });
            } else if (error.meta?.target?.includes('dni')) {
                res.status(400).json({ message: 'El DNI ya existe' });
            } else {
                res.status(400).json({ message: 'Ya existe un registro con esos datos.' });
            }
        } else {
            respondUnexpected(res, error, "crear el usuario");
        }
    }
};

/** SEND WELCOME EMAIL (ADMIN OPT-IN AFTER CREATION) */
export const sendUserWelcomeEmail = async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = Number(req.params.id);
        if (!Number.isInteger(userId) || userId < 1) {
            res.status(400).json({ message: 'El usuario indicado no es válido.' });
            return;
        }

        const user = await prisma.user.findUnique({
            where: { ID_Usuario: userId },
            select: { email: true, nombre: true },
        });
        if (!user) {
            res.status(404).json({ message: 'No encontramos ese usuario.' });
            return;
        }

        await sendWelcomeEmail(user.email, user.nombre ?? '');
        res.status(200).json({ ok: true, enviadoA: user.email });
    } catch (error: any) {
        respondUnexpected(res, error, 'enviar el mail de bienvenida');
    }
};

/** GET ALL USERS (PAGINATED + FILTERS + PLAN) */
export const getAllUsers = async (req: Request, res: Response): Promise<void> => {
    try {
        const {
            page = '1',
            take: takeQuery = '15',
            role,
            nombre,
            apellido,
            email,
            dni,
            estado,
            planId,
            sinPlan,
            search,
            movimientoTipo,
            movimientoMes,
            debito,
        } = req.query;
        const pageNumber = Math.max(1, parseInt(page as string, 10) || 1);
        const take = Math.min(100, Math.max(1, parseInt(takeQuery as string, 10) || 15));
        const skip = (pageNumber - 1) * take;

        const where: Prisma.UserWhereInput = {};
        // Débito automático de Mercado Pago: ACTIVO, CON_RECHAZO, PENDIENTE, PAUSADO o NINGUNO.
        const debits = await prisma.debitoAutomatico.findMany({
            where: { activeKey: { not: null } },
            select: { ID_Usuario: true, status: true, nextChargeDate: true, lastChargeStatus: true },
        });
        if (debito !== undefined && debito !== '') {
            const filtro = String(debito).toUpperCase();
            if (!['ACTIVO', 'CON_RECHAZO', 'PENDIENTE', 'PAUSADO', 'NINGUNO'].includes(filtro)) {
                res.status(400).json({ message: "El filtro de débito automático no es válido." });
                return;
            }
            where.ID_Usuario = filtro === 'NINGUNO'
                ? { notIn: debits.map(item => item.ID_Usuario) }
                : { in: debits.filter(item => item.status === filtro).map(item => item.ID_Usuario) };
        }
        if (role) where.role = String(role).toUpperCase() as any;
        if (String(sinPlan).toLowerCase() === 'true' || sinPlan === '1') {
            where.ID_Plan = null;
        } else if (planId) {
            const parsedPlanId = Number(planId);
            if (!Number.isInteger(parsedPlanId) || parsedPlanId < 1) {
                res.status(400).json({ message: "El plan seleccionado no es válido." });
                return;
            }
            where.ID_Plan = parsedPlanId;
        }

        if (movimientoTipo !== undefined || movimientoMes !== undefined) {
            const tipoMovimiento = String(movimientoTipo || '').toUpperCase();
            if (tipoMovimiento !== 'ALTA' && tipoMovimiento !== 'BAJA') {
                res.status(400).json({ message: "El tipo de movimiento seleccionado no es válido." });
                return;
            }

            const fechaMovimiento = parseMonthRangeUTC(movimientoMes);
            if (!fechaMovimiento) {
                res.status(400).json({ message: "Elegí un mes válido." });
                return;
            }

            where.movimientos = {
                some: {
                    tipo: tipoMovimiento,
                    fecha: fechaMovimiento,
                },
            };
        }

        const textFilters = {
            nombre: normalizeSearchText(nombre),
            apellido: normalizeSearchText(apellido),
            email: normalizeSearchText(email),
            dni: normalizeSearchText(dni),
            search: normalizeSearchText(search),
        };
        const hasTextFilters = Object.values(textFilters).some(Boolean);

        const searchTerms = typeof search === 'string'
            ? search.trim().split(/\s+/).filter(Boolean).slice(0, 5)
            : [];

        // nuevo: parseo y validación de "estado"
        if (estado !== undefined) {
            const s = (estado as string).toLowerCase();
            if (s === 'true' || s === '1') {
                where.estado = true;
            } else if (s === 'false' || s === '0') {
                where.estado = false;
            } else if (s === 'null') {
                // Prisma typing puede no aceptar `null` directo, casteamos (es seguro semánticamente)
                (where as any).estado = null;
            } else {
                res.status(400).json({ message: "El estado seleccionado no es válido." });
                return;
            }
        }

        const userListSelect = {
            ID_Usuario: true, email: true, dni: true, nombre: true, apellido: true,
            direc: true, tel: true, profesion: true, role: true,
            fechaCumple: true, estado: true, imagenUsuario: true,
            observacionesSalud: true, fichaMedicaUrl: true,
            fechaRegistro: true, fechaInicioCobro: true, proximoInicioCuota: true, cobroAutomaticoActivo: true,
            usaTurnosFijos: true,
            plan: { select: { ID_Plan: true, nombre: true, precio: true, duracion: true, sesionesPorSemana: true, requiereTurno: true } },
            TurnosFijos: {
                where: { activo: true },
                include: { HorarioClase: { include: { Clase: true } } }
            }
        } satisfies Prisma.UserSelect;

        const textMatchesUser = (user: any): boolean => {
            const fullName = `${user.nombre || ''} ${user.apellido || ''}`;
            const searchable = `${fullName} ${user.email || ''} ${user.dni || ''}`;

            return (
                approximateTextMatch(user.nombre, textFilters.nombre) &&
                approximateTextMatch(user.apellido, textFilters.apellido) &&
                approximateTextMatch(user.email, textFilters.email) &&
                approximateTextMatch(user.dni, textFilters.dni) &&
                searchTerms.every(term => approximateTextMatch(searchable, term))
            );
        };

        let total = 0;
        let users: any[] = [];

        if (hasTextFilters) {
            const allUsers = await prisma.user.findMany({
                where,
                orderBy: { fechaRegistro: 'desc' },
                select: userListSelect,
            });
            const filteredUsers = allUsers.filter(textMatchesUser);
            total = filteredUsers.length;
            users = filteredUsers.slice(skip, skip + take);
        } else {
            const result = await prisma.$transaction([
                prisma.user.count({ where }),
                prisma.user.findMany({
                    where, skip, take, orderBy: { fechaRegistro: 'desc' },
                    select: userListSelect,
                })
            ]);
            total = result[0];
            users = result[1];
        }

        const data = (users as (UsuarioReturn & { imagenUsuario: string | null })[]).map(u => ({
            ...u,
            debitoAutomatico: debits.find(item => item.ID_Usuario === u.ID_Usuario) ?? null,
            fichaMedicaUrl: u.fichaMedicaUrl ? getMedicalRecordUrl(u.fichaMedicaUrl) : null,
            avatarUrl: u.imagenUsuario
                ? getImageUrl(u.imagenUsuario, { secure: true, width: 80, height: 80, crop: 'thumb' })
                : null
        }));

        res.status(200).json({
            meta: { totalItems: total, take, page: pageNumber, totalPages: Math.ceil(total / take) },
            data
        });
    } catch (error: any) {
        respondUnexpected(res, error, "cargar los usuarios");
    }
};

const getUserStats = async (_req: Request, res: Response): Promise<void> => {
    try {
        const clienteWhere: Prisma.UserWhereInput = { role: 'STUDENT' };
        const [activos, inactivos, sinPlanAsignado, debitos] = await prisma.$transaction([
            prisma.user.count({ where: { ...clienteWhere, estado: true } }),
            prisma.user.count({ where: { ...clienteWhere, estado: false } }),
            prisma.user.count({ where: { ...clienteWhere, ID_Plan: null } }),
            prisma.debitoAutomatico.findMany({ where: { activeKey: { not: null } }, select: { status: true } }),
        ]);

        res.status(200).json({
            alumnos: {
                activos,
                inactivos,
                sinPlanAsignado,
            },
            // Débito automático de Mercado Pago: adheridos (activos) y con un cobro rechazado.
            debitosAutomaticos: {
                activos: debitos.filter(item => item.status === 'ACTIVO').length,
                conRechazo: debitos.filter(item => item.status === 'CON_RECHAZO').length,
                pendientes: debitos.filter(item => item.status === 'PENDIENTE').length,
            },
        });
    } catch (error: any) {
        respondUnexpected(res, error, "cargar las estadísticas de usuarios");
    }
};

/** GET ENTRENADORES (INCLUYE PLAN) */
export const getAllEntrenadores = async (req: Request, res: Response): Promise<void> => {
    try {
        const entrenadores = await prisma.user.findMany({
            where: { role: "TRAINER" },
            select: {
                ID_Usuario: true,
                email: true,
                dni: true,
                nombre: true,
                apellido: true,
                direc: true,
                tel: true,
                profesion: true,
                role: true,
                fechaCumple: true,
                estado: true,
                usaTurnosFijos: true,
                imagenUsuario: true,
                observacionesSalud: true,
                fichaMedicaUrl: true,
                fechaRegistro: true,
                plan: {
                    select: {
                        ID_Plan: true,
                        nombre: true,
                        precio: true,
                        duracion: true,
                        sesionesPorSemana: true,
                        requiereTurno: true
                    }
                },
                ClasesACargo: {               // <— relación que queremos incluir
                    select: {
                        clase: { select: {
                            ID_Clase: true,
                            nombre: true,
                            descripcion: true,
                            imagenClase: true
                        } }
                    }
                }
            }
        });

        // Añadimos avatarUrl y devolvemos todo junto
        const result = entrenadores.map(e => ({
            ID_Usuario: e.ID_Usuario,
            email: e.email,
            dni: e.dni,
            nombre: e.nombre,
            apellido: e.apellido,
            direc: e.direc,
            tel: e.tel,
            profesion: e.profesion,
            role: e.role,
            fechaCumple: e.fechaCumple,
            estado: e.estado,
            observacionesSalud: e.observacionesSalud,
            fichaMedicaUrl: e.fichaMedicaUrl ? getMedicalRecordUrl(e.fichaMedicaUrl) : null,
            fechaRegistro: e.fechaRegistro,
            plan: e.plan,
            clasesACargo: e.ClasesACargo.map(({ clase: c }) => ({
                ID_Clase: c.ID_Clase,
                nombre: c.nombre,
                descripcion: c.descripcion,
                imagenClase: c.imagenClase
            })),
            avatarUrl: e.imagenUsuario
                ? getImageUrl(e.imagenUsuario)
                : null
        }));

        res.status(200).json(result);
    } catch (error: any) {
        respondUnexpected(res, error, "cargar los entrenadores");
    }
};

/** GET USER BY ID (INCLUYE PLAN) */
export const getUserById = async (req: Request, res: Response): Promise<void> => {
    const id = Number(req.params.id);
    if (isNaN(id)) {
        res.status(400).json({ message: "No pudimos identificar el registro. Actualizá la página e intentá de nuevo." });
        return;
    }

    // Ownership: un cliente sólo puede ver su propio perfil; admin/entrenador, cualquiera.
    const requester = req.user;
    const isStaff = requester?.role === 'ADMIN' || requester?.role === 'TRAINER';
    if (!isStaff && requester?.id !== id) {
        res.status(403).json({ message: "No tenés permiso para ver este usuario" });
        return;
    }

    try {
        const user = await prisma.user.findUnique({
            where: { ID_Usuario: id },
            select: {
                ID_Usuario: true,
                email: true,
                dni: true,
                nombre: true,
                apellido: true,
                profesion: true,
                direc: true,
                tel: true,
                role: true,
                fechaRegistro: true,
                fechaBaja: true,
                fechaCumple: true,
                estado: true,
                imagenUsuario: true,
                observacionesSalud: true,
                fichaMedicaUrl: true,
                ID_Plan: true,
                usaTurnosFijos: true,
                plan: {
                    select: {
                        ID_Plan: true,
                        nombre: true,
                        precio: true,
                        duracion: true,
                        sesionesPorSemana: true,
                        requiereTurno: true
                    }
                },
                TurnosFijos: {
                    where: { activo: true },
                    include: { HorarioClase: { include: { Clase: true } } }
                }
            }
        });

        if (!user) {
            res.status(404).json({ message: "No encontramos ese usuario." });
            return;
        }

        const avatarUrl = user.imagenUsuario
            ? getImageUrl(user.imagenUsuario, { secure: true, width: 200, height: 200, crop: 'thumb' })
            : null;

        res.status(200).json({
            ...user,
            fichaMedicaUrl: user.fichaMedicaUrl ? getMedicalRecordUrl(user.fichaMedicaUrl) : null,
            avatarUrl,
        });
    } catch (error: any) {
        respondUnexpected(res, error, "cargar el usuario");
    }
};


/** UPDATE USER (INCLUYE PLAN) */
export const updateUser = async (req: Request, res: Response): Promise<void> => {
    const id = Number(req.params.id);
    const {
        email,
        password,
        dni,
        nombre,
        apellido,
        profesion,
        direc,
        tel,
        role,
        fechaCumple,
        estado,
        ID_Plan: ID_PlanStr,
        usaTurnosFijos,
        observacionesSalud,
        fichaMedicaUrl
    } = req.body;
    const file = req.file;

    try {
        const requestedRole = role ? normalizeTenantRole(role) : null;
        const isSelfUpdate = req.user?.id === id;
        if (requestedRole && req.user
            && isForbiddenSelfRoleChange(req.user.id, req.user.role, id, requestedRole)) {
            res.status(403).json({ message: 'No podés cambiar tu propio tipo de usuario.' });
            return;
        }

        // 1) Build data to update
        const data: any = {};
        if (email) data.email = email;
        if (dni !== undefined) data.dni = dni || null;
        if (nombre) data.nombre = nombre;
        if (apellido) data.apellido = apellido;
        if (profesion) data.profesion = profesion;
        if (direc) data.direc = direc;
        if (tel) data.tel = tel;
        // En la autoedición, el rol se conserva aunque el cliente reenvíe el valor actual.
        if (requestedRole && !isSelfUpdate) data.role = requestedRole;
        if (fechaCumple) data.fechaCumple = new Date(fechaCumple);
        if (estado !== undefined) {
            data.estado = estado;
            if (estado === false) data.cobroAutomaticoActivo = false;
        }
        if (usaTurnosFijos !== undefined) data.usaTurnosFijos = parseBoolean(usaTurnosFijos);
        if (observacionesSalud !== undefined) data.observacionesSalud = normalizeOptionalText(observacionesSalud);
        if (fichaMedicaUrl !== undefined) data.fichaMedicaUrl = normalizeOptionalText(fichaMedicaUrl);

        // Convertir ID_Plan de string a number y validar
        if (ID_PlanStr !== undefined) {
            const planId = Number(ID_PlanStr);
            if (isNaN(planId)) {
                res.status(400).json({ message: 'Elegí un plan válido.' });
                return;
            }
            data.ID_Plan = planId;
            if (!planId) data.cobroAutomaticoActivo = false;
            if (planId) {
                const previous = await prisma.user.findUnique({ where: { ID_Usuario: id }, select: { ID_Plan: true, fechaInicioCobro: true } });
                if (previous && (!previous.ID_Plan || !previous.fechaInicioCobro)) {
                    const start = await localFeeToday();
                    data.fechaInicioCobro = start;
                    data.proximoInicioCuota = start;
                    data.diaAnclaCobro = start.getUTCDate();
                    data.cobroAutomaticoActivo = false;
                }
            }
        }
        if (estado === true) {
            const previous = await prisma.user.findUnique({ where: { ID_Usuario: id }, select: { estado: true, role: true, ID_Plan: true } });
            if (previous && !previous.estado && previous.role === 'STUDENT' && (data.ID_Plan || previous.ID_Plan)) {
                let start = await localFeeToday();
                const lastFee = await prisma.cuota.findFirst({ where: { ID_Usuario: id }, orderBy: { fechaFin: 'desc' }, select: { fechaFin: true } });
                if (lastFee?.fechaFin && lastFee.fechaFin >= start) start = feeNextDay(parseFeeDate(feeDateString(lastFee.fechaFin))!);
                data.fechaInicioCobro = start;
                data.proximoInicioCuota = start;
                data.diaAnclaCobro = start.getUTCDate();
                data.cobroAutomaticoActivo = false;
            }
        }

        if (password) {
            data.password = await hashPassword(password);
        }
        if (password || (requestedRole && !isSelfUpdate)) {
            data.authVersion = { increment: 1 };
        }

        // 2) Si hay nuevo avatar, eliminar el anterior y subir el nuevo
        if (file) {
            const prev = await prisma.user.findUnique({
                where: { ID_Usuario: id },
                select: { imagenUsuario: true }
            });
            if (prev?.imagenUsuario) {
                try {
                    await deleteImage(prev.imagenUsuario);
                } catch { /* ignorar fallo */ }
            }
            const result = await uploadImageBuffer(
                file.buffer as Buffer,
                `user_${id}`,
                'users'
            );
            data.imagenUsuario = result.public_id;
        }

        // 3) Actualizar usuario en la BD
        // El front reenvía los turnos fijos actuales del alumno, que pueden apuntar a un
        // horario desactivado. Se normalizan al vigente para no re-estampar el horario viejo.
        const turnosFijosIds = req.body.turnosFijos !== undefined
            ? await normalizeHorariosToVigente(parseTurnosFijosIds(req.body.turnosFijos))
            : null;

        if (turnosFijosIds !== null && parseBoolean(usaTurnosFijos ?? data.usaTurnosFijos) && turnosFijosIds.length > 0) {
            const dupError = await assertNoDuplicateFixedDays(turnosFijosIds);
            if (dupError) {
                res.status(400).json({ message: dupError });
                return;
            }
            const capacityError = await assertFixedSchedulesHaveCapacity(turnosFijosIds, id);
            if (capacityError) {
                res.status(400).json({ message: capacityError });
                return;
            }
        }

        if (data.estado === false && !(await cancelMemberDebit(req, res, id, 'Baja del socio en Gymhour.'))) return;

        const updated = await prisma.$transaction(async (tx) => {
            if (turnosFijosIds !== null) {
                const debeTener = parseBoolean(usaTurnosFijos ?? data.usaTurnosFijos) ? turnosFijosIds : [];

                // Sólo se borran las plantillas ACTIVAS que dejaron de pedirse. Las desactivadas
                // (por una baja del alumno) se conservan y NO se recrean solas: si se borraran y
                // volvieran a crearse, guardar la ficha de un alumno de baja le resucitaría los
                // turnos fijos y volvería a retener cupo.
                await tx.turnoFijo.deleteMany({
                    where: { ID_Usuario: id, activo: true, ID_HorarioClase: { notIn: debeTener } },
                });

                // upsert (no createMany) por el unique [ID_Usuario, ID_HorarioClase]: si ya existe
                // una plantilla desactivada para ese horario, el admin la está reactivando.
                for (const ID_HorarioClase of debeTener) {
                    await tx.turnoFijo.upsert({
                        where: { tenantId_ID_Usuario_ID_HorarioClase: { tenantId: req.user!.tenantId, ID_Usuario: id, ID_HorarioClase } },
                        create: { ID_Usuario: id, ID_HorarioClase },
                        update: { activo: true },
                    });
                }
            }

            return tx.user.update({
                where: { ID_Usuario: id },
                data,
                include: {
                    plan: true,
                    TurnosFijos: {
                        where: { activo: true },
                        include: { HorarioClase: { include: { Clase: true } } }
                    }
                }
            });
        });

        // Un cambio de plan ajusta el monto del débito, o lo cancela si cambió la frecuencia.
        // No bloquea la edición: si Mercado Pago falla, queda registrado en el log.
        if (data.ID_Plan !== undefined) {
            await onUserPlanChange(req.tenant!.id, id, updated.plan
                ? { ID_Plan: updated.plan.ID_Plan, precio: Number(updated.plan.precio), duracion: String(updated.plan.duracion) }
                : null).catch(error => console.error('[mercadopago] no se pudo ajustar el débito al cambiar el plan', id, error));
        }

        res.status(200).json({
            ...updated,
            fichaMedicaUrl: updated.fichaMedicaUrl ? getMedicalRecordUrl(updated.fichaMedicaUrl) : null,
        });
    } catch (error: any) {
        console.error('Error updating user:', error);
        // Manejar violación de unique en email y dni
        if (error.code === 'P2002') {
            if (error.meta?.target?.includes('email')) {
                res.status(400).json({ message: 'El email ya existe' });
            } else if (error.meta?.target?.includes('dni')) {
                res.status(400).json({ message: 'El DNI ya existe' });
            } else {
                res.status(400).json({ message: 'Ya existe un registro con esos datos.' });
            }
        } else {
            respondUnexpected(res, error, "guardar los cambios del usuario");
        }
    }
};

export const updateUserHealth = async (req: Request, res: Response): Promise<void> => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
        res.status(400).json({ message: "No pudimos identificar el registro. Actualizá la página e intentá de nuevo." });
        return;
    }

    try {
        const updated = await prisma.user.update({
            where: { ID_Usuario: id },
            data: {
                observacionesSalud: normalizeOptionalText(req.body.observacionesSalud),
                fichaMedicaUrl: normalizeOptionalText(req.body.fichaMedicaUrl)
            },
            select: {
                ID_Usuario: true,
                observacionesSalud: true,
                fichaMedicaUrl: true
            }
        });

        res.status(200).json({
            ...updated,
            fichaMedicaUrl: updated.fichaMedicaUrl ? getMedicalRecordUrl(updated.fichaMedicaUrl) : null,
        });
    } catch (error: any) {
        if (error.code === "P2025") {
            res.status(404).json({ message: "No encontramos ese usuario." });
            return;
        }

        respondUnexpected(res, error, "guardar la ficha médica");
    }
};

/** DELETE USER */
export const deleteUser = async (req: Request, res: Response): Promise<void> => {
    const id = Number(req.params.id);
    try {
        const user = await prisma.user.findUnique({ where: { ID_Usuario: id } });
        if (!user) {
            res.status(404).json({ message: 'No encontramos ese usuario.' });
            return;
        }
        if (user.role === 'ADMIN') {
            res.status(403).json({ message: 'No se puede eliminar un admin' });
            return;
        }
        if (!(await cancelMemberDebit(req, res, id, 'Socio eliminado en Gymhour.'))) return;
        if (user.imagenUsuario) await deleteImage(user.imagenUsuario);
        await prisma.user.delete({ where: { ID_Usuario: id } });
        res.status(200).json({ message: `Usuario ${id} eliminado` });
    } catch (error: any) {
        respondUnexpected(res, error, "eliminar el usuario");
    }
};

const estadoUser = async (req: Request, res: Response): Promise<void> => {
    try {
        // 1) Parsea y valida el ID de ruta
        const rawId = req.params.id;
        const ID_Usuario = Number.parseInt(rawId, 10);
        if (!rawId || !Number.isInteger(ID_Usuario) || ID_Usuario < 1) {
            res.status(400).json({ message: "No pudimos identificar el registro. Actualizá la página e intentá de nuevo." });
            return;
        }

        // 2) Valida que en el body venga `estado` y sea booleano
        const { estado, motivoBaja, motivoReactivacion } = req.body;
        if (typeof estado !== 'boolean') {
            res.status(400).json({ message: "El campo 'estado' es obligatorio y debe ser true o false" });
            return;
        }

        // 3) Lee el estado actual para registrar el movimiento sólo si realmente cambia
        const actual = await prisma.user.findUnique({
            where: { ID_Usuario },
            select: { estado: true, role: true, ID_Plan: true }
        });
        if (!actual) {
            res.status(404).json({ message: "No encontramos ese usuario." });
            return;
        }

        const ahora = new Date();
        const data: Prisma.UserUpdateInput = { estado };
        let evento: Prisma.MovimientoSocioCreateWithoutUserInput | null = null;

        if (estado === false && actual.estado !== false) {
            // BAJA: guarda fecha y motivo (validado contra whitelist)
            data.fechaBaja = ahora;
            data.cobroAutomaticoActivo = false;
            const motivo = typeof motivoBaja === 'string' && (MOTIVOS_BAJA as readonly string[]).includes(motivoBaja)
                ? motivoBaja
                : MOTIVO_BAJA_DEFAULT;
            evento = { tipo: 'BAJA', motivoBaja: motivo, fecha: ahora };
        } else if (estado === true && actual.estado !== true) {
            // ALTA por reactivación (con su motivo, validado contra MOTIVOS_ALTA)
            data.fechaBaja = null;
            if (actual.role === 'STUDENT' && actual.ID_Plan) {
                let start = await localFeeToday();
                const lastFee = await prisma.cuota.findFirst({
                    where: { ID_Usuario }, orderBy: { fechaFin: 'desc' }, select: { fechaFin: true },
                });
                if (lastFee?.fechaFin && lastFee.fechaFin >= start) {
                    start = feeNextDay(parseFeeDate(feeDateString(lastFee.fechaFin))!);
                }
                data.fechaInicioCobro = start;
                data.proximoInicioCuota = start;
                data.diaAnclaCobro = start.getUTCDate();
                data.cobroAutomaticoActivo = false;
            }
            evento = {
                tipo: 'ALTA',
                esReactivacion: true,
                motivoReactivacion: parseMotivoAlta(motivoReactivacion) ?? MOTIVO_ALTA_DEFAULT,
                fecha: ahora,
            };
        }

        // 4) Actualiza el usuario (+ registra el movimiento si hubo cambio de estado) y,
        //    en la baja, libera todo lo que el alumno tenía reservado hacia adelante.
        const esBaja = estado === false && actual.estado !== false;
        if (esBaja && !(await cancelMemberDebit(req, res, ID_Usuario, 'Baja del socio en Gymhour.'))) return;
        const { user, turnosCancelados, turnosFijosDesactivados } = await prisma.$transaction(async (tx) => {
            const updated = await tx.user.update({
                where: { ID_Usuario },
                data: {
                    ...data,
                    ...(evento ? { movimientos: { create: evento } } : {})
                },
                select: {
                    ID_Usuario: true,
                    email: true,
                    estado: true,
                    nombre: true,
                    apellido: true
                }
            });

            if (!esBaja) {
                // Reactivación: los turnos fijos NO se restauran solos. El horario pudo llenarse
                // mientras el alumno estuvo de baja; el admin los vuelve a cargar a mano.
                return { user: updated, turnosCancelados: 0, turnosFijosDesactivados: 0 };
            }

            // Los turnos futuros liberan su cupo. Los pasados (ASISTIDO/AUSENTE) no se tocan:
            // son historia real y alimentan asistencias, reportes y churn.
            const nowArg = getArgentinaDate();
            const turnos = await tx.turno.updateMany({
                where: {
                    ID_Usuario,
                    estado: 'ACTIVO',
                    fecha: { gte: nowArg },
                },
                data: { estado: 'CANCELADO', canceladoEn: nowArg },
            });

            // Las plantillas fijas se desactivan (no se borran): dejan de retener cupo pero
            // queda el registro de lo que el alumno tenía.
            const fijos = await tx.turnoFijo.updateMany({
                where: { ID_Usuario, activo: true },
                data: { activo: false },
            });

            return {
                user: updated,
                turnosCancelados: turnos.count,
                turnosFijosDesactivados: fijos.count,
            };
        });

        // 5) Devuelve el usuario actualizado
        const mensaje = estado
            ? "Usuario activado correctamente. Si usa turnos fijos, hay que volver a cargarlos."
            : `Usuario desactivado correctamente. Se cancelaron ${turnosCancelados} turno(s) futuro(s) y se liberaron ${turnosFijosDesactivados} turno(s) fijo(s).`;

        res.json({ message: mensaje, user, turnosCancelados, turnosFijosDesactivados });

    } catch (error: any) {
        if (error.code === "P2025") {
            // Prisma no encontró el registro
            res.status(404).json({ message: "No encontramos ese usuario." });
        } else {
            respondUnexpected(res, error, "cambiar el estado del usuario");
        }
    }
};

export const getAllAdmins = async (req: Request, res: Response): Promise<void> => {
    try {
        const admins = await prisma.user.findMany({
            where: { role: { equals: "ADMIN" } },
            orderBy: { fechaRegistro: "desc" },
            select: {
                ID_Usuario: true,
                role: true,
                estado: true,
            }
        });

        res.status(200).json(admins);
    } catch (error: any) {
        respondUnexpected(res, error, "cargar los administradores");
    }
};

/** IMPORT USERS FROM XLSX (bulk creation) */
export const importUsers = async (req: Request, res: Response): Promise<void> => {
    try {
        const { usuarios } = req.body;
        if (!Array.isArray(usuarios) || usuarios.length === 0) {
            res.status(400).json({ message: 'No recibimos ningún usuario para importar.' });
            return;
        }

        const errors: { fila: number; campo: string; error: string }[] = [];

        // 1) Validar estructura individual (email/dni requeridos + formato de fecha)
        usuarios.forEach((u: any, i: number) => {
            const fila = i + 2; // +2 porque fila 1 = header, index 0 = fila 2
            if (!u.email || typeof u.email !== 'string' || !u.email.trim()) {
                errors.push({ fila, campo: 'email', error: 'Email es requerido' });
            }
            if (!u.dni || typeof u.dni !== 'string' || !u.dni.trim()) {
                errors.push({ fila, campo: 'dni', error: 'DNI es requerido' });
            }
            const fechaParsed = parseFechaImport(u.fechaCumple);
            if ('error' in fechaParsed) {
                errors.push({ fila, campo: 'fechaCumple', error: fechaParsed.error });
            }
            const planParsed = parseImportPlanId(u.ID_Plan);
            if ('error' in planParsed) {
                errors.push({ fila, campo: 'ID_Plan', error: planParsed.error });
            }
            const inicioParsed = parseFechaImport(u.inicioPeriodo);
            if ('error' in inicioParsed) {
                errors.push({ fila, campo: 'inicioPeriodo', error: inicioParsed.error });
            }
            const pagoParsed = parseCuotaPagaImport(u.cuotaPaga);
            if ('error' in pagoParsed) {
                errors.push({ fila, campo: 'cuotaPaga', error: pagoParsed.error });
            }
            const tieneInicio = 'date' in inicioParsed && inicioParsed.date !== null;
            if (tieneInicio && 'planId' in planParsed && planParsed.planId === null) {
                errors.push({ fila, campo: 'inicioPeriodo', error: 'Para indicar el inicio del período, el socio necesita un ID_Plan' });
            }
            if ('paid' in pagoParsed && pagoParsed.paid && !tieneInicio && !('error' in inicioParsed)) {
                errors.push({ fila, campo: 'cuotaPaga', error: 'Para marcar la cuota como paga, indicá también inicioPeriodo' });
            }
        });
        if (errors.length > 0) {
            res.status(400).json({ message: 'Algunos usuarios no se pudieron procesar. Revisá el detalle.', errors });
            return;
        }

        const emails = usuarios.map((u: any) => u.email.trim().toLowerCase());
        const dnis = usuarios.map((u: any) => u.dni.trim());

        // 2) Verificar duplicados en la misma request
        const emailDuplicados = emails.filter((e: string, idx: number) => emails.indexOf(e) !== idx);
        const dniDuplicados = dnis.filter((d: string, idx: number) => dnis.indexOf(d) !== idx);
        if (emailDuplicados.length > 0 || dniDuplicados.length > 0) {
            usuarios.forEach((u: any, i: number) => {
                if (emailDuplicados.includes(u.email.trim().toLowerCase())) {
                    errors.push({ fila: i + 2, campo: 'email', error: 'Email duplicado en el archivo' });
                }
                if (dniDuplicados.includes(u.dni.trim())) {
                    errors.push({ fila: i + 2, campo: 'dni', error: 'DNI duplicado en el archivo' });
                }
            });
            res.status(400).json({ message: 'Algunos usuarios no se pudieron procesar. Revisá el detalle.', errors });
            return;
        }

        // 3) Verificar emails existentes en DB
        const existingEmails = await prisma.user.findMany({
            where: { email: { in: emails } },
            select: { email: true }
        });
        const existingEmailSet = new Set(existingEmails.map(e => e.email.toLowerCase()));

        // 4) Verificar dnis existentes en DB
        const existingDnis = await prisma.user.findMany({
            where: { dni: { in: dnis } },
            select: { dni: true }
        });
        const existingDniSet = new Set(existingDnis.map(d => d.dni?.toLowerCase()));

        usuarios.forEach((u: any, i: number) => {
            if (existingEmailSet.has(u.email.trim().toLowerCase())) {
                errors.push({ fila: i + 2, campo: 'email', error: 'El email ya existe en el sistema' });
            }
            if (existingDniSet.has(u.dni.trim().toLowerCase())) {
                errors.push({ fila: i + 2, campo: 'dni', error: 'El DNI ya existe en el sistema' });
            }
        });
        if (errors.length > 0) {
            res.status(400).json({ message: 'Algunos usuarios no se pudieron procesar. Revisá el detalle.', errors });
            return;
        }

        // 5) Validar planes por ID exacto
        const planIds = [...new Set(usuarios
            .map((u: any) => parseImportPlanId(u.ID_Plan))
            .filter((parsed): parsed is { planId: number } => 'planId' in parsed && parsed.planId !== null)
            .map(parsed => parsed.planId))];
        const planes = planIds.length > 0
            ? await prisma.plan.findMany({ where: { ID_Plan: { in: planIds } } })
            : [];
        const planesById = new Map(planes.map(p => [p.ID_Plan, p]));
        const today = await localFeeToday();

        usuarios.forEach((u: any, i: number) => {
            const planParsed = parseImportPlanId(u.ID_Plan);
            if (!('planId' in planParsed) || planParsed.planId === null) return;
            const plan = planesById.get(planParsed.planId);
            if (!plan) {
                errors.push({ fila: i + 2, campo: 'ID_Plan', error: 'No existe un plan con ese ID' });
                return;
            }
            const inicioParsed = parseFechaImport(u.inicioPeriodo);
            const start = 'date' in inicioParsed ? toFeeDay(inicioParsed.date) : null;
            if (start && feePeriod(start, plan.duracion).nextStart <= today) {
                errors.push({ fila: i + 2, campo: 'inicioPeriodo', error: 'Ese período ya terminó. Indicá el inicio del período actual' });
            }
        });
        if (errors.length > 0) {
            res.status(400).json({ message: 'Algunos usuarios no se pudieron procesar. Revisá el detalle.', errors });
            return;
        }

        // 6) Armar data e insertar en lotes.
        // Password por defecto = DNI, con cost 10 (más liviano que el global 12) para que el import
        // masivo no se cuelgue por el hasheo; el alumno debería cambiarlo igual.
        const BULK_SALT_ROUNDS = 10;
        const data: Prisma.UserCreateManyInput[] = [];
        const cuotasPorEmail = new Map<string, NonNullable<ReturnType<typeof buildImportedFeeCycle>['fee']>>();
        for (const batch of chunkArray(usuarios, IMPORT_USERS_BATCH_SIZE)) {
            const batchData = await Promise.all(batch.map(async (u: any) => {
                const fechaParsed = parseFechaImport(u.fechaCumple);
                const fechaCumple = 'date' in fechaParsed ? fechaParsed.date : null;
                const planParsed = parseImportPlanId(u.ID_Plan);
                const ID_Plan = 'planId' in planParsed ? planParsed.planId : null;
                const plan = ID_Plan ? planesById.get(ID_Plan) : null;
                const inicioParsed = parseFechaImport(u.inicioPeriodo);
                const start = 'date' in inicioParsed ? toFeeDay(inicioParsed.date) : null;
                const pagoParsed = parseCuotaPagaImport(u.cuotaPaga);
                const cycle = plan
                    ? buildImportedFeeCycle(plan, start, 'paid' in pagoParsed && pagoParsed.paid, today)
                    : null;
                if (cycle?.fee) cuotasPorEmail.set(u.email.trim().toLowerCase(), cycle.fee);
                return {
                    ...(cycle?.user ?? {}),
                    email: u.email.trim().toLowerCase(),
                    password: await bcrypt.hash(u.dni.trim(), BULK_SALT_ROUNDS),
                    dni: u.dni.trim(),
                    nombre: u.nombre?.trim() || null,
                    apellido: u.apellido?.trim() || null,
                    tel: u.tel?.trim() || null,
                    direc: u.direc?.trim() || null,
                    profesion: u.profesion?.trim() || null,
                    fechaCumple,
                    role: 'STUDENT' as const,
                    estado: true,
                    ID_Plan,
                    usaTurnosFijos: false,
                };
            }));
            data.push(...batchData);
        }

        const ahora = new Date();
        const count = await prisma.$transaction(async (tx) => {
            let createdCount = 0;
            for (const batch of chunkArray(data, IMPORT_USERS_BATCH_SIZE)) {
                const res = await tx.user.createMany({ data: batch, skipDuplicates: true });
                createdCount += res.count;
            }

            // createMany no devuelve IDs ni soporta nested writes → buscamos los creados por email
            // (únicos, ya validados como no existentes) y registramos su ALTA en MovimientoSocio.
            const creados = await tx.user.findMany({
                where: { email: { in: emails } },
                select: { ID_Usuario: true, email: true },
            });
            const cuotas = creados.flatMap((c) => {
                const fee = cuotasPorEmail.get(c.email.toLowerCase());
                return fee ? [{ ...fee, ID_Usuario: c.ID_Usuario }] : [];
            });
            for (const batch of chunkArray(cuotas, IMPORT_USERS_BATCH_SIZE)) {
                await tx.cuota.createMany({ data: batch });
            }
            if (creados.length > 0) {
                const movimientos: Prisma.MovimientoSocioCreateManyInput[] = creados.map((c) => ({
                    ID_Usuario: c.ID_Usuario,
                    tipo: 'ALTA',
                    esReactivacion: false,
                    fecha: ahora,
                }));
                for (const batch of chunkArray(movimientos, IMPORT_USERS_BATCH_SIZE)) {
                    await tx.movimientoSocio.createMany({
                        data: batch,
                    });
                }
            }
            return createdCount;
        }, { maxWait: 10_000, timeout: 60_000 });

        res.status(201).json({ message: 'ok', count, cuotasCreadas: cuotasPorEmail.size });
        // La importación solo crea alumnos.
        if (req.tenant) trackMembersLoaded(req, req.tenant.id, count);
    } catch (error: any) {
        respondUnexpected(res, error, "importar los usuarios");
    }
};

export const userMethods = {
    createUser,
    sendUserWelcomeEmail,
    getAllUsers,
    getUserStats,
    deleteUser,
    getUserById,
    updateUser,
    updateUserHealth,
    getAllEntrenadores,
    getAllAdmins,
    estadoUser,
    importUsers
};
