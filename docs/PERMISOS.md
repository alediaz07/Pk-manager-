# Matriz de Permisos por Rol — Pollos Karen Manager

El sistema opera con **2 roles operativos estrictos** (`admin` y `colaborador`). Las cuentas inactivas (`active: false`), no registradas o cuentas históricas con rol retirado (`cocina`) quedan bloqueadas sin acceso operativo (preservando sus registros históricos en Firestore sin eliminarlos ni convertirlos automáticamente).

| Funcionalidad / Módulo | Administrador (`admin`) | Colaborador (`colaborador`) |
| --- | :---: | :---: |
| Punto de Venta (POS: Mesa, Ventana, Exprés manual) y Mesas | Total | Total |
| Guardar comandas e imprimir / reimprimir comandas físicas (58mm / 80mm) | Sí | Sí |
| Marcar entrega directa desde POS (antes o después del cobro) | Sí | Sí |
| Cobrar comandas (Efectivo / SINPE / Tarjeta / Mixto / Parcial) | Sí | Sí |
| Abrir y cerrar caja diaria | Sí | Sí |
| Reabrir caja cerrada o registrar reembolso | Sí (auditado) | No |
| Anular comandas (con motivo y disposición de inventario) | Sí | No |
| Ver precios, totales, caja o métricas financieras | Sí | Solo totales de venta/caja |
| Inventario, costos promedio, mermas y planificador | Sí | Sin acceso |
| Recetas, márgenes y precios de carta | Sí | Sin acceso |
| Compras, proveedores, CxP y escaneo IA de facturas | Sí | Sin acceso |
| Gastos operativos | Sí | Sin acceso |
| Reportes financieros y exportación Excel CSV | Sí | Sin acceso |
| Gestión de usuarios, invitaciones (`colaborador`), auditoría y respaldos | Sí | Sin acceso |
| Lectura histórica de colección retirada `/kitchen_orders` (sin escrituras) | Sí (solo lectura) | Sin acceso |
| Configuración del local y catálogo oficial | Sí | Sin acceso |
