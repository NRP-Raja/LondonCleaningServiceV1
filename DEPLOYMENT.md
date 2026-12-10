# Deployment Guide — GitHub & Railway

This guide covers safely publishing **Thames & Mayfair Cleaning** to GitHub and deploying it as a unified full-stack Node.js + SQLite service on **Railway**.

---

## 1. Pre-Push Safety Verification

Before initializing or pushing to GitHub, verify that sensitive files are ignored:

- `.env` and `.env.*` (only `.env.example` is tracked)
- `server/data/*.db`, `*.db-wal`, `*.db-shm` (runtime SQLite databases and WAL journals)
- `server/uploads/*` (only `server/uploads/.gitkeep` is tracked)
- `node_modules/` and `client/dist/`

Test locally:
```bash
git status --short
git check-ignore -v .env server/data/cleaning.db server/data/cleaning.db-wal server/uploads/
```

---

## 2. Publish to GitHub

1. Initialize Git (if not already initialized) and create an initial commit:
   ```bash
   git init
   git branch -M main
   git add .
   git status   # Confirm NO .env, .db, or uploaded image files appear
   git commit -m "feat: Thames & Mayfair Cleaning production-ready platform"
   ```
2. Create an empty repository on GitHub (public or private) without a README/license, then push:
   ```bash
   git remote add origin https://github.com/<your-username>/london-cleaning-service.git
   git push -u origin main
   ```

### GitHub Workflow, Branch Protection & CI
- **Never work directly on `main`** after initial repository setup. Create focused branches from `main` using `feature/*`, `fix/*`, `security/*`, `test/*`, `ops/*`, or `refactor/*` prefixes and merge via Pull Request.
- **Automated CI (`.github/workflows/ci.yml`)** runs automatically on pushes to `main`, `staging`, and prefixed development branches, and on pull requests targeting `main` and `staging`:
  - `build-and-test` (**Build & Test**): installs dependencies (`npm run install:all`), builds the Vite frontend (`npm run build:client`), and runs the full server test suite (`npm test`) on Node 22 (`.nvmrc`).
  - `security-audit` (**Dependency Security Audit**): runs `npm audit --omit=dev --audit-level=high` for client and server production dependencies.
- **Branch Protection**: Enable GitHub branch protection rules on `main` (and `staging`):
  - Require pull requests before merging (block direct pushes and force pushes).
  - Require passing CI status checks (`Build & Test` and `Dependency Security Audit`) before merging.

---

## 3. Deploy to Railway

### A. Create Project & Persistent Volume
1. In Railway, click **New Project -> Deploy from GitHub repo** and select your repository.
2. Open the deployed service -> **Settings** and confirm Railway detected `railway.json`:
   - **Build Command**: `npm run build` (runs `npm --prefix server ci && npm --prefix client ci && npm --prefix client run build`)
   - **Start Command**: `npm start` (runs `node src/index.js` listening on `0.0.0.0:$PORT`)
   - **Healthcheck Path**: `/api/health`
3. Attach a **Railway Volume** (**Service -> Volumes -> Add Volume**):
   - **Mount Path**: `/data`
   - Wait for the mount to finish before starting production traffic; SQLite DB (`cleaning.db`, `-wal`, `-shm`) and uploaded photos will persist across redeploys at `/data/db/` and `/data/uploads/`.

### B. Configure Environment Variables (Service -> Variables)
Generate a strong JWT secret locally:
```bash
openssl rand -hex 32
```

Set the following Railway variables:

| Variable | Recommended Value | Purpose |
|---|---|---|
| `NODE_ENV` | `production` *(or `staging`)* | Enables deployed security defaults: strict `JWT_SECRET` validation, `Secure` cookies, CORS allowlist, error redaction, PII log masking, and demo-seed blocking |
| `JWT_SECRET` | *(output of `openssl rand -hex 32`)* | Required `>=32` char non-placeholder JWT signing key |
| `DATA_DIR` | `/data` | Stores SQLite (`cleaning.db` + WAL/SHM) at `/data/db/` and photos at `/data/uploads/` |
| `INITIAL_MANAGER_EMAIL` | `ops@your-london-domain.co.uk` | Bootstraps your first Manager account ONLY if no manager exists yet |
| `INITIAL_MANAGER_PASSWORD` | *(strong 12+ char password)* | One-time bootstrap password — remove from Railway env vars after first login (see note below) |
| `INITIAL_MANAGER_NAME` | `Operations Manager` | Display name for initial Manager |
| `ALLOW_DEMO_SEED` | `false` | Prevents demo users/bookings from being seeded in staging/production |
| `VITE_ENABLE_DEMO_LOGIN` | `false` | Keeps demo quick-fill buttons out of the deployed UI & JS bundle |

*(Railway automatically injects `PORT` and `RAILWAY_PUBLIC_DOMAIN`, which the Express CORS allowlist automatically trusts over HTTPS. If you attach a custom domain such as `https://app.thamesmayfair.co.uk`, add it to `CORS_ORIGINS`.)*

> **WARNING — `DATA_DIR` vs `DB_PATH` / `UPLOADS_DIR` Precedence:**
> When `DATA_DIR=/data` (or `RAILWAY_VOLUME_MOUNT_PATH`) is set, the server automatically stores SQLite at `/data/db/cleaning.db` and uploads at `/data/uploads/`. **Never set `DB_PATH` or `UPLOADS_DIR` to paths outside `DATA_DIR` on Railway** (they are local-development overrides only and are commented out in `.env.example`). Because explicit `DB_PATH`/`UPLOADS_DIR` values override `DATA_DIR`, pointing them outside `/data` would write to ephemeral container disk and lose data on redeploy. To prevent silent data loss, the server **refuses to start** in `staging` and `production` if `DB_PATH` or `UPLOADS_DIR` resolves outside `DATA_DIR`/`RAILWAY_VOLUME_MOUNT_PATH`.

#### Initial Manager Password
- `INITIAL_MANAGER_PASSWORD` is only used during initial bootstrap when no manager account exists yet. **Remove `INITIAL_MANAGER_PASSWORD` from Railway service variables immediately after verifying first login** so the plaintext credential does not remain stored in environment configuration.
- *Roadmap note*: Self-service password change and password reset are scheduled for **Phase 4 (`FEA-1`)**. Until that lands, generate a strong unique bootstrap password stored in your team password manager and avoid rotating via ad-hoc manual DB edits.

#### Staging Environment (`NODE_ENV=staging`)
- Deploy a separate Railway **staging** service tracking the `staging` branch with its own dedicated `/data` volume and its own unique `JWT_SECRET`.
- Setting `NODE_ENV=staging` enforces the **exact same strict security guardrails as `production`**:
  - Rejects missing, short (`<32` chars), weak, or `.env.example` placeholder `JWT_SECRET` values on boot.
  - Defaults session cookies to `Secure` (`COOKIE_SECURE=true`) and disables localhost CORS fallbacks.
  - Redacts internal `err.message` and `err.code` from HTTP 5xx error responses.
  - Masks customer/staff emails in application logs.
  - Blocks demo seeding (`ALLOW_DEMO_SEED` defaults off; overriding requires `ALLOW_DEMO_SEED=true` and a `>=12` char `SEED_DEMO_PASSWORD`) and enforces persistent volume path containment for `DB_PATH`/`UPLOADS_DIR`.

### C. Verify Deployment
1. Trigger a deploy (or wait for the automatic build to finish).
2. Confirm Railway's health check passes at `GET /api/health` (returns HTTP `200` with `"db": true`, `"journalMode": "wal"`, `"uploadsWritable": true`).
3. Visit your Railway public URL:
   - Public landing page `/`, live GBP quoting `/book`, and Guest Lookup `/guest-lookup` should load cleanly.
   - Sign in at `/login` using `INITIAL_MANAGER_EMAIL` and `INITIAL_MANAGER_PASSWORD`.
   - From Manager Control Center, create real Cleaner accounts, configure services/policies, and manage live bookings.
   - Verify no demo quick-fill panel appears on `/login`.

---

## 4. Operational Notes & Backups
- **Zero-Data-Loss Deploys**: On every boot, `startServer()` runs idempotent SQLite migrations (`CREATE TABLE IF NOT EXISTS` tracked via `schema_migrations`), inserts missing baseline services/add-ons/policies (`INSERT OR IGNORE`), and never overwrites existing prices, bookings, or users.
- **Graceful Shutdown**: On `SIGTERM` during redeploys, the server closes active HTTP connections and executes `PRAGMA wal_checkpoint(TRUNCATE)` before closing SQLite cleanly.
- **Simulated Payments**: Online checkout uses `SimulatedStripeProvider` (`4242...` test card approval, `4000...0002` decline). Replace `paymentService.js` with a live Stripe provider before collecting real customer card payments.

### Backup, Restore & Rollback Checklist
> **Automation Roadmap (`REL-1`)**: Automated scheduled online SQLite `VACUUM INTO` backups and offsite `/data/uploads` sync/replication will be implemented in **Phases 1 & 4**. Until automated backups are active, follow this manual runbook before every migration or high-risk release.

#### Pre-Migration & Pre-Release Checklist
1. **Test on Staging First**: Merge into `staging`, confirm `.github/workflows/ci.yml` passes, deploy to the Railway staging service, and verify `GET /api/health` plus core booking/cleaner/manager flows.
2. **Capture a Manual Snapshot**: Before applying schema migrations or risky updates in production, create a consistent SQLite snapshot (using SQLite `VACUUM INTO` to a timestamped backup file or stopping the service so `PRAGMA wal_checkpoint(TRUNCATE)` flushes `-wal`/`-shm` before copying `/data/db/cleaning.db`) and copy `/data/uploads/` to an off-volume location.
3. **Verify Backup Integrity**: Run `PRAGMA integrity_check;` on the copied snapshot and verify expected row counts (`users`, `bookings`, `payments`) before deploying.

#### Restore & Rollback Expectations
- **Code-Only Rollback (Additive / Backwards-Compatible Migrations)**: If a release degrades application behavior without incompatible schema mutations, redeploy the previous known-good Railway deployment and verify `GET /api/health`.
- **Database Rollback (Incompatible / Failed Migration)**: SQLite migrations are currently forward-only (no automated `down` rollback scripts). To roll back a failed schema/data migration:
  1. Stop the Railway service to prevent further writes.
  2. Replace `/data/db/cleaning.db` with the verified pre-migration snapshot and remove any leftover `cleaning.db-wal` / `cleaning.db-shm` files from the failed run (and restore matching `/data/uploads/` files if altered).
  3. Redeploy the previous known-good application revision.
  4. Verify `GET /api/health` returns `200` (`"db": true`, `"journalMode": "wal"`, `"uploadsWritable": true`) and spot-check recent bookings and payments before resuming normal traffic.
