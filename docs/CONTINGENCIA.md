# Plan de Contingencia Operativa — Pollos Karen Manager

## 1. Caída de Internet en el Local
- **POS y Salón**: continúe tomando comandas; el sistema detecta modo sin conexión y encola operaciones en IndexedDB v3 (`offlineQueue.ts`) asociadas al usuario y dispositivo.
- **Escaneo de facturas IA**: requiere conexión activa. Registre compras manualmente mientras vuelve el enlace.
- **Reconexión**: al restablecer Internet, el sistema sincroniza la cola pendiente. Si alguna operación falla repetidamente o queda marcada con `requiresReconciliation`, el administrador debe revisarla y conciliarla manualmente antes de cerrar caja.

## 2. Falla de Impresora Térmica
- Verifique primero papel, conexión USB/Bluetooth y selección de impresora en el diálogo del navegador.
- Mientras se restablece la impresora térmica, registre la comanda con **Guardar comanda** en el POS (conservando el control de caja e inventario) y entregue la orden escrita manualmente a cocina usando el número de comanda (`M-`, `V-`, `E-`).
- Una vez restablecida la impresora, puede reimprimir cualquier comanda activa desde **Comandas Activas** sin duplicar descuentos de inventario.

## 3. Cierre de Caja de Día Anterior Olvidado
- Al iniciar la mañana siguiente, el módulo **Caja** detectará automáticamente la jornada pendiente de cierre. Cierre primero la caja atrasada con el conteo físico real y luego abra la nueva caja del día actual.
