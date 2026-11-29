import React, { useState, useMemo } from 'react';
import { usePOS } from '../../context/POSContext';
import { useAuth } from '../../context/AuthContext';
import { InventoryCategory, InventoryItem, InventoryMovement, UnitOfMeasure } from '../../types';
import { formatCRC, formatDateTime } from '../../utils/formatters';
import { WeeklyPurchasePlannerModal } from './WeeklyPurchasePlannerModal';
import { WasteRegistrationModal } from './WasteRegistrationModal';
import {
  AlertTriangle,
  Plus,
  Edit2,
  Lock,
  CalendarDays,
  Trash2,
  History,
  Package,
  Search,
  X,
} from 'lucide-react';

const INVENTORY_CATEGORIES: Array<{ id: InventoryCategory; label: string }> = [
  { id: 'ingredientes', label: 'Ingredientes' },
  { id: 'bebidas', label: 'Bebidas' },
  { id: 'empaques', label: 'Empaques' },
  { id: 'consumibles', label: 'Consumibles' },
  { id: 'otros', label: 'Otros Insumos' },
];

const INVENTORY_UNITS: Array<{ id: UnitOfMeasure; label: string }> = [
  { id: 'unidad', label: 'Unidad' },
  { id: 'kg', label: 'Kilogramo (kg)' },
  { id: 'g', label: 'Gramo (g)' },
  { id: 'litro', label: 'Litro' },
  { id: 'ml', label: 'Mililitro (ml)' },
  { id: 'paquete', label: 'Paquete' },
  { id: 'caja', label: 'Caja' },
  { id: 'lata', label: 'Lata' },
  { id: 'porcion', label: 'Porción' },
];

const MOVEMENT_TYPE_META: Record<
  InventoryMovement['type'],
  { label: string; badgeClass: string; sign: '+' | '-' | '±' }
> = {
  purchase: { label: 'Compra', badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200', sign: '+' },
  consumption: { label: 'Consumo Venta', badgeClass: 'bg-blue-100 text-blue-800 border-blue-200', sign: '-' },
  waste: { label: 'Merma', badgeClass: 'bg-rose-100 text-rose-800 border-rose-200', sign: '-' },
  adjustment: { label: 'Ajuste', badgeClass: 'bg-amber-100 text-amber-900 border-amber-200', sign: '±' },
  return: { label: 'Reverso', badgeClass: 'bg-purple-100 text-purple-800 border-purple-200', sign: '+' },
};

export const InventoryView: React.FC = () => {
  const { inventory, inventoryMovements, updateInventoryStock, saveInventoryItem } = usePOS();
  const { isAdmin } = useAuth();

  const [activeTab, setActiveTab] = useState<'stock' | 'movements'>('stock');
  const [activeCategory, setActiveCategory] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [movementTypeFilter, setMovementTypeFilter] = useState<string>('all');

  const [adjustingItem, setAdjustingItem] = useState<InventoryItem | null>(null);
  const [adjustedStock, setAdjustedStock] = useState<number>(0);
  const [adjustmentReason, setAdjustmentReason] = useState<string>('');
  const [isSavingAdjustment, setIsSavingAdjustment] = useState<boolean>(false);

  const [itemModalOpen, setItemModalOpen] = useState<boolean>(false);
  const [editingCatalogItem, setEditingCatalogItem] = useState<InventoryItem | null>(null);
  const [itemName, setItemName] = useState<string>('');
  const [itemCategory, setItemCategory] = useState<InventoryCategory>('ingredientes');
  const [itemUnit, setItemUnit] = useState<UnitOfMeasure>('unidad');
  const [itemCurrentStock, setItemCurrentStock] = useState<number>(0);
  const [itemMinStock, setItemMinStock] = useState<number>(0);
  const [itemAverageCost, setItemAverageCost] = useState<number>(0);
  const [isSavingItem, setIsSavingItem] = useState<boolean>(false);

  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [showPlannerModal, setShowPlannerModal] = useState<boolean>(false);
  const [showWasteModal, setShowWasteModal] = useState<boolean>(false);

  const filteredItems = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return inventory.filter(item => {
      const catMatch = activeCategory === 'all' || item.category === activeCategory;
      const searchMatch = !q || item.name.toLowerCase().includes(q);
      return catMatch && searchMatch;
    });
  }, [inventory, activeCategory, searchTerm]);

  const filteredMovements = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return inventoryMovements.filter(mov => {
      const typeMatch = movementTypeFilter === 'all' || mov.type === movementTypeFilter;
      const searchMatch =
        !q ||
        mov.itemName.toLowerCase().includes(q) ||
        (mov.reason || '').toLowerCase().includes(q) ||
        (mov.performedBy || '').toLowerCase().includes(q);
      return typeMatch && searchMatch;
    });
  }, [inventoryMovements, movementTypeFilter, searchTerm]);

  if (!isAdmin) {
    return (
      <div className="flex-1 flex items-center justify-center p-6 bg-gray-100">
        <div className="bg-white rounded-3xl p-8 max-w-md w-full text-center shadow-md border border-gray-200">
          <div className="w-16 h-16 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
            <Lock className="w-8 h-8" />
          </div>
          <h2 className="text-xl font-black text-gray-900">Acceso Restringido</h2>
          <p className="text-xs text-gray-500 mt-2">
            El inventario, costos y existencias son confidenciales y solo pueden ser consultados y modificados por Administradores.
          </p>
        </div>
      </div>
    );
  }

  const lowStockCount = inventory.filter(
    i => i.minStock !== undefined && i.minStock > 0 && i.currentStock <= i.minStock
  ).length;

  const handleOpenAdjustModal = (item: InventoryItem) => {
    setAdjustingItem(item);
    setAdjustedStock(item.currentStock);
    setAdjustmentReason('');
  };

  const handleSaveAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustingItem || isSavingAdjustment) return;
    setIsSavingAdjustment(true);
    try {
      await updateInventoryStock(
        adjustingItem.id,
        adjustedStock,
        adjustmentReason.trim() || 'Ajuste manual de inventario'
      );
      setBanner({
        type: 'success',
        text: `Stock de "${adjustingItem.name}" actualizado a ${adjustedStock} ${adjustingItem.unit}.`,
      });
      setAdjustingItem(null);
    } catch (err: any) {
      setBanner({
        type: 'error',
        text: err?.message || 'No se pudo guardar el ajuste de existencias.',
      });
    } finally {
      setIsSavingAdjustment(false);
    }
  };

  const handleOpenCreateItem = () => {
    setEditingCatalogItem(null);
    setItemName('');
    setItemCategory('ingredientes');
    setItemUnit('unidad');
    setItemCurrentStock(0);
    setItemMinStock(0);
    setItemAverageCost(0);
    setItemModalOpen(true);
  };

  const handleOpenEditItem = (item: InventoryItem) => {
    setEditingCatalogItem(item);
    setItemName(item.name);
    setItemCategory(item.category);
    setItemUnit(item.unit);
    setItemCurrentStock(item.currentStock);
    setItemMinStock(item.minStock || 0);
    setItemAverageCost(item.averageCost || 0);
    setItemModalOpen(true);
  };

  const handleSaveCatalogItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!itemName.trim() || isSavingItem) return;
    setIsSavingItem(true);
    try {
      const saved = await saveInventoryItem({
        id: editingCatalogItem?.id,
        name: itemName.trim(),
        category: itemCategory,
        unit: itemUnit,
        currentStock: editingCatalogItem ? editingCatalogItem.currentStock : Math.max(0, Number(itemCurrentStock) || 0),
        minStock: Math.max(0, Number(itemMinStock) || 0),
        averageCost: Math.max(0, Number(itemAverageCost) || 0),
        lastPurchaseCost: editingCatalogItem?.lastPurchaseCost,
        preferredSupplierId: editingCatalogItem?.preferredSupplierId,
      });
      setBanner({
        type: 'success',
        text: editingCatalogItem
          ? `Insumo "${saved.name}" actualizado correctamente.`
          : `Insumo "${saved.name}" agregado al catálogo de inventario.`,
      });
      setItemModalOpen(false);
      setEditingCatalogItem(null);
    } catch (err: any) {
      setBanner({
        type: 'error',
        text: err?.message || 'No se pudo guardar el insumo.',
      });
    } finally {
      setIsSavingItem(false);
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
                Control de Existencias
              </span>
              <span className="text-xs text-gray-500 font-medium">Pollos Karen</span>
            </div>
            <h1 className="text-2xl font-black text-gray-900 mt-1">Inventario General</h1>
            <p className="text-xs text-gray-500 mt-0.5">
              Administración de ingredientes, bebidas, empaques y consumibles con alertas de stock mínimo e historial auditable.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {lowStockCount > 0 && (
              <div className="flex items-center gap-2 bg-amber-50 text-amber-900 px-3.5 py-2 rounded-2xl border border-amber-200 text-xs font-bold">
                <AlertTriangle className="w-4 h-4 text-amber-600" />
                <span>{lowStockCount} insumos con stock bajo</span>
              </div>
            )}

            <button
              type="button"
              onClick={handleOpenCreateItem}
              className="px-3.5 py-2 bg-gray-900 hover:bg-black text-white rounded-2xl font-bold text-xs flex items-center gap-1.5 transition shadow-xs cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Nuevo Insumo</span>
            </button>

            <button
              type="button"
              onClick={() => setShowWasteModal(true)}
              className="px-3.5 py-2 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-2xl font-bold text-xs flex items-center gap-1.5 transition cursor-pointer"
            >
              <Trash2 className="w-4 h-4 text-rose-600" />
              <span>Registrar Merma</span>
            </button>

            <button
              type="button"
              onClick={() => setShowPlannerModal(true)}
              className="px-3.5 py-2 bg-red-600 hover:bg-red-700 text-white rounded-2xl font-bold text-xs flex items-center gap-1.5 transition shadow-sm cursor-pointer"
            >
              <CalendarDays className="w-4 h-4" />
              <span>Planificador Semanal</span>
            </button>
          </div>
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

        {/* Primary Tab Switcher + Search */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="inline-flex items-center gap-1 bg-white p-1.5 rounded-2xl border border-gray-200 shadow-xs w-fit">
            <button
              type="button"
              onClick={() => setActiveTab('stock')}
              className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
                activeTab === 'stock'
                  ? 'bg-red-600 text-white shadow-xs'
                  : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              <Package className="w-4 h-4" />
              <span>Existencias ({inventory.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('movements')}
              className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
                activeTab === 'movements'
                  ? 'bg-red-600 text-white shadow-xs'
                  : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              <History className="w-4 h-4" />
              <span>Historial de Movimientos ({inventoryMovements.length})</span>
            </button>
          </div>

          <div className="relative w-full md:w-72">
            <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              placeholder={
                activeTab === 'stock' ? 'Buscar insumo...' : 'Buscar por insumo, motivo o usuario...'
              }
              className="w-full pl-9 pr-8 py-2 rounded-2xl bg-white border border-gray-200 text-xs font-medium text-gray-800 focus:ring-2 focus:ring-red-500 focus:outline-none"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {activeTab === 'stock' ? (
          <>
            {/* Categories Bar */}
            <div className="flex items-center gap-2 overflow-x-auto pb-1 text-xs">
              {[
                { id: 'all', label: 'Todos los Insumos' },
                ...INVENTORY_CATEGORIES,
              ].map(cat => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setActiveCategory(cat.id)}
                  className={`px-3.5 py-2 rounded-xl font-bold shrink-0 transition cursor-pointer ${
                    activeCategory === cat.id
                      ? 'bg-red-600 text-white shadow-xs'
                      : 'bg-white text-gray-700 hover:bg-gray-50 border border-gray-200'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            {/* Inventory Table */}
            <div className="bg-white rounded-3xl p-5 border border-gray-200 shadow-xs space-y-4">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider text-[10px]">
                    <tr>
                      <th className="py-3 px-3">Insumo</th>
                      <th className="py-3 px-3">Categoría</th>
                      <th className="py-3 px-3">Unidad</th>
                      <th className="py-3 px-3">Stock Actual</th>
                      <th className="py-3 px-3">Stock Mínimo</th>
                      <th className="py-3 px-3">Costo Promedio</th>
                      <th className="py-3 px-3 text-right">Acciones</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {filteredItems.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-gray-400 text-xs">
                          No se encontraron insumos para el filtro actual.
                        </td>
                      </tr>
                    ) : (
                      filteredItems.map(item => {
                        const isLow =
                          item.minStock !== undefined &&
                          item.minStock > 0 &&
                          item.currentStock <= item.minStock;

                        return (
                          <tr key={item.id} className="hover:bg-gray-50">
                            <td className="py-3 px-3 font-bold text-gray-900">
                              <div className="flex items-center gap-2">
                                <span>{item.name}</span>
                                {isLow && (
                                  <span className="text-[10px] bg-red-100 text-red-700 font-bold px-2 py-0.5 rounded-full flex items-center gap-1 border border-red-200">
                                    <AlertTriangle className="w-3 h-3" />
                                    Bajo
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-3 px-3 capitalize text-gray-600 font-medium">
                              {item.category}
                            </td>
                            <td className="py-3 px-3 uppercase text-gray-500 font-bold text-[11px]">
                              {item.unit}
                            </td>
                            <td className="py-3 px-3">
                              <span
                                className={`font-black text-sm ${
                                  isLow ? 'text-red-600' : 'text-gray-900'
                                }`}
                              >
                                {item.currentStock} {item.unit}
                              </span>
                            </td>
                            <td className="py-3 px-3 text-gray-500">
                              {item.minStock !== undefined && item.minStock > 0 ? (
                                <span>
                                  {item.minStock} {item.unit}
                                </span>
                              ) : (
                                <span className="text-gray-400 italic">No configurado</span>
                              )}
                            </td>
                            <td className="py-3 px-3 font-bold text-gray-700">
                              {item.averageCost ? formatCRC(item.averageCost) : 'Pendiente'}
                            </td>
                            <td className="py-3 px-3 text-right">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleOpenEditItem(item)}
                                  className="px-2.5 py-1.5 bg-white border border-gray-200 hover:border-gray-300 hover:bg-gray-50 text-gray-700 rounded-lg font-bold text-xs inline-flex items-center gap-1 transition cursor-pointer"
                                  title="Editar ficha del insumo"
                                >
                                  <Edit2 className="w-3 h-3" />
                                  <span>Editar</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenAdjustModal(item)}
                                  className="px-2.5 py-1.5 bg-gray-100 hover:bg-red-50 hover:text-red-700 text-gray-700 rounded-lg font-bold text-xs transition cursor-pointer"
                                >
                                  Ajustar
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        ) : (
          <>
            {/* Movement Type Filter */}
            <div className="flex items-center gap-2 overflow-x-auto pb-1 text-xs">
              {[
                { id: 'all', label: 'Todos los Movimientos' },
                { id: 'purchase', label: 'Compras' },
                { id: 'consumption', label: 'Consumos por Venta' },
                { id: 'waste', label: 'Mermas' },
                { id: 'adjustment', label: 'Ajustes Manuales' },
                { id: 'return', label: 'Reversos' },
              ].map(f => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setMovementTypeFilter(f.id)}
                  className={`px-3.5 py-2 rounded-xl font-bold shrink-0 transition cursor-pointer ${
                    movementTypeFilter === f.id
                      ? 'bg-red-600 text-white shadow-xs'
                      : 'bg-white text-gray-700 hover:bg-gray-50 border border-gray-200'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            {/* Movements Table */}
            <div className="bg-white rounded-3xl p-5 border border-gray-200 shadow-xs space-y-4">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider text-[10px]">
                    <tr>
                      <th className="py-3 px-3">Fecha y Hora</th>
                      <th className="py-3 px-3">Insumo</th>
                      <th className="py-3 px-3">Tipo</th>
                      <th className="py-3 px-3">Movimiento</th>
                      <th className="py-3 px-3">Saldo Anterior → Nuevo</th>
                      <th className="py-3 px-3">Motivo / Referencia</th>
                      <th className="py-3 px-3">Responsable</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {filteredMovements.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-gray-400 text-xs">
                          No hay movimientos de inventario registrados con este filtro.
                        </td>
                      </tr>
                    ) : (
                      filteredMovements.map(mov => {
                        const meta = MOVEMENT_TYPE_META[mov.type] || {
                          label: mov.type,
                          badgeClass: 'bg-gray-100 text-gray-700 border-gray-200',
                          sign: '±',
                        };
                        const delta = Number((mov.newStock - mov.previousStock).toFixed(3));
                        const unitLabel = mov.unit ? ` ${mov.unit}` : '';
                        return (
                          <tr key={mov.id} className="hover:bg-gray-50">
                            <td className="py-3 px-3 text-gray-600 whitespace-nowrap font-medium">
                              {formatDateTime(mov.createdAt)}
                            </td>
                            <td className="py-3 px-3 font-bold text-gray-900">{mov.itemName}</td>
                            <td className="py-3 px-3">
                              <span
                                className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${meta.badgeClass}`}
                              >
                                {meta.label}
                              </span>
                            </td>
                            <td className="py-3 px-3 font-black whitespace-nowrap">
                              <span
                                className={
                                  delta > 0
                                    ? 'text-emerald-700'
                                    : delta < 0
                                    ? 'text-rose-700'
                                    : 'text-gray-700'
                                }
                              >
                                {delta > 0 ? `+${delta}` : delta}
                                {unitLabel}
                              </span>
                              {typeof mov.unitCost === 'number' && mov.unitCost > 0 && (
                                <span className="block text-[10px] text-gray-500 font-semibold">
                                  @ {formatCRC(mov.unitCost)}
                                </span>
                              )}
                            </td>
                            <td className="py-3 px-3 text-gray-700 whitespace-nowrap font-semibold">
                              {mov.previousStock} → <strong>{mov.newStock}</strong>
                              {unitLabel}
                            </td>
                            <td className="py-3 px-3 text-gray-600 max-w-xs">
                              <div className="truncate" title={mov.reason}>
                                {mov.reason}
                              </div>
                            </td>
                            <td className="py-3 px-3 text-gray-600 font-medium whitespace-nowrap">
                              {mov.performedBy || 'Sistema'}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Modal: Adjust Stock */}
      {adjustingItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form
            onSubmit={handleSaveAdjustment}
            className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl space-y-4"
          >
            <h3 className="font-black text-lg text-gray-900">Ajuste de Existencias</h3>
            <div className="text-xs text-gray-600">
              <strong>{adjustingItem.name}</strong> • Stock actual: {adjustingItem.currentStock}{' '}
              {adjustingItem.unit}
            </div>

            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">
                Nuevo Stock Físico ({adjustingItem.unit}):
              </label>
              <input
                type="number"
                step="any"
                min={0}
                required
                value={adjustedStock}
                onChange={e => setAdjustedStock(Number(e.target.value))}
                className="w-full px-3.5 py-2 rounded-xl border border-gray-300 text-sm font-bold text-gray-900 focus:ring-2 focus:ring-red-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">
                Motivo del Ajuste (Auditoría):
              </label>
              <input
                type="text"
                required
                value={adjustmentReason}
                onChange={e => setAdjustmentReason(e.target.value)}
                placeholder="Ej. Conteo físico semanal, corrección..."
                className="w-full px-3 py-1.5 rounded-xl border border-gray-300 text-xs focus:ring-1 focus:ring-red-500 focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAdjustingItem(null)}
                className="flex-1 py-2.5 rounded-xl border border-gray-300 text-gray-700 font-bold text-xs cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isSavingAdjustment}
                className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold text-xs shadow-md cursor-pointer"
              >
                {isSavingAdjustment ? 'Guardando...' : 'Guardar Ajuste'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Create / Edit Inventory Item */}
      {itemModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form
            onSubmit={handleSaveCatalogItem}
            className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl space-y-4"
          >
            <div>
              <h3 className="font-black text-lg text-gray-900">
                {editingCatalogItem ? 'Editar Insumo' : 'Nuevo Insumo de Inventario'}
              </h3>
              <p className="text-xs text-gray-500 mt-0.5">
                {editingCatalogItem
                  ? 'Actualiza categoría, unidad, stock mínimo y costo promedio. Para modificar existencias usa el botón Ajustar.'
                  : 'Registra un insumo manualmente para vincularlo con recetas, compras y alertas de stock.'}
              </p>
            </div>

            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Nombre del Insumo</label>
              <input
                type="text"
                required
                value={itemName}
                onChange={e => setItemName(e.target.value)}
                placeholder="Ej. Aceite Vegetal, Pechuga de Pollo, Bolsa Kraft..."
                className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs font-semibold focus:ring-2 focus:ring-red-500 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-bold text-gray-700 mb-1">Categoría</label>
                <select
                  value={itemCategory}
                  onChange={e => setItemCategory(e.target.value as InventoryCategory)}
                  className="w-full px-2.5 py-2 rounded-xl border border-gray-300 text-xs bg-white focus:outline-none"
                >
                  {INVENTORY_CATEGORIES.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-bold text-gray-700 mb-1">Unidad de Medida</label>
                <select
                  value={itemUnit}
                  onChange={e => setItemUnit(e.target.value as UnitOfMeasure)}
                  className="w-full px-2.5 py-2 rounded-xl border border-gray-300 text-xs bg-white focus:outline-none"
                >
                  {INVENTORY_UNITS.map(u => (
                    <option key={u.id} value={u.id}>
                      {u.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              {!editingCatalogItem && (
                <div>
                  <label className="block font-bold text-gray-700 mb-1">Stock Inicial</label>
                  <input
                    type="number"
                    step="any"
                    min={0}
                    value={itemCurrentStock}
                    onChange={e => setItemCurrentStock(Number(e.target.value))}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs font-bold text-gray-900 focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="block font-bold text-gray-700 mb-1">Stock Mínimo (Alerta)</label>
                <input
                  type="number"
                  step="any"
                  min={0}
                  value={itemMinStock}
                  onChange={e => setItemMinStock(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs font-bold text-gray-900 focus:outline-none"
                />
              </div>

              <div className={editingCatalogItem ? '' : 'col-span-2'}>
                <label className="block font-bold text-gray-700 mb-1">Costo Promedio (CRC)</label>
                <input
                  type="number"
                  step="any"
                  min={0}
                  value={itemAverageCost}
                  onChange={e => setItemAverageCost(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs font-bold text-gray-900 focus:outline-none"
                />
              </div>
            </div>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setItemModalOpen(false);
                  setEditingCatalogItem(null);
                }}
                className="flex-1 py-2.5 rounded-xl border border-gray-300 text-gray-700 font-bold text-xs cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isSavingItem}
                className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold text-xs shadow-md cursor-pointer"
              >
                {isSavingItem
                  ? 'Guardando...'
                  : editingCatalogItem
                  ? 'Guardar Cambios'
                  : 'Crear Insumo'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal: Weekly Purchase Planner */}
      <WeeklyPurchasePlannerModal
        isOpen={showPlannerModal}
        onClose={() => setShowPlannerModal(false)}
      />

      {/* Modal: Waste Registration */}
      <WasteRegistrationModal
        isOpen={showWasteModal}
        onClose={() => setShowWasteModal(false)}
      />
    </div>
  );
};
