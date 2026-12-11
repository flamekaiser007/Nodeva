# NODEVA

A compute marketplace for underutilized GPUs: people with idle hardware rent it
out, people who need a GPU for an hour rent it in.

## Architecture, stated honestly

**This is not a decentralized system. It is a hybrid one.**

| Centralized | Distributed |
|---|---|
| identity, auth, accounts | provider machines and their GPUs |
| PostgreSQL | resource advertisements |
| payment gateway, escrow, settlement | availability and reservations (node-authoritative) |
| payouts, refunds, disputes | job execution and sandboxing |
| reputation (for now) | peer discovery for verification pairs (Phase 2, started) |

The claim worth defending is narrower and truer than "decentralized compute":
**compute and marketplace coordination are distributed across independently
owned nodes; identity and money are not.**

There is no blockchain in this system, deliberately. Payments run on
conventional rails because escrow, refunds, and chargebacks are the actual hard
part and a chain makes all three harder.

## The load-bearing idea

The provider node — not the central scheduler — is authoritative over its own
hardware. The database is a **search index over what nodes claim**, not a record
of what is true. Nothing is promised to a user without a signed receipt from the
node itself. See [docs/reservation-protocol.md](docs/reservation-protocol.md).

## Status

Phase 1, early. What exists and is tested:

- `backend/migrations/001_init.sql` — schema, with double-booking prevented by a
  GiST exclusion constraint and money held in a balanced double-entry ledger
  (integer paise; the balance invariant is enforced by a deferred trigger).
- `backend/src/reservations/machine.js` — reservation lifecycle as an explicit
  edge list. Illegal transitions throw.
- `backend/src/marketplace/scheduler.js` — requirement filtering and
  reliability-adjusted ranking.
- `backend/src/payments/settle.js` — exact 90/10 split, pro-rata quoting,
  metered billing for user-caused failures.
- `worker/nodeva_worker/reservations.py` — the node-side authoritative lock.
  32 threads racing for one slot elect exactly one winner.
- `worker/nodeva_worker/identity.py` — Ed25519 node identity; receipts signed
  here verify in the backend, proven by a cross-language test.
- `worker/nodeva_worker/hardware.py` — GPU detection, advertising only VRAM
  that is actually free.
- `backend/src/ws/hub.js` + `worker/nodeva_worker/link.py` — the transport.
  The worker dials **out** and stays connected, because most consumer GPUs
  sit behind NAT and cannot accept an inbound connection; the platform pushes
  reservation requests down that connection instead. Auth is
  challenge-response against the node's registered public key, not a bearer
  token — proving possession of the private key on every connection.
- `backend/src/api/server.js` — HTTP API: enroll a node, search, reserve,
  confirm (capture into escrow), submit a job, complete/settle (automatic on
  job result, or manual for testing).
- `worker/nodeva_worker/executor.py` — sandboxed Docker execution: read-only
  root filesystem, no capabilities, no network by default, memory/CPU/pid
  limits, non-root, wall-clock timeout. Every control is tested against a
  real container in `worker/tests/test_executor.py`, not just asserted from
  the flag name. See `docs/security-model.md` for what this does and does
  NOT protect against -- notably, nothing here protects the user from a
  malicious provider; that direction is unsolved.
- `scripts/e2e_demo.sh` — boots a real Postgres, backend, and Python worker
  and drives the full loop over an actual network connection: a live signed
  receipt, a denied double-booking from the running node, an exact ledger
  settlement, and detection of a killed worker process. Not mocked.

- `frontend/` — React + Tailwind marketplace UI: sign up / log in, requirement-based
  search (not a GPU-model picker), reserve, confirm & pay, submit a job, watch it
  run. Verified against the real running stack end to end -- a browser
  click produces a signed reservation receipt, runs a real Docker container
  on the worker, and settles the ledger, with the actual container stdout
  displayed back in the page.
- `backend/src/auth/` — real signup/login: bcrypt password hashing (cost 12),
  JWT sessions (HS256, 24h expiry, `JWT_SECRET` required at startup -- the
  server refuses to boot on a missing or short secret rather than silently
  generating one). Every endpoint that used to trust a client-supplied
  `user_id`/`provider_id` now derives it from the verified token instead;
  `/reservations/:id/confirm`, `/jobs`, and `/complete` also check that the
  caller owns the reservation before acting on it or returning its data.
- `backend/src/reservations/reconciler.js` — fixes a real shipped bug: a
  reservation nobody ever confirmed used to sit `held` in Postgres forever,
  even after the node's own hold TTL freed the slot locally, so the GiST
  exclusion constraint falsely rejected a later booking of that same,
  actually-free slot. Reproduced against a live worker, fixed, and pinned by
  a test that fails the same way the bug did before the fix (a real INSERT
  against a real exclusion constraint, not a mock). Runs opportunistically
  before a booking attempt and on a 15s sweep. The one related case this
  file's failure matrix once named as still open -- a lost `RESERVE_COMMIT`
  acknowledgment -- is also closed now; see the `RESERVATION_STATUS_QUERY`
  entry further down.
- `backend/src/providers/reputation.js` — another shipped-but-silent gap:
  `providers.rep_jobs_total`/`rep_jobs_failed` were read by the scheduler's
  reliability ranking (`marketplace/nodeStore.js`) but never written by
  anything, ever -- every provider's computed reliability was permanently
  stuck at the neutral 0.8 default regardless of actual outcomes. Fixed by
  updating both counters on every settlement, with a policy worth stating
  explicitly: the user's own workload failing does NOT count against the
  provider that faithfully ran it, and a booking that expires or is
  cancelled before any job runs carries no reputation signal at all --
  only `completed` and `failed_provider` move the numbers, in the direction
  that actually reflects whether the node upheld its end. Verified against
  real Postgres that the write path (settlement) and read path (the
  scheduler's reliability formula) agree exactly, and against the live e2e
  stack that a real container run moves a real counter for the first time.
- `frontend/src/components/ProviderDashboard.jsx` + `GET /providers/me/dashboard`
  — the provider side of the marketplace finally has a page: live node
  status/GPU telemetry (heartbeats were being received and discarded until
  this -- `onHeartbeat` only ever wrote `last_seen_at`), earnings broken
  into today/week/month/lifetime, reputation, and node enrollment (public
  key only -- the private key is generated and stays on the provider's own
  machine by the Compute Worker, never typed into a browser). One account,
  two roles: a `Rent GPU` / `Share GPU` toggle, not a second signup.
  Building the earnings query surfaced a real, easy-to-miss bug: Postgres
  promotes `SUM(bigint_column)` to `NUMERIC`, which the project's BIGINT
  type-parser override doesn't cover, so an uncast aggregate came back from
  node-pg as a **string** -- `'0' !== 0`, no error, no NaN, just silently
  wrong until something compared it. Fixed by casting every aggregate back
  to `::bigint` explicitly. Verified live: enrolled a real node through the
  UI, connected a real worker, and watched it flip from a grey OFFLINE dot
  to a green ONLINE one via the dashboard's own polling, no manual refresh.

- `backend/src/payments/razorpay.js` + the two-phase
  `/reservations/:id/confirm` → `/confirm/verify` flow + `POST /webhooks/razorpay`
  — real Razorpay integration: order creation, HMAC signature verification
  (both the client callback's and the webhook's), and gateway refunds. Falls
  back to the exact previous ledger-only behavior, loudly logged, when no
  credentials are configured (`RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` unset)
  -- which is the state every test and the e2e script run in, since **this
  project has no live Razorpay account** (creating one needs a real business
  identity; it isn't something that can be done on someone else's behalf).
  Signature math and outgoing-request shape are genuinely tested with no
  external dependency; the full order→verify→capture→compensating-refund
  orchestration is tested end to end against a fake gateway speaking the
  identical protocol. What's explicitly unverified: that Razorpay's real API
  responds the way its docs say it will. See
  [docs/payment-architecture.md](docs/payment-architecture.md) for the full
  picture, including the one gap surfaced while building this — an
  unreachable node discovered *after* a live gateway has already captured
  real money now needs an actual refund, not just an internal status flip,
  and the webhook path was initially missing that compensation (a fix
  informed by, not just followed by, the test that first proved the direct
  verify endpoint needed it).
- `backend/src/payments/refunds.js` — closes that same commit's own named
  gap: a compensating refund that fails is no longer just a `console.error`.
  `issueRefund` is now the single place all three refund call sites
  (direct-verify, webhook, `settleReservation`) go through, and a failure
  is recorded in a durable `refund_retries` table and retried with capped
  exponential backoff (1m → 1h, up to 10 attempts) by a periodic sweep,
  rather than depending on a human reading logs. Consolidating three
  near-duplicate implementations into one is also what closes the door on
  the exact bug the prior commit found (one copy silently missing the
  refund call) recurring a second time. See
  [docs/payment-architecture.md](docs/payment-architecture.md)'s "Refund
  retries" section.
- `RESERVATION_STATUS_QUERY` / `RESERVE_RELEASE` (protocol.js) +
  `hub.queryReservationStatus` / `hub.releaseReservation` +
  `reservations/reconciler.js`'s `reconcileExpiredMismatches` — closes the
  last gap `docs/reservation-protocol.md` named as unsolved since the
  project's first commit: after a `RESERVE_COMMIT` acknowledgment goes
  missing, the platform could not tell whether the node actually applied the
  commit before the ack was lost, leaving a slot permanently squatted on by
  a reservation nobody could act on. A periodic sweep now asks the node
  directly and, on a mismatch, tells the node to release rather than trying
  to resurrect the platform's own row -- which would reopen "charged but not
  reserved" risk from the other direction. Verified live: reproduced the
  exact scenario against a running backend and a real worker (had the
  worker apply a commit locally, forced the platform's row to `expired` to
  simulate the lost ack) and watched the sweep detect it, release the node's
  hold over the real socket, and free the slot for a genuine rebooking.
- `backend/src/auth/passwordReset.js` + `backend/src/auth/email.js` +
  `POST /auth/forgot-password` / `POST /auth/reset-password` — account
  recovery, closing the gap named in every earlier revision of this list.
  A raw, high-entropy token goes in the emailed link; only its SHA-256 hash
  is stored (same reasoning as bcrypt for passwords, applied to a bearer
  secret), single-use, expires in one hour, and requesting a new one
  invalidates any earlier unused one. `forgot-password` always returns the
  identical generic response whether the email is registered or not -- the
  same email-enumeration defense as login's timing-safe compare, applied to
  the response body instead of response time. Unlike the Razorpay
  integration, email delivery here is **genuinely verified end to end, not
  just implemented against a spec**: `nodemailer`'s Ethereal test accounts
  are provisioned live via a public API with no signup or credentials of
  ours required, and `test/email.test.js` sends a real message over real
  SMTP and reads it back through Ethereal's own preview API to confirm the
  token survived delivery byte-for-byte. No SMTP configured (this project's
  default state, same as no Razorpay keys) falls back to logging the reset
  link instead of emailing it -- loud and honest, the same posture as
  `UnconfiguredGateway`. Verified live end to end including the browser:
  signed up, triggered forgot-password, read the real link from the
  console-fallback log, opened it in the actual frontend (proving Vite's
  SPA fallback serves `index.html` for the extra `/reset-password` path
  this app recognizes with no router), submitted a new password through
  the real form, and confirmed via the API that the old password now
  fails and the new one works.
- `backend/src/jobs/verification.js` + `machine.js`'s `DISPUTED` state —
  result verification via duplicate execution, the master brief's own
  answer to `docs/security-model.md`'s previously-unaddressed "Direction 2"
  (a provider lying about a job's result). `POST /reservations/:id/jobs`
  takes an optional `verify_against_reservation_id` -- a second,
  independently booked reservation on a *different* node -- runs the
  identical job on both, and compares SHA-256 hashes of the results once
  both finish. A match settles normally; a mismatch disputes **both**
  reservations (full refund) rather than trusting either, since two nodes
  disagreeing proves at least one is wrong but never which -- reputation is
  deliberately left untouched for both on a dispute, stated explicitly
  rather than silently guessed at. Opt-in and manual, not automatic: this
  is the *mechanism*, not a policy that decides which jobs need it. Tested
  against a real `Hub` with genuine Ed25519-signed receipts and real
  Postgres (including graceful degradation when the second node's
  submission fails), and verified live with two real worker processes
  running two real Docker containers on independent nodes -- their
  matching output hashed identically and both bookings settled with the
  exact 90/10 split. See `docs/security-model.md`'s Direction 2 section for
  what this does and does not solve (it detects disagreement, not fault; a
  match is agreement, not proof of correctness; nothing here stops a node
  from reading a user's code, only from lying about the result undetected).
  Caught along the way: the Postgres CHECK constraint on
  `reservations.status` was a second, independent definition of "which
  states are legal" that had drifted from `machine.js`'s own list --
  adding `DISPUTED` to one without the other meant every dispute attempt
  failed with a constraint violation the first time it actually ran.
- `shouldRecommendVerification` (`jobs/verification.js`, wired into
  `scheduler.rank()`) — closes half of the previous commit's own named
  gap: search results now flag a node as worth verifying (new/unproven
  provider, below-threshold measured reliability, or a high-value booking
  -- the master brief's own "new providers, suspicious providers,
  high-value jobs" list), with the specific reason(s) shown, not just an
  unexplained badge. Deliberately a *recommendation surfaced to the user*,
  never an automatic second booking -- silently doubling someone's charge
  without consent would be worse than not verifying at all, exactly the
  same opt-in principle `verify_against_reservation_id` itself follows.
  Caught live, not by the unit tests first: a freshly enrolled node with
  zero jobs showed up flagged as *both* "new provider" and "below-average
  reliability" simultaneously, because a brand-new node's reliability is
  `nodeStore.js`'s neutral 0.8 default -- a placeholder meaning "no opinion
  yet," not a real measurement -- which happens to sit below the
  low-reliability threshold. The original unit test fixture used
  `reliability: 1` and never exercised this, which is exactly why it took
  a real browser check to surface it. Fixed so low_reliability is only
  ever evaluated for a provider with an actual track record, and a
  regression test now pins the realistic (0.8-default) case the first
  fixture missed.
- `POST /verification-groups/:groupId/tiebreak` (`jobs/verification.js`'s
  `attributeFaultFromTiebreaker`, `api/server.js`'s
  `resolveDisputeTiebreaker`) — the third-node dispute-resolution mechanism
  the previous commit named as the remaining gap in Direction 2. Once a
  duplicate-execution group comes back `disputed` (two nodes disagreed,
  both already refunded in full), a user can book a third, independent
  reservation and re-run the identical workload; if the tiebreaker agrees
  with exactly one of the two original nodes, that node is vindicated (no
  reputation effect) and the other takes a real `rep_jobs_failed` hit. A
  three-way disagreement is `inconclusive` and attributes nothing. This is
  strictly reputation, never money: the original dispute's refund is
  final and is never revisited, by design -- re-litigating a settled
  refund because a third sample showed up later would make refunds feel
  provisional, which is a worse property than the one already shipped.
  One resolution per group is enforced by a real Postgres `UNIQUE`
  constraint (`dispute_resolutions.verification_group_id`), not just
  application logic, so a duplicate `JOB_RESULT` delivery (`hub.js`'s
  at-least-once semantics) can't double-attribute fault. Verified against
  a real Hub, real Postgres, and three scripted worker sockets exercising
  all three verdicts (vindicated/at-fault, inconclusive, and the endpoint's
  own validation: refusing a tiebreak against a still-matched group,
  against a reservation on one of the two disputing nodes, and a second
  tiebreak attempt against an already-resolved group).
- **Frontend UI for verification and dispute resolution** -- until now the
  backend's verification and tiebreak endpoints had no way to reach them
  except curl; `ResultsList`'s "Verify with another node" button puts the
  list into a partner-picking mode, `VerifiedPairReservation` drives two
  independent "Confirm & Pay" steps and one joint job submission, and
  `DisputeResolution` (mounted automatically when both reservations settle
  `disputed`) walks the user through booking, confirming, and running a
  third-node tiebreaker, then shows the verdict. Added `GET
  /reservations/:id` (ownership-scoped, 404 on mismatch like every other
  reservation route) specifically because a job's own status doesn't say
  whether its RESERVATION ended up disputed -- see `jobRowStatusToOutcome`'s
  comment for why those are different vocabularies.

  Caught live, not by a unit test: switching to "Share GPU" and back
  unmounts `VerifiedPairReservation` (App only renders one view at a time),
  and it was re-seeding its status from the original booking-time prop
  snapshot on remount -- a reservation confirmed minutes earlier silently
  showed "held" again, with a stale error banner from an unrelated earlier
  double-click still attached. Fixed by re-fetching both reservations'
  authoritative status from the backend on every mount via the new GET
  route, instead of trusting the prop. A related, deliberately UNFIXED gap
  is noted in the code: if a job was already submitted in an earlier mount,
  its `job_id` is not persisted anywhere outside that mount's own state, so
  a remount can't resume showing its progress -- surfaced as an honest
  message rather than silently re-showing a submission form that would
  just fail against a reservation that already has a job.

  Verified end-to-end against three real worker processes, three real
  Docker-sandboxed nodes, and a real Razorpay-unconfigured backend in an
  actual browser: booked and confirmed a verified pair, survived the
  mount/remount bug being fixed live, submitted a matching job (both
  settled `completed`, ledger and reputation correct), then forced a
  genuine mismatch with a nondeterministic command
  (`cat /proc/sys/kernel/random/uuid`, run identically on both nodes) to
  get a REAL dispute — no scripted/fake worker involved — booked a real
  third node as tiebreaker, and confirmed the resulting `inconclusive`
  verdict (the random tiebreaker output agreed with neither original,
  correctly) matched exactly between the UI and the `dispute_resolutions`
  table. The `attributed` (fault-to-one-side) verdict path is exercised by
  `dispute-resolution.test.js`'s scripted-worker tests rather than live
  here, since manufacturing a live one requires an intentionally lying
  worker -- the same honest tradeoff the automated suite exists to cover.
- **Closed the job-recovery gap the previous commit left open.** `GET
  /reservations/:id` now also returns the reservation's own job (most
  recent, if any), so `VerifiedPairReservation`'s remount-hydration effect
  can recover an in-flight or finished job's `job_id` instead of just its
  reservation status -- a mount that finds the job still running resumes
  polling it (shared `pollJob` helper, used by both a fresh submission and
  recovery so the two paths can't drift); one that finds it already
  terminal shows the result directly. Verified live: submitted a job with
  a 5-second `sleep`, switched to "Share GPU" and back mid-run, and watched
  it correctly resume tracking to a `completed` settlement with the real
  stdout, where before this fix the same sequence would have shown "can't
  resume showing its progress."

- **Provider-side dispute visibility.** `GET /providers/me/dashboard` now
  returns a `disputes` array: every `disputed` reservation on one of the
  provider's own nodes, joined to its `dispute_resolutions` row (if a
  tiebreaker has run) via `jobs.verification_group_id`. Before this, a
  provider watching `rep_jobs_failed` move had no way to find out a
  duplicate-execution mismatch caused it, let alone whether a later
  tiebreaker vindicated them or found them at fault. `ProviderDashboard`
  renders it as a `DisputeHistory` panel with three states per dispute:
  "Awaiting tiebreaker", "Vindicated", "Fault attributed to this node", or
  "Inconclusive".

  **A real bug, caught only by checking this live in the browser, not by
  the first version of the automated test:** the dashboard query originally
  joined `dispute_resolutions` on `vindicated_reservation_id` /
  `at_fault_reservation_id`. An `inconclusive` verdict leaves BOTH of those
  columns NULL by design (nothing gets attributed) -- so that join could
  never match an inconclusive resolution, and a dispute that had genuinely
  already been resolved sat forever mislabeled "awaiting tiebreaker". The
  first test I wrote only exercised the `attributed` case, which happens to
  populate both columns and passed cleanly, hiding the bug. Fixed by
  joining through `jobs.verification_group_id` instead -- the one field
  every resolution always has -- and added a dedicated regression test for
  the inconclusive case specifically so this class of "only the common case
  is tested" gap doesn't recur. Backend suite is now 191 tests.

- **Rate limiting on the three auth endpoints exposed before a session
  exists** (`auth/rateLimit.js`): `/auth/signup` (spam accounts),
  `/auth/forgot-password` (email-bombing a stranger's inbox -- the
  endpoint deliberately sends regardless of whether the account exists, to
  avoid leaking which emails are registered, which means nothing else
  stopped this), and `/auth/login` gets TWO limiters at once -- by IP (one
  source hammering many accounts) and by email (one account targeted from
  many sources) -- since either alone misses half the threat. In-memory,
  fixed-window, honestly labeled as per-process state: correct for the
  single backend instance this MVP runs, wrong the moment a second
  instance joins without a shared store. Redis is already sitting unused in
  `docker-compose.yml`; that would be the natural next step, not something
  to build ahead of the actual need. Thresholds (100/15min signup by IP,
  50/15min login by IP, 8/15min login by email, 10/15min forgot-password by
  IP) are illustrative starting points, the same posture
  `jobs/verification.js`'s thresholds already take.

  Tested at two levels: `rateLimit.test.js` proves the middleware itself
  (independent keys don't interfere, a falsy key is never limited, the
  window actually resets) against a fake req/res, no HTTP needed;
  `rate-limit-integration.test.js` proves it's actually wired into the real
  app on a real route, hitting `/auth/login` for real until the 429 lands.
  Full suite is now 198 tests.

- **Closed the image-allowlist gap `docs/security-model.md` named since
  its first draft.** `jobs/imageAllowlist.js` rejects (400, before the
  worker ever sees it) any job whose image repository isn't on a
  configured allowlist (`ALLOWED_IMAGE_REPOS`, defaulting to a handful of
  Docker Hub official images). This stops a wholly arbitrary,
  attacker-controlled image -- the direct supply-chain attack the doc
  named -- but does not pin digests, a deliberate, explicitly-stated scope
  cut (a real deployment's own decision to make, trading usability for a
  stronger guarantee). Tested at the unit level (`imageAllowlist.test.js`
  -- reference parsing including registry-port edge cases, allowlist
  override via env) and via a real end-to-end check
  (`imageAllowlist-integration.test.js`) proving a disallowed image never
  reaches the worker's `docker run` at all, using a scripted worker that
  records whether `JOB_SUBMIT` ever arrived. Full suite is now 211 tests.

- **A reproducible scheduler/verification-threshold backtest** --
  `backend/scripts/scheduler_simulation.js` -- the master brief's own
  scheduling-research direction, done as far as it can go without real
  production traffic. Runs the REAL `rank()` and
  `shouldRecommendVerification()` (not reimplementations) against a
  synthetic provider population and job stream, under an explicitly stated
  and honestly-flagged-as-guesswork model (85%/15% reliable/flaky mix, 40%
  brand-new providers, price weakly anti-correlated with reliability).
  `jobs/verification.js`'s thresholds became an overridable
  `DEFAULT_VERIFICATION_THRESHOLDS` object (backward compatible -- every
  real call site still gets the exact same defaults) specifically so the
  sweep can vary them without forking the decision logic.

  Findings, written up in `docs/scheduler-tuning.md`: reliability-adjusted
  ranking (`best_value`) only modestly beats `cheapest` on failure rate
  (7% relative reduction) under this model, while `fastest` mode nearly
  doubles the failure rate of the other two (weighting reliability at only
  20%) -- a real, assumption-robust cost of that mode's tradeoff that
  wasn't previously quantified anywhere. More surprising: the verification
  recommendation is close to inert for `best_value`/`fastest`'s actual top
  pick, because those modes' own reliability weighting already filters out
  the new/flaky candidates the flag exists to catch -- its practical value
  concentrates almost entirely in `cheapest` mode. The doc deliberately
  stops short of changing the shipped defaults from a synthetic sweep
  alone (that would overclaim what a stated-assumption model can prove);
  it recommends specifically what to re-check once real traffic exists.
  Tested with a reproducible-seed smoke suite (`scheduler_simulation.test.js`)
  rather than fixed-output assertions, since there's no "correct" failure
  rate to assert against for a stated-assumption model -- only that it
  doesn't crash, stays internally consistent, and reproduces exactly given
  the same seed. Full suite is now 220 tests.

- **Extended rate limiting to `/search`, `/reservations`, and
  `/reservations/:id/jobs`** -- previously only the three pre-session auth
  endpoints were throttled. `/search` (unauthenticated) is limited by IP
  (120/min); reservation creation and job submission run AFTER `auth`, so
  they're limited per authenticated user (30/15min, 60/15min) rather than
  by IP, since the concern there is a runaway or malicious client hammering
  its OWN account, not credential-style abuse. All three reuse the same
  `rateLimit()` factory from the auth work, wired the same way. Verified
  live against the real app for the two cheapest-to-trip limiters
  (login-by-email, search); the reservation and job-submit limiters share
  the same already-tested factory and would need a full reservation per
  hit to trip for real, which wasn't worth the test runtime for no
  additional confidence. Full suite is now 223 tests.

- **CI and the first admin-tooling surface** -- closing the "ops surface"
  gap from the "is project ready" review.
  `.github/workflows/ci.yml` runs the same three suites this project has
  relied on throughout (backend against a real Postgres service container,
  worker against real Docker, frontend build+lint) on every push and PR --
  no new testing strategy, just running what already existed on every
  change instead of only when someone remembers to.

  `GET /admin/ops-summary` surfaces the two categories of row this project
  has always needed a human to look at but never exposed anywhere:
  `refund_retries` rows that hit the retry ceiling (the migration's own
  comment already called this out) and disputes still waiting on a
  tiebreaker. There's still no role system (see the manual-settlement
  gate for the same honest gap), so this sits behind a separate shared
  secret (`auth/adminToken.js`'s `ADMIN_TOKEN`, timing-safe compared, 404
  rather than 401/403 when disabled or wrong) rather than a normal
  session's JWT -- an ordinary user's own token must never be able to read
  every user's stuck refunds and every provider's open disputes just
  because JWT auth happens to be checked first.

  Tested at the unit level (`adminToken.test.js`: disabled-by-default,
  wrong token, missing header, mismatched-length token) and via a full
  live dispute+tiebreak cycle (`dispute-resolution.test.js`) proving a
  fresh dispute appears under `awaiting_tiebreak` and moves out of it once
  actually resolved. Full suite is now 231 tests.

- **A real `npm run migrate`** -- `package.json` had referenced it since
  the first commit, but `backend/src/db/migrate.js` never existed;
  `scripts/e2e_demo.sh` and CI instead reapplied every migration file with
  raw psql against a freshly dropped schema every run, which only worked
  because those two call sites always start from nothing and neither
  tracks which migrations already ran. `migrate.js` tracks applied
  migrations in a `schema_migrations` table and only runs what's pending,
  each file in its own transaction -- the thing an actual deployment (not
  a from-scratch demo) needs. `e2e_demo.sh` and CI now both call it
  instead of the raw-psql loop, so there's one path that applies
  migrations, not two that could drift.

  Tested against a real Postgres in a throwaway schema per test (not
  `public`, which the rest of the suite's app instances depend on):
  in-order application, a second run applying nothing, a later-added file
  being the only one that runs, and -- the case raw psql's
  `ON_ERROR_STOP=1` never really covered -- a failing migration rolling
  back and stopping before any later file is even attempted. Full suite
  is now 236 tests.

- **Honest hardware-mismatch detection.** Provider specs (`gpu_model`,
  `cpu_cores`, `ram_mb`) were self-reported at enrollment with nothing
  cross-checking them against what a node's own worker actually has --
  `worker/hardware.py`'s own file header already named this as
  unverifiable in principle ("a deliberately malicious operator... can
  always report whatever number they want"), but CPU/RAM had no
  detection at all until now, not even the honest-provider convenience the
  file's own reasoning called for. Added `detect_cpu_cores`/`detect_ram_mb`
  (stdlib only -- `os.cpu_count()` and POSIX `sysconf`, no new dependency,
  same reasoning as `nvidia-smi` over an NVML binding) and `vram_total_mb`
  to the existing GPU heartbeat field. `api/server.js`'s
  `checkHardwareMismatch` compares a node's live heartbeat against its
  enrollment claim (exact for CPU cores, 10%-tolerant for RAM/VRAM since a
  heartbeat reports what the OS actually sees while an enrollment value is
  often a rounded marketing number) and surfaces it on the provider
  dashboard as a listing-discrepancy notice -- explicitly framed as
  "your listing doesn't match what your machine reports," never phrased as
  an accusation, since both numbers come from the same operator and a
  dishonest one can always make them agree by lying consistently. This is
  the same "detection is a convenience, not a security control" posture
  `hardware.py` already stated for GPU model, now actually implemented for
  the fields that previously had none.

  Tested at the worker level (`detect_cpu_cores`/`detect_ram_mb` unit
  tests including "platform genuinely doesn't know," and a
  `_build_heartbeat` unit extracted specifically so the heartbeat's exact
  message shape is directly testable rather than living only inside an
  infinite `while True` loop) and at the backend level (a real worker
  authenticating over the real Hub and hand-sending a heartbeat, proving
  match/no-tolerance-CPU-mismatch/beyond-tolerance-RAM-mismatch/no-heartbeat-yet
  all read correctly through the real dashboard endpoint). Verified live
  end to end: enrolled a node claiming 64 cores / 128 GB RAM, connected a
  REAL worker on this actual dev machine (8 cores / 8 GB, genuinely
  detected), and watched the real mismatch appear on the dashboard in an
  actual browser. Worker suite is now 48 tests (+8), backend suite 240
  (+4).

- **A real frontend test suite.** Every UI claim in this project had been
  verified live in a browser -- valuable, but not repeatable, and exactly
  the kind of gap that let the `VerifiedPairReservation` remount bug ship
  in the first place (nothing would have caught a regression of it
  automatically). Added Vitest + React Testing Library
  (`frontend/vitest.config.js`, `npm test`) and 30 real component tests
  across the components with actual async/state complexity:
  `VerifiedPairReservation` (6 tests, including a direct regression test
  for the remount-hydration bug and the in-flight-job-recovery polling
  path using fake timers), `ActiveReservation` (5, including job-polling
  stop conditions), `ResultsList` (9, the partner-picking state machine),
  `DisputeResolution` (5, resolution states and the full tiebreaker flow
  search→reserve→confirm→submit→resolved), and `confirmPayment` (5, every
  Razorpay Checkout callback path -- success, dismiss, payment.failed,
  rejected signature -- against a fake `window.Razorpay` constructor, no
  live account needed). All mock `../api`/`../lib/confirmPayment` at the
  module boundary rather than real fetch calls, matching where this
  project's own trust boundary already sits.

  One real, non-project bug surfaced while wiring this up: `npm install`
  hit an npm/arborist crash (`Cannot read properties of null (reading
  'edgesOut')`) resolving vitest's peer tree on this machine's npm
  version -- a bug in npm's resolver, not a conflict in this project's
  dependencies. Worked around with `frontend/.npmrc`'s
  `legacy-peer-deps=true`, documented in place so the reason doesn't get
  rediscovered the hard way later. CI's frontend job now runs `npm test`
  between lint and build.

- **Dependency vulnerability scanning, actually run for the first time.**
  `npm audit` had never successfully completed in this project's dev
  environment -- it couldn't reach the registry's audit endpoint at all,
  due to a LOCAL npm misconfiguration (a user-level `.npmrc` forcing
  plaintext `http://registry.npmjs.org/` and `strict-ssl=false`, unrelated
  to this project). Ran it for real with `--registry=https://...`
  overriding that locally, which found one genuine moderate-severity
  issue: `qs` (Express's query-string parser, pulled in transitively at
  `~6.15.1`) had two known advisories fixed in `6.16.0` -- express itself
  doesn't request that version, and `body-parser` (also an express
  dependency) already resolved to the patched 6.16.0 independently,
  leaving two different `qs` copies at two different safety levels in the
  same tree. Fixed via a `package.json` `overrides` entry pinning `qs` to
  `^6.16.0` everywhere, rather than `npm audit fix --force`'s suggested
  path of a breaking Express 4→5 major upgrade -- the smaller, targeted
  fix for what was actually a transitive-dependency version drift, not a
  reason to redo every route's error-handling behavior. Frontend and the
  worker's Python dependencies (via `pip-audit`) were already clean.

  All three ecosystems now audited automatically in CI, before each job's
  own test suite, so this can't silently regress unnoticed again. Backend
  suite (240 tests) reverified unaffected by the `qs` bump, since Express
  itself is unchanged; e2e_demo.sh and the worker suite (48 tests) both
  green.

- **Cross-instance routing for the Hub, closing its single-process gap.**
  `hub.js` has always kept every worker's live WebSocket connection in that
  one process's memory (a plain `Map`) -- a real deployment running more
  than one backend instance behind a load balancer could have an HTTP
  request land on an instance with no local socket to a node that is
  genuinely online, and see it as offline for no real reason.
  `ws/clusterRelay.js` closes this using the Redis this project has always
  shipped unused in `docker-compose.yml`: every instance broadcasts its own
  connect/disconnect events over pub/sub, keeping a live map of "which
  instance holds node X" without a Redis round trip per `isOnline()` call;
  a node-facing method (`requestReservation`, `submitJob`,
  `commitReservation`, `queryReservationStatus`, `releaseReservation`)
  called for a node held by ANOTHER instance gets relayed there and back,
  correlated by id, indistinguishable to the caller from a local call. A
  newly started instance also can't know about nodes that connected to
  peers before it existed from broadcasts alone, so it requests a one-time
  snapshot from every peer at attach time.

  **Off by default**: activated only when `REDIS_URL` is set
  (`api/server.js`); unset, `attachClusterRelay` returns the bare `Hub`
  completely untouched -- same posture as `ALLOW_MANUAL_SETTLEMENT`,
  `ADMIN_TOKEN`, and the image allowlist. Every existing test, and the
  single-instance deployment this MVP actually runs, is byte-identical to
  before this existed.

  **A real, reproducible race caught while writing its own tests, not
  found later**: the first version used fixed, unnamespaced Redis channel
  names, and sibling test cases in the same file raced each other's
  presence broadcasts -- an intermittent failure that reproduced running
  the full test file but never a single test in isolation, exactly the
  signature of shared-channel cross-talk rather than a logic bug. Fixed by
  namespacing every channel (default `'nodeva'`, override via a
  `namespace` option) -- which also protects an unrelated real deployment
  sharing one Redis instance from a completely different NODEVA cluster.

  Verified two ways: `clusterRelay.test.js` runs two real Hub instances
  against a real Redis (`docker-compose.yml`'s `redis` service, also now
  in CI) proving relay, presence, disconnect propagation, NodeOffline for
  a node online nowhere, and the startup snapshot exchange. Then verified
  live against **two separate, real backend OS processes** (ports 3100 and
  3101) sharing one Postgres and one Redis, with a real Python worker
  connected ONLY to the first: booked a reservation, confirmed it, and
  submitted a job entirely through the SECOND process's HTTP API, and
  watched the real worker's own log show it receiving and acting on all
  three -- proof the relay works across genuinely separate processes, not
  just two objects in one Node runtime. Backend suite (246 tests, +6),
  worker suite (48), frontend suite (30), and e2e_demo.sh all green.

- **Structured logging and real Prometheus metrics.** `admin/ops-summary`
  was one hand-built query, not observability -- nothing answered "how
  many reservations/hour", "what's the job-submission error rate", or "is
  a specific route getting slow" without querying Postgres by hand or
  reading free-form `console.log` lines.

  `observability/logger.js` is a small, dependency-free JSON-line logger
  (same "stdlib over a framework" posture as `nvidia-smi` over an NVML
  binding, or stdlib-only CPU/RAM detection) -- every line is
  `{timestamp, level, msg, ...fields}`, `.child()` carries fields (a
  request id) onto every subsequent line without every call site
  remembering to pass it, and an `Error` passed as a field is serialized
  properly (name/message/stack) instead of `JSON.stringify`-ing to `{}`.
  Wired into the money-critical paths that most needed it: `onJobResult`'s
  settlement failures, the webhook handler, verification-group and
  tiebreaker settlement, and `index.js`'s four periodic sweeps -- not a
  wholesale rewrite of every `console.log` in the codebase, since that
  would be a large, high-risk diff for comparatively little value over
  targeting the sites that were already explicitly commented "money must
  not silently fail" or "the row a human needs to look at". A request-id
  middleware (`x-request-id`, generated or passed through from an upstream
  proxy) tags every log line touched by one request and echoes back as a
  response header, so concurrent requests' log lines can be told apart.

  `observability/metrics.js` uses `prom-client` (the long-standing
  official Node.js client, kept over its brand-new, weeks-old, pre-1.0
  successor `@prometheus-io/client` for the same reason this project
  avoids other unproven dependencies) to expose real Node.js process
  metrics plus five business counters/histograms incremented at exactly
  the call sites that already decide the outcome they count:
  reservations created, reservations settled (by outcome), jobs submitted
  (by whether verification was requested), dispute tiebreakers resolved
  (by verdict), and refund retries exhausted. `GET /metrics` reuses
  `requireAdminToken` -- Prometheus's own `bearer_token` scrape option
  authenticates against it like any other client, and route-level traffic
  shape is real operational detail, not something to leave unauthenticated
  by default. The HTTP metrics middleware labels by Express's matched
  ROUTE PATTERN (`/reservations/:id`), never the literal URL -- labeling
  by URL would create one label series per UUID ever generated, a
  textbook way to take down a real Prometheus server with unbounded
  cardinality.

  Tested at the unit level (7 logger tests: level filtering, Error
  serialization, child-field inheritance) and via real HTTP integration
  (7 metrics tests) proving `/metrics` is gated exactly like
  `/admin/ops-summary`, that a route with a UUID param is labeled by
  pattern not literal URL, and -- using a real signed-receipt reservation
  flow, not a mock -- that `nodeva_reservations_created_total` reads 0
  for an attempt that never actually created a row and exactly 1 once one
  genuinely was. Verified live against a real running instance: a real
  structured JSON startup log line, a real `x-request-id` response
  header, and real Prometheus exposition text (including default Node.js
  process metrics) served only with the correct `ADMIN_TOKEN`. Backend
  suite is now 260 tests.

- **Phase 2 P2P discovery: rendezvous-style, for verification pairs.** The
  master brief phases this in deliberately late ("Phase 1 doesn't need
  libp2p, and shouldn't have it"); this is the first real slice, scoped to
  the one place in this codebase two nodes ever have an actual reason to
  talk to each other: a duplicate-execution verification pairing
  (jobs/verification.js). `ws/hub.js#introducePeers` sends each node a
  `PEER_INFO` about the other -- identity (public key) plus a dialable
  address -- but the address is the platform's own OBSERVED remote address
  for that node's existing socket, never anything the node claims about
  itself (a node lying about its own port can only make itself undialable,
  never redirect a peer at a third party). This is push-only: a node cannot
  look up an arbitrary other node_id, which would leak provider network
  topology to anyone who asked. On the worker side (`peer.py`), an opt-in
  local listener accepts direct connections and requires the connecting
  node to sign a nonce with the SAME Ed25519 key already registered with
  the platform -- and then proves its own identity back, mutually -- before
  answering anything. Nothing auto-connects: introduction and dialing are
  deliberately separate, since what a direct channel is actually used FOR
  is a decision for whoever wants it, not this module.

  HONEST LIMIT, unchanged from before this work: this is not NAT traversal.
  A node behind a typical residential/CGNAT setup with no port forwarding
  still cannot accept a direct inbound connection, for the same reason the
  platform itself never could. Real NAT traversal needs STUN/TURN-style
  relays and hole punching; this only solves discovery and direct
  connection for nodes that are actually reachable (public IP,
  port-forwarded, or the same network).

  Tested with 11 Node tests (`peerDiscovery.test.js`'s Hub-level unit tests,
  `peerDiscovery-integration.test.js`'s real-HTTP-and-real-Postgres proof
  that submitting a `verify_against_reservation_id` job genuinely triggers
  an introduction) and 12 pytest tests (`test_peer.py`'s real localhost TCP
  handshakes -- happy path, an impostor with the wrong private key rejected,
  a connector never introduced rejected, concurrent connections) plus 5 new
  `test_link.py` tests for the worker-side wiring. Caught one real bug live:
  a `PeerServer` bound only to `0.0.0.0` (IPv4) silently refused every
  connection on a dual-stack machine, because the platform's own observed
  loopback address is `::1` (IPv6) -- fixed by binding the SAME advertised
  port on both an IPv4 and an IPv6 listener. Verified live end-to-end via
  `scripts/p2p_demo.sh`: a real backend, two independent real Python worker
  processes each running its own TCP peer listener, a real Postgres-backed
  verification pairing, and a real mutually-authenticated direct socket
  between the two worker processes carrying a real ping/pong -- all without
  the two workers ever being told about each other except through the
  platform's one-time introduction. Backend suite is now 267 tests; worker
  suite is now 59 tests (44 passing, 15 skipped without a live GPU/network
  dependency).

- **Alerting on the metrics that already existed.** `/metrics` has been
  scrapeable since the structured-logging work, but nothing was consuming
  it -- an operator had to remember to look. Adds two Gauges
  (`observability/backlog.js`): `nodeva_refund_retries_pending` (labeled by
  status) and `nodeva_disputes_awaiting_tiebreak`, refreshed every 30s by a
  new periodic sweep in `index.js`, reusing the EXACT queries
  `GET /admin/ops-summary` already runs so the two can never quietly drift
  apart. A gauge, not a counter -- these answer "how bad is it right now",
  which a monotonically-increasing counter structurally cannot.

  `alerting/` holds real Prometheus config (`prometheus.yml`) and real
  alert rules (`alert_rules.yml`): `NodevaBackendDown`, an immediate
  `NodevaRefundRetriesExhausted` (any increase at all -- even one is a real
  user owed real money), `NodevaRefundRetriesBacklogGrowing` and
  `NodevaDisputesAwaitingTiebreakBacklog` (sustained backlog, not a
  one-time blip), and `NodevaHighServerErrorRate` off the HTTP metrics that
  already existed. `alertmanager.yml` routes all of them to a webhook.
  Both services are wired into `docker-compose.yml` behind an
  `observability` compose profile -- off by default, the same posture as
  `redis` before `clusterRelay.js` needed it; opt in with
  `docker compose --profile observability up -d prometheus alertmanager`.

  Caught two real bugs live, both through `scripts/alerting_demo.sh` (a
  real backend, a real Prometheus container, a real Alertmanager container,
  and a real webhook receiver -- not a config file nobody had ever actually
  loaded):
  1. The backlog gauge tests (`backend/test/backlog.test.js`) initially
     asserted absolute counts against this project's shared, long-lived dev
     Postgres, which already carried rows from every earlier test run this
     session -- failed with `8 !== 1` the first time it ran after
     `refunds.test.js` had left rows behind. Fixed by asserting deltas
     (before vs. after this test's own action) instead, the same shape
     every other test file in this suite that shares that database already
     has to use.
  2. `requireAdminToken` (`auth/adminToken.js`) only ever checked the bare
     `x-admin-token` header -- but Prometheus's own `bearer_token` scrape
     option (what `alerting/prometheus.yml` actually uses) sends a standard
     `Authorization: Bearer <token>` header, which this middleware had
     never looked at. A real Prometheus container scraping a real running
     backend got a real 404 on every attempt until this was fixed to accept
     either header shape. The `/metrics` file comment already claimed
     Prometheus's bearer_token "authenticates against it like any other
     client" -- that claim was aspirational, not true, until this fix made
     it true.

  6 new backlog.test.js tests, 4 new adminToken.test.js tests. Backend
  suite is now 276 tests. Verified live end-to-end via
  `scripts/alerting_demo.sh`: killed a real backend process and watched a
  real `NodevaBackendDown` alert travel Prometheus -> Alertmanager ->
  webhook, landing a real JSON payload at the receiver.

- **Log aggregation: the structured logs actually go somewhere now.**
  `observability/logger.js`'s JSON lines have gone to stdout/stderr only
  since the structured-logging work -- real for local dev, useless the
  moment a process restarts or runs on a different box. Adds
  `observability/lokiSink.js`, an optional Grafana Loki push-API client
  (batched, flushed on a timer, using the platform's built-in `fetch`
  rather than a new HTTP dependency -- the same stdlib-first reasoning as
  `worker/hardware.py`'s nvidia-smi-over-NVML-binding choice). Off by
  default: unset `LOKI_URL` and every line still goes only to
  stdout/stderr, byte-identical to before this existed. Wired into
  `logger.js`'s single `write()` function, so every existing call site
  ships automatically with no per-call-site change.

  A failed push (Loki down, network blip) calls `onError` and is DROPPED,
  not retried -- logs are a best-effort observability signal, not the
  durable record `payments/refunds.js`'s retry queue exists for, and a
  logging feature must never become a new way for the backend itself to
  fail. `docker-compose.yml` gains a `loki` service under the same
  `observability` profile as prometheus/alertmanager -- the stock image's
  baked-in default config is enough for local dev, no mounted config file
  needed.

  7 new unit tests against a fake `fetch` (batching, the maxBatch
  auto-flush, a non-ok response, and a thrown network exception, all
  proven not to crash the caller). Backend suite is now 283 tests. Verified
  live via `scripts/log_aggregation_demo.sh`: a real backend process (real
  `LOKI_URL`) shipped a real log line -- triggered by a deliberately
  malformed JSON request body reaching the real top-level error handler,
  carrying a unique marker in a custom `x-request-id` header -- and that
  exact line was queried back out of a real Loki container afterward.

- **Backup and restore, with the gaps written down instead of assumed
  away.** `scripts/db_backup.sh` (a real `pg_dump -Fc`) and
  `scripts/db_restore.sh` (drop-and-`pg_restore`, asks for explicit
  confirmation unless passed `-y` -- this is one of the more dangerous
  commands in the repo) are the first pieces of an actual DR story. See
  `docs/backup-restore.md` for the full runbook and, more importantly, the
  HONEST LIMIT section: this backs up to a local file, which does not
  survive the disk failure DR actually exists for, has no schedule, no
  retention policy, and no point-in-time recovery (WAL archiving). Writing
  that down now is better than someone discovering it during an actual
  incident.

  Verified live via `scripts/backup_restore_demo.sh`: real data created
  through the real HTTP API (a real user, provider, node), backed up,
  the schema genuinely DROPPED (not just some rows deleted) to simulate a
  real disaster, restored, and the exact same rows confirmed back --
  checked both directly in Postgres and by reading them back out through
  `GET /providers/me/dashboard` on the same, unrestarted backend
  connection pool, which is the check that actually matters (a database
  being queryable and an application correctly serving requests off it are
  different claims).

- **Secrets rotation for JWT_SECRET and ADMIN_TOKEN.** Before this, either
  secret was a single env var with no successor: rotating `JWT_SECRET`
  logged out every existing session the instant a new process started,
  and rotating `ADMIN_TOKEN` broke Prometheus's scrape (and any dashboard
  holding the old value) until every holder was updated in the same
  instant. Adds `JWT_SECRET_PREVIOUS` / `ADMIN_TOKEN_PREVIOUS` --
  signing always uses the single current secret, but verification accepts
  the current one plus whatever is listed as previous (comma-separated).
  Deliberately asymmetric: a new token always moves forward, but
  verification looks backward for as long as the `_PREVIOUS` variable
  stays set, so a two-deploy rotation (set both -> wait -> remove the
  previous one) actually completes instead of rotating forever. See
  `docs/secrets-rotation.md` for the full runbook, including what this
  does NOT do (no automated rotation, no leak detection -- both are manual,
  human-triggered).

  9 new auth.test.js tests (array-of-secrets verification, the
  requireJwtVerificationSecrets parsing, a full sign-with-old/verify-mid-
  rotation/sign-with-new round trip) and 5 new adminToken.test.js tests.
  Backend suite is now 293 tests. Verified live via
  `scripts/secrets_rotation_demo.sh`: three real, separate backend
  PROCESSES in sequence (pre-rotation, mid-rotation with both secrets, and
  post-rotation with the old ones removed) -- a real JWT issued by the
  FIRST process still authenticates against the THIRD, and the retired
  secret genuinely stops working once the rotation is declared complete,
  for both JWT_SECRET and ADMIN_TOKEN.

- **Horizontal scaling, actually validated under concurrency.**
  `ws/clusterRelay.js` (cross-instance Hub routing over Redis) has existed
  since earlier in this project and been unit-tested with fake sockets,
  but never run as more than one real OS process at a time. Adds
  `scripts/scale_demo.sh`: THREE real, independent backend processes
  sharing one real Postgres and one real Redis, one real worker connected
  to only ONE of the three, and a real buyer firing 9 concurrent booking
  attempts for the identical slot round-robined across all three
  instances. Instances that don't hold the worker's live socket can only
  reach it by relaying the request over Redis -- this is the actual
  property under test, not raw throughput (a benchmark run wasn't the
  point; a race condition in the relay's request/reply correlation under
  real concurrent cross-process traffic was).

  Verified live: exactly 1 of the 9 concurrent cross-instance attempts for
  the same slot succeeded (the GiST exclusion constraint's own guarantee,
  now proven to survive being routed through 3 separate processes instead
  of one), confirmed both via the HTTP responses and by counting the
  actual row in Postgres afterward, and a separate batch of 6
  non-overlapping bookings spread across all 3 instances all succeeded
  concurrently with no corruption. No source changes were needed --
  clusterRelay.js's existing design held up under a real multi-process
  test it had not previously been run against.

- **Real-browser E2E tests, and a documentation pass.** Every prior
  frontend test mocked `../api`; nothing had ever driven the actual
  rendered UI in a real browser against a real backend. Adds `e2e/`
  (Playwright + real Chromium) and `e2e/run_e2e.sh`, which boots a real
  Postgres, backend, and Python worker, starts the real Vite dev server,
  and runs the browser through the full golden path -- sign up, search,
  reserve, confirm & pay (no live gateway configured), submit a job, and
  wait for a REAL Docker container's real stdout to render in the page.

  This immediately caught a real, live bug that no mocked component test
  could have: `SearchForm.jsx`'s default search window was computed with
  `toISOString()` (always UTC) but fed into an `<input
  type="datetime-local">`, which both displays AND parses its value as
  LOCAL time. On this machine (IST, UTC+5:30) that silently shifted the
  default window by 5.5 hours, landing the search request BEFORE the
  seeded node's availability even started -- the golden-path test failed
  with a real, correct "no provider matches" result before any fix
  existed. Fixed by formatting from local date getters instead; added
  `frontend/src/components/SearchForm.test.jsx` as a fast-running
  regression test, confirmed (by re-running it against the pre-fix code)
  that it actually catches the bug. Frontend suite: 32 unit tests + 3 real
  E2E tests.

  Also adds `docs/architecture.md` (a component diagram and the request
  flows for booking/payment, verification/dispute, and P2P discovery) and
  `CONTRIBUTING.md` (dev setup, what this project expects of a change --
  real dependencies over mocks, illustrative thresholds labeled as such,
  honest gaps written down, no abstraction ahead of a real need -- and a
  table of every live-verification script and what it proves).

  On tightening the illustrative thresholds (`DEFAULT_VERIFICATION_THRESHOLDS`,
  the alert thresholds in `alerting/alert_rules.yml`) with real usage data:
  this project has no real production traffic to point at, so doing that
  honestly isn't possible yet -- manufacturing a number to look researched
  would be exactly the kind of dishonesty this README argues against
  elsewhere. `scripts/scheduler_simulation.js`'s backtest against
  simulated data remains the only threshold-tuning work with any argument
  behind it; the rest stay labeled illustrative, as `CONTRIBUTING.md` now
  says explicitly to expect from this codebase until real data exists.

## Running

```bash
# schema
docker compose up -d postgres
for f in backend/migrations/*.sql; do
  docker compose exec -T postgres psql -U nodeva -d nodeva < "$f"
done

# backend tests (172) -- JWT_SECRET only needed by tests that build the full
# app (server.js); the unit test files don't call createApp() so most pass
# without it, but set it anyway to be safe. Several suites (reconciler,
# reputation-integration, dashboard, payment-flow, account-recovery)
# additionally need a reachable Postgres (docker compose up -d postgres) and
# skip cleanly if there isn't one. email.test.js needs network access to
# ethereal.email (a live call, no credentials of ours) and skips cleanly
# without it. RAZORPAY_KEY_ID/SECRET and SMTP_HOST/PORT/USER/PASS are
# deliberately left UNSET here -- see docs/payment-architecture.md and
# src/auth/email.js for why, and what runs instead of a real send.
export JWT_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
cd backend && node --test test/*.test.js

# worker tests (41)
python3 -m venv .venv && .venv/bin/pip install -r worker/requirements-dev.txt
.venv/bin/pip install websockets
.venv/bin/python -m pytest worker/tests -q

# executor tests against a real container (needs docker; pulls alpine:3.20 once)
.venv/bin/python -m pytest worker/tests/test_executor.py -q

# full network integration demo, including a real sandboxed job (needs docker)
./scripts/e2e_demo.sh

# frontend unit/component tests (32, mocked ../api)
cd frontend && npm install && npm test

# frontend dev server (needs the backend + a worker running -- see
# scripts/e2e_demo.sh for how to start one by hand, or just run that
# script and query the API it leaves in place while it's mid-run)
npm run dev

# frontend E2E: real Chromium, real backend, real worker, real Docker
# container -- see e2e/run_e2e.sh's own header for exactly what this
# proves beyond the mocked component tests above
npx playwright install chromium   # once
./e2e/run_e2e.sh
```

The signature fixtures shared by both suites are regenerated with
`.venv/bin/python worker/tools/gen_interop_fixture.py`.

See `docs/architecture.md` for a component diagram and the main request
flows, `CONTRIBUTING.md` for dev setup and what this project expects
of a change, and `docs/deployment.md` for actually putting this somewhere
real (a `render.yaml` Blueprint is included) -- including what does and
does not get centrally deployed (the worker deliberately doesn't).

### FAQ question delivery

Set `SUPPORT_EMAIL` to the inbox that should receive FAQ questions. On Render
Free, follow the [HTTPS email setup](docs/deployment.md#faq-email-on-render-free).
For SMTP, configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASS`, plus
`SMTP_FROM` if your provider requires a verified sender address. Restart the
backend after updating its environment. Replies go to the email supplied on
the form.
