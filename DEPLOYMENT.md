# Deployment Guide — GitHub & Railway

This guide covers safely publishing **Thames & Mayfair Cleaning** to GitHub and deploying it as a unified full-stack Node.js + SQLite service on **Railway**.

---

## 1. Pre-Push Safety Verification

Before initializing or pushing to GitHub, verify that sensitive files are ignored:

- `.env` and `.env.*` (only `.env.example` is tracked)
- `server/data/*.db`, `*.db-wal`, `*.db-shm` (runtime SQLite databases and WAL journals)
- `server/uploads/*` (only `server/uploads/.gitkeep` is tracked)
- `node_modules/`, `client/dist/`, `test-results/`, `playwright-report/`, and `playwright/.cache/`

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
| `PAYMENT_PROVIDER` | `stripe` | Enforces live Stripe Checkout in `staging`/`production` (`simulated` is rejected in deployed envs) |
| `STRIPE_SECRET_KEY` | `sk_live_...` / `sk_test_...` | Required non-placeholder Stripe secret key for Checkout & refunds |
| `STRIPE_PUBLISHABLE_KEY` | `pk_live_...` / `pk_test_...` | Stripe publishable key exposed via `/api/public/catalog` when `PAYMENT_PROVIDER=stripe` |
| `STRIPE_WEBHOOK_SECRET` | `whsec_...` | Required Stripe webhook signing secret for `POST /api/webhooks/stripe` |
| `EMAIL_PROVIDER` | `resend` | Transactional email provider (`mock` in dev/test, `resend` in deployed envs) |
| `RESEND_API_KEY` | `re_...` | Resend API key for password reset, OTPs, and booking notifications |
| `EMAIL_FROM` | `Thames & Mayfair Cleaning <no-reply@your-domain.co.uk>` | Verified sender address in Resend |
| `EMAIL_REPLY_TO` | `support@your-domain.co.uk` | Reply-to address for transactional emails |
| `R2_ACCOUNT_ID` | *(Cloudflare Account ID)* | Used for S3-compatible R2 endpoint if `R2_ENDPOINT` is not explicitly set |
| `R2_ACCESS_KEY_ID` | *(R2 API Token Access Key)* | Cloudflare R2 access key for offsite backups |
| `R2_SECRET_ACCESS_KEY` | *(R2 API Token Secret)* | Cloudflare R2 secret key for AWS SigV4 signing |
| `R2_BUCKET` | `london-cleaning-backups` | Target Cloudflare R2 bucket name |
| `R2_ENDPOINT` | `https://<account_id>.r2.cloudflarestorage.com` | Cloudflare R2 S3-compatible endpoint |
| `R2_BACKUP_PREFIX` | `backups` | Object key prefix inside the R2 bucket |
| `BACKUP_RETENTION_DAYS` | `30` | Retention window in days for pruning old R2 DB snapshots |
| `REMINDER_CRON_ENABLED` | `true` | Enables the in-process appointment reminder scheduler (skipped in `NODE_ENV=test`) |
| `REMINDER_INTERVAL_MS` | `900000` | Reminder polling interval in milliseconds (default: 15 minutes) |
| `GOOGLE_CLIENT_ID` | `*.apps.googleusercontent.com` | Google OAuth 2.0 Client ID for Customer `"Continue with Google"` sign-in |
| `GOOGLE_CLIENT_SECRET` | `GOCSPX-...` | Google OAuth 2.0 Client Secret (Authorized redirect URI: `https://<RAILWAY_PUBLIC_DOMAIN>/api/auth/callback/google`) |
| `GOOGLE_CALLBACK_URL` | *(blank on Railway)* | Optional explicit callback URL override; leave blank on Railway to auto-derive from `RAILWAY_PUBLIC_DOMAIN` |

*(Railway automatically injects `PORT` and `RAILWAY_PUBLIC_DOMAIN`, which the Express CORS allowlist automatically trusts over HTTPS. If you attach a custom domain such as `https://app.thamesmayfair.co.uk`, add it to `CORS_ORIGINS`.)*

> **WARNING — `DATA_DIR` vs `DB_PATH` / `UPLOADS_DIR` Precedence:**
> When `DATA_DIR=/data` (or `RAILWAY_VOLUME_MOUNT_PATH`) is set, the server automatically stores SQLite at `/data/db/cleaning.db` and uploads at `/data/uploads/`. **Never set `DB_PATH` or `UPLOADS_DIR` to paths outside `DATA_DIR` on Railway** (they are local-development overrides only and are commented out in `.env.example`). Because explicit `DB_PATH`/`UPLOADS_DIR` values override `DATA_DIR`, pointing them outside `/data` would write to ephemeral container disk and lose data on redeploy. To prevent silent data loss, the server **refuses to start** in `staging` and `production` if `DB_PATH` or `UPLOADS_DIR` resolves outside `DATA_DIR`/`RAILWAY_VOLUME_MOUNT_PATH`.

#### Initial Manager Password & Account Recovery
- `INITIAL_MANAGER_PASSWORD` is only used during initial bootstrap when no manager account exists yet. **Remove `INITIAL_MANAGER_PASSWORD` from Railway service variables immediately after verifying first login** so the plaintext credential does not remain stored in environment configuration.
- Self-service password change (`POST /api/auth/change-password`), password reset (`POST /api/auth/forgot-password` & `POST /api/auth/reset-password`), email verification (`POST /api/auth/verify-email/request` & `confirm`), and OTP-protected guest booking claiming (`POST /api/auth/claim-guest/request-otp` & `claim-guest`) are active across all accounts. Both password change and password reset increment `users.token_version`, revoking all previously issued JWT sessions immediately.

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

## 4. Operational Notes, Stripe Webhooks & Backups
- **Zero-Data-Loss Deploys**: On every boot, `startServer()` runs idempotent SQLite migrations (`CREATE TABLE IF NOT EXISTS` tracked via `schema_migrations`), inserts missing baseline services/add-ons/policies (`INSERT OR IGNORE`), and never overwrites existing prices, bookings, or users.
- **Graceful Shutdown**: On `SIGTERM` during redeploys, the server stops the appointment reminder scheduler, closes active HTTP connections, and executes `PRAGMA wal_checkpoint(TRUNCATE)` before closing SQLite cleanly.
- **Stripe Checkout & Webhooks**: In `staging`/`production`, `PAYMENT_PROVIDER=stripe` is enforced at startup (simulated payments are blocked). Configure a Stripe Webhook pointing to `https://<your-domain>/api/webhooks/stripe` subscribing to `checkout.session.completed`, `payment_intent.succeeded`, `payment_intent.payment_failed`, and `charge.refunded`, and copy the signing secret to `STRIPE_WEBHOOK_SECRET`. Webhook delivery is idempotently deduplicated in `payment_webhook_events`, and managers can reconcile stale pending Stripe sessions via `POST /api/manager/payments/reconcile`.
- **Appointment Reminder Jobs**: When `REMINDER_CRON_ENABLED=true`, `startServer()` runs `reminderScheduler` every `REMINDER_INTERVAL_MS` ms (default 15 minutes). You can also trigger reminders via an external Railway Cron job using `npm run jobs:reminders`.

### Backup, Restore & Rollback Checklist
- **Local Online SQLite Snapshot**: `npm run backup:db` executes SQLite `VACUUM INTO` and verifies `PRAGMA integrity_check`.
- **Offsite Cloudflare R2 Backups**: Configure the `R2_*` variables and run `npm run backup:r2` (e.g., on a Railway Cron schedule) to upload verified SQLite snapshots with `.sha256` checksums plus `/data/uploads/` files and prune snapshots older than `BACKUP_RETENTION_DAYS`.
- **Verify Offsite Restore Integrity**: Run `npm run backup:verify-restore` to download the latest R2 snapshot (or pass `--key=<object-key>`), validate its SHA-256 checksum, and verify `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, and core table presence in an isolated temp DB.

#### Pre-Migration & Pre-Release Checklist
1. **Build & Run Automated Suites Locally**:
   ```bash
   npm run build:client
   npm test
   npm run test:e2e
   ```
   (`npm run test:e2e` launches Playwright against `e2e/start-e2e-server.mjs`, which serves the built `client/dist/` bundle over an isolated temporary `DATA_DIR` in `os.tmpdir()` and cleans up on exit.)
2. **Test on Staging First**: Merge into `staging`, confirm `.github/workflows/ci.yml` passes, deploy to the Railway staging service, and verify `GET /api/health` plus core booking/cleaner/manager flows.
3. **Capture a Verified Snapshot**: Before applying schema migrations or risky updates in production, run `npm run backup:r2` (or `npm run backup:db`) and verify integrity with `npm run backup:verify-restore`.
4. **Verify Backup Integrity**: Confirm `integrity=ok`, `fkViolations=0`, and expected row counts (`users`, `bookings`, `payments`) before deploying.

#### Restore & Rollback Expectations
- **Code-Only Rollback (Additive / Backwards-Compatible Migrations)**: If a release degrades application behavior without incompatible schema mutations, redeploy the previous known-good Railway deployment and verify `GET /api/health`.
- **Database Rollback (Incompatible / Failed Migration)**:
  1. Stop the Railway service to prevent further writes.
  2. Restore `/data/db/cleaning.db` from the verified pre-migration snapshot and remove any leftover `cleaning.db-wal` / `cleaning.db-shm` files (or for migration `005`, execute `server/src/db/migrations/rollback/005_payments_auth_tokens_and_ops.down.sql` inside a transaction with `PRAGMA foreign_keys = ON` after taking a backup).
  3. Redeploy the previous known-good application revision.
  4. Verify `GET /api/health` returns `200` (`"db": true`, `"journalMode": "wal"`, `"uploadsWritable": true`) and spot-check recent bookings and payments before resuming normal traffic.
