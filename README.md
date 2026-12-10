# LondonCLeaningServiceV1

**Thames & Mayfair Cleaning** — Full-stack London Cleaning Company Management System connecting **Customers**, **Cleaners**, and **Managers** in one unified MVC web application.

## Architecture & Tech Stack
- **Backend**: Node.js 22 + Express (clean MVC + Service separation), built-in `node:sqlite` (`WAL` mode + foreign keys + `SAVEPOINT` transactions), `bcryptjs` + JWT (`HttpOnly` cookie & Bearer auth), strict RBAC data isolation, simulated Stripe payment/refund gateway, and `.csv` / `.xlsx` exports.
- **Frontend**: React 19 + React Router + Vite SPA with a bespoke Vanilla CSS design system.
- **Role Portals**:
  - **Public & Customer**: Instant GBP quoting (`£` + VAT), UK postcode validation, simulated online card checkout, Guest Lookup & account claiming, and Customer booking dashboard with tiered cancellation/rescheduling policy rules.
  - **Staff / Cleaner**: Assigned job details, cleaning instructions, step-by-step lifecycle (`Accept -> On the Way -> In Progress -> Completed`), issue reporting, photo proof uploads, and weekly/override availability management.
  - **Manager / Admin**: Operations overview, Daily/Weekly/Monthly booking views, live working cleaners monitor, cleaner/customer/service/policy configuration, refunds, automated 24h reminders, and CSV/Excel exports.

## Local Development

```bash
cp .env.example .env
npm run build
npm run migrate
npm run seed
npm run dev
```

Run the automated test suite (`24` Vitest + Supertest tests):
```bash
npm test
```

## Production Deployment
See [DEPLOYMENT.md](./DEPLOYMENT.md) for GitHub and Railway setup, persistent `/data` volume configuration, required environment variables, and `/api/health` checks.
