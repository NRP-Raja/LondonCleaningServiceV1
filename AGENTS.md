# LondonCleaningService — Development & Architecture Rules

**Priority Order:** **Data integrity -> Security -> Correctness -> Reliability -> Maintainability -> New features**

## 1. Main Objective
Build, harden, and maintain **Thames & Mayfair Cleaning** as a secure, reliable, production-grade UK cleaning operations platform (Public/Customer, Cleaner/Staff, Manager/Admin) without corrupting data or breaking working flows.

## 2. Verified Baseline Stack (Inspect Code First)
**Always inspect actual source files before making assumptions.** Never guess routes, schema columns, constraints, env vars, or test coverage from docs.

- **Backend (`server/`)**: Node.js 22 (`.nvmrc`: `22`, `engines >=22.13.0`), Express 4, built-in `node:sqlite` (`DatabaseSync`, WAL mode, `PRAGMA foreign_keys = ON`, `SAVEPOINT` transactions), `bcryptjs`, `jsonwebtoken`, `cookie-parser`, `helmet`, `cors`, `multer`, `exceljs`, `stripe`.
- **Frontend (`client/`)**: React 19, React Router 7, Vite 6, `lucide-react`, Vanilla CSS (`client/src/styles/`).
- **Tests (`server/tests/`, `e2e/`)**: Vitest 5 + Supertest 7 (`fileParallelism: false`, in-memory `:memory:` SQLite) and Playwright (`@playwright/test`, isolated temp `DATA_DIR` server serving `client/dist/`).
- **Deployment & CI**: Railway (`railway.json`, persistent `/data` volume, `GET /api/health`) and GitHub Actions (`.github/workflows/ci.yml`).
- **Architecture Layout**: Backend code is organised as a Modular Monolith under `server/src/modules/*` (`audit`, `auth`, `bookings`, `scheduling`, `assignments`, `staff`, `customers`, `payments`, `notifications`, `reporting`), with compatibility re-export shims preserved in `server/src/routes/`, `controllers/`, `services/`, and `models/`. Live Stripe Checkout and Resend email integrations are supported alongside `simulated`/`mock` dev & test modes.

## 3. Architecture
- Backend is structured as a **Modular Monolith by business capability** under `server/src/modules/`:
  - `server/src/modules/audit/` (`auditRepository.js`, `index.js`)
  - `server/src/modules/auth/` (`userRepository.js`, `authTokenRepository.js`, `revokedTokenRepository.js`, `authService.js`, `authController.js`, `authRoutes.js`, `index.js`)
  - `server/src/modules/bookings/` (`bookingRepository.js`, `bookingSerializers.js`, `bookingService.js`, `publicBookingController.js`, `customerController.js`, `publicRoutes.js`, `customerRoutes.js`, `index.js`)
  - `server/src/modules/scheduling/` (`serviceRepository.js`, `availabilityRepository.js`, `policyService.js`, `pricingService.js`, `index.js`)
  - `server/src/modules/assignments/` (`assignmentRepository.js`, `assignmentService.js`, `index.js`)
  - `server/src/modules/staff/` (`staffRepository.js`, `staffService.js`, `cleanerController.js`, `cleanerRoutes.js`, `index.js`)
  - `server/src/modules/customers/` (`customerRepository.js`, `customerAdminService.js`, `index.js`)
  - `server/src/modules/payments/` (`paymentRepository.js`, `idempotencyRepository.js`, `webhookEventRepository.js`, `paymentService.js`, `webhookService.js`, `webhookController.js`, `webhookRoutes.js`, `index.js`)
  - `server/src/modules/notifications/` (`notificationRepository.js`, `emailDeliveryRepository.js`, `emailService.js`, `notificationService.js`, `notificationController.js`, `notificationRoutes.js`, `index.js`)
  - `server/src/modules/reporting/` (`jobReportRepository.js`, `uploadRepository.js`, `reportingRepository.js`, `exportService.js`, `reportingService.js`, `managerAdminService.js`, `managerController.js`, `managerRoutes.js`, `uploadController.js`, `uploadRoutes.js`, `index.js`)
- **Controller Boundary**: HTTP controllers (`server/src/controllers/*.js` and `server/src/modules/**/*Controller*.js`) must **never** import `config/db.js` directly; all persistence goes through module repositories/services.
- Keep all pricing, VAT, policy cutoffs, workflow transitions, and authorisation checks **server-authoritative**; frontend validation is UX only.
- Keep changes small, cohesive, and scoped; avoid unrelated rewrites.

## 4. Security
- **Auth & Sessions**: Hash passwords with `bcryptjs`; use `HttpOnly`, `SameSite` cookies (`Secure` enforced in all deployed envs: `production`, `staging`, etc.); pin JWT algorithms; reject missing, short (`<32` chars), weak, or placeholder `JWT_SECRET` values in deployed envs; enforce server-side token revocation on logout/password reset and CSRF protection on cookie mutations.
- **RBAC & Ownership**: Enforce role (`customer`, `cleaner`, `manager`) **and** record ownership on every protected route, including bookings, job reports, notifications, and uploaded photos. Never trust client-supplied user IDs, roles, prices, or payment statuses.
- **Inputs, Uploads & Exports**: Use parameterised SQL everywhere; validate types/bounds/enums server-side; verify uploaded photos by MIME, size, and magic bytes with auth-gated access; neutralise CSV/XLSX formula injection (`=`, `+`, `-`, `@`, tab/CR).
- **Abuse & Privacy**: Rate-limit auth, registration, OTP/reset, guest lookup, booking creation, uploads, and exports. In deployed envs (`staging`, `production`), redact internal error messages/codes, mask PII in logs, and block demo seed/login helpers.
- **Auditability**: Record sensitive state changes and admin overrides (actor, timestamp, old/new state, reason) without logging secrets, tokens, or card details.

## 5. Data Integrity
- **Transactions & Concurrency**: Wrap check-then-act mutations in atomic SQLite transactions (`BEGIN IMMEDIATE` / `SAVEPOINT`) with optimistic status/version guards (`WHERE id = ? AND status = ?`) and DB unique/CHECK constraints to stop double-bookings, duplicate active assignments, status races, and over-refunds. Never perform external network I/O inside an open SQLite write lock.
- **Idempotency**: Enforce idempotency on booking creation, payments, refunds, and webhooks so retries or double-clicks never cause duplicate records or charges.
- **History Preservation**: Do not overwrite or cascade-delete booking, assignment, payment, refund, or audit history; prefer additive ledgers and event records.
- **Migrations & Storage**: Use tracked, idempotent, zero-data-loss migrations. In deployed envs (`production`, `staging`), `DB_PATH` and `UPLOADS_DIR` must never resolve outside persistent `DATA_DIR` / `RAILWAY_VOLUME_MOUNT_PATH`.

## 6. Business Rules (Non-Negotiables)
- **UK Timezone & DST (`Europe/London`)**: Compute all scheduled slots, "today" buckets, 24h/12h policy cutoffs, reminder windows, and future-job checks in **`Europe/London`** with proper GMT/BST DST handling — never naive UTC or server-local time.
- **No Premature Job Start/Completion**: Staff **cannot** start (`on_the_way`, `in_progress`) or complete a future-dated job before its permitted scheduled time without an explicit, audited, manager-authorised override.
- **Payment State != Booking State**: `payments.status` (`pending`, `succeeded`, `failed`, `partially_refunded`, `refunded`) is strictly **distinct** from `bookings.status` (`pending`, `confirmed`, `assigned`, `on_the_way`, `in_progress`, `completed`, `cancelled`, `rescheduled`). Never trust client redirects as payment confirmation.
- **Pricing, Availability & Policies**: Calculate GBP/VAT in integer pence server-side; enforce valid state transitions; re-check cleaner availability on assignment and rescheduling; prevent reschedule-then-cancel refund bypasses and block self-cancel/reschedule while a cleaner is `on_the_way`.

## 7. Testing
- Cover 6 test levels: **Unit**, **Integration**, **Security**, **Concurrency**, **End-to-end**, and **Regression**.
- Never delete, skip, or weaken existing tests. Every bug fix requires a regression test.
- **Minimum 8 Required Test Scenarios (Project Guide Section 7)**:
  1. Repeated or simultaneous cleaner assignment does not create duplicate active assignments.
  2. Staff cannot start or complete a job before its permitted scheduled time.
  3. A customer cannot access another customer's booking by changing an identifier.
  4. A staff account cannot call manager-only operations.
  5. Expired or already-used OTP/reset tokens are rejected.
  6. Repeated payment webhook delivery does not create duplicate payment effects.
  7. Cancellation, reassignment, and rescheduling remain consistent when requests overlap.
  8. Invalid status transitions and malformed inputs are rejected safely.
- Always run `npm test` (Vitest unit/integration/security/architecture suite), `npm run build:client`, and `npm run test:e2e` (Playwright browser E2E suite after `npm run build:client`) and report exact observed outputs.

## 8. GitHub Workflow
- **Never work directly on `main`.** Branch from `main` using `feature/`, `fix/`, `security/`, `test/`, `ops/`, or `refactor/`.
- Never stage `.env`, `*.db*`, `server/uploads/*` (except `.gitkeep`), or `node_modules/`.
- Merge into `staging` or `main` via PR only after `.github/workflows/ci.yml` (`build-and-test` and `security-audit`) passes.

## 9. Development Process
- **Before coding**: Confirm branch != `main`; inspect relevant source, schema, and test files; trace RBAC, transaction, timezone, and policy impacts.
- **After coding**: Run `npm test` and `npm run build:client`; inspect `git status --short` and `git diff` for secrets/unintended edits; update docs if contracts or ops change.
- **Required Completion Report (Project Guide Section 12)**:
  1. Summary of changes (what changed and why)
  2. Files created/modified (exact paths and concise purpose)
  3. Data integrity, security, and business-rule impact
  4. Verification executed (exact commands and observed pass/fail results)
  5. Risks, limitations, and next steps

## 10. Strict Rules
- Never weaken or bypass auth, RBAC, validation, storage-path guards, or tests.
- Never commit secrets, real customer data, SQLite DBs, or user uploads.
- Never run destructive production data commands without explicit approval and a verified backup.
- Never invent code paths, schema details, or test results — report only directly observed evidence.
