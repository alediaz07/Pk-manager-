import React, { useState, useEffect } from 'react';
import { useAuth } from '../../context/AuthContext';
import { usePOS, OfflineQueueDetails } from '../../context/POSContext';
import { PWAInstallButton } from './PWAInstallButton';
import { formatCRC } from '../../utils/formatters';
import {
  Shield,
  UserCheck,
  Wifi,
  WifiOff,
  Coins,
  Clock,
  LogOut,
  ChevronDown,
  RefreshCw,
  AlertTriangle,
  X,
  Trash2,
} from 'lucide-react';

export const Header: React.FC = () => {
  const { appUser, role, isAdmin, logout } = useAuth();
  const {
    cashRegister,
    hasOpenCashRegister,
    staleOpenRegisters,
    isOnline,
    pendingOfflineCount,
    syncOfflineQueue,
    getOfflineQueueDetails,
    discardOfflineOrder,
    discardOfflineMutation,
  } = usePOS();

  const [crTime, setCrTime] = useState<string>('');
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [showOfflineModal, setShowOfflineModal] = useState(false);
  const [offlineDetails, setOfflineDetails] = useState<OfflineQueueDetails>({
    orders: [],
    mutations: [],
  });
  const [isSyncingOffline, setIsSyncingOffline] = useState(false);

  const loadOfflineDetails = async () => {
    try {
      const data = await getOfflineQueueDetails();
      setOfflineDetails(data);
    } catch {
      setOfflineDetails({ orders: [], mutations: [] });
    }
  };

  const handleOpenOfflineModal = async () => {
    setShowOfflineModal(true);
    await loadOfflineDetails();
  };

  const handleRetryOfflineSync = async () => {
    setIsSyncingOffline(true);
    try {
      await syncOfflineQueue();
      await loadOfflineDetails();
    } finally {
      setIsSyncingOffline(false);
    }
  };

  useEffect(() => {
    const updateTime = () => {
      const now = new Date();
      setCrTime(
        now.toLocaleTimeString('es-CR', {
          timeZone: 'America/Costa_Rica',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: true,
        })
      );
    };
    updateTime();
    const interval = setInterval(updateTime, 1000);
    return () => clearInterval(interval);
  }, []);

  return (
    <header className="bg-red-600 text-white shadow-md border-b border-red-700 sticky top-0 z-40">
      <div className="max-w-7xl mx-auto px-4 py-2.5 flex items-center justify-between gap-3">
        {/* Brand */}
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-white flex items-center justify-center shadow-md p-1">
            <img src="/icon.svg" alt="Pollos Karen" className="w-full h-full object-contain" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="font-extrabold text-lg tracking-wide uppercase">Pollos Karen</span>
              <span className="text-[11px] bg-red-800 text-red-100 font-semibold px-2 py-0.5 rounded-full border border-red-700 hidden sm:inline-block">
                La Uruca • CR
              </span>
            </div>
            <div className="flex items-center gap-2 text-xs text-red-100">
              <Clock className="w-3.5 h-3.5 opacity-80" />
              <span>{crTime || 'Cargando hora CR...'}</span>
              <span className="text-red-300">•</span>
              <span>
                {hasOpenCashRegister ? `Turno ${cashRegister.date} (Abierta)` : 'Caja Cerrada'}
              </span>
            </div>
          </div>
        </div>

        {/* Center / Operational Indicators */}
        <div className="hidden md:flex items-center gap-3">
          {staleOpenRegisters.length > 0 && (
            <div className="flex items-center gap-1.5 bg-amber-400 text-amber-950 px-2.5 py-1.5 rounded-xl text-xs font-black">
              <AlertTriangle className="w-3.5 h-3.5" />
              <span>Turno anterior sin cerrar ({staleOpenRegisters[0].date})</span>
            </div>
          )}

          {/* Cash Drawer Status */}
          <div
            className={`flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs font-medium ${
              hasOpenCashRegister
                ? 'bg-red-700/80 border-red-500/40'
                : 'bg-red-900/80 border-red-400/40'
            }`}
          >
            <Coins className="w-4 h-4 text-amber-300" />
            <div>
              <div className="text-[10px] text-red-200 leading-none">
                {hasOpenCashRegister ? 'Efectivo Esperado' : 'Estado de Caja'}
              </div>
              <div className="font-bold text-amber-200">
                {hasOpenCashRegister ? formatCRC(cashRegister.expectedCash) : 'Sin turno abierto'}
              </div>
            </div>
          </div>

          {/* Network & Offline Status */}
          <div
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold ${
              isOnline ? 'bg-emerald-600/90 text-white' : 'bg-amber-500 text-gray-950 animate-pulse'
            }`}
          >
            {isOnline ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            <span>{isOnline ? 'En línea' : 'Sin conexión'}</span>
            {pendingOfflineCount > 0 && (
              <button
                type="button"
                onClick={handleOpenOfflineModal}
                className="ml-1 bg-white text-gray-900 px-1.5 py-0.5 rounded-md text-[10px] flex items-center gap-1 hover:bg-gray-100 cursor-pointer"
                title="Ver y resolver operaciones pendientes sin conexión"
              >
                <RefreshCw className="w-2.5 h-2.5" />
                <span>{pendingOfflineCount}</span>
              </button>
            )}
          </div>
        </div>

        {/* Right Actions & User Profile */}
        <div className="flex items-center gap-2">
          <PWAInstallButton />

          <div className="relative">
            <button
              onClick={() => setShowUserMenu(!showUserMenu)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition shadow-sm border cursor-pointer ${
                isAdmin
                  ? 'bg-amber-400 text-amber-950 border-amber-300 hover:bg-amber-300'
                  : 'bg-white text-red-700 border-white hover:bg-red-50'
              }`}
            >
              {isAdmin ? <Shield className="w-3.5 h-3.5" /> : <UserCheck className="w-3.5 h-3.5" />}
              <span className="capitalize">
                {role === 'admin' ? 'Administrador' : 'Colaborador'}
              </span>
              <ChevronDown className="w-3 h-3 opacity-70" />
            </button>

            {showUserMenu && (
              <div className="absolute right-0 mt-2 w-64 bg-white rounded-2xl shadow-2xl border border-gray-100 p-2.5 text-gray-800 z-50 text-xs">
                <div className="px-2.5 py-2 border-b border-gray-100 mb-2">
                  <div className="font-bold text-gray-900">{appUser?.displayName || 'Usuario'}</div>
                  <div className="text-[11px] text-gray-500 truncate">{appUser?.email}</div>
                  <div className="mt-1">
                    <span
                      className={`inline-block text-[10px] font-black uppercase px-2 py-0.5 rounded-md ${
                        isAdmin ? 'bg-amber-100 text-amber-900' : 'bg-blue-100 text-blue-900'
                      }`}
                    >
                      Rol: {role === 'admin' ? 'Administrador' : 'Colaborador'}
                    </span>
                  </div>
                </div>

                <div className="pt-1">
                  <button
                    onClick={() => {
                      setShowUserMenu(false);
                      logout();
                    }}
                    className="w-full text-left px-2.5 py-2 text-red-600 hover:bg-red-50 rounded-xl flex items-center gap-2 font-bold cursor-pointer transition"
                  >
                    <LogOut className="w-4 h-4" />
                    <span>Cerrar Sesión Segura</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      {/* Offline Queue & Conflict Inspector Modal */}
      {showOfflineModal && (
        <div className="fixed inset-0 z-60 bg-black/60 flex items-center justify-center p-4 text-gray-900">
          <div className="bg-white rounded-3xl max-w-lg w-full p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div>
                <h3 className="font-black text-base text-gray-900">
                  Cola Sin Conexión y Conflictos ({pendingOfflineCount})
                </h3>
                <p className="text-[11px] text-gray-500">
                  Reintente la sincronización cuando vuelva Internet o descarte registros en conflicto.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowOfflineModal(false)}
                className="p-1.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-600 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="max-h-72 overflow-y-auto space-y-2 text-xs">
              {offlineDetails.orders.length === 0 && offlineDetails.mutations.length === 0 ? (
                <div className="py-6 text-center text-gray-400">
                  No quedan operaciones pendientes en la cola local.
                </div>
              ) : (
                <>
                  {offlineDetails.orders.map(ord => (
                    <div
                      key={ord.id}
                      className="p-3 rounded-2xl border border-amber-200 bg-amber-50/60 flex items-start justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="font-bold text-gray-900">
                          Orden {ord.orderNumber} ({ord.serviceType.toUpperCase()}
                          {ord.tableName ? ` • ${ord.tableName}` : ''})
                        </div>
                        <div className="text-[11px] text-gray-600">
                          {ord.items.length} ítems • Total {formatCRC(ord.total)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await discardOfflineOrder(ord.id);
                          await loadOfflineDetails();
                        }}
                        className="px-2 py-1 rounded-lg bg-white hover:bg-red-50 text-red-600 border border-red-200 text-[11px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3 h-3" />
                        Descartar
                      </button>
                    </div>
                  ))}
                  {offlineDetails.mutations.map(mut => (
                    <div
                      key={mut.id}
                      className={`p-3 rounded-2xl border flex items-start justify-between gap-2 ${
                        mut.status === 'conflict' || mut.status === 'failed'
                          ? 'border-red-200 bg-red-50/70'
                          : 'border-gray-200 bg-gray-50'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-bold text-gray-900">
                          {mut.collection} / {mut.docId}{' '}
                          <span className="uppercase text-[10px] px-1.5 py-0.5 rounded bg-white border border-gray-200 ml-1">
                            {mut.status || 'pending'}
                          </span>
                        </div>
                        {mut.lastError && (
                          <div className="text-[11px] text-red-700 font-semibold mt-1">
                            {mut.lastError}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await discardOfflineMutation(mut.id);
                          await loadOfflineDetails();
                        }}
                        className="px-2 py-1 rounded-lg bg-white hover:bg-red-50 text-red-600 border border-red-200 text-[11px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3 h-3" />
                        Descartar
                      </button>
                    </div>
                  ))}
                </>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-100">
              <button
                type="button"
                onClick={() => setShowOfflineModal(false)}
                className="px-4 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-xs cursor-pointer"
              >
                Cerrar
              </button>
              <button
                type="button"
                disabled={!isOnline || isSyncingOffline}
                onClick={handleRetryOfflineSync}
                className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSyncingOffline ? 'animate-spin' : ''}`} />
                <span>{isSyncingOffline ? 'Sincronizando...' : 'Reintentar Sincronización'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </header>
  );
};
