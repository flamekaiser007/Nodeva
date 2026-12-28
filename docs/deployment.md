# Deployment

## Public deployment on Render

The Render Blueprint deploys one Node web service backed by your hosted PostgreSQL database. The service
serves the React build, HTTP API, and worker WebSocket from a single HTTPS
origin. Browser sign-in works with a first-party Secure HttpOnly cookie.
Providers run their own workers and connect to the public `/worker` endpoint.

### One-time setup

1. Push the application code to GitHub and create a Render Blueprint from the
   repository's `render.yaml`.
2. Set `DATABASE_URL` in Render to the connection string for a dedicated NODEVA
   database on your existing PostgreSQL host. The database role needs migration
   permissions, and the database needs `pgcrypto`, `citext`, and `btree_gist`.
3. Wait for the build and schema migrations to finish, then open the assigned
   Render URL. Check `/health`, sign in and reload, and connect a provider over
   `wss://<assigned-host>/worker`.
4. If you add a custom domain, set `FRONTEND_URL` to its HTTPS origin so password
   reset links and browser authentication use that address.

An empty hosted database starts fresh. Local accounts, test records, development
credentials, and LAN certificate keys stay on the development machine.

### What's deliberately NOT configured

- **No payment gateway.** `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` are left
  unset in `render.yaml` -- bookings go through the honest no-gateway
  fallback (`docs/payment-architecture.md`): confirmation succeeds
  instantly with no real charge. Add real keys as environment variables in
  the Render dashboard (never commit them to `render.yaml` or anywhere
  else in the repo) if real payments are ever wanted.
- **No `ADMIN_TOKEN`, `LOKI_URL`, or `REDIS_URL`.** Every one of these is
  off-by-default in the codebase itself (see `auth/adminToken.js`,
  `observability/lokiSink.js`, `ws/clusterRelay.js`'s own comments) and can
  be added later as plain Render environment variables with no code
  change and no redeploy of anything but the one env var.
- **No SMTP.** Password recovery is unavailable until `SMTP_HOST`,
  `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASS` are configured. With SMTP disabled,
  reset requests return HTTP 503 before creating a token.

### Free static frontend for immediate first visits

Share `https://nodeva-frontend.onrender.com` as the public app URL. The static
site serves `frontend/dist` and the Nodeva-2 web service hosts the API and
worker WebSocket. Both use free hosting. The original web service URL can
still show Render's wake-up screen after inactivity.

Build the static site with `npm --prefix frontend ci && npm --prefix frontend run build`.
Set `VITE_API_URL=/api` and `VITE_WORKER_ORIGIN=https://nodeva-2.onrender.com`.
In the static site's Redirects/Rewrites settings, add these rewrites in order:

| Source | Destination |
| --- | --- |
| `/api/*` | `https://nodeva-2.onrender.com/*` |
| `/admin` | `https://nodeva-2.onrender.com/admin` |
| `/admin/*` | `https://nodeva-2.onrender.com/admin/*` |
| `/*` | `/index.html` |

On Nodeva-2, set `FRONTEND_URL=https://nodeva-frontend.onrender.com` and
`CORS_ALLOWED_ORIGINS=https://nodeva-frontend.onrender.com,https://nodeva-2.onrender.com`.
The rewrite gives the browser a same-origin API URL for its session cookie.
Visitors may need to sign in again on the new hostname. Provider workers
continue to use `wss://nodeva-2.onrender.com/worker`.

### FAQ email on Render Free

Set these variables on the Render web service and redeploy:

| Key | Value |
| --- | --- |
| `SUPPORT_EMAIL` | The inbox that should receive FAQ submissions |
| `RESEND_API_KEY` | A Resend API key with Sending access. Store it in Render's Environment settings. |
| `RESEND_FROM` | Optional sender on a domain verified in Resend. Defaults to `NODEVA <onboarding@resend.dev>`. |

The default sender can only deliver to the email address associated with the
Resend account. For a different support inbox, verify a sending domain and set
`RESEND_FROM` to an address on that domain. Submit one question on the deployed
FAQ page and check the recipient's inbox for `Question from NODEVA FAQ`.

The Resend configuration applies to FAQ submissions. Password reset uses the
backend's SMTP settings.

### HTTPS for local-network access

Use a certificate trusted by the devices connecting to NODEVA. Its subject
alternative names must include the hostname or LAN IP those devices use.
Set `TLS_CERT_FILE` and `TLS_KEY_FILE` to absolute paths in both the backend
and Vite environments. Keep the private key outside the repository. Set
backend `FRONTEND_URL` to the HTTPS frontend URL and frontend `VITE_API_URL`
to the HTTPS backend URL. Restart both servers. The worker connection URL
then uses `wss://`. For a deployment with TLS termination at the reverse
proxy, configure the public HTTPS URLs and let the proxy handle certificates.
In production the API allows the origin in `FRONTEND_URL` by default. Set
`CORS_ALLOWED_ORIGINS` to a comma-separated list if you serve multiple frontends.
Browser sessions use an HttpOnly cookie. Host the frontend and API under the
same site (for example, `app.example.com` and `api.example.com`) so browsers
that block third-party cookies can still sign in. Set `VITE_API_URL` to the
API origin when deploying the frontend. Command-line clients can keep using
the bearer token returned by sign-in.

### PostgreSQL TLS

The Render blueprint sets `PGSSL=true` to encrypt the database connection
and verify its certificate. If the database uses a private CA, provide its
certificate with `PGSSL_CA_FILE`. Use a database hostname that matches the
certificate. The loopback Compose database uses local connections.

Set `REQUIRE_IMAGE_DIGESTS=true` after configuring your job templates to use
approved `repository@sha256:...` references. The API then rejects mutable tags.

## For providers: running a worker against the deployed backend

Use the setup for the computer you're sharing.

| System | Manual worker prerequisites |
| --- | --- |
| macOS | Python 3.11+, Git, and Docker Desktop running Linux containers for CPU jobs |
| Windows | Python 3.11+, Git, and Docker Desktop in Linux-container mode |
| Linux | Python 3.11+, Git, and a running Docker Engine accessible to the worker account |

### Enroll and start the worker

Install the worker and get its public identity. On macOS or Linux, run:

```sh
python3 -m venv ~/.nodeva/worker-env
source ~/.nodeva/worker-env/bin/activate
python3 -m pip install --upgrade "nodeva-worker @ git+https://github.com/flamekaiser007/Nodeva.git@177fee6e635917d7daa56ce390936713425a96cd#subdirectory=worker"
nodeva-identity
```

On Windows, run this in PowerShell:

```powershell
py -3 -m pip install --upgrade "nodeva-worker @ git+https://github.com/flamekaiser007/Nodeva.git@177fee6e635917d7daa56ce390936713425a96cd#subdirectory=worker"
nodeva-identity
```

Paste the output into **Share Compute → Enroll a node**. Set the hourly rate
and availability, then enroll. In **My Machines**, copy the manual worker
command from the machine's card. The command includes its Node ID, hourly
price in paise, and the correct WebSocket URL for this deployment. Run it on
the machine you enrolled, then check the connection and run the container test.
If you open a new terminal on macOS or Linux, activate the same environment
before running the worker command.

### Managed provider previews

The [NODEVA Provider packages](../worker/provider/README.md) provision Python
and the job runtime for CPU sharing on supported versions of macOS, Windows,
and Linux. The package guide lists host requirements, installation steps, and
build commands for each platform.

## Other platforms

`render.yaml` is Render-specific, but the shape is the same anywhere:

- **Railway** / **Fly.io**: same three pieces (managed Postgres, a
  persistent Node service, a static frontend build). Fly.io in particular
  is worth considering if you want the backend running physically closer
  to where most providers are, since every reservation/job round-trip
  crosses that connection.
- **A plain VPS**: works too -- `docker-compose.yml` already has the
  Postgres service; add the backend and a static file server (nginx,
  Caddy) alongside it, with `PGSSL` left unset if Postgres is local to the
  same box (no managed-host SSL requirement in that case).

## Honest limits

- **No zero-downtime migrations.** `startCommand: npm run migrate && node
  src/index.js` means a deploy briefly takes the backend down while
  migrations run. Fine at this project's current scale; a real concern
  once uptime matters more than deploy simplicity.
- **No horizontal scaling configured**, even though `ws/clusterRelay.js`
  supports it (see `scripts/scale_demo.sh`) -- `render.yaml` deploys
  exactly one backend instance. Scaling to more needs `REDIS_URL` set and
  Render's own instance-count setting increased; nothing here does that
  automatically.
- **No custom domain, CDN, or backup automation** configured by this
  Blueprint -- see `docs/backup-restore.md` for the backup story, which
  still applies unchanged to a Render-hosted Postgres (the connection
  string is different; the `pg_dump`/`pg_restore` commands are not).
