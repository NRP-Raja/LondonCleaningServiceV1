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
| `NODE_ENV` | `production` | Enables production security, cookie `Secure`, PII log masking, and strict secret validation |
| `JWT_SECRET` | *(output of `openssl rand -hex 32`)* | Required `>=32` char JWT signing key |
| `DATA_DIR` | `/data` | Stores SQLite (`cleaning.db` + WAL/SHM) at `/data/db/` and photos at `/data/uploads/` |
| `INITIAL_MANAGER_EMAIL` | `ops@your-london-domain.co.uk` | Bootstraps your first Manager account ONLY if no manager exists yet |
| `INITIAL_MANAGER_PASSWORD` | *(strong 12+ char password)* | Initial Manager password (change/remove env var after first login if desired) |
| `INITIAL_MANAGER_NAME` | `Operations Manager` | Display name for initial Manager |
| `ALLOW_DEMO_SEED` | `false` | Prevents demo users/bookings from being seeded in production |
| `VITE_ENABLE_DEMO_LOGIN` | `false` | Keeps demo quick-fill buttons out of the production UI & JS bundle |

*(Railway automatically injects `PORT` and `RAILWAY_PUBLIC_DOMAIN`, which the Express CORS allowlist automatically trusts over HTTPS. If you attach a custom domain such as `https://app.thamesmayfair.co.uk`, add it to `CORS_ORIGINS`.)*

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
