import React, { useState } from 'react';
import { usePOS } from '../../context/POSContext';
import { useAuth } from '../../context/AuthContext';
import { OperatingExpense, ExpenseFrequency, PaymentMethod } from '../../types';
import { formatCRC, formatDate, getCostaRicaDateString } from '../../utils/formatters';
import {
  Plus,
  AlertTriangle,
  Calendar,
  CheckCircle,
  Lock,
  Edit2,
  Trash2,
} from 'lucide-react';

type ExpensePaymentOption = Exclude<PaymentMethod, 'mixto'>;

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  efectivo: 'Efectivo',
  sinpe: 'SINPE Móvil',
  tarjeta: 'Tarjeta / Transferencia',
};

export const ExpensesView: React.FC = () => {
  const { expenses, addExpense, updateExpense, deleteExpense, markExpensePaid, hasOpenCashRegister } =
    usePOS();
  const { isAdmin } = useAuth();

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState<OperatingExpense | null>(null);
  const [name, setName] = useState('');
  const [category, setCategory] = useState<OperatingExpense['category']>('electricidad');
  const [amount, setAmount] = useState<number>(50000);
  const [frequency, setFrequency] = useState<ExpenseFrequency>('mensual');
  const [dueDate, setDueDate] = useState(getCostaRicaDateString());
  const [paymentMethod, setPaymentMethod] = useState<ExpensePaymentOption>('efectivo');
  const [paidFromCash, setPaidFromCash] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [confirmingPayId, setConfirmingPayId] = useState<string | null>(null);
  const [payMethodChoice, setPayMethodChoice] = useState<ExpensePaymentOption>('efectivo');
  const [payFromCashChoice, setPayFromCashChoice] = useState<boolean>(true);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);

  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  if (!isAdmin) {
    return (
      <div className="flex-1 flex items-center justify-center p-6 bg-gray-100">
        <div className="bg-white rounded-3xl p-8 max-w-md w-full text-center shadow-md border border-gray-200">
          <div className="w-16 h-16 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
            <Lock className="w-8 h-8" />
          </div>
          <h2 className="text-xl font-black text-gray-900">Acceso Restringido</h2>
          <p className="text-xs text-gray-500 mt-2">
            La administración de gastos fijos y operativos es confidencial y solo accesible para Administradores.
          </p>
        </div>
      </div>
    );
  }

  const todayStr = getCostaRicaDateString();
  const today = new Date(`${todayStr}T00:00:00`);

  const getExpenseStatus = (exp: OperatingExpense) => {
    if (exp.status === 'paid') {
      return { label: 'Pagado', color: 'bg-emerald-100 text-emerald-800 border-emerald-200' };
    }

    const due = new Date(`${exp.dueDate}T00:00:00`);
    const diffTime = due.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

    if (diffDays < 0) {
      return {
        label: `VENCIDO (${Math.abs(diffDays)} días de atraso)`,
        color: 'bg-red-600 text-white font-black animate-pulse border-red-700',
        isCritical: true,
      };
    } else if (diffDays <= 3) {
      return {
        label: `Vence en ${diffDays} días (Urgente)`,
        color: 'bg-orange-500 text-white font-bold border-orange-600',
        isUrgent: true,
      };
    } else if (diffDays <= 7) {
      return {
        label: `Vence en ${diffDays} días`,
        color: 'bg-amber-100 text-amber-900 border-amber-300 font-bold',
        isWarning: true,
      };
    }

    return {
      label: `Vence el ${formatDate(exp.dueDate)}`,
      color: 'bg-gray-100 text-gray-700 border-gray-200',
    };
  };

  const openCreateModal = () => {
    setEditingExpense(null);
    setName('');
    setCategory('electricidad');
    setAmount(50000);
    setFrequency('mensual');
    setDueDate(getCostaRicaDateString());
    setPaymentMethod('efectivo');
    setPaidFromCash(true);
    setIsModalOpen(true);
  };

  const openEditModal = (exp: OperatingExpense) => {
    setEditingExpense(exp);
    setName(exp.name);
    setCategory(exp.category);
    setAmount(exp.amount);
    setFrequency(exp.frequency);
    setDueDate(exp.dueDate);
    const normalizedMethod: ExpensePaymentOption =
      exp.paymentMethod === 'sinpe' || exp.paymentMethod === 'tarjeta'
        ? exp.paymentMethod
        : 'efectivo';
    setPaymentMethod(normalizedMethod);
    setPaidFromCash(normalizedMethod === 'efectivo' ? exp.paidFromCashRegister : false);
    setIsModalOpen(true);
  };

  const handlePaymentMethodChange = (nextMethod: ExpensePaymentOption) => {
    setPaymentMethod(nextMethod);
    if (nextMethod !== 'efectivo') {
      setPaidFromCash(false);
    }
  };

  const handleSubmitExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || amount <= 0 || isSubmitting) return;
    setIsSubmitting(true);

    const effectivePaidFromCash = paymentMethod === 'efectivo' ? paidFromCash : false;

    try {
      if (editingExpense) {
        await updateExpense(editingExpense.id, {
          name: name.trim(),
          category,
          amount,
          paymentMethod,
          paidFromCashRegister: effectivePaidFromCash,
          frequency,
          dueDate,
          nextDueDate: dueDate,
        });
        setBanner({ type: 'success', text: `Gasto "${name.trim()}" actualizado correctamente.` });
      } else {
        await addExpense({
          name: name.trim(),
          category,
          amount,
          paymentMethod,
          paidFromCashRegister: effectivePaidFromCash,
          frequency,
          dueDate,
          nextDueDate: dueDate,
        });
        setBanner({ type: 'success', text: `Gasto "${name.trim()}" registrado correctamente.` });
      }

      setName('');
      setEditingExpense(null);
      setIsModalOpen(false);
    } catch (err: any) {
      setBanner({
        type: 'error',
        text: err?.message || 'No se pudo guardar el gasto operativo.',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenConfirmPay = (exp: OperatingExpense) => {
    setConfirmingDeleteId(null);
    const initialMethod: ExpensePaymentOption =
      exp.paymentMethod === 'sinpe' || exp.paymentMethod === 'tarjeta'
        ? exp.paymentMethod
        : 'efectivo';
    setPayMethodChoice(initialMethod);
    setPayFromCashChoice(initialMethod === 'efectivo' ? exp.paidFromCashRegister : false);
    setConfirmingPayId(exp.id);
  };

  const handleConfirmPay = async (exp: OperatingExpense) => {
    try {
      const deductFromDrawer = payMethodChoice === 'efectivo' && payFromCashChoice;
      await markExpensePaid(exp.id, payMethodChoice, deductFromDrawer);
      setConfirmingPayId(null);
      setBanner({
        type: 'success',
        text: `Gasto "${exp.name}" pagado por ${PAYMENT_METHOD_LABELS[payMethodChoice] || payMethodChoice}.`,
      });
    } catch (err: any) {
      setConfirmingPayId(null);
      setBanner({
        type: 'error',
        text: err?.message || 'No se pudo registrar el pago del gasto.',
      });
    }
  };

  const handleConfirmDelete = async (exp: OperatingExpense) => {
    try {
      await deleteExpense(exp.id);
      setConfirmingDeleteId(null);
      setBanner({ type: 'success', text: `Gasto "${exp.name}" eliminado.` });
    } catch (err: any) {
      setConfirmingDeleteId(null);
      setBanner({
        type: 'error',
        text: err?.message || 'No se pudo eliminar el gasto.',
      });
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 md:p-6 bg-gray-100 space-y-6">
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white p-5 rounded-3xl shadow-xs border border-gray-200">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold text-red-600 uppercase tracking-wider bg-red-50 px-2 py-0.5 rounded-md">
                Costos Fijos & Operativos
              </span>
              <span className="text-xs text-gray-500 font-medium">Administración</span>
            </div>
            <h1 className="text-2xl font-black text-gray-900 mt-1">Gastos Operativos y Alertas</h1>
            <p className="text-xs text-gray-500 mt-0.5">
              Control de servicios públicos, alquileres y permisos con avisos automáticos a 7 días, 3 días y vencidos.
            </p>
          </div>

          <button
            type="button"
            onClick={openCreateModal}
            className="flex items-center gap-1.5 px-4 py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-2xl font-bold text-xs shadow-md transition cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Registrar Nuevo Gasto</span>
          </button>
        </div>

        {banner && (
          <div
            className={`p-3.5 rounded-2xl border text-xs font-bold flex items-center justify-between ${
              banner.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-red-50 border-red-200 text-red-900'
            }`}
          >
            <span>{banner.text}</span>
            <button type="button" onClick={() => setBanner(null)} className="underline ml-3 cursor-pointer">
              Cerrar
            </button>
          </div>
        )}

        {!hasOpenCashRegister && (
          <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-2xl p-3.5 text-xs font-semibold flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              La caja diaria está cerrada. Los gastos marcados para descontar de caja solo podrán pagarse en efectivo cuando abra la caja del día (los pagos externos por SINPE o tarjeta sí pueden registrarse).
            </span>
          </div>
        )}

        {/* Expenses Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {expenses.map(exp => {
            const statusInfo = getExpenseStatus(exp);
            const isPending = exp.status === 'pending';
            const methodLabel = PAYMENT_METHOD_LABELS[exp.paymentMethod] || exp.paymentMethod || 'Efectivo';

            return (
              <div
                key={exp.id}
                className="bg-white rounded-3xl p-5 border border-gray-200 shadow-xs flex flex-col justify-between"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-gray-500">
                      {exp.category} • {exp.frequency}
                    </span>
                    <span
                      className={`text-[10px] uppercase px-2.5 py-1 rounded-full border ${statusInfo.color}`}
                    >
                      {statusInfo.label}
                    </span>
                  </div>

                  <h3 className="font-extrabold text-lg text-gray-900 mt-2">{exp.name}</h3>
                  <div className="text-2xl font-black text-red-600 mt-1">
                    {formatCRC(exp.amount)}
                  </div>

                  <div className="text-xs text-gray-500 mt-2 flex items-center gap-1.5">
                    <Calendar className="w-3.5 h-3.5 text-gray-400" />
                    <span>Fecha límite: {formatDate(exp.dueDate)}</span>
                  </div>
                  <div className="text-[11px] text-gray-500 mt-1">
                    Método: <strong className="text-gray-700">{methodLabel}</strong> •{' '}
                    {exp.paidFromCashRegister ? 'Deduce de caja' : 'Pago externo'}
                  </div>
                </div>

                <div className="mt-4 pt-3 border-t border-gray-100 space-y-2.5">
                  {isPending && confirmingPayId === exp.id ? (
                    <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-3 space-y-2 text-xs">
                      <div className="font-bold text-emerald-900">Confirmar pago del gasto</div>
                      <select
                        value={payMethodChoice}
                        onChange={e => {
                          const next = e.target.value as ExpensePaymentOption;
                          setPayMethodChoice(next);
                          if (next !== 'efectivo') setPayFromCashChoice(false);
                        }}
                        className="w-full px-2.5 py-1.5 rounded-xl border border-emerald-300 bg-white text-xs font-semibold text-gray-800"
                      >
                        <option value="efectivo">Efectivo</option>
                        <option value="sinpe">SINPE Móvil</option>
                        <option value="tarjeta">Tarjeta / Transferencia</option>
                      </select>

                      {payMethodChoice === 'efectivo' && (
                        <label className="flex items-center gap-2 text-[11px] font-semibold text-emerald-900 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={payFromCashChoice}
                            onChange={e => setPayFromCashChoice(e.target.checked)}
                            className="w-3.5 h-3.5 text-emerald-600 rounded border-emerald-300"
                          />
                          <span>Descontar del efectivo en caja</span>
                        </label>
                      )}

                      <div className="flex items-center gap-1.5 pt-1">
                        <button
                          type="button"
                          onClick={() => handleConfirmPay(exp)}
                          className="flex-1 px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-[11px] shadow-xs transition cursor-pointer"
                        >
                          Confirmar Pago
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmingPayId(null)}
                          className="px-3 py-1.5 bg-white hover:bg-gray-100 text-gray-700 border border-gray-200 rounded-xl font-bold text-[11px] transition cursor-pointer"
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  ) : isPending && confirmingDeleteId === exp.id ? (
                    <div className="bg-red-50 border border-red-200 rounded-2xl p-3 flex items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-red-900 text-[11px]">¿Eliminar gasto?</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleConfirmDelete(exp)}
                          className="px-2.5 py-1 bg-red-600 hover:bg-red-700 text-white rounded-xl font-bold text-[11px] cursor-pointer"
                        >
                          Sí, eliminar
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmingDeleteId(null)}
                          className="px-2.5 py-1 bg-white hover:bg-gray-100 text-gray-700 border border-gray-200 rounded-xl font-bold text-[11px] cursor-pointer"
                        >
                          No
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      {isPending ? (
                        <>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openEditModal(exp)}
                              className="p-1.5 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl transition cursor-pointer"
                              title="Editar gasto"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmingPayId(null);
                                setConfirmingDeleteId(exp.id);
                              }}
                              className="p-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded-xl transition cursor-pointer"
                              title="Eliminar gasto pendiente"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>

                          <button
                            type="button"
                            onClick={() => handleOpenConfirmPay(exp)}
                            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs shadow-xs transition cursor-pointer"
                          >
                            Marcar Pagado
                          </button>
                        </>
                      ) : (
                        <>
                          <span className="text-[11px] text-gray-400">
                            {exp.lastPaidAt ? `Pagado: ${formatDate(exp.lastPaidAt.split('T')[0])}` : 'Registrado'}
                          </span>
                          <span className="text-xs font-bold text-emerald-600 flex items-center gap-1">
                            <CheckCircle className="w-4 h-4" />
                            <span>Al día</span>
                          </span>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Modal: Add / Edit Expense */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form
            onSubmit={handleSubmitExpense}
            className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl space-y-4"
          >
            <h3 className="font-black text-lg text-gray-900">
              {editingExpense ? 'Editar Gasto Operativo' : 'Nuevo Gasto Operativo'}
            </h3>

            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Nombre del Gasto</label>
              <input
                type="text"
                required
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="Ej. Recibo de Agua AyA, Permiso de Salud..."
                className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs focus:ring-2 focus:ring-red-500 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-bold text-gray-700 mb-1">Categoría</label>
                <select
                  value={category}
                  onChange={e => setCategory(e.target.value as OperatingExpense['category'])}
                  className="w-full px-2 py-2 rounded-xl border border-gray-300 text-xs bg-white focus:outline-none"
                >
                  <option value="alquiler">Alquiler</option>
                  <option value="electricidad">Electricidad</option>
                  <option value="agua">Agua</option>
                  <option value="gas">Gas</option>
                  <option value="internet">Internet</option>
                  <option value="planilla">Planilla / Salarios</option>
                  <option value="ccss">CCSS / Cargas Sociales</option>
                  <option value="polizas">Pólizas / INS</option>
                  <option value="mantenimiento">Mantenimiento</option>
                  <option value="transporte">Transporte / Exprés</option>
                  <option value="publicidad">Publicidad / Marketing</option>
                  <option value="empaques">Empaques y Desechables</option>
                  <option value="servicios">Servicios</option>
                  <option value="permisos">Permisos / Patentes</option>
                  <option value="otros">Otros</option>
                </select>
              </div>

              <div>
                <label className="block font-bold text-gray-700 mb-1">Frecuencia</label>
                <select
                  value={frequency}
                  onChange={e => setFrequency(e.target.value as ExpenseFrequency)}
                  className="w-full px-2 py-2 rounded-xl border border-gray-300 text-xs bg-white focus:outline-none"
                >
                  <option value="mensual">Mensual</option>
                  <option value="quincenal">Quincenal</option>
                  <option value="semanal">Semanal</option>
                  <option value="anual">Anual</option>
                  <option value="unico">Pago Único</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-bold text-gray-700 mb-1">Monto (CRC)</label>
                <input
                  type="number"
                  required
                  min={100}
                  value={amount}
                  onChange={e => setAmount(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs font-bold text-gray-900 focus:outline-none"
                />
              </div>

              <div>
                <label className="block font-bold text-gray-700 mb-1">Fecha Límite</label>
                <input
                  type="date"
                  required
                  value={dueDate}
                  onChange={e => setDueDate(e.target.value)}
                  className="w-full px-2 py-2 rounded-xl border border-gray-300 text-xs focus:outline-none"
                />
              </div>
            </div>

            <div className="text-xs">
              <label className="block font-bold text-gray-700 mb-1">Método de Pago Previsto</label>
              <select
                value={paymentMethod}
                onChange={e => handlePaymentMethodChange(e.target.value as ExpensePaymentOption)}
                className="w-full px-2.5 py-2 rounded-xl border border-gray-300 text-xs bg-white focus:outline-none"
              >
                <option value="efectivo">Efectivo</option>
                <option value="sinpe">SINPE Móvil</option>
                <option value="tarjeta">Tarjeta / Transferencia</option>
              </select>
            </div>

            <div className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                id="paidCashCheck"
                disabled={paymentMethod !== 'efectivo'}
                checked={paymentMethod === 'efectivo' && paidFromCash}
                onChange={e => setPaidFromCash(e.target.checked)}
                className="w-4 h-4 text-red-600 rounded border-gray-300 disabled:opacity-40"
              />
              <label
                htmlFor="paidCashCheck"
                className={`font-semibold cursor-pointer ${
                  paymentMethod !== 'efectivo' ? 'text-gray-400' : 'text-gray-700'
                }`}
              >
                Descontar de la Caja General al pagarse
              </label>
            </div>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setIsModalOpen(false);
                  setEditingExpense(null);
                }}
                className="flex-1 py-2.5 rounded-xl border border-gray-300 text-gray-700 font-bold text-xs cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold text-xs shadow-md cursor-pointer"
              >
                {isSubmitting
                  ? 'Guardando...'
                  : editingExpense
                  ? 'Guardar Cambios'
                  : 'Guardar Gasto'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
