import { Prisma } from '@prisma/client';
import { respondError, respondUnexpected } from "../services/apiError.service.js";
import { Request, Response } from 'express';
import prismaC from '../models/Cuota.js'; // Ajusta la ruta según tu proyecto
import prisma from '../models/Prisma.js';
import prismaU from '../models/User.js';
import {
  buildCuotaPlanSnapshot,
  buildCuotaPeriod,
  calculatePeriodEnd,
  findActiveOrUpcomingCuota,
  findBlockingCuotaForPeriod,
  generateFixedTurnosForCuota,
  getArgentinaDate,
  getDayIndex,
  getHorarioCupoUsage,
  getTotalSessionLimit,
  inferPeriodStart,
  normalizePlanDuration,
  resolveSlots,
} from '../services/accessRules.service.js';
import { runSerializableTransaction } from '../services/transaction.service.js';
import { parseFeeDate } from '../services/feeDates.service.js';
import { localFeeToday } from '../services/feeCycle.service.js';
import { calculateLateFee, currentLateFeeSettings } from '../services/lateFee.service.js';
import { attachOnlinePayments, onlinePaymentLock } from '../services/memberPayments.service.js';
import { activeDebitForUser, cancelDebitForUser } from '../services/automaticDebit.service.js';

// Un pago con Mercado Pago en curso o un débito automático bloquean las acciones manuales sobre la
// cuota: así no puede haber un cobro doble. Ver MERCADOPAGO.md.
const rejectIfOnlinePayment = async (req: Request, res: Response, cuotaId: number): Promise<boolean> => {
  const lock = await onlinePaymentLock(req.tenant!.id, cuotaId);
  if (!lock) return false;
  res.status(409).json(lock);
  return true;
};

// Última cuota de un socio con débito automático. Sin cuotas, su ciclo vuelve al estado de alta y el cron deja de
// generarlas, pero Mercado Pago seguiría cobrando sin una cuota que marcar como pagada. Por eso el admin confirma
// (`?cancelarDebito=1`) y primero se da de baja el débito. Si Mercado Pago no lo confirma, la cuota no se elimina.
// Devuelve false si ya respondió.
const confirmLastFeeDebit = async (req: Request, res: Response, cuotaId: number): Promise<boolean> => {
  const cuota = await prisma.cuota.findUnique({ where: { ID_Cuota: cuotaId }, select: { ID_Usuario: true } });
  if (!cuota) return true;
  const [cuotas, debit] = await Promise.all([
    prisma.cuota.count({ where: { ID_Usuario: cuota.ID_Usuario } }),
    activeDebitForUser(req.tenant!.id, cuota.ID_Usuario),
  ]);
  if (cuotas > 1 || !debit) return true;
  if (req.query.cancelarDebito !== '1') {
    res.status(409).json({
      code: 'ULTIMA_CUOTA_CON_DEBITO',
      message: 'Es la última cuota del socio y tiene débito automático. Si la eliminás, también se da de baja el débito en Mercado Pago.',
    });
    return false;
  }
  try {
    await cancelDebitForUser(req.tenant!.id, cuota.ID_Usuario, {
      by: `Admin · ${req.user!.email}`, reason: 'Se eliminó la última cuota del socio en Gymhour.',
    });
    return true;
  } catch (error) {
    console.error('[mercadopago] no se pudo cancelar el débito al eliminar la última cuota', cuota.ID_Usuario, error);
    const reconnect = ['MP_RECONNECT_REQUIRED', 'MP_NOT_CONNECTED'].includes((error as { code?: string })?.code ?? '');
    res.status(502).json({ message: reconnect
      ? 'El socio tiene débito automático y la conexión con Mercado Pago necesita reconectarse. Reconectala en Configuración para poder darlo de baja.'
      : 'No pudimos dar de baja el débito automático del socio en Mercado Pago, así que la cuota no se eliminó. Probá de nuevo en unos minutos.' });
    return false;
  }
};

// Agrega a cada cuota impaga el recargo que correspondería si se pagara hoy.
const withSuggestedLateFee = async <T extends { pagada: boolean; importe: number; vence: Date }>(cuotas: T[]) => {
  if (!cuotas.some(cuota => !cuota.pagada)) return cuotas.map(cuota => ({ ...cuota, recargoSugerido: null }));
  const [settings, today] = await Promise.all([currentLateFeeSettings(), localFeeToday()]);
  return cuotas.map(cuota => ({
    ...cuota,
    recargoSugerido: cuota.pagada ? null : calculateLateFee(cuota, settings, today),
  }));
};

type CuotaReturn = {
  ID_Cuota: number;
  mes: string;
  importe: number;
  vence: Date;
  plan?: string;
  pagada: boolean;
  vencida: boolean;
  formaPago: string | null;
  fechaPago: Date | null;
  ID_Usuario: number;
  User: {
    ID_Usuario: number;
    email: string;
    nombre: string | null;
    apellido: string | null;
    // … otros campos de usuario que quieras incluir
  };
};

type TurnoCandidato = {
  ID_Usuario: number;
  usuario: string;
  ID_HorarioClase: number;
  fecha: Date;
  cupos: number;
  nombreClase: string | null;
  diaSemana: string;
};

const CREATE_MANY_CHUNK_SIZE = 500;

// Cómo se dio de alta la cuota. MANUAL = alta individual (proporcional al mes).
// MASIVA = generación del mes para todos los alumnos (período completo del plan).
const CUOTA_ORIGEN = {
  MANUAL: 'MANUAL',
  MASIVA: 'MASIVA',
} as const;

const getWallClockTimeParts = (date: Date): { hours: number; minutes: number } => {
  const iso = date.toISOString();
  return {
    hours: Number(iso.slice(11, 13)),
    minutes: Number(iso.slice(14, 16)),
  };
};

const buildUsuarioNombre = (user: { ID_Usuario: number; nombre: string | null; apellido: string | null }) => (
  `${user.nombre || ""} ${user.apellido || ""}`.trim() || `ID ${user.ID_Usuario}`
);

// Las claves se arman sobre el SLOT (clase + día + hora), no sobre el ID_HorarioClase:
// una misma sesión puede estar repartida en varios horarios hermanos y hay que tratarla
// como una sola a la hora de deduplicar turnos y de contar cupos.
const buildTurnoKey = (ID_Usuario: number, slotKey: string, fecha: Date): string => (
  `${ID_Usuario}:${slotKey}:${fecha.getTime()}`
);

const buildSlotFechaKey = (slotKey: string, fecha: Date): string => (
  `${slotKey}:${fecha.getTime()}`
);

const chunkArray = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

const formatDateArg = (date: Date | null | undefined): string | null => {
  if (!date) return null;
  const d = new Date(date);
  if (isNaN(d.getTime())) return null;
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = d.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
};

const buildBlockingCuotaMessage = (cuota: {
  ID_Cuota: number;
  mes: string;
  fechaInicio: Date | null;
  fechaFin: Date | null;
}): string => {
  const desde = formatDateArg(cuota.fechaInicio);
  const hasta = formatDateArg(cuota.fechaFin);
  if (desde && hasta) {
    return `No se creó la cuota porque el alumno ya tiene una cuota vigente desde ${desde} hasta ${hasta}.`;
  }
  return `No se creó la cuota porque el alumno ya tiene una cuota registrada para el mes ${cuota.mes}.`;
};

const buildInvalidVenceMessage = (fechaInicio: Date): string => (
  `La fecha de vencimiento debe ser posterior a la fecha de inicio de la cuota (${formatDateArg(fechaInicio)}).`
);

const getUtcDayTime = (date: Date): number => (
  Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
);

const validateVenceAfterStart = (venceDate: Date, fechaInicio: Date): string | null => (
  getUtcDayTime(venceDate) > getUtcDayTime(fechaInicio) ? null : buildInvalidVenceMessage(fechaInicio)
);

const parseMesParam = (mes: unknown): { year: number; monthIndex: number } | null => {
  const match = String(mes || "").match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || month < 1 || month > 12) return null;

  return { year, monthIndex: month - 1 };
};

// El vencimiento tiene que caer DENTRO del mes de la cuota: la cuota de agosto no puede
// vencer en septiembre ni en julio. Se compara en UTC porque el front manda la fecha
// elegida como hora de pared en UTC (Date.UTC(año, mes, día, 23:59:59)).
const validateVenceWithinMes = (venceDate: Date, mes: string): string | null => {
  const parsed = parseMesParam(mes);
  if (!parsed) return "Mes inválido. Usá el formato YYYY-MM";

  const mismoMes = venceDate.getUTCFullYear() === parsed.year
    && venceDate.getUTCMonth() === parsed.monthIndex;
  if (mismoMes) return null;

  const mesPedido = `${String(parsed.monthIndex + 1).padStart(2, "0")}/${parsed.year}`;
  return `La fecha de vencimiento debe estar dentro del mes de la cuota (${mesPedido}). Ingresaste ${formatDateArg(venceDate)}.`;
};

// Validación completa del vencimiento: dentro del mes de la cuota y posterior a su inicio.
const validateVence = (venceDate: Date, mes: string, fechaInicio: Date): string | null => (
  validateVenceWithinMes(venceDate, mes) ?? validateVenceAfterStart(venceDate, fechaInicio)
);

const startOfLocalDay = (date: Date): Date => (
  new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0)
);

const roundMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const FREE_PLAN_PAYMENT_METHOD = "Plan gratuito";

const isFreePlan = (plan: { precio?: number | null } | null | undefined): boolean => (
  Number(plan?.precio) === 0
);

const buildCuotaPaymentData = (
  plan: { precio?: number | null } | null | undefined,
  requestedImporte: number,
  formaPago: string | null = null,
  paidAt: Date = getArgentinaDate(),
): Pick<Prisma.CuotaCreateManyInput, "importe" | "pagada" | "vencida" | "formaPago" | "fechaPago"> => {
  if (isFreePlan(plan)) {
    return {
      importe: 0,
      pagada: true,
      vencida: false,
      formaPago: FREE_PLAN_PAYMENT_METHOD,
      fechaPago: paidAt,
    };
  }

  return {
    importe: requestedImporte,
    pagada: false,
    vencida: false,
    formaPago: formaPago || null,
    fechaPago: null,
  };
};

// Equivalente mensual del precio del plan: la cuota manual cobra SIEMPRE un mes, aunque
// el plan sea trimestral, semestral o anual.
const getManualMonthlyEquivalentPrice = (plan: { precio: number; duracion?: string | null } | null | undefined): number | null => {
  const precioPlan = Number(plan?.precio);
  if (!Number.isFinite(precioPlan)) return null;

  switch (normalizePlanDuration(plan?.duracion)) {
    case "TRIMESTRAL":
      return precioPlan / 3;
    case "SEMESTRAL":
      return precioPlan / 6;
    case "ANUAL":
      return precioPlan / 12;
    case "SEMANAL":
    case "MENSUAL":
    default:
      return precioPlan;
  }
};

const calculateManualCuotaPreview = (mes: string, plan: { precio: number; duracion?: string | null } | null | undefined) => {
  const parsedMes = parseMesParam(mes);
  if (!parsedMes) return null;

  const { year, monthIndex } = parsedMes;
  const monthStart = new Date(year, monthIndex, 1, 0, 0, 0, 0);
  const monthEnd = new Date(year, monthIndex + 1, 0, 23, 59, 59, 999);
  const diasDelMes = monthEnd.getDate();
  const today = startOfLocalDay(getArgentinaDate());
  const isCurrentMonth = today.getFullYear() === year && today.getMonth() === monthIndex;
  const fechaInicioSugerida = isCurrentMonth ? today : monthStart;
  const msPerDay = 24 * 60 * 60 * 1000;
  const diasCubiertos = Math.max(
    0,
    Math.floor((startOfLocalDay(monthEnd).getTime() - startOfLocalDay(fechaInicioSugerida).getTime()) / msPerDay) + 1
  );
  const precioMensualEquivalente = getManualMonthlyEquivalentPrice(plan);

  return {
    fechaInicioSugerida,
    fechaFinSugerida: monthEnd,
    diasCubiertos,
    diasDelMes,
    importeSugerido: precioMensualEquivalente !== null
      ? roundMoney((precioMensualEquivalente * diasCubiertos) / diasDelMes)
      : null,
  };
};

// La cuota manual cubre SIEMPRE hasta el fin del mes calendario, sin importar la duración
// del plan del alumno: es una cuota proporcional del mes, no el período del plan. La
// generación masiva es la que sí respeta la duración del plan.
const buildManualCuotaMonthPeriod = (
  mes: string,
  explicitStart?: Date | null,
): { fechaInicio: Date; fechaFin: Date } | null => {
  const parsedMes = parseMesParam(mes);
  if (!parsedMes) return null;

  const { year, monthIndex } = parsedMes;
  return {
    fechaInicio: explicitStart || new Date(year, monthIndex, 1, 0, 0, 0, 0),
    fechaFin: new Date(year, monthIndex + 1, 0, 23, 59, 59, 999),
  };
};

// Select compartido por toda la generación masiva: solo alumnos (role cliente) activos con plan.
const USUARIO_PLAN_SELECT = {
  ID_Usuario: true,
  nombre: true,
  apellido: true,
  ID_Plan: true,
  usaTurnosFijos: true,
  plan: true,
} satisfies Prisma.UserSelect;

type UsuarioConPlan = Prisma.UserGetPayload<{ select: typeof USUARIO_PLAN_SELECT }>;

type UsuariosPendientesResult = {
  pendientes: UsuarioConPlan[];
  usuariosOmitidosPorCuotaExistente: number;
  usuariosOmitidosPorPlanSemanal: number;
};

const filtrarUsuariosPendientesPorPeriodo = async (
  usuarios: UsuarioConPlan[],
  mes: string,
): Promise<UsuariosPendientesResult> => {
  const pendientes: UsuarioConPlan[] = [];
  let usuariosOmitidosPorCuotaExistente = 0;
  let usuariosOmitidosPorPlanSemanal = 0;

  for (const usuario of usuarios) {
    const duration = normalizePlanDuration(usuario.plan?.duracion);
    if (duration === "SEMANAL") {
      usuariosOmitidosPorPlanSemanal += 1;
      continue;
    }

    const { fechaInicio, fechaFin } = buildCuotaPeriod(mes, duration);
    const blockingCuota = await findBlockingCuotaForPeriod(usuario.ID_Usuario, mes, fechaInicio, fechaFin);
    if (blockingCuota) {
      usuariosOmitidosPorCuotaExistente += 1;
      continue;
    }

    pendientes.push(usuario);
  }

  return { pendientes, usuariosOmitidosPorCuotaExistente, usuariosOmitidosPorPlanSemanal };
};

type ConflictoCupo = {
  ID_HorarioClase: number;
  fecha: string;
  clase: string | null;
  diaSemana: string;
  cupos: number;
  turnosExistentes: number;
  reservasFijasPendientes: number;
  turnosSolicitados: number;
  exceso: number;
  usuariosAfectados: Array<{ ID_Usuario: number; nombre: string }>;
};

type PlanMasivoResult = {
  cuotasData: Prisma.CuotaCreateManyInput[];
  turnosACrear: TurnoCandidato[];
  conflictosCupo: ConflictoCupo[];
  turnosOmitidosPorExistentes: number;
};

class CupoConflictError extends Error {
  conflictosCupo: ConflictoCupo[];

  constructor(conflictosCupo: ConflictoCupo[]) {
    super(`Hay ${conflictosCupo.length} horario(s) sin cupo suficiente para los turnos fijos.`);
    this.name = "CupoConflictError";
    this.conflictosCupo = conflictosCupo;
  }
}

const isCupoConflictError = (error: unknown): error is CupoConflictError => (
  error instanceof CupoConflictError
);

const USUARIO_TURNOS_FIJOS_SELECT = {
  ID_Usuario: true,
  nombre: true,
  apellido: true,
  usaTurnosFijos: true,
  TurnosFijos: {
    where: { activo: true },
    orderBy: { ID_HorarioClase: "asc" as const },
    include: {
      HorarioClase: {
        include: { Clase: { select: { nombre: true } } },
      },
    },
  },
} satisfies Prisma.UserSelect;

type UsuarioConTurnosFijos = Prisma.UserGetPayload<{ select: typeof USUARIO_TURNOS_FIJOS_SELECT }>;

type CuotaTurnosBase = {
  ID_Cuota?: number;
  ID_Usuario: number;
  fechaInicio: Date | null;
  fechaFin: Date | null;
  planSesionesTotalesSnapshot?: number | null;
  planSesionesSemanaSnapshot?: number | null;
  Plan?: {
    sesionesTotales?: number | null;
    sesionesPorSemana?: number | null;
  } | null;
};

const construirCandidatosTurnosFijosUsuario = (
  user: UsuarioConTurnosFijos,
  cuota: CuotaTurnosBase,
): TurnoCandidato[] => {
  if (!user.usaTurnosFijos || user.TurnosFijos.length === 0 || !cuota.fechaInicio || !cuota.fechaFin) {
    return [];
  }

  const totalLimit = getTotalSessionLimit(cuota);
  const candidatos: TurnoCandidato[] = [];
  const cursor = new Date(cuota.fechaInicio);
  cursor.setHours(0, 0, 0, 0);
  const end = new Date(cuota.fechaFin);
  end.setHours(23, 59, 59, 999);
  const nowArg = getArgentinaDate();

  while (cursor <= end) {
    if (totalLimit > 0 && candidatos.length >= totalLimit) break;

    for (const fixed of user.TurnosFijos) {
      if (totalLimit > 0 && candidatos.length >= totalLimit) break;
      const horario = fixed.HorarioClase;
      if (!horario) continue;

      const expectedDay = getDayIndex(horario.diaSemana);
      if (expectedDay === undefined || cursor.getDay() !== expectedDay) continue;

      const horaIni = getWallClockTimeParts(new Date(horario.horaIni));
      const fechaTurno = new Date(Date.UTC(
        cursor.getFullYear(),
        cursor.getMonth(),
        cursor.getDate(),
        horaIni.hours,
        horaIni.minutes,
        0,
        0
      ));

      if (fechaTurno <= nowArg) continue;

      candidatos.push({
        ID_Usuario: user.ID_Usuario,
        usuario: buildUsuarioNombre(user),
        ID_HorarioClase: horario.ID_HorarioClase,
        fecha: fechaTurno,
        cupos: horario.cupos,
        nombreClase: horario.Clase?.nombre ?? null,
        diaSemana: horario.diaSemana,
      });
    }

    cursor.setDate(cursor.getDate() + 1);
  }

  return candidatos;
};

const validarCupoTurnosCandidatos = async (
  candidatos: TurnoCandidato[],
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<{
  turnosACrear: TurnoCandidato[];
  conflictosCupo: ConflictoCupo[];
  turnosOmitidosPorExistentes: number;
}> => {
  if (candidatos.length === 0) {
    return { turnosACrear: [], conflictosCupo: [], turnosOmitidosPorExistentes: 0 };
  }

  // Un candidato puede apuntar a un horario desactivado (slot fragmentado). Resolvemos el
  // slot de cada uno: los hermanos definen la ocupación y el vigente define la capacidad
  // y el horario sobre el que se va a escribir el turno.
  const slots = await resolveSlots(candidatos.map(c => c.ID_HorarioClase), client);
  const slotDe = (ID_HorarioClase: number) => slots.get(ID_HorarioClase);
  const slotKeyDe = (ID_HorarioClase: number) => slotDe(ID_HorarioClase)?.slotKey ?? `horario:${ID_HorarioClase}`;

  // Todo hermano de todo slot involucrado: es el universo de turnos a mirar.
  const slotKeyByHorario = new Map<number, string>();
  for (const slot of slots.values()) {
    for (const id of slot.horarioIds) slotKeyByHorario.set(id, slot.slotKey);
  }
  const horarioIds = Array.from(slotKeyByHorario.keys());
  const minFecha = new Date(Math.min(...candidatos.map(c => c.fecha.getTime())));
  const maxFecha = new Date(Math.max(...candidatos.map(c => c.fecha.getTime())));

  const turnosExistentes = horarioIds.length
    ? await client.turno.findMany({
      where: {
        ID_HorarioClase: { in: horarioIds },
        fecha: { gte: minFecha, lte: maxFecha },
      },
      select: {
        ID_Usuario: true,
        ID_HorarioClase: true,
        fecha: true,
        estado: true,
      },
    })
    : [];

  const existingTurnoKeys = new Set<string>();

  for (const turno of turnosExistentes) {
    const fechaTurno = new Date(turno.fecha);

    if (turno.estado !== "CANCELADO") {
      const slotKey = slotKeyByHorario.get(turno.ID_HorarioClase) ?? `horario:${turno.ID_HorarioClase}`;
      existingTurnoKeys.add(buildTurnoKey(turno.ID_Usuario, slotKey, fechaTurno));
    }
  }

  // Los turnos se escriben SIEMPRE sobre el horario vigente del slot, nunca sobre el
  // desactivado al que puede apuntar el TurnoFijo. Además se descarta cualquier repetido
  // dentro del mismo lote: si un alumno tuviera fijos en dos hermanos del mismo slot, es
  // una sola sesión y le corresponde un solo turno.
  const clavesACrear = new Set<string>();
  const turnosACrear = candidatos
    .filter(c => !existingTurnoKeys.has(buildTurnoKey(c.ID_Usuario, slotKeyDe(c.ID_HorarioClase), c.fecha)))
    .filter(c => {
      const clave = buildTurnoKey(c.ID_Usuario, slotKeyDe(c.ID_HorarioClase), c.fecha);
      if (clavesACrear.has(clave)) return false;
      clavesACrear.add(clave);
      return true;
    })
    .map(c => {
      const slot = slotDe(c.ID_HorarioClase);
      if (!slot) return c;
      return {
        ...c,
        ID_HorarioClase: slot.vigente.ID_HorarioClase,
        cupos: slot.vigente.cupos,
      };
    });
  const turnosOmitidosPorExistentes = candidatos.length - turnosACrear.length;

  const candidatosPorSlotFecha = new Map<string, {
    ID_HorarioClase: number;
    horarioIds: number[];
    fecha: Date;
    cupos: number;
    nombreClase: string | null;
    diaSemana: string;
    candidatos: TurnoCandidato[];
  }>();

  for (const candidato of turnosACrear) {
    const slot = slotDe(candidato.ID_HorarioClase);
    const slotKey = slot?.slotKey ?? `horario:${candidato.ID_HorarioClase}`;
    const key = buildSlotFechaKey(slotKey, candidato.fecha);
    const group = candidatosPorSlotFecha.get(key);

    if (group) {
      group.candidatos.push(candidato);
    } else {
      candidatosPorSlotFecha.set(key, {
        ID_HorarioClase: slot?.vigente.ID_HorarioClase ?? candidato.ID_HorarioClase,
        horarioIds: slot?.horarioIds ?? [candidato.ID_HorarioClase],
        fecha: candidato.fecha,
        cupos: slot?.vigente.cupos ?? candidato.cupos,
        nombreClase: candidato.nombreClase,
        diaSemana: candidato.diaSemana,
        candidatos: [candidato],
      });
    }
  }

  const conflictosCupo = (await Promise.all(Array.from(candidatosPorSlotFecha.values())
    .map(async group => {
      const usage = await getHorarioCupoUsage(group.ID_HorarioClase, group.fecha, {
        releaseFixedReservationForUserIds: group.candidatos.map(c => c.ID_Usuario),
        client,
        horarioIds: group.horarioIds,
      });
      const turnosExistentesActivos = usage.turnosActivos;
      const reservasFijasPendientes = usage.reservasFijasPendientes;
      const turnosSolicitados = group.candidatos.length;
      const total = turnosExistentesActivos + reservasFijasPendientes + turnosSolicitados;

      return {
        ID_HorarioClase: group.ID_HorarioClase,
        fecha: group.fecha.toISOString(),
        clase: group.nombreClase,
        diaSemana: group.diaSemana,
        cupos: group.cupos,
        turnosExistentes: turnosExistentesActivos,
        reservasFijasPendientes,
        turnosSolicitados,
        exceso: total - group.cupos,
        usuariosAfectados: group.candidatos.map(c => ({
          ID_Usuario: c.ID_Usuario,
          nombre: c.usuario,
        })),
      };
    }))).filter(conflict => conflict.exceso > 0);

  return { turnosACrear, conflictosCupo, turnosOmitidosPorExistentes };
};

const crearTurnosFijosParaCuota = async (
  tx: Prisma.TransactionClient,
  cuotaId: number,
  candidatos: TurnoCandidato[],
): Promise<number> => {
  const finalValidation = await validarCupoTurnosCandidatos(candidatos, tx);
  if (finalValidation.conflictosCupo.length > 0) {
    throw new CupoConflictError(finalValidation.conflictosCupo);
  }

  const fechaCreacion = getArgentinaDate();
  const turnosData: Prisma.TurnoCreateManyInput[] = finalValidation.turnosACrear.map(candidato => ({
    fecha: candidato.fecha,
    estado: "ACTIVO",
    origen: "FIJO",
    fechaCreacion,
    ID_HorarioClase: candidato.ID_HorarioClase,
    ID_Usuario: candidato.ID_Usuario,
    ID_Cuota: cuotaId,
  }));

  let turnosGenerados = 0;
  for (const chunk of chunkArray(turnosData, CREATE_MANY_CHUNK_SIZE)) {
    const result = await tx.turno.createMany({ data: chunk, skipDuplicates: true });
    turnosGenerados += result.count;
  }

  return turnosGenerados;
};

/**
 * Construye las cuotas + los candidatos de turnos fijos de un conjunto de alumnos y valida los cupos
 * de cada horario/fecha. NO crea nada: lo usan tanto la validación previa (preparar) como cada lote.
 * Saltea turnos en fechas/horarios ya pasados y respeta el tope de sesiones totales del plan.
 */
const construirPlanMasivo = async (
  usuarios: UsuarioConPlan[],
  mes: string,
  venceDate: Date,
  formaPago: string | null,
): Promise<PlanMasivoResult> => {
  const usuariosConTurnos = usuarios.filter(u => u.usaTurnosFijos);
  const turnosFijos = usuariosConTurnos.length > 0
    ? await prisma.turnoFijo.findMany({
        where: {
          ID_Usuario: { in: usuariosConTurnos.map(u => u.ID_Usuario) },
          activo: true,
        },
        include: {
          HorarioClase: {
            include: { Clase: { select: { nombre: true } } },
          },
        },
      })
    : [];

  const turnosFijosByUser = new Map<number, typeof turnosFijos>();
  for (const tf of turnosFijos) {
    const arr = turnosFijosByUser.get(tf.ID_Usuario);
    if (arr) arr.push(tf);
    else turnosFijosByUser.set(tf.ID_Usuario, [tf]);
  }

  const periodStart = inferPeriodStart(mes);
  const cuotasData: Prisma.CuotaCreateManyInput[] = [];
  const candidatos: TurnoCandidato[] = [];
  // No generar turnos en fechas/horarios ya pasados (mismo marco wall-clock que fechaTurno).
  const nowArg = getArgentinaDate();

  for (const u of usuarios) {
    if (!u.plan) continue;

    const duration = normalizePlanDuration(u.plan.duracion);
    const periodEnd = calculatePeriodEnd(periodStart, duration);

    cuotasData.push({
      ID_Usuario: u.ID_Usuario,
      ID_Plan: u.ID_Plan,
      mes,
      vence: venceDate,
      fechaInicio: periodStart,
      fechaFin: periodEnd,
      origen: CUOTA_ORIGEN.MASIVA,
      ...buildCuotaPaymentData(u.plan, Number(u.plan.precio), formaPago, nowArg),
      ...buildCuotaPlanSnapshot(u.plan)
    });

    const userTurnos = turnosFijosByUser.get(u.ID_Usuario) ?? [];
    if (userTurnos.length === 0) continue;

    // Tope: no generar más turnos que las sesiones totales del plan.
    const totalLimit = Number(u.plan.sesionesTotales || 0);
    let userCreated = 0;
    const cursor = new Date(periodStart);
    cursor.setHours(0, 0, 0, 0);
    const end = new Date(periodEnd);
    end.setHours(23, 59, 59, 999);

    while (cursor <= end) {
      if (totalLimit > 0 && userCreated >= totalLimit) break;
      for (const fixed of userTurnos) {
        if (totalLimit > 0 && userCreated >= totalLimit) break;
        const horario = fixed.HorarioClase;
        if (!horario) continue;
        const expectedDay = getDayIndex(horario.diaSemana);

        if (expectedDay === undefined || cursor.getDay() !== expectedDay) {
          continue;
        }

        const horaIni = getWallClockTimeParts(new Date(horario.horaIni));
        const fechaTurno = new Date(Date.UTC(
          cursor.getFullYear(),
          cursor.getMonth(),
          cursor.getDate(),
          horaIni.hours,
          horaIni.minutes,
          0,
          0
        ));

        // Turno en fecha/horario ya pasado: no se genera (tampoco consume el tope de sesiones).
        if (fechaTurno <= nowArg) continue;

        candidatos.push({
          ID_Usuario: u.ID_Usuario,
          usuario: buildUsuarioNombre(u),
          ID_HorarioClase: horario.ID_HorarioClase,
          fecha: fechaTurno,
          cupos: horario.cupos,
          nombreClase: horario.Clase?.nombre ?? null,
          diaSemana: horario.diaSemana,
        });
        userCreated += 1;
      }
      cursor.setDate(cursor.getDate() + 1);
    }
  }

  const { turnosACrear, conflictosCupo, turnosOmitidosPorExistentes } =
    await validarCupoTurnosCandidatos(candidatos);

  return { cuotasData, turnosACrear, conflictosCupo, turnosOmitidosPorExistentes };
};

/**
 * Persiste las cuotas y sus turnos dentro de una transacción (tx). Reutilizado por la generación
 * de una sola request y por cada lote. Revalida solapamientos dentro de la transacción.
 */
const persistirCuotasYTurnos = async (
  tx: Prisma.TransactionClient,
  mes: string,
  cuotasData: Prisma.CuotaCreateManyInput[],
  turnosACrear: TurnoCandidato[],
): Promise<{ cuotasCreadas: number; turnosGenerados: number; cuotasOmitidasPorCuotaExistente: number }> => {
  const cuotasSeguras: Prisma.CuotaCreateManyInput[] = [];

  for (const cuota of cuotasData) {
    const ID_Usuario = Number(cuota.ID_Usuario);
    const fechaInicio = cuota.fechaInicio ? new Date(cuota.fechaInicio as Date) : inferPeriodStart(mes);
    const fechaFin = cuota.fechaFin ? new Date(cuota.fechaFin as Date) : calculatePeriodEnd(fechaInicio, cuota.planDuracionSnapshot || "MENSUAL");
    const blockingCuota = await findBlockingCuotaForPeriod(ID_Usuario, mes, fechaInicio, fechaFin, tx);
    if (!blockingCuota) {
      cuotasSeguras.push(cuota);
    }
  }

  if (cuotasSeguras.length === 0) {
    return {
      cuotasCreadas: 0,
      turnosGenerados: 0,
      cuotasOmitidasPorCuotaExistente: cuotasData.length,
    };
  }

  const cuotasCreadas = await tx.cuota.createMany({ data: cuotasSeguras });
  const idsCreados = cuotasSeguras.map(c => Number(c.ID_Usuario));
  const idsCreadosSet = new Set(idsCreados);

  const cuotas = await tx.cuota.findMany({
    where: { mes, ID_Usuario: { in: idsCreados } },
    select: { ID_Cuota: true, ID_Usuario: true }
  });

  const cuotaByUsuario = new Map(cuotas.map(c => [c.ID_Usuario, c.ID_Cuota]));

  if (cuotaByUsuario.size < idsCreados.length) {
    throw new Error("No se pudieron recuperar todas las cuotas creadas para generar turnos");
  }

  const candidatosFinales = turnosACrear.filter(candidato => idsCreadosSet.has(candidato.ID_Usuario));
  const finalValidation = await validarCupoTurnosCandidatos(candidatosFinales, tx);
  if (finalValidation.conflictosCupo.length > 0) {
    throw new CupoConflictError(finalValidation.conflictosCupo);
  }

  const fechaCreacion = getArgentinaDate();
  const turnosData: Prisma.TurnoCreateManyInput[] = finalValidation.turnosACrear.map(candidato => {
    const ID_Cuota = cuotaByUsuario.get(candidato.ID_Usuario);
    if (!ID_Cuota) {
      throw new Error(`No se encontro cuota creada para el usuario ${candidato.ID_Usuario}`);
    }

    return {
      fecha: candidato.fecha,
      estado: "ACTIVO",
      origen: "FIJO",
      fechaCreacion,
      ID_HorarioClase: candidato.ID_HorarioClase,
      ID_Usuario: candidato.ID_Usuario,
      ID_Cuota,
    };
  });

  let turnosGenerados = 0;
  for (const chunk of chunkArray(turnosData, CREATE_MANY_CHUNK_SIZE)) {
    const result = await tx.turno.createMany({ data: chunk, skipDuplicates: true });
    turnosGenerados += result.count;
  }

  return {
    cuotasCreadas: cuotasCreadas.count,
    turnosGenerados,
    cuotasOmitidasPorCuotaExistente: cuotasData.length - cuotasSeguras.length,
  };
};

// 1. Crear cuota
const createCuota = async (req: Request, res: Response): Promise<void> => {
  try {
    const idUsuarioParam = req.params.idUsuario;
    const { ID_Usuario, mes, importe, vence, fechaInicio, fechaFin } = req.body;
    const usuarioId = idUsuarioParam ? Number(idUsuarioParam) : Number(ID_Usuario);
    const importeText = String(importe ?? '').trim();
    const importeNumber = Number(importeText);

    if (!usuarioId || !mes || !importeText || !vence) {
      res.status(400).json({ message: 'Completá todos los campos obligatorios.' });
      return;
    }
    if (!Number.isFinite(importeNumber)) {
      res.status(400).json({ message: "'importe' no es válido" });
      return;
    }
    const venceDate = new Date(vence);
    if (isNaN(venceDate.getTime())) {
      res.status(400).json({ message: "'vence' no es una fecha válida" });
      return;
    }

    const usuario = await prismaU.findUnique({
      where: { ID_Usuario: usuarioId },
      select: {
        ID_Usuario: true,
        ID_Plan: true,
        plan: true
      }
    });
    if (!usuario) {
      res.status(404).json({ message: 'No encontramos ese usuario.' });
      return;
    }

    const explicitStart = fechaInicio ? new Date(fechaInicio) : null;
    const explicitEnd = fechaFin ? new Date(fechaFin) : null;
    if ((explicitStart && isNaN(explicitStart.getTime())) || (explicitEnd && isNaN(explicitEnd.getTime()))) {
      res.status(400).json({ message: "'fechaInicio' o 'fechaFin' no son fechas válidas" });
      return;
    }

    const manualPeriod = buildManualCuotaMonthPeriod(mes, explicitStart);
    if (!manualPeriod) {
      res.status(400).json({ message: "Elegí un mes válido." });
      return;
    }
    const { fechaInicio: periodStart, fechaFin: periodEnd } = manualPeriod;
    const venceError = validateVence(venceDate, mes, periodStart);
    if (venceError) {
      res.status(400).json({ message: venceError });
      return;
    }

    const blockingCuota = await findBlockingCuotaForPeriod(usuarioId, mes, periodStart, periodEnd);
    if (blockingCuota) {
      res.status(409).json({
        message: buildBlockingCuotaMessage(blockingCuota),
        cuotaExistente: blockingCuota,
      });
      return;
    }

    const snapshot = buildCuotaPlanSnapshot(usuario.plan);
    const paymentData = buildCuotaPaymentData(usuario.plan, importeNumber);

    const nuevaCuota = await prismaC.create({
      data: {
        ID_Usuario: usuarioId,
        ID_Plan: usuario.ID_Plan,
        mes,
        vence: venceDate,
        fechaInicio: periodStart,
        fechaFin: periodEnd,
        origen: CUOTA_ORIGEN.MANUAL,
        ...paymentData,
        ...snapshot
      },
      include: {
        User: { select: { ID_Usuario: true, email: true, nombre: true, apellido: true } },
        Plan: true
      }
    });

    const { created: turnosGenerados, errores: turnosNoGenerados } = await generateFixedTurnosForCuota(nuevaCuota);

    res.status(201).json({
      message: 'Cuota creada exitosamente',
      cuota: nuevaCuota,
      turnosGenerados,
      ...(turnosNoGenerados.length > 0 && {
        advertencias: {
          mensaje: `${turnosNoGenerados.length} turno(s) no se pudieron generar por falta de cupo en el horario. Revisá los turnos fijos del alumno.`,
          detalles: turnosNoGenerados
        }
      })
    });
  } catch (error: any) {
    respondUnexpected(res, error, "crear la cuota");
  }
};

const getCuotaManualPreview = async (req: Request, res: Response): Promise<void> => {
  try {
    const usuarioId = Number(req.params.idUsuario);
    const mes = String(req.query.mes || "");

    if (!usuarioId || !parseMesParam(mes)) {
      res.status(400).json({ message: "Revisá el alumno y el mes seleccionados." });
      return;
    }

    const usuario = await prisma.user.findUnique({
      where: { ID_Usuario: usuarioId },
      select: {
        ID_Usuario: true,
        ID_Plan: true,
        plan: {
          select: {
            ID_Plan: true,
            nombre: true,
            precio: true,
            duracion: true,
          },
        },
      },
    });

    if (!usuario) {
      res.status(404).json({ message: "No encontramos ese usuario." });
      return;
    }

    const preview = calculateManualCuotaPreview(mes, usuario.plan);
    if (!preview) {
      res.status(400).json({ message: "Elegí un mes válido." });
      return;
    }

    res.status(200).json({
      plan: usuario.plan
        ? {
          id: usuario.plan.ID_Plan,
          nombre: usuario.plan.nombre,
          precio: usuario.plan.precio,
          duracion: usuario.plan.duracion,
        }
        : null,
      importeSugerido: usuario.plan ? preview.importeSugerido : null,
      fechaInicioSugerida: preview.fechaInicioSugerida.toISOString(),
      fechaFinSugerida: preview.fechaFinSugerida.toISOString(),
      diasCubiertos: preview.diasCubiertos,
      diasDelMes: preview.diasDelMes,
    });
  } catch (error: any) {
    respondUnexpected(res, error, "calcular la cuota");
  }
};

const prepararCuotaUsuarioLotes = async (req: Request, res: Response): Promise<void> => {
  try {
    const usuarioId = Number(req.params.idUsuario || req.body.ID_Usuario);
    const { mes, importe, vence, fechaInicio, fechaFin } = req.body;
    const importeText = String(importe ?? '').trim();

    if (!usuarioId || !mes || !importeText || !vence) {
      res.status(400).json({ message: 'Completá todos los campos obligatorios.' });
      return;
    }

    const importeNumber = Number(importeText);
    if (!Number.isFinite(importeNumber)) {
      res.status(400).json({ message: "'importe' no es válido" });
      return;
    }

    const venceDate = new Date(vence);
    if (isNaN(venceDate.getTime())) {
      res.status(400).json({ message: "'vence' no es una fecha válida" });
      return;
    }

    const usuario = await prisma.user.findUnique({
      where: { ID_Usuario: usuarioId },
      select: {
        ID_Usuario: true,
        ID_Plan: true,
        plan: true,
      },
    });

    if (!usuario) {
      res.status(404).json({ message: 'No encontramos ese usuario.' });
      return;
    }

    const explicitStart = fechaInicio ? new Date(fechaInicio) : null;
    const explicitEnd = fechaFin ? new Date(fechaFin) : null;
    if ((explicitStart && isNaN(explicitStart.getTime())) || (explicitEnd && isNaN(explicitEnd.getTime()))) {
      res.status(400).json({ message: "'fechaInicio' o 'fechaFin' no son fechas válidas" });
      return;
    }

    const manualPeriod = buildManualCuotaMonthPeriod(mes, explicitStart);
    if (!manualPeriod) {
      res.status(400).json({ message: "Elegí un mes válido." });
      return;
    }
    const { fechaInicio: periodStart, fechaFin: periodEnd } = manualPeriod;
    const venceError = validateVence(venceDate, mes, periodStart);
    if (venceError) {
      res.status(400).json({ message: venceError });
      return;
    }

    const snapshot = buildCuotaPlanSnapshot(usuario.plan);
    const userWithTurnos = await prisma.user.findUnique({
      where: { ID_Usuario: usuarioId },
      select: USUARIO_TURNOS_FIJOS_SELECT,
    });

    if (!userWithTurnos) {
      res.status(404).json({ message: 'No encontramos ese usuario.' });
      return;
    }

    const cuotaBase: CuotaTurnosBase = {
      ID_Usuario: usuarioId,
      fechaInicio: periodStart,
      fechaFin: periodEnd,
      Plan: usuario.plan,
      ...snapshot,
    };
    const candidatos = construirCandidatosTurnosFijosUsuario(userWithTurnos, cuotaBase);
    const { conflictosCupo } = await validarCupoTurnosCandidatos(candidatos);

    if (conflictosCupo.length > 0) {
      res.status(409).json({
        message: `No se puede crear la cuota. Hay ${conflictosCupo.length} horario(s) sin cupo suficiente para los turnos fijos.`,
        valido: false,
        conflictosCupo,
      });
      return;
    }

    const blockingCuota = await findBlockingCuotaForPeriod(usuarioId, mes, periodStart, periodEnd);
    const paymentData = buildCuotaPaymentData(usuario.plan, importeNumber);
    const cuota = blockingCuota
      ? await prisma.cuota.findUnique({
        where: { ID_Cuota: blockingCuota.ID_Cuota },
        include: {
          User: { select: { ID_Usuario: true, email: true, nombre: true, apellido: true } },
          Plan: true,
        },
      })
      : await prisma.cuota.create({
        data: {
          ID_Usuario: usuarioId,
          ID_Plan: usuario.ID_Plan,
          mes,
          vence: venceDate,
          fechaInicio: periodStart,
          fechaFin: periodEnd,
          origen: CUOTA_ORIGEN.MANUAL,
          ...paymentData,
          ...snapshot,
        },
        include: {
          User: { select: { ID_Usuario: true, email: true, nombre: true, apellido: true } },
          Plan: true,
        },
      });

    if (!cuota) {
      respondError(res, 500, "No pudimos preparar la cuota. Probá de nuevo en unos minutos.");
      return;
    }

    const candidatosCuota = construirCandidatosTurnosFijosUsuario(userWithTurnos, {
      ID_Cuota: cuota.ID_Cuota,
      ID_Usuario: cuota.ID_Usuario,
      fechaInicio: cuota.fechaInicio,
      fechaFin: cuota.fechaFin,
      planSesionesTotalesSnapshot: cuota.planSesionesTotalesSnapshot,
      planSesionesSemanaSnapshot: cuota.planSesionesSemanaSnapshot,
      Plan: cuota.Plan,
    });

    res.status(blockingCuota ? 200 : 201).json({
      message: blockingCuota
        ? 'La cuota ya existía. Se continuará con la generación de turnos fijos faltantes.'
        : 'Cuota creada. Se continuará con la generación de turnos fijos.',
      cuota,
      cuotaId: cuota.ID_Cuota,
      cuotaCreada: !blockingCuota,
      totalTurnosEstimados: candidatosCuota.length,
      loteSize: 50,
    });
  } catch (error: any) {
    respondUnexpected(res, error, "preparar la cuota");
  }
};

const generarTurnosCuotaUsuarioLote = async (req: Request, res: Response): Promise<void> => {
  try {
    const usuarioId = Number(req.params.idUsuario);
    const cuotaId = Number(req.body.cuotaId);
    const offset = Math.max(0, Number(req.body.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(req.body.limit) || 50));

    if (!usuarioId || !cuotaId) {
      res.status(400).json({ message: 'No pudimos identificar al alumno o la cuota. Actualizá la página e intentá de nuevo.' });
      return;
    }

    const cuota = await prisma.cuota.findFirst({
      where: { ID_Cuota: cuotaId, ID_Usuario: usuarioId },
      include: { Plan: true },
    });

    if (!cuota) {
      res.status(404).json({ message: 'No encontramos esa cuota para el alumno.' });
      return;
    }

    if (!cuota.fechaInicio || !cuota.fechaFin) {
      res.status(400).json({ message: 'La cuota no tiene período definido para generar turnos fijos' });
      return;
    }

    const userWithTurnos = await prisma.user.findUnique({
      where: { ID_Usuario: usuarioId },
      select: USUARIO_TURNOS_FIJOS_SELECT,
    });

    if (!userWithTurnos) {
      res.status(404).json({ message: 'No encontramos ese usuario.' });
      return;
    }

    const candidatos = construirCandidatosTurnosFijosUsuario(userWithTurnos, {
      ID_Cuota: cuota.ID_Cuota,
      ID_Usuario: cuota.ID_Usuario,
      fechaInicio: cuota.fechaInicio,
      fechaFin: cuota.fechaFin,
      planSesionesTotalesSnapshot: cuota.planSesionesTotalesSnapshot,
      planSesionesSemanaSnapshot: cuota.planSesionesSemanaSnapshot,
      Plan: cuota.Plan,
    });
    const candidatosLote = candidatos.slice(offset, offset + limit);

    if (candidatosLote.length === 0) {
      res.status(200).json({
        procesados: 0,
        turnosGenerados: 0,
        turnosOmitidosPorExistentes: 0,
      });
      return;
    }

    const { turnosACrear, conflictosCupo, turnosOmitidosPorExistentes } =
      await validarCupoTurnosCandidatos(candidatosLote);

    if (conflictosCupo.length > 0) {
      res.status(409).json({
        message: `Hay ${conflictosCupo.length} horario(s) sin cupo suficiente para los turnos fijos.`,
        valido: false,
        conflictosCupo,
      });
      return;
    }

    const turnosGenerados = await runSerializableTransaction(
      (tx) => crearTurnosFijosParaCuota(tx, cuota.ID_Cuota, turnosACrear),
      { maxWait: 10000, timeout: 30000 },
    );

    res.status(200).json({
      procesados: candidatosLote.length,
      turnosGenerados,
      turnosOmitidosPorExistentes,
    });
  } catch (error: any) {
    if (isCupoConflictError(error)) {
      res.status(409).json({
        message: error.message,
        valido: false,
        conflictosCupo: error.conflictosCupo,
      });
      return;
    }
    respondUnexpected(res, error, "generar los turnos fijos de la cuota");
  }
};

export const generateMonthlyCuotas = async (req: Request, res: Response): Promise<void> => {
  try {
    const { mes, vence, formaPago } = req.body;
    if (!mes || !vence) {
      res.status(400).json({ message: 'Elegí el mes y la fecha de vencimiento.' });
      return;
    }

    const venceDate = new Date(vence);
    if (isNaN(venceDate.getTime())) {
      res.status(400).json({ message: "'vence' no es una fecha valida" });
      return;
    }
    const periodStart = inferPeriodStart(mes);
    const venceError = validateVence(venceDate, mes, periodStart);
    if (venceError) {
      res.status(400).json({ message: venceError });
      return;
    }

    const usuarios = await prisma.user.findMany({
      where: { estado: true, role: 'STUDENT', plan: { isNot: null } },
      select: USUARIO_PLAN_SELECT,
    });

    if (usuarios.length === 0) {
      res.status(404).json({ message: 'No hay alumnos activos con plan asignado' });
      return;
    }

    const {
      pendientes,
      usuariosOmitidosPorCuotaExistente,
      usuariosOmitidosPorPlanSemanal,
    } = await filtrarUsuariosPendientesPorPeriodo(usuarios, mes);

    if (pendientes.length === 0) {
      res.status(200).json({
        message: `No hay cuotas nuevas para generar en ${mes}. Los alumnos ya tienen una cuota vigente o usan plan semanal.`,
        totalUsuarios: usuarios.length,
        inserted: 0,
        turnosGenerados: 0,
        usuariosOmitidosPorCuotaExistente,
        usuariosOmitidosPorPlanSemanal,
      });
      return;
    }

    const { cuotasData, turnosACrear, conflictosCupo, turnosOmitidosPorExistentes } =
      await construirPlanMasivo(pendientes, mes, venceDate, formaPago || null);

    if (conflictosCupo.length > 0) {
      res.status(409).json({
        message: `No se generaron cuotas. Hay ${conflictosCupo.length} horario(s) sin cupo suficiente para los turnos fijos.`,
        valido: false,
        totalUsuarios: pendientes.length,
        conflictosCupo,
      });
      return;
    }

    const transactionResult = await runSerializableTransaction(
      (tx) => persistirCuotasYTurnos(tx, mes, cuotasData, turnosACrear),
      { maxWait: 10000, timeout: 120000 },
    );

    res.status(201).json({
      message: `Se generaron ${transactionResult.cuotasCreadas} cuotas para el mes ${mes} con todos los turnos fijos correctamente.`,
      totalUsuarios: usuarios.length,
      inserted: transactionResult.cuotasCreadas,
      turnosGenerados: transactionResult.turnosGenerados,
      usuariosOmitidosPorCuotaExistente: usuariosOmitidosPorCuotaExistente + transactionResult.cuotasOmitidasPorCuotaExistente,
      usuariosOmitidosPorPlanSemanal,
      turnosOmitidosPorExistentes,
    });
  } catch (error: any) {
    if (isCupoConflictError(error)) {
      res.status(409).json({
        message: error.message,
        valido: false,
        conflictosCupo: error.conflictosCupo,
      });
      return;
    }
    respondUnexpected(res, error, "generar las cuotas del mes");
  }
};

/**
 * Paso 1 del flujo por lotes: valida cupos GLOBALES y devuelve los IDs de alumnos pendientes + totales.
 * NO crea nada. Si hay conflicto de cupos responde 409 con el detalle para mostrar al admin.
 */
export const prepararCuotasMasivas = async (req: Request, res: Response): Promise<void> => {
  try {
    const { mes, vence } = req.body;
    if (!mes || !vence) {
      res.status(400).json({ message: 'Elegí el mes y la fecha de vencimiento.' });
      return;
    }

    const venceDate = new Date(vence);
    if (isNaN(venceDate.getTime())) {
      res.status(400).json({ message: "'vence' no es una fecha valida" });
      return;
    }
    const periodStart = inferPeriodStart(mes);
    const venceError = validateVence(venceDate, mes, periodStart);
    if (venceError) {
      res.status(400).json({ message: venceError });
      return;
    }

    const usuarios = await prisma.user.findMany({
      where: { estado: true, role: 'STUDENT', plan: { isNot: null } },
      select: USUARIO_PLAN_SELECT,
    });

    const {
      pendientes,
      usuariosOmitidosPorCuotaExistente,
      usuariosOmitidosPorPlanSemanal,
    } = await filtrarUsuariosPendientesPorPeriodo(usuarios, mes);

    if (pendientes.length === 0) {
      res.status(200).json({
        message: usuarios.length === 0
          ? 'No hay alumnos activos con plan asignado.'
          : `No hay cuotas nuevas para generar en ${mes}. Los alumnos ya tienen una cuota vigente o usan plan semanal.`,
        total: 0,
        ids: [],
        totalTurnosEstimados: 0,
        usuariosOmitidos: usuariosOmitidosPorCuotaExistente + usuariosOmitidosPorPlanSemanal,
        usuariosOmitidosPorCuotaExistente,
        usuariosOmitidosPorPlanSemanal,
      });
      return;
    }

    const { turnosACrear, conflictosCupo } = await construirPlanMasivo(pendientes, mes, venceDate, null);

    if (conflictosCupo.length > 0) {
      res.status(409).json({
        message: `No se pueden generar las cuotas. Hay ${conflictosCupo.length} horario(s) sin cupo suficiente para los turnos fijos.`,
        valido: false,
        conflictosCupo,
      });
      return;
    }

    res.status(200).json({
      message: `Listo para generar ${pendientes.length} cuota(s).`,
      total: pendientes.length,
      ids: pendientes.map(u => u.ID_Usuario),
      totalTurnosEstimados: turnosACrear.length,
      usuariosOmitidos: usuariosOmitidosPorCuotaExistente + usuariosOmitidosPorPlanSemanal,
      usuariosOmitidosPorCuotaExistente,
      usuariosOmitidosPorPlanSemanal,
    });
  } catch (error: any) {
    respondUnexpected(res, error, "preparar la generación de cuotas");
  }
};

/**
 * Paso 2 del flujo por lotes: procesa un chunk de alumnos (ids). Dedupea por período (reintento seguro),
 * valida cupos del lote (incluye lo ya creado por lotes previos) y crea en una transacción CORTA.
 * Idempotente: reintentar el mismo lote no duplica.
 */
export const generarCuotasLote = async (req: Request, res: Response): Promise<void> => {
  try {
    const { mes, vence, formaPago, ids } = req.body;
    if (!mes || !vence) {
      res.status(400).json({ message: 'Elegí el mes y la fecha de vencimiento.' });
      return;
    }
    if (!Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ message: 'No hay alumnos seleccionados para procesar.' });
      return;
    }

    const venceDate = new Date(vence);
    if (isNaN(venceDate.getTime())) {
      res.status(400).json({ message: "'vence' no es una fecha valida" });
      return;
    }
    const periodStart = inferPeriodStart(mes);
    const venceError = validateVence(venceDate, mes, periodStart);
    if (venceError) {
      res.status(400).json({ message: venceError });
      return;
    }

    const idsNum = Array.from(new Set(
      ids.map((v: unknown) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
    ));
    if (idsNum.length === 0) {
      res.status(400).json({ message: 'Los alumnos seleccionados no son válidos. Actualizá la página e intentá de nuevo.' });
      return;
    }

    const usuarios = await prisma.user.findMany({
      where: { ID_Usuario: { in: idsNum }, estado: true, role: 'STUDENT', plan: { isNot: null } },
      select: USUARIO_PLAN_SELECT,
    });

    const {
      pendientes,
      usuariosOmitidosPorCuotaExistente,
      usuariosOmitidosPorPlanSemanal,
    } = await filtrarUsuariosPendientesPorPeriodo(usuarios, mes);

    if (pendientes.length === 0) {
      res.status(200).json({
        procesados: 0,
        cuotasCreadas: 0,
        turnosGenerados: 0,
        turnosOmitidosPorExistentes: 0,
        usuariosOmitidosPorCuotaExistente,
        usuariosOmitidosPorPlanSemanal,
      });
      return;
    }

    const { cuotasData, turnosACrear, conflictosCupo, turnosOmitidosPorExistentes } =
      await construirPlanMasivo(pendientes, mes, venceDate, formaPago || null);

    if (conflictosCupo.length > 0) {
      res.status(409).json({
        message: `Hay ${conflictosCupo.length} horario(s) sin cupo suficiente para los turnos fijos.`,
        valido: false,
        conflictosCupo,
      });
      return;
    }

    const result = await runSerializableTransaction(
      (tx) => persistirCuotasYTurnos(tx, mes, cuotasData, turnosACrear),
      { maxWait: 10000, timeout: 30000 },
    );

    res.status(200).json({
      procesados: pendientes.length,
      cuotasCreadas: result.cuotasCreadas,
      turnosGenerados: result.turnosGenerados,
      turnosOmitidosPorExistentes,
      usuariosOmitidosPorCuotaExistente: usuariosOmitidosPorCuotaExistente + result.cuotasOmitidasPorCuotaExistente,
      usuariosOmitidosPorPlanSemanal,
    });
  } catch (error: any) {
    if (isCupoConflictError(error)) {
      res.status(409).json({
        message: error.message,
        valido: false,
        conflictosCupo: error.conflictosCupo,
      });
      return;
    }
    respondUnexpected(res, error, "generar las cuotas");
  }
};

const regenerateTurnosFijosByUsuario = async (req: Request, res: Response): Promise<void> => {
  try {
    const usuarioId = Number(req.params.idUsuario);
    if (!usuarioId) {
      res.status(400).json({ message: 'No pudimos identificar al usuario. Actualizá la página e intentá de nuevo.' });
      return;
    }

    const now = getArgentinaDate();
    // Si el período todavía no arrancó (ej.: el 30/07 con la cuota de agosto ya creada),
    // igual hay que poder regenerar sus turnos fijos.
    const cuota = await findActiveOrUpcomingCuota(usuarioId, now);
    if (!cuota?.ID_Cuota || !cuota.fechaInicio || !cuota.fechaFin) {
      res.status(400).json({ message: 'El usuario no tiene una cuota vigente ni próxima para regenerar turnos fijos.' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { ID_Usuario: usuarioId },
      select: {
        ID_Usuario: true,
        nombre: true,
        apellido: true,
        usaTurnosFijos: true,
        TurnosFijos: {
          where: { activo: true },
          include: {
            HorarioClase: {
              include: { Clase: { select: { nombre: true } } },
            },
          },
        },
      },
    });

    if (!user) {
      res.status(404).json({ message: 'No encontramos ese usuario.' });
      return;
    }

    if (!user.usaTurnosFijos || user.TurnosFijos.length === 0) {
      res.status(400).json({ message: 'El usuario no tiene turnos fijos activos para regenerar.' });
      return;
    }

    const candidatos = construirCandidatosTurnosFijosUsuario(user, {
      ID_Cuota: cuota.ID_Cuota,
      ID_Usuario: cuota.ID_Usuario,
      fechaInicio: cuota.fechaInicio,
      fechaFin: cuota.fechaFin,
      planSesionesTotalesSnapshot: cuota.planSesionesTotalesSnapshot,
      planSesionesSemanaSnapshot: cuota.planSesionesSemanaSnapshot,
      Plan: cuota.Plan,
    });

    if (candidatos.length === 0) {
      res.status(200).json({
        message: 'No hay turnos fijos futuros para regenerar en la cuota vigente.',
        usuarioId,
        cuotaId: cuota.ID_Cuota,
        turnosGenerados: 0,
        turnosOmitidosPorExistentes: 0,
      });
      return;
    }

    const { turnosACrear, conflictosCupo, turnosOmitidosPorExistentes } =
      await validarCupoTurnosCandidatos(candidatos);

    if (conflictosCupo.length > 0) {
      res.status(409).json({
        message: `No se pueden regenerar todos los turnos fijos. Hay ${conflictosCupo.length} horario(s) sin cupo suficiente.`,
        valido: false,
        conflictosCupo,
      });
      return;
    }

    const turnosGenerados = await runSerializableTransaction(
      (tx) => crearTurnosFijosParaCuota(tx, cuota.ID_Cuota, turnosACrear),
      { maxWait: 10000, timeout: 30000 },
    );

    res.status(200).json({
      message: `Se regeneraron ${turnosGenerados} turno(s) fijo(s).`,
      usuarioId,
      cuotaId: cuota.ID_Cuota,
      fechaInicio: cuota.fechaInicio,
      fechaFin: cuota.fechaFin,
      turnosGenerados,
      turnosOmitidosPorExistentes,
    });
  } catch (error: any) {
    if (isCupoConflictError(error)) {
      res.status(409).json({
        message: error.message,
        valido: false,
        conflictosCupo: error.conflictosCupo,
      });
      return;
    }
    respondUnexpected(res, error, "regenerar los turnos fijos");
  }
};

export const getAllCuotas = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      page = '1',
      email,
      dni,
      studentName,
      estado,
      mes,
      plan,
      vencida // "true" | "false"
    } = req.query;

    const pageNumber = Math.max(1, parseInt(page as string, 10) || 1);
    const take = 15;
    const skip = (pageNumber - 1) * take;
    const where: Prisma.CuotaWhereInput = {};

    // 1) filtro por 'vencida' si viene explícito (tiene prioridad)
    if (typeof vencida === 'string') {
      where.vencida = vencida.toLowerCase() === 'true';
    }

    // 2) filtro por 'estado'
    if (typeof estado === 'string') {
      const est = estado.toLowerCase();

      // caso especial: 'pendiente' => pagada = false AND vencida = false
      if (est === 'pendiente' || est === 'pending') {
        where.pagada = false;
        // Sólo setear vencida=false si no vino explícito por query
        if (typeof vencida !== 'string') {
          where.vencida = false;
        }
      } else if (est === 'pagada' || est === 'true') {
        where.pagada = true;
      } else if (est === 'vencida') {
        where.pagada = false;
        where.vencida = true;
      } else if (est === 'false') {
        // mantiene backward compatibility: pagada=false (pero puede incluir vencidas salvo que 'vencida' también se setee)
        where.pagada = false;
      }
    }

    // Mes de vencimiento, independiente del mes en que comenzó la cobertura.
    if (mes && typeof mes === 'string') {
      const parsed = parseMesParam(mes);
      if (!parsed) { res.status(400).json({ message: 'Elegí un mes válido.' }); return; }
      where.vence = { gte: new Date(Date.UTC(parsed.year, parsed.monthIndex, 1)), lt: new Date(Date.UTC(parsed.year, parsed.monthIndex + 1, 1)) };
    }

    // 4) Construir de forma segura el filtro sobre User (plan + email + dni)
    const existingUserIs = (where.User as any)?.is ?? {};
    let userIs: any = { ...existingUserIs };

    if (plan && typeof plan === 'string') {
      userIs.plan = { is: { nombre: { contains: plan } as Prisma.StringFilter } };
    }

    if (email && typeof email === 'string') {
      userIs.email = { contains: email } as Prisma.StringFilter;
    }

    if (dni && typeof dni === 'string') {
      userIs.dni = { contains: dni } as Prisma.StringFilter;
    }

    if (studentName && typeof studentName === 'string') {
      const nameTerms = studentName.trim().split(/\s+/).filter(Boolean);

      if (nameTerms.length > 0) {
        userIs.AND = [
          ...(Array.isArray(userIs.AND) ? userIs.AND : []),
          ...nameTerms.map(term => ({
            OR: [
              { nombre: { contains: term } as Prisma.StringFilter },
              { apellido: { contains: term } as Prisma.StringFilter },
            ],
          })),
        ];
      }
    }

    if (Object.keys(userIs).length > 0) {
      where.User = { is: userIs } as any;
    }

    const [totalCuotas, cuotas] = await prisma.$transaction([
      prisma.cuota.count({ where }),
      prisma.cuota.findMany({
        where,
        skip,
        take,
        // De la más reciente a la más antigua. El desempate por ID_Cuota NO es cosmético:
        // la generación masiva deja cientos de cuotas con el mismo mes y el mismo vence, y
        // sin una clave única al final del ORDER BY el motor puede devolverlas en distinto
        // orden en cada página. Eso hacía que un mismo registro apareciera en dos páginas
        // (y otro no apareciera en ninguna), y el admin lo leía como cuotas duplicadas.
        orderBy: [{ vence: 'desc' }, { ID_Cuota: 'desc' }],
        select: {
          ID_Cuota: true,
          mes: true,
          importe: true,
          vence: true,
          pagada: true,
          vencida: true,
          formaPago: true,
          fechaPago: true,
          recargo: true,
          referenciaPago: true,
          ID_Usuario: true,
          User: {
            select: {
              ID_Usuario: true,
              email: true,
              nombre: true,
              apellido: true,
              plan: { select: { ID_Plan: true, nombre: true, precio: true, duracion: true, sesionesPorSemana: true, requiereTurno: true } }
            }
          },
          Plan: true,
          origen: true,
          fechaInicio: true,
          fechaFin: true,
          planNombreSnapshot: true,
          planDuracionSnapshot: true,
          planSesionesSemanaSnapshot: true,
          planRequiereTurnoSnapshot: true
        }
      })
    ]);

    const totalPages = Math.ceil(totalCuotas / take);

    res.status(200).json({
      meta: { totalItems: totalCuotas, take, page: pageNumber, totalPages },
      data: await attachOnlinePayments(req.tenant!.id, await withSuggestedLateFee(cuotas))
    });
  } catch (error: any) {
    respondUnexpected(res, error, "cargar las cuotas");
  }
};


// 4. Obtener todas las cuotas por usuario
export const getAllCuotasByUsuario = async (req: Request, res: Response): Promise<void> => {
  try {
    const idUsuario = parseInt(req.params.idUsuario, 10);
    if (isNaN(idUsuario)) {
      res.status(400).json({ message: 'No pudimos identificar al usuario. Actualizá la página e intentá de nuevo.' });
      return;
    }

    const cuotas = await prisma.cuota.findMany({
      where: { ID_Usuario: idUsuario },
      // De la más reciente a la más antigua, con ID_Cuota como desempate estable entre
      // cuotas del mismo mes/vencimiento.
      orderBy: [{ fechaInicio: 'desc' }, { ID_Cuota: 'desc' }],
      select: {
        ID_Cuota: true,
        mes: true,
        importe: true,
        vence: true,
        pagada: true,
        vencida: true,
        formaPago: true,
        fechaPago: true,
        recargo: true,
        referenciaPago: true,
        ID_Usuario: true,
        User: {
          select: {
            ID_Usuario: true,
            email: true,
            nombre: true,
            apellido: true,
            plan: { select: { ID_Plan: true, nombre: true, precio: true, duracion: true, sesionesPorSemana: true, requiereTurno: true } }
          }
        },
        Plan: true,
        fechaInicio: true,
        fechaFin: true,
        planNombreSnapshot: true,
        planDuracionSnapshot: true,
        planSesionesSemanaSnapshot: true,
        planRequiereTurnoSnapshot: true
      }
    });

    res.status(200).json(await attachOnlinePayments(req.tenant!.id, await withSuggestedLateFee(cuotas)));
  } catch (error: any) {
    respondUnexpected(res, error, "cargar las cuotas del alumno");
  }
};

// 5. Eliminar cuota
const deleteCuota = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ message: 'No pudimos identificar la cuota. Actualizá la página e intentá de nuevo.' });
      return;
    }
    if (await rejectIfOnlinePayment(req, res, id)) return;
    if (!(await confirmLastFeeDebit(req, res, id))) return;
    const today = await localFeeToday();
    const result = await prisma.$transaction(async (tx) => {
      const cuota = await tx.cuota.findUnique({
        where: { ID_Cuota: id },
        select: { ID_Cuota: true, ID_Usuario: true }
      });

      if (!cuota) {
        return null;
      }

      const turnosEliminados = await tx.turno.deleteMany({
        where: { ID_Cuota: id }
      });

      await tx.cuota.delete({ where: { ID_Cuota: id } });

      // Sin cuotas no hay ciclo que continuar: vuelve al estado de alta, para poder corregir
      // una fecha mal cargada sin que el cron siga avanzando desde ella.
      const cuotasRestantes = await tx.cuota.count({ where: { ID_Usuario: cuota.ID_Usuario } });
      if (cuotasRestantes === 0) {
        await tx.user.updateMany({
          where: { ID_Usuario: cuota.ID_Usuario, cobroAutomaticoActivo: true },
          data: {
            fechaInicioCobro: today,
            proximoInicioCuota: today,
            diaAnclaCobro: today.getUTCDate(),
            cobroAutomaticoActivo: false,
          },
        });
      }

      return { turnosEliminados: turnosEliminados.count };
    });

    if (!result) {
      res.status(404).json({ message: 'No encontramos esa cuota.' });
      return;
    }

    res.status(200).json({
      message: `Cuota ${id} eliminada exitosamente`,
      turnosEliminados: result.turnosEliminados
    });
  } catch (error: any) {
    respondUnexpected(res, error, "eliminar la cuota");
  }
};

const updateCuota = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ message: 'No pudimos identificar la cuota. Actualizá la página e intentá de nuevo.' });
      return;
    }

    const body = req.body ?? {};
    const hasImporte = Object.prototype.hasOwnProperty.call(body, 'importe');
    const importeRaw = body.importe;
    const importeNumber = typeof importeRaw === 'number' || typeof importeRaw === 'string'
      ? Number(importeRaw)
      : NaN;

    if (!hasImporte || !Number.isFinite(importeNumber) || importeNumber <= 0) {
      res.status(400).json({ message: 'Importe inválido. Debe ser un número mayor a 0.' });
      return;
    }

    const cuota = await prismaC.findUnique({
      where: { ID_Cuota: id },
      select: { ID_Cuota: true, pagada: true },
    });

    if (!cuota) {
      res.status(404).json({ message: 'No encontramos esa cuota.' });
      return;
    }

    if (cuota.pagada) {
      res.status(409).json({ message: 'Solo se pueden editar cuotas pendientes o vencidas' });
      return;
    }
    if (await rejectIfOnlinePayment(req, res, id)) return;

    const updatedCuota = await prismaC.update({
      where: { ID_Cuota: id },
      data: { importe: importeNumber },
      include: { User: { select: { ID_Usuario: true, email: true, nombre: true, apellido: true } } }
    });

    res.status(200).json({ message: 'Importe de cuota actualizado exitosamente', cuota: updatedCuota });
  } catch (error: any) {
    respondUnexpected(res, error, "actualizar la cuota");
  }
};

// 7. Pagar cuota
const payCuota = async (req: Request, res: Response): Promise<void> => {
  try {
    const cuotaId = parseInt(req.params.id, 10);
    const { formaPago, fechaPago } = req.body;
    // El recargo se cobra solo si el admin lo confirma, y siempre se calcula acá, no en el navegador.
    const aplicarRecargo = req.body?.aplicarRecargo === true;
    const referenciaPago = typeof req.body?.referenciaPago === 'string'
      ? req.body.referenciaPago.trim().slice(0, 100) || null
      : null;

    if (isNaN(cuotaId) || !formaPago) {
      res.status(400).json({ message: 'Revisá la cuota y la forma de pago seleccionadas.' });
      return;
    }
    const paidOn = fechaPago ? parseFeeDate(fechaPago) : await localFeeToday();
    if (!paidOn || paidOn > await localFeeToday()) {
      res.status(400).json({ message: 'Elegí una fecha de pago válida, no posterior a hoy.' });
      return;
    }

    const cuota = await prismaC.findUnique({
      where: { ID_Cuota: cuotaId },
      select: { ID_Cuota: true, importe: true, vence: true, pagada: true },
    });
    if (!cuota || cuota.pagada) {
      res.status(409).json({ message: 'La cuota ya está pagada o no existe.' });
      return;
    }
    if (await rejectIfOnlinePayment(req, res, cuotaId)) return;
    const recargo = aplicarRecargo ? calculateLateFee(cuota, await currentLateFeeSettings(), paidOn).monto : 0;

    const changed = await prismaC.updateMany({
      where: { ID_Cuota: cuotaId, pagada: false },
      data: {
        pagada: true,
        vencida: false,
        fechaPago: paidOn,
        formaPago,
        recargo,
        referenciaPago,
      }
    });
    if (!changed.count) {
      res.status(409).json({ message: 'La cuota ya está pagada o no existe.' });
      return;
    }
    const updatedCuota = await prismaC.findUnique({
      where: { ID_Cuota: cuotaId },
      include: { User: { select: { ID_Usuario: true, email: true, nombre: true, apellido: true } } }
    });

    res.status(200).json({ message: 'Cuota pagada exitosamente', cuota: updatedCuota });
  } catch (error: any) {
    respondUnexpected(res, error, "registrar el pago");
  }
};

// Recargo que correspondería si la cuota se paga en la fecha indicada (por defecto, hoy).
const getRecargoCuota = async (req: Request, res: Response): Promise<void> => {
  try {
    const cuotaId = parseInt(req.params.id, 10);
    if (isNaN(cuotaId)) {
      res.status(400).json({ message: 'No pudimos identificar la cuota. Actualizá la página e intentá de nuevo.' });
      return;
    }
    const today = await localFeeToday();
    const paidOn = req.query.fechaPago ? parseFeeDate(req.query.fechaPago) : today;
    if (!paidOn || paidOn > today) {
      res.status(400).json({ message: 'Elegí una fecha de pago válida, no posterior a hoy.' });
      return;
    }
    const cuota = await prismaC.findUnique({
      where: { ID_Cuota: cuotaId },
      select: { importe: true, vence: true, pagada: true },
    });
    if (!cuota) { res.status(404).json({ message: 'No encontramos esa cuota.' }); return; }
    res.json(calculateLateFee(cuota, await currentLateFeeSettings(), paidOn));
  } catch (error: any) {
    respondUnexpected(res, error, 'calcular el recargo');
  }
};

// recordatorio pago cuota a 3 dias de vencer.
// export const getCuotasVencenPronto = async (req: Request, res: Response): Promise<void> => {
//   const idUsuario = Number(req.params.idUsuario || req.params.id);
//   if (isNaN(idUsuario)) {
//     res.status(400).json({ message: "No pudimos identificar al usuario. Actualizá la página e intentá de nuevo." });
//     return;
//   }

//   try {
//     // 1) Obtener todas las cuotas pendientes del usuario (no pagadas)
//     const cuotasPendientes = await prisma.cuota.findMany({
//       where: {
//         ID_Usuario: idUsuario,
//         pagada: false
//       },
//       orderBy: { vence: "asc" }
//     });

//     // 2) Calcular "días restantes" respecto a ahora
//     // Ten en cuenta zona horaria: el cálculo usa la hora del servidor.
//     const MS_PER_DAY = 1000 * 60 * 60 * 24;
//     const now = new Date();

//     const proximas: Array<any> = [];
//     for (const c of cuotasPendientes) {
//       // c.vence viene como Date (JS Date) desde prisma
//       const venceDate = new Date(c.vence);
//       // Tomamos diferencia en días (redondeo hacia arriba para contar días parciales como 1 día restante)
//       const diffMs = venceDate.getTime() - now.getTime();
//       const daysLeft = Math.ceil(diffMs / MS_PER_DAY);

//       // Condición: si vence en 0..3 días (incluye hoy si daysLeft === 0)
//       if (daysLeft >= 0 && daysLeft <= 3) {
//         proximas.push({
//           ID_Cuota: c.ID_Cuota,
//           mes: c.mes,
//           importe: c.importe,
//           vence: venceDate.toISOString(),
//           daysLeft,
//           pagada: c.pagada,
//           formaPago: c.formaPago ?? null
//         });
//       }
//     }

//     const message = proximas.length > 0
//       ? `Tienes ${proximas.length} cuota(s) que vencen en menos de 3 días`
//       : "No hay cuotas por vencer en los próximos 3 días";

//     res.status(200).json({
//       message,
//       remindersCount: proximas.length,
//       reminders: proximas
//     });
//   } catch (error: any) {
//     console.error("Error obteniendo recordatorios de cuotas:", error);
//     res.status(500).json({ message: "Error obteniendo recordatorios de cuotas", error: error.message });
//   }
// };
export const getCuotasVencenPronto = async (req: Request, res: Response): Promise<void> => {
  const idUsuario = Number(req.params.idUsuario || req.params.id);
  if (isNaN(idUsuario)) {
    res.status(400).json({ message: "No pudimos identificar al usuario. Actualizá la página e intentá de nuevo." });
    return;
  }

  try {
    // 1) Obtener todas las cuotas NO pagadas del usuario ordenadas por vencimiento ascendente
    const cuotasPendientes = await prisma.cuota.findMany({
      where: {
        ID_Usuario: idUsuario,
        pagada: false
      },
      orderBy: { vence: "asc" }
    });

    // 2) Preparar cálculo por día (UTC)
    const MS_PER_DAY = 1000 * 60 * 60 * 24;
    const now = new Date();
    const startOfTodayUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

    // 3) Buckets
    const vencidas: any[] = [];
    const venceHoy: any[] = [];
    const porVencer: any[] = [];

    for (const c of cuotasPendientes) {
      const venceDate = new Date(c.vence);
      const venceDayUTC = Date.UTC(venceDate.getUTCFullYear(), venceDate.getUTCMonth(), venceDate.getUTCDate());
      const daysLeft = Math.floor((venceDayUTC - startOfTodayUTC) / MS_PER_DAY);

      // Ignorar pagadas (ya filtradas por query), clasificar según daysLeft
      const common = {
        ID_Cuota: c.ID_Cuota,
        mes: c.mes,
        importe: c.importe,
        vence: venceDate.toISOString(),
        daysLeft,
        pagada: c.pagada,
        formaPago: c.formaPago ?? null
      };

      if (daysLeft < 0) {
        // ya vencida
        vencidas.push({ ...common, vencida: true, estado: "Vencida" });
      } else if (daysLeft === 0) {
        // vence hoy
        venceHoy.push({ ...common, vencida: false, estado: "Vence hoy" });
      } else if (daysLeft > 0 && daysLeft <= 3) {
        // por vencer en <= 3 días
        porVencer.push({ ...common, vencida: false, estado: `Vence en ${daysLeft} día(s)` });
      } else {
        // > 3 días => no lo devolvemos en los arrays (pero podrías agregarlos si lo querés)
      }
    }

    // 4) Construir mensajes legibles para el frontend
    const totalVencidas = vencidas.length;
    const totalVenceHoy = venceHoy.length;
    const totalPorVencer = porVencer.length;
    const totalRecordatorios = totalVenceHoy + totalPorVencer;

    let messageParts: string[] = [];
    if (totalRecordatorios > 0) {
      messageParts.push(`Tenés ${totalRecordatorios} pago(s) de cuotas que vencen hoy o en los próximos 3 días`);
    } else {
      messageParts.push("No hay pagos de cuotas por vencer en los próximos 3 días");
    }

    if (totalVencidas > 0) {
      messageParts.push(`Además tenés ${totalVencidas} pago(s) de cuotas vencidos`);
    } else {
      messageParts.push("No tenés pagos de cuotas vencidos");
    }

    const combinedMessage = messageParts.join(". ") + ".";

    res.status(200).json({
      message: combinedMessage,
      hasVencidas: totalVencidas > 0,
      totals: {
        vencidas: totalVencidas,
        venceHoy: totalVenceHoy,
        porVencer: totalPorVencer,
        recordatorios: totalRecordatorios
      },
      vencidas,
      venceHoy,
      porVencer
    });
  } catch (error: any) {
    respondUnexpected(res, error, "cargar tus recordatorios de cuotas");
  }
};

export const cuotaMethods = {
  createCuota,
  getCuotaManualPreview,
  prepararCuotaUsuarioLotes,
  generarTurnosCuotaUsuarioLote,
  generateMonthlyCuotas,
  prepararCuotasMasivas,
  generarCuotasLote,
  regenerateTurnosFijosByUsuario,
  getAllCuotas,
  getAllCuotasByUsuario,
  deleteCuota,
  updateCuota,
  payCuota,
  getRecargoCuota,
  getCuotasVencenPronto,
};
