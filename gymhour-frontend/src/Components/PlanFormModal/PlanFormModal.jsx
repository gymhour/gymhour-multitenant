import React, { useEffect, useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import { toast } from 'react-toastify'
import apiService from '../../services/apiService'
import CustomInput from '../utils/CustomInput/CustomInput'
import './PlanFormModal.css'

export const parseDuration = value => {
  const legacy = { SEMANAL: ['WEEKS', 1], MENSUAL: ['MONTHS', 1], BIMESTRAL: ['MONTHS', 2], TRIMESTRAL: ['MONTHS', 3], SEMESTRAL: ['MONTHS', 6], ANUAL: ['MONTHS', 12] }
  const match = /^(WEEKS|MONTHS):(\d+)$/.exec(value || '')
  const [unit, count] = match ? [match[1], Number(match[2])] : (legacy[value] || legacy.MENSUAL)
  return { unit, count }
}

const emptyForm = { nombre: '', precio: '', desc: '', duracionUnidad: 'MONTHS', duracionCantidad: 1, sesionesTotales: '', requiereTurno: true }

const formFromPlan = plan => {
  if (!plan) return emptyForm
  const duration = parseDuration(plan.duracion)
  return {
    nombre: plan.nombre,
    precio: plan.precio,
    desc: plan.desc || '',
    duracionUnidad: duration.unit,
    duracionCantidad: duration.count,
    sesionesTotales: plan.sesionesTotales ?? '',
    requiereTurno: plan.requiereTurno !== false,
  }
}

/**
 * Modal para crear o editar un plan. Se encarga del formulario y de guardar.
 * onSaved recibe el plan devuelto por la API (en altas, el plan recién creado).
 */
const PlanFormModal = ({ isOpen, plan = null, onClose, onSaved }) => {
  const [form, setForm] = useState(emptyForm)
  const [saving, setSaving] = useState(false)
  const isEditing = Boolean(plan)

  useEffect(() => {
    if (isOpen) setForm(formFromPlan(plan))
  }, [isOpen, plan])

  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = event => { if (event.key === 'Escape' && !saving) onClose() }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, saving, onClose])

  if (!isOpen) return null

  const setField = (field, value) => setForm(current => ({ ...current, [field]: value }))

  const handleSubmit = async (event) => {
    event.preventDefault()
    // El modal puede abrirse encima de otro formulario: que el submit no se propague.
    event.stopPropagation()
    if (saving) return
    setSaving(true)
    const body = {
      nombre: form.nombre,
      precio: Number(form.precio),
      desc: form.desc,
      duracionUnidad: form.duracionUnidad,
      duracionCantidad: Number(form.duracionCantidad),
      sesionesTotales: Number(form.sesionesTotales || 0),
      requiereTurno: form.requiereTurno,
    }
    try {
      let saved
      if (isEditing) {
        const response = await apiService.putPlanes(plan.ID_Plan, body)
        saved = response?.data?.plan || response?.plan || { ...plan, ...body }
        toast.success('Plan actualizado correctamente.')
      } else {
        const response = await apiService.postPlanes(body)
        saved = response?.data?.plan || null
        toast.success('Plan creado correctamente.')
      }
      await onSaved?.(saved)
      onClose()
    } catch (error) {
      console.error('Error al guardar plan:', error)
      toast.error(error?.message || 'Error al guardar plan. Intente nuevamente.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="plan-modal-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose()
      }}
    >
      <div className="plan-modal" role="dialog" aria-modal="true" aria-labelledby="plan-modal-title">
        <form onSubmit={handleSubmit} className="plan-form">
          <div className="plan-modal-header">
            <div>
              <h2 id="plan-modal-title">{isEditing ? 'Editar plan' : 'Nuevo plan'}</h2>
              <span>{isEditing ? 'Actualizá los datos del plan seleccionado.' : 'Definí el nombre, precio y condiciones del plan.'}</span>
            </div>
            <button type="button" className="plan-modal-close" onClick={onClose} disabled={saving} aria-label="Cerrar modal">
              <X size={18} />
            </button>
          </div>

          <div className="plan-form-grid">
            <div className="plan-form-input-container">
              <label htmlFor="plan-nombre">Nombre</label>
              <CustomInput
                id="plan-nombre"
                type="text"
                placeholder="Plan Mensual"
                value={form.nombre}
                onChange={(e) => setField('nombre', e.target.value)}
                required
                autoFocus
                width="100%"
              />
            </div>
            <div className="plan-form-input-container">
              <label htmlFor="plan-precio">Precio</label>
              <CustomInput
                id="plan-precio"
                type="number"
                placeholder="50000"
                value={form.precio}
                onChange={(e) => setField('precio', e.target.value)}
                required
                width="100%"
              />
            </div>
            <div className="plan-form-input-container plan-form-field-wide">
              <label htmlFor="plan-desc">Descripción</label>
              <CustomInput
                id="plan-desc"
                placeholder="Plan estándar de los socios mensuales"
                value={form.desc}
                onChange={(e) => setField('desc', e.target.value)}
                width="100%"
              />
            </div>
            <div className="plan-form-input-container">
              <label htmlFor="duracionCantidad">Duración del ciclo</label>
              <div className="plan-duration-fields">
                <input id="duracionCantidad" type="number" min="1" max={form.duracionUnidad === 'WEEKS' ? '52' : '24'} value={form.duracionCantidad} onChange={e => setField('duracionCantidad', e.target.value)} required />
                <div className="plan-duration-select">
                  <select value={form.duracionUnidad} onChange={e => setForm(current => ({ ...current, duracionUnidad: e.target.value, duracionCantidad: 1 }))} aria-label="Unidad de duración">
                    <option value="WEEKS">Semanas</option>
                    <option value="MONTHS">Meses</option>
                  </select>
                  <ChevronDown size={18} aria-hidden="true" />
                </div>
              </div>
            </div>
            <div className="plan-form-input-container">
              <label htmlFor="plan-sesiones">Sesiones totales</label>
              <CustomInput
                id="plan-sesiones"
                type="number"
                min="0"
                placeholder="30"
                value={form.sesionesTotales}
                onChange={(e) => setField('sesionesTotales', e.target.value)}
                width="100%"
              />
            </div>
          </div>

          <label className="plan-toggle-row">
            <span className="toggle-switch">
              <input
                type="checkbox"
                checked={form.requiereTurno}
                onChange={(e) => setField('requiereTurno', e.target.checked)}
              />
              <span className="toggle-slider"></span>
            </span>
            <span>Requiere turno para asistir</span>
          </label>

          <div className="plan-modal-actions">
            <button type="button" className="plan-secondary-button" onClick={onClose} disabled={saving}>
              Cancelar
            </button>
            <button type="submit" className="primary-button" disabled={saving}>
              {saving ? 'Guardando…' : isEditing ? 'Actualizar' : 'Crear'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export default PlanFormModal
