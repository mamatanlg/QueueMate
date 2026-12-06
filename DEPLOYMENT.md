# QueueMate deployment

This is the deployment guide for the current QueueMate applications:

- The public display, cashier, and admin routes are in the root Vite/React app.
- The Expo Android app is in `mobile-app/`.
- The authenticated API and Socket.IO server are in `backend/`.
- Supabase PostgreSQL is the shared source of truth.

The web app's `/mobile` route is a local/demo mock, not a live student queue
client. The live student experience is the Expo app.

**Deploy only `backend/` as the Node service.** The root `server/` directory and
the root `npm run server` command are legacy and must not be deployed or
exposed. The Render blueprint is deliberately scoped to `backend/`.

## Runtime and frontend

Node is pinned to **24.22.1** in `.node-version`, the Render service
configuration, and the EAS build profiles. It satisfies the locked Vite,
Expo, and React Native runtime constraints.

Build the root web app from the repository root:

```powershell
npm ci
npm run build
```

The static output is `dist/`. Configure the static host's build-time variable:

- `VITE_API_BASE_URL` — the public backend origin plus `/api/v1`, for example
  `https://api.example.com/api/v1`. Use the real deployed URL; do not copy this
  example literally.

This value is public and is embedded in the browser bundle. Never put passwords,
database URLs, service-role keys, or other credentials in `VITE_*` variables.
If the frontend and API share an origin, the default `/api/v1` works only when
the host also proxies `/api/v1` and `/socket.io` to the backend.

`public/_redirects` sends direct route requests to `index.html`, so refresh and
direct navigation work for `/display`, `/cashier`, and `/admin` on hosts that
support the redirects file. Configure an equivalent SPA fallback if using a
different static host.

## Render backend

The root `render.yaml` defines one Render Free web service:

- Root directory: `backend`
- Install: `npm ci`
- Start: `npm start` (`node src/server.js`)
- Health check: `/api/v1/health/database`
- Plan: `free` (single instance; it can sleep when idle)

The backend listens on Render's injected `PORT` and binds `0.0.0.0`. HTTP API
and Socket.IO share the same server; Render terminates public TLS and supports
WebSocket connections. The frontend and Expo app must use HTTPS, which upgrades
Socket.IO connections to WSS.

### Render Free availability

Render says Free instances are not for production applications. Treat this
service as a preview/smoke-test deployment, not a production-ready public
queue: after 15 minutes without inbound traffic, Render spins it down. The next
HTTP request or new WebSocket connection wakes it; a cold start typically
takes about a minute. Connected clients may lose real-time updates while the
service is sleeping or restarting and must reconnect. Free services also share
750 instance-hours per workspace per month and can be suspended when that
allowance is exhausted. Upgrade to an always-on paid service before relying on
the queue for live operations. See [Render's Free instance limitations](https://render.com/docs/free#free-web-services)
for current limits.

The backend persists queue state in Supabase, not on the Render filesystem, so
the free instance's ephemeral disk is not the queue database.

Set these values in Render's environment settings. The blueprint marks
credentials as unsynchronized so no secret values are committed:

| Variable | Requirement |
|---|---|
| `NODE_ENV` | `production` (set by the blueprint) |
| `NODE_VERSION` | `24.22.1` (set by the blueprint) |
| `PORT` | Supplied by Render; do not hardcode a production port |
| `TRUST_PROXY_HOPS` | `1` for the Render ingress path (set by the blueprint); never set Express `trust proxy` to `true` |
| `DATABASE_URL` | Supabase PostgreSQL connection string |
| `SESSION_SECRET` | Random secret of at least 32 characters; enter only in Render's secret settings |
| `CLIENT_ORIGINS` | Exact comma-separated HTTPS browser origins, with no paths or trailing slash |
| `EXPO_PUSH_TOKEN_ENCRYPTION_KEY` | Optional; base64-encoded random 32-byte key for encrypted push-token storage |
| `EXPO_PUSH_ACCESS_TOKEN` | Optional Expo push access token, backend-only |

Production startup rejects a missing database URL, short/missing session secret,
missing trusted proxy hop count, missing frontend origins, malformed origins,
or non-HTTPS production origins. Native requests without an `Origin` header are
still allowed; CORS is not authentication. HTTP and Socket.IO apply the same
exact-origin policy.

`TRUST_PROXY_HOPS=1` is deliberately numeric and specific to the Render ingress
path. If changing providers or proxy topology, establish the exact trusted
proxy chain and update the value; do not trust arbitrary forwarded headers.
Rate limits continue to apply at their existing limits using the resolved
client IP.

The database health endpoint executes `SELECT 1` and does not return database
credentials or connection details:

- `GET /api/v1/health` — process health.
- `GET /api/v1/health/database` — database connectivity.

The `/display` page is public and receives real-time queue updates without an
admin login. It can be opened on any configured computer; no pairing or
administrator approval is required. Each browser automatically receives a
scoped heartbeat credential, stored locally, and the backend records the
heartbeat time rather than accepting a client-supplied status. This credential
only updates that display's heartbeat and cannot access cashier or
administrator routes.

Keep the backend at one instance until Socket.IO broadcasts are shared through
a distributed adapter. Horizontal scaling without shared pub/sub can leave
clients connected to different instances with inconsistent real-time updates.

## Supabase database

The modern backend uses `DATABASE_URL` with PostgreSQL TLS certificate
verification. For Render Free, use the Supabase shared **session pooler**
connection string (port `5432`) when the Render network cannot reach the
project's direct endpoint over IPv6. Copy the full string from Supabase's
Connect panel; the backend enforces its bundled Supabase CA even if the URL
contains TLS query parameters. Do not put database credentials in the frontend,
mobile app, or source control. The modern backend does not need
`SUPABASE_ANON_KEY` or `SUPABASE_SERVICE_KEY`.

Supabase Free projects pause after one week of inactivity and do not include
the Pro plan's daily backups. Check the project's plan before public use; a
paused database makes the API health check fail until the project is resumed.
See [Supabase pricing](https://supabase.com/pricing) for current plan limits.

The backend does not apply migrations. Inspect the target project's schema and
migration history, back up the database, and manually apply only missing
migrations in this order:

1. `database/migrations/000_operational_baseline.sql` — fresh databases only.
2. `001_auth_sessions.sql`
3. `002_active_cashier_window_assignments.sql`
4. `003_flexible_cashier_window_assignments.sql`
5. `004_system_admin_audit_logs.sql`
6. `005_ticket_push_notifications.sql` — needed for remote push.
7. `006_daily_queue_entry_codes.sql` — required for daily queue-entry code display and ticket validation.
8. `007_queue_call_attempts_and_health.sql` — required for call tracking and System Health.
9. `008_public_display_sessions.sql` — legacy pairing-session storage; retain existing records.
10. `009_public_display_heartbeats.sql` — required for automatic public-display heartbeats.

Do not blindly replay migrations against an existing populated database.
Provision cashier/admin accounts only after the schema is reconciled, using the
documented backend scripts from a trusted local terminal. Never expose
provisioning credentials in build variables or logs.

### Daily queue-entry code release

The updated backend requires `dailyCode` on every ticket-issuance request. Older
native app versions do not send it and will be rejected after the backend
cutover. Coordinate a release window and distribute the updated app; do not
assume old clients remain compatible.

For this feature, use this order:

1. Back up the production database.
2. Verify the migration history and confirm `006_daily_queue_entry_codes.sql` has not already been applied.
3. Apply migration 006 exactly once.
4. Deploy the updated backend.
5. Deploy the updated TV/web frontend.
6. Distribute the updated native app.
7. Verify valid and invalid code issuance, TV QR retrieval, and cashier operations before considering the release complete.

### Public display heartbeat release

Before deploying the automatic heartbeat code, back up the database, verify
that migration 009 is not already applied, and manually apply
`009_public_display_heartbeats.sql` after migration 008. Do not rerun or alter
migration 008: its existing pairing-session table and records are retained but
no longer used by the application. Then deploy the backend and web frontend.
Open `/display` in each browser; each independently appears as connected in
System Health while it sends a heartbeat. A display is offline after 90 seconds
without a heartbeat. No admin pairing or revocation step is needed. The
backend must allow the exact origin of the deployed Pages site in
`CLIENT_ORIGINS` for both HTTP requests and Socket.IO.

## Expo Android and EAS

The app's Android package ID is `com.mamatanlg.queuemate`; confirm it is the
intended publisher namespace and unused in Play Console before its first
release. Do not change it after publishing.

`mobile-app/eas.json` contains development, preview APK, and production
Android App Bundle profiles, pinned to Node 24.22.1. Before building:

1. Create or link the EAS project with `eas init` from `mobile-app/`. This
   generates the real EAS project UUID; do not invent one.
2. Set `EXPO_PUBLIC_EAS_PROJECT_ID` and `EXPO_PUBLIC_API_BASE_URL` in the
   appropriate EAS environment. The API URL must be the public HTTPS backend
   URL ending in `/api/v1`.
3. Configure Android FCM credentials using EAS credentials. Keep service
   account credentials in EAS, never in the app or repository.
4. Use `eas build --platform android --profile preview` for an installable
   internal APK, or `eas build --platform android --profile production` for a
   store-ready App Bundle.

`EXPO_PUBLIC_*` values are shipped in the app and are not secrets. The existing
`mobile-app/.env.example` uses a private HTTP LAN URL only for local physical
device development; production builds must use HTTPS. The backend push
encryption key and optional Expo access token are server-side only.

## Suggested setup order

1. Confirm the Android package namespace and reserve it before store release.
2. Inspect Supabase migration state and back up the project; manually reconcile
   and apply missing migrations. No migration is run by this guide or app.
3. Configure Render secrets, public frontend origin, Render proxy hop count,
   production Node version, and acknowledge Free-tier spin-down/cold-start
   behavior.
4. Deploy the backend and verify its database health endpoint and Socket.IO
   connectivity.
5. Build/deploy the static frontend with `VITE_API_BASE_URL`; verify SPA route
   refresh and cashier/admin authentication.
6. Link EAS, configure the public API URL and EAS project ID, add FCM
   credentials, and build/test Android notifications on a physical device.

## Manual dashboard setup

### Cloudflare Pages

1. Create a Pages project from the repository and select the production branch.
2. Set the build command to `npm ci && npm run build` and output directory to
   `dist` (repository root).
3. Add `VITE_API_BASE_URL` as a production build variable using the real public
   backend URL ending in `/api/v1`.
4. Add the public site domain and wait for its managed HTTPS certificate.
   `public/_redirects` is included in the Vite output for SPA deep links.

### Render

1. Create a Blueprint from the repository's root `render.yaml`; verify the
   service's root directory is `backend` and its plan is `free`.
2. Select a region near Supabase. Supply `DATABASE_URL`, a random
   `SESSION_SECRET`, and `CLIENT_ORIGINS` with the exact Cloudflare Pages
   production origin.
3. If enabling remote push, also set the backend-only
   `EXPO_PUSH_TOKEN_ENCRYPTION_KEY`; set `EXPO_PUSH_ACCESS_TOKEN` only if the
   Expo project uses one.
4. Keep `NODE_ENV`, `NODE_VERSION`, and `TRUST_PROXY_HOPS` at the blueprint's
   production values. Do not set `trust proxy` to `true`.

### Supabase and EAS

1. In Supabase's database connection panel, choose the shared session pooler
   (port `5432`) if Render cannot reach the direct endpoint, and copy its
   connection string into Render's `DATABASE_URL` secret field. The backend
   enforces TLS certificate verification; never copy the string to a
   frontend/mobile environment.
2. Reconcile migration status and backups in Supabase before manually running
   any missing SQL migration. The application and deployment blueprint do not
   run migrations.
3. From `mobile-app/`, run `eas init` and use the project UUID it returns.
   Configure `EXPO_PUBLIC_EAS_PROJECT_ID` and
   `EXPO_PUBLIC_API_BASE_URL` in the EAS build environment.
4. Configure Android FCM credentials through EAS credentials. Keep service
   account private keys and backend secrets out of the app and repository.

Do not deploy the legacy root server. No service-role key or private credential
is needed by Vite or the Expo bundle.
