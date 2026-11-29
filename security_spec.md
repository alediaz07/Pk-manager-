# Security Specification — Pollos Karen Manager

## 1. Data Invariants & Role Separation (2 Operational Roles)

1. **Zero Public Self-Registration**:
   - No arbitrary Google or email account may create `/users/{uid}`.
   - Only an active Administrator may create staff accounts (`admin` or `colaborador`) or pre-authorized `/user_invites/{inviteId}` entries (`colaborador` only).
   - Deactivated accounts (`active == false`) and legacy historical `cocina` accounts are immediately rejected by both Firestore Rules (`isActiveUser() == isStaff()`) and real-time client profile checks.
2. **Two Operational Roles**:
   - `admin`: Full access to finances, inventory, recipes/costs, purchases, suppliers, operating expenses, audit logs, backups, restaurant configuration, user administration, and read-only historical archive `/kitchen_orders`.
   - `colaborador`: Operational POS & cashier access (manual orders for Mesa/Ventana/Exprés, tables & bar, confirmed payments, open register sales counters, thermal kitchen ticket printing & reprinting, non-fiscal receipt printing). **Zero read access** to `purchases`, `operating_expenses`, `suppliers`, `recipes` (contains costs), `inventory_items` (contains unit costs), `audit_logs`, `kitchen_orders` (historical archive), or `admins` list.
   - Legacy `cocina` accounts: The Digital Kitchen (KDS) module and `cocina` operational role were retired. Existing historical `/users/{uid}` documents with `role: 'cocina'` are preserved intact (never deleted or auto-converted) and blocked from all operational access until explicitly reassigned by an Administrator.
3. **Separated Operational & Financial Lifecycles (Zero KDS Dependency)**:
   - `operationalStatus`: `pending_auth` → `authorized` (saved in POS) → `delivered` (or `cancelled`). Historical values (`in_preparation`, `ready`, `dispatched`) remain readable for backwards compatibility.
   - `financialStatus`: `unpaid` → `partially_paid` → `paid` → `refunded`.
   - Delivery and payment are independent: payment may happen before or after delivery, and delivery never depends on digital kitchen confirmation.
   - Once `financialStatus == 'paid'` or `paymentStatus == 'paid'`, non-admin users cannot alter line items or monetary amounts; they may only update operational delivery status (`delivered`).
   - Order cancellation and payment refunds strictly require `isAdmin()`.
4. **Historical KDS Collection Protection (`/kitchen_orders`)**:
   - Preserved strictly read-only for Administrators (`allow read: if isAdmin(); allow write: if false;`).
   - Zero operational reads, subscriptions, or writes from the application. Excluded from backup restorations (`FORBIDDEN_BACKUP_COLLECTIONS`).
5. **Explicit Cash Register Control**:
   - Cash registers are never auto-initialized with arbitrary floats. Opening, closing, reopening, and non-sale drawer movements require explicit authorization and register `status == 'open'` is enforced for sales.
6. **Immutable Audit Logs & Payment Records**:
   - `/audit_logs/{logId}` is strictly append-only (`update: false, delete: false`), bound to `request.auth.uid`, and cross-checked with `exists()` / `existsAfter()` against real documents.
   - `/payments/{paymentId}` is append-only for staff; only admins may record refund status updates.
7. **Strictly Internal Operation**:
   - All legacy `/api/public/*` endpoints return `HTTP 410 Gone`. New `/orders` documents must carry `source == 'pos'` and must not include `publicTrackingCode`.

---

## 2. Threat Payloads & Expected Enforcement

1. **Unauthorized Google Self-Registration**: Stranger authenticates with Google and tries `setDoc('/users/{uid}', { role: 'colaborador' })` without invite -> `PERMISSION_DENIED`.
2. **Colaborador Privilege Escalation**: Colaborador attempts setting own `role` to `'admin'` in `/users/{uid}` -> `PERMISSION_DENIED`.
3. **Deactivated User Write**: User with `active: false` attempts creating an order -> `PERMISSION_DENIED`.
4. **Legacy Cocina Operational Access**: Historical account with `role: 'cocina'` attempts logging in or reading/writing `/orders`, `/kitchen_orders`, `/kitchen_tickets`, `/payments`, or `/cash_registers` -> Signed out on client & `PERMISSION_DENIED` in Firestore Rules.
5. **Retired Role Creation**: Any attempt to create a new `/users/{uid}` or `/user_invites/{id}` with `role: 'cocina'` -> `PERMISSION_DENIED`.
6. **Historical `kitchen_orders` Write**: Any user (including admin) attempts `create`, `update`, or `delete` on `/kitchen_orders/{id}` -> `PERMISSION_DENIED`.
7. **Colaborador Recipe & Cost Leak**: Colaborador attempts reading `/recipes` or `/inventory_items` -> `PERMISSION_DENIED`.
8. **Colaborador Financial Snooping**: Colaborador attempts reading `/purchases`, `/operating_expenses`, `/suppliers`, or `/audit_logs` -> `PERMISSION_DENIED`.
9. **Price Tampering in Catalog**: Colaborador attempts modifying `/products/{id}` -> `PERMISSION_DENIED`.
10. **Paid Order Financial Hijack**: Colaborador attempts changing `total` or `items` on an already paid order -> `PERMISSION_DENIED`.
11. **Unaudited Cancellation**: Non-admin attempts changing order to `cancelled` -> `PERMISSION_DENIED`.
12. **Inventory Arbitrary Adjustment**: Colaborador attempts increasing `currentStock` or editing `averageCost` -> `PERMISSION_DENIED`.
13. **Fake Cash Register Creation / Arqueo Tampering**: Colaborador attempts overwriting `actualCash` or `difference` on a closed register -> `PERMISSION_DENIED`.
14. **Audit Log Deletion or Tampering**: Any user (including admin) attempts `update` or `delete` on `/audit_logs/{id}` -> `PERMISSION_DENIED`.
15. **Oversized String Denial-of-Wallet**: Any user submits >1000 char `observations` -> `PERMISSION_DENIED`.
16. **Invoice Duplicate Race Condition**: Two concurrent registrations with same vendor + invoice number attempt creating `/purchase_invoice_locks/{lockId}` -> Second gets `PERMISSION_DENIED` (`!exists(...)`).
