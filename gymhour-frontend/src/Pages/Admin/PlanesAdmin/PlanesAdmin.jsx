import React, { useState, useEffect, useCallback } from 'react'
import SidebarMenu from '../../../Components/SidebarMenu/SidebarMenu'
import apiService from '../../../services/apiService'
import './PlanesAdmin.css'
import PrimaryButton from '../../../Components/utils/PrimaryButton/PrimaryButton'
import { Copy, Edit, Trash2 } from 'lucide-react'
import LoaderFullScreen from '../../../Components/utils/LoaderFullScreen/LoaderFullScreen'
import ConfirmationPopup from '../../../Components/utils/ConfirmationPopUp/ConfirmationPopUp'
import { toast } from 'react-toastify'
import EmptyState from '../../../Components/utils/EmptyState/EmptyState'
import { useSearchParams } from 'react-router-dom'
import PlanFormModal, { parseDuration } from '../../../Components/PlanFormModal/PlanFormModal'

const durationLabel = value => {
  const { unit, count } = parseDuration(value)
  return `${count} ${unit === 'WEEKS' ? (count === 1 ? 'semana' : 'semanas') : (count === 1 ? 'mes' : 'meses')}`
}

const PlanesAdmin = () => {
  const [searchParams, setSearchParams] = useSearchParams()
  const [planes, setPlanes] = useState([])
  const [loading, setLoading] = useState(false)
  const [showModal, setShowModal] = useState(false)
  const [toDelete, setToDelete] = useState(null)
  const [editingPlan, setEditingPlan] = useState(null)

  const fetchPlanes = async () => {
    setLoading(true)
    try {
      const data = await apiService.getPlanes()
      setPlanes(data)
    } catch (error) {
      console.error('Error al obtener planes:', error)
      toast.error(error?.message || 'No se pudieron cargar los planes.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchPlanes()
  }, [])

  // Abrir modal para crear
  const handleCreate = () => {
    setEditingPlan(null)
    setShowModal(true)
  }

  useEffect(() => {
    if (searchParams.get('action') !== 'create') return
    handleCreate()
    const next = new URLSearchParams(searchParams)
    next.delete('action')
    setSearchParams(next, { replace: true })
    // El parámetro es una orden de navegación que debe consumirse una sola vez.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Abrir modal para editar
  const handleEdit = (plan) => {
    setEditingPlan(plan)
    setShowModal(true)
  }

  const handleClose = useCallback(() => {
    setShowModal(false)
    setEditingPlan(null)
  }, [])

  // Abrir popup de confirmación
  const openDeletePopup = (plan) => setToDelete(plan)
  const closeDeletePopup = () => setToDelete(null)

  // Confirmar eliminación
  const confirmDelete = async () => {
    if (!toDelete) return
    setLoading(true)
    try {
      await apiService.deletePlanes(toDelete.ID_Plan)
      toast.success(`Plan "${toDelete.nombre}" eliminado correctamente.`)
      await fetchPlanes()
    } catch (error) {
      console.error('Error al eliminar plan:', error)
      toast.error(error?.message || 'Error al eliminar plan. Intente nuevamente.')
    } finally {
      setLoading(false)
      closeDeletePopup()
    }
  }

  const handleCopyPlanId = async (planId) => {
    try {
      await navigator.clipboard.writeText(String(planId))
      toast.success('ID del plan copiado.')
    } catch (error) {
      console.error('Error al copiar ID del plan:', error)
      toast.error('No se pudo copiar el ID del plan.')
    }
  }

  return (
    <div className="page-layout">
      <SidebarMenu isAdmin={true} />
      {loading && <LoaderFullScreen />}
      <div className="content-layout">
        <div className="planes-header">
          <h2>Administración de Planes</h2>
          <PrimaryButton text='Nuevo plan' onClick={handleCreate} />
        </div>

        {!loading && (
          planes.length === 0 ? (
            <EmptyState
              title="Todavía no hay planes"
              description="Creá el primer plan para definir precios, duración y cantidad de sesiones."
              actionLabel="Crear primer plan"
              onAction={handleCreate}
            />
          ) : (
            <div className="planes-table-wrapper">
              <table className="planes-table">
                <thead>
                  <tr>
                    <th scope="col">ID</th>
                    <th scope="col">Plan</th>
                    <th scope="col">Precio</th>
                    <th scope="col">Duración</th>
                    <th scope="col">Sesiones</th>
                    <th scope="col">Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {planes.map((plan) => (
                    <tr key={plan.ID_Plan}>
                      <td>
                        <div className="plan-id-wrap">
                          <span className="plan-id">{plan.ID_Plan}</span>
                          <button type="button" className="plan-copy-id" onClick={() => handleCopyPlanId(plan.ID_Plan)} aria-label={`Copiar ID del plan ${plan.nombre}`} title="Copiar ID">
                            <Copy size={14} />
                          </button>
                        </div>
                      </td>
                      <td>
                        <div className="plan-table-name">{plan.nombre}</div>
                        <div className="plan-table-description">{plan.desc || 'Sin descripción'}</div>
                      </td>
                      <td className="plan-table-price">${plan.precio.toLocaleString()}</td>
                      <td>{durationLabel(plan.duracion)}</td>
                      <td>{plan.sesionesTotales || 0}</td>
                      <td>
                        <div className="plan-table-actions">
                          <button type="button" onClick={() => handleEdit(plan)} aria-label={`Editar plan ${plan.nombre}`} title="Editar plan"><Edit size={17} /></button>
                          <button type="button" onClick={() => openDeletePopup(plan)} aria-label={`Eliminar plan ${plan.nombre}`} title="Eliminar plan"><Trash2 size={17} /></button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}

        {/* Modal de crear/editar */}
        <PlanFormModal
          isOpen={showModal}
          plan={editingPlan}
          onClose={handleClose}
          onSaved={fetchPlanes}
        />

        {/* Popup de confirmación */}
        {toDelete && (
          <ConfirmationPopup
            isOpen={!!toDelete}
            message={`¿Está seguro que quiere eliminar el plan "${toDelete.nombre}"? Esta acción no se puede deshacer.`}
            onClose={closeDeletePopup}
            onConfirm={confirmDelete}
          />
        )}
      </div>
    </div>
  )
}

export default PlanesAdmin
