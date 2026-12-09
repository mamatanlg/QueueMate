# QueueMate

**Web-Based Real-Time Queue Monitoring and Notification System**

QueueMate is a BSIT capstone project for the Business Office of **San Isidro
College**. It provides a shared queue for students and parents, cashier
workstations, an administrator dashboard, a public TV display, and an Expo
mobile application.

| Service | URL |
|---|---|
| Public web application | [https://queuemate.pages.dev](https://queuemate.pages.dev) |
| Backend API | [https://queuemate-rjal.onrender.com/api/v1](https://queuemate-rjal.onrender.com/api/v1) |
| Backend process health | [API health](https://queuemate-rjal.onrender.com/api/v1/health) |
| Backend database health | [Database health](https://queuemate-rjal.onrender.com/api/v1/health/database) |

## Contents

- [Architecture](#architecture)
- [Users and implemented features](#users-and-implemented-features)
- [Repository structure](#repository-structure)
- [Requirements](#requirements)
- [Local setup](#local-setup)
- [Environment variables](#environment-variables)
- [Database migrations](#database-migrations)
- [Testing and quality checks](#testing-and-quality-checks)
- [API overview](#api-overview)
- [Deployment](#deployment)
- [Limitations and security notes](#limitations-and-security-notes)

## Architecture

The Node.js/Express backend is the source of truth for queue state, ticket
transitions, authentication, and notification delivery. The web and mobile
clients use the same backend and Supabase PostgreSQL database. Socket.IO
provides real-time queue updates.

```text
React web app (cashier, admin, public display) ──┐
                                                 ├── HTTPS / Socket.IO ──┐
React Native + Expo app (student/parent) ────────┘                       │
                                                                         v
                                                     Node.js + Express API
                                                                         │
                                                                         v
                                                       Supabase PostgreSQL
```

| Component | Location | Responsibility |
|---|---|---|
| React web application | Repository root: `src/`, `public/` | Cashier portal, administrator dashboard, public TV display |
| Expo mobile application | `mobile-app/` | Student/parent QR entry, ticket monitoring, in-app and remote alerts |
| Backend API and Socket.IO | `backend/` | Authentication, queue rules, validation, real-time events, push delivery |
| Database migrations | `database/migrations/` | PostgreSQL schema and incremental database changes |

The public web app is hosted on Cloudflare Pages. The API is deployed separately
to Render and connects to Supabase PostgreSQL.

## Users and implemented features

### Students and parents

- Use the Expo mobile app without creating an account.
- Scan the queue-entry QR code shown on the public display or enter the daily
  queue-entry code manually.
- Select an available transaction type and request a ticket.
- Monitor the ticket number and status, including whether it is waiting,
  serving, completed, skipped, or expired.
- Receive near-turn (N-5) and called alerts in the app. Remote Android notifications
  require notification permission, a registered device, backend push
  configuration, and EAS/FCM setup.

### Cashiers

- Sign in to an authenticated cashier workspace.
- Select an available window if unassigned, then view the shared waiting queue
  and manage the selected window.
- Call the next waiting ticket, repeat a call when permitted, complete service,
  or skip the current ticket.
- Change window availability where authorized by the current assignment.
- See current-day activity and summary counts.
- Receive live updates through Socket.IO and view phone-notification delivery
  status for the current call.

Queue assignment and ticket transitions are performed by the backend. The
backend enforces oldest-waiting-ticket selection and prevents concurrent
cashiers from claiming the same ticket.

### Administrators

- Review queue and window status.
- Create, edit, activate, or deactivate cashier accounts.
- Manage cashier-to-window assignments and window availability.
- Review current-day operational information.

The separately provisioned **System Admin** role also has access to prior-day
serving-ticket review, audit logs, and System Health. Those functions are not
available to ordinary cashier or administrator accounts.

The Reports page currently states that historical date-range reports and
per-window comparisons are not available. The cashier workspace provides
current-day summary information.

### Public TV display

The public `/display` route shows the four cashier windows and current serving
numbers. It also displays a QR code and manual daily queue-entry code for
students and parents. Queue updates use Socket.IO. The display can provide
browser voice announcements after a user enables them, and it sends a
heartbeat used by System Health.

## Repository structure

```text
QueueMate/
├── backend/
│   ├── src/                 Express API, services, routes, database access
│   ├── tests/               Backend tests
│   ├── .env.example         Backend variable names and local defaults
│   └── package.json
├── database/
│   └── migrations/          Ordered PostgreSQL migrations
├── mobile-app/
│   ├── App.js               Expo React Native application
│   ├── assets/              App icons and notification sounds
│   ├── *.test.mjs           Mobile logic tests
│   ├── app.json             Expo app configuration
│   ├── app.config.js        Dynamic EAS project ID override
│   ├── eas.json             EAS build profiles
│   └── package.json
├── public/                  Web static assets and SPA redirects
├── src/
│   ├── context/             Authentication and shared React context
│   ├── pages/               Cashier, Admin, Public Display, demo Mobile
│   ├── services/            Web API client and URL validation
│   └── utils/
├── DEPLOYMENT.md            Detailed hosting and release guide
├── render.yaml              Render backend blueprint
└── package.json             Root Vite app scripts and dependencies
```

The root `server/` directory and root `npm run server` script belong to a
retained legacy prototype. They are **not** the current authenticated API and
must not be deployed as the QueueMate backend. The root web route `/mobile` is
also a demo/mock; the live student queue client is `mobile-app/`.

## Requirements

- Node.js **24.22.1** (see `.node-version`)
- npm
- A PostgreSQL database; Supabase PostgreSQL is used by the hosted application
- For Android development: Android Studio/SDK or an Android device, and Expo
  tooling
- For EAS Android push testing: an EAS project and Android FCM credentials

## Local setup

### 1. Prepare the database

Create or select a Supabase PostgreSQL project. Inspect its migration history
and apply only the missing migrations in order, as described in
[Database migrations](#database-migrations). The application does not run
migrations automatically.

### 2. Configure and run the backend

From the repository root, open a terminal:

```powershell
Set-Location backend
npm ci
Copy-Item .env.example .env
```

Edit `backend/.env` locally. Set `DATABASE_URL` to the PostgreSQL connection
string and `SESSION_SECRET` to a locally generated random value of at least
32 characters. Keep `.env` private and out of version control.

Start the development API:

```powershell
npm run dev
```

The backend listens on port `4000` by default. Its health endpoints are
`http://localhost:4000/api/v1/health` and
`http://localhost:4000/api/v1/health/database`.

### 3. Configure and run the web application

From a second terminal at the repository root:

```powershell
npm ci
```

Create or update a root `.env.local` containing the public API base URL for
local development:

```dotenv
VITE_API_BASE_URL=http://localhost:4000/api/v1
```

Then start Vite:

```powershell
npm run dev
```

Open the `Local` URL printed by Vite (normally `http://localhost:5173/`). In
development, `vite.config.js` proxies `/api/v1` and `/socket.io` to the local
backend.

### 4. Configure and run the Expo mobile application

From another terminal:

```powershell
Set-Location mobile-app
npm ci
Copy-Item .env.example .env
```

For a physical device connecting to a backend on your development computer,
replace the example LAN address in `mobile-app/.env` with that computer's
reachable LAN address. Do not use `localhost` as the computer address from a
phone. Ensure the phone and computer share a network and that the backend port
is reachable.

Start Expo:

```powershell
npm start
```

The mobile package also defines `npm run android`, `npm run ios`, and
`npm run web`. Running the iOS command requires macOS and Xcode. Remote push
notifications on Android require a custom native development or release build;
Android Expo Go does not support remote push.

### Staff account provisioning

Cashier, administrator, and System Admin accounts are provisioned through the
backend's documented interactive scripts, not through public registration.
Review [backend/README.md](./backend/README.md) before provisioning accounts.
The scripts require an explicitly confirmed database target. Do not run them
against production without authorization.

## Environment variables

Never commit `.env` files or put private values in browser/mobile build
variables.

### Web application

| Variable | Purpose |
|---|---|
| `VITE_API_BASE_URL` | Public backend API base URL ending in `/api/v1`. This is embedded in the web bundle and is not a secret. |

For local development, use the local backend URL. For Cloudflare Pages, use
the public HTTPS API URL. The other entries in the root `.env.example` are not
required by the current Vite application. Some are used by the retained legacy
`server/`; others are placeholders not read by the current applications.

### Backend

| Variable | Purpose |
|---|---|
| `NODE_ENV` | Runtime mode; use `development` locally and `production` on Render. |
| `PORT` | Local listen port; Render supplies this in deployment. |
| `DATABASE_URL` | Private PostgreSQL connection string for Supabase. |
| `SESSION_SECRET` | Private random secret of at least 32 characters for signed sessions. |
| `TRUST_PROXY_HOPS` | Number of trusted hosting proxies; local example is `0`, Render blueprint uses `1`. |
| `CLIENT_ORIGINS` | Comma-separated, exact browser origins allowed by CORS. Production origins must be HTTPS origins with no path or trailing slash. |
| `EXPO_PUSH_TOKEN_ENCRYPTION_KEY` | Optional backend-only base64-encoded random 32-byte key used to encrypt stored Expo push tokens. Required for the push worker and remote push-token storage. |
| `EXPO_PUSH_ACCESS_TOKEN` | Optional backend-only Expo Push API token, needed only when Expo push access-token security is enabled for the project. |
| `ADMIN_PROVISION_TARGET` | Target confirmation used only by the first-admin provisioning script. |
| `SYSTEM_ADMIN_PROVISION_TARGET` | Target confirmation used only by the System Admin provisioning script. |

`backend/.env.example` lists the backend runtime variables. The provisioning
script also reads `SYSTEM_ADMIN_PROVISION_TARGET` when running
`npm run provision:system-admin`; this target confirmation is not in the
example file. Never place database credentials, session secrets, push
encryption keys, or Expo access tokens in the Vite or Expo application
environments.

### Expo mobile application

| Variable | Purpose |
|---|---|
| `EXPO_PUBLIC_API_BASE_URL` | Backend API URL embedded in the mobile app. Use a reachable LAN URL for local device testing and HTTPS for hosted builds. |
| `EXPO_PUBLIC_EAS_PROJECT_ID` | Optional dynamic-config override for the EAS project ID. The current ID is already in `mobile-app/app.json`; no secret is needed here. |

`mobile-app/.env.example` is intended for local device development. The
preview build profile in `mobile-app/eas.json` specifies the hosted HTTPS API
URL. `EXPO_PUBLIC_*` values are public application configuration, not
credentials.

## Database migrations

Apply migrations manually using a trusted PostgreSQL tool or the Supabase SQL
Editor. Review the target database and back it up before production schema
changes. Do not replay the baseline migration against a populated database.

Apply missing migrations in this order:

1. `000_operational_baseline.sql` — fresh databases only; creates core queue
   tables and reference data.
2. `001_auth_sessions.sql` — cashier/admin authentication sessions.
3. `002_active_cashier_window_assignments.sql` — active window assignment
   constraints.
4. `003_flexible_cashier_window_assignments.sql` — unassigned cashiers and
   flexible assignments.
5. `004_system_admin_audit_logs.sql` — System Admin role and audit logs.
6. `005_ticket_push_notifications.sql` — private push-token subscriptions and
   delivery records.
7. `006_daily_queue_entry_codes.sql` — daily queue-entry codes.
8. `007_queue_call_attempts_and_health.sql` — notification alert types and
   System Health heartbeat/error tables. Despite the filename, this migration
   does not create a separate call-attempt table.
9. `008_public_display_sessions.sql` — retained public-display session schema.
10. `009_public_display_heartbeats.sql` — public-display health heartbeats.
11. `010_date_scoped_serving_tickets.sql` — scopes serving-ticket uniqueness
    by window and Manila business date.

For an existing database, reconcile its migration history and schema before
applying any SQL. The backend does not apply or repair migrations at startup.

## Testing and quality checks

Run commands from the corresponding package directory:

```powershell
# Repository root: React/Vite lint and production bundle
npm run lint
npm run build

# backend/: Node.js test suite
npm test

# mobile-app/: Expo/mobile logic tests
npm test
```

The root package does not define an `npm test` script. The backend and mobile
packages use Node's built-in test runner.

## API overview

The API base path is `/api/v1`. Protected routes require the appropriate
authenticated staff role. Public routes that access a ticket require its
ticket-scoped access token where indicated by the API.

| Route group | Examples | Purpose |
|---|---|---|
| Health | `GET /health`, `GET /health/database` | Backend process and database connectivity checks |
| Authentication | `POST /auth/login`, `POST /auth/logout` | Staff sign-in and session revocation |
| Public queue | `GET /public/queue`, `POST /public/tickets` | Display live queue and issue tickets |
| Daily entry code | `GET /public/queue-entry-code`, `POST /public/queue-entry-code/validate` | Display and validate the daily code |
| Ticket access | `GET /public/tickets/:ticketId`, `POST /public/tickets/:ticketId/push-token` | Read a ticket or register a device for ticket alerts |
| Display heartbeat | `POST /public/display-heartbeats`, `POST /public/display-heartbeats/:displayId/heartbeat` | Create and update a public display heartbeat |
| Cashier queue | `GET /cashier/queue`, `POST /cashier/queue/next`, `POST /cashier/current/call` | View queue, call next, or repeat current call |
| Cashier service | `POST /cashier/current/complete`, `POST /cashier/current/skip`, `GET /cashier/current/notification-status` | Finish service and view current-call notification status |
| Cashier reports | `GET /cashier/reports/daily` | Current-day cashier summary |
| Administrator | `GET /admin/staff`, `GET /admin/cashiers`, `POST /admin/cashiers`, `GET /admin/windows` | Staff and window management |
| System Admin | `GET /admin/system-health`, `GET /admin/audit-logs`, `GET /admin/prior-day-tickets` | Operational health, audit, and prior-day ticket data |

The System Health and audit endpoints require the System Admin role.

## Deployment

See [DEPLOYMENT.md](./DEPLOYMENT.md) for the detailed release checklist,
database migration cautions, provider setup, and security guidance. Its
migration checklist predates migration 010, and its EAS initialization steps
are generic: this checkout already has an EAS project ID in
`mobile-app/app.json`. Reconcile the current migration list and Expo project
link before following those specific steps.

### Cloudflare Pages

- Build from the repository root with `npm ci` and `npm run build`.
- Set the output directory to `dist`.
- Set `VITE_API_BASE_URL` to the public backend API URL ending in `/api/v1`.
- The `public/_redirects` file provides the SPA fallback for direct web routes.
- Allow the Pages origin in the Render backend's `CLIENT_ORIGINS`.

The configured public site is
[https://queuemate.pages.dev](https://queuemate.pages.dev).

### Render

The root `render.yaml` defines the backend service with `rootDir: backend`,
`npm ci`, `npm start`, and `/api/v1/health/database` as its health check.
Render supplies `PORT`; the blueprint sets the production Node version and
proxy-hop setting. Configure private backend variables in Render's environment
settings rather than in source control.

The current blueprint uses Render's Free plan. Free services can spin down
after inactivity and have cold-start delays; review the current Render plan
limits before relying on the service for live operations.

### Supabase PostgreSQL

Supabase hosts the shared PostgreSQL database. Configure its connection string
only as the backend's `DATABASE_URL`. The backend enforces TLS certificate
verification. For Render connectivity, consult Supabase's connection options
and the [deployment guide](./DEPLOYMENT.md); do not put database credentials
in Cloudflare Pages or the Expo bundle.

### Expo and EAS

The mobile app's EAS profiles are in `mobile-app/eas.json`: development,
preview (internal APK), and production (Android App Bundle). Before an EAS
build, verify the project link, public API URL, Android package identifier,
and required Android FCM credentials in EAS. Keep FCM service-account material
in EAS credentials and backend-only keys in Render.

From `mobile-app/`, the preview command is:

```powershell
npx eas-cli@latest build --platform android --profile preview
```

The backend's remote push worker additionally requires
`EXPO_PUSH_TOKEN_ENCRYPTION_KEY`. A successful Expo push ticket means the
provider accepted the request; receipt-confirmed delivery is tracked
separately and does not indicate that a user viewed the notification.

## Limitations and security notes

- Queue business dates and daily entry codes use the `Asia/Manila` time zone.
- Students and parents do not need staff accounts; cashier/admin routes are
  authenticated and role-restricted.
- QueueMate records transaction types such as SOA and Payment but does not
  process payments or generate official Statements of Account.
- Historical date-range and per-window comparative reports are not currently
  implemented.
- Remote notifications depend on device permission, app/project configuration,
  backend push setup, and Android FCM credentials. Do not treat provider
  acceptance as proof that a notification was displayed or viewed.
- Do not deploy the legacy root `server/` application as the current API.
- Never commit `.env` files, database URLs, passwords, bearer tokens, private
  keys, or service-account credentials.

## License

This project is distributed under the MIT License. See [LICENSE](./LICENSE).
