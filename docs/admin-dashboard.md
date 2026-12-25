# NODEVA Admin

The admin dashboard has a separate frontend build. It shows successful account sign-ins, account creation, payment attempts, provider credits, refunds, and platform fees. Sign-in history begins when the database migration is applied. Payment amounts and fees come from payment records and ledger entries. Select **NODEVA test ledger** to view bookings made without a payment gateway.

## Local setup

1. Set `ADMIN_DASHBOARD_USER_IDS` on the backend to a comma-separated list of approved existing NODEVA user IDs. Use the account ID returned by the authenticated `/auth/session` endpoint.
2. Set `ADMIN_DASHBOARD_ORIGIN=http://localhost:5174`. Run the backend migrations and start the backend on port 3100.
3. Run `npm --prefix frontend run dev:admin` and sign in at `http://localhost:5174`.

## Render

Create the `nodeva-admin` static service using the settings in `render.yaml`. On **Nodeva-2**, set `ADMIN_DASHBOARD_USER_IDS` and set `ADMIN_DASHBOARD_ORIGIN` to the exact admin site origin. Deploy the backend with migration 019. The static site forwards admin API requests through its own origin so the session cookie stays on the admin site. Keep the approved account list in the backend environment.
