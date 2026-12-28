export function isDashboardAdmin(userId) {
  return (process.env.ADMIN_DASHBOARD_USER_IDS ?? '').split(',')
    .some(id => id.trim() === userId);
}

function pageOffset(query) {
  const page = Number(query.page ?? 1);
  return Number.isInteger(page) && page > 0 && page <= 100000 ? (page - 1) * 50 : null;
}

const handleReport = (report) => (req, res, next) => report(req, res).catch(next);

const capturedPayment = `COALESCE(r.captured_payment_id, (
  SELECT paid.payment_id FROM payments paid
   WHERE paid.reservation_id=r.reservation_id AND paid.status IN ('captured','refunded')
   ORDER BY (paid.status='captured') DESC, paid.created_at, paid.payment_id LIMIT 1
))`;

export function requireDashboardAdmin(req, res, next) {
  if (!isDashboardAdmin(req.userId)) return res.status(403).json({ error: 'admin_access_required' });
  next();
}

export function registerAdminReports(app, pool, auth) {
  app.use('/admin/dashboard', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, auth, requireDashboardAdmin);

  app.get('/admin/dashboard/sign-ins', handleReport(async (req, res) => {
    const offset = pageOffset(req.query);
    if (offset === null) return res.status(400).json({ error: 'invalid_page' });
    const { rows } = await pool.query(
      `SELECT e.sign_in_id, e.occurred_at, e.event, u.user_id, u.display_name, u.email
         FROM account_sign_ins e JOIN users u USING (user_id)
        ORDER BY e.occurred_at DESC, e.sign_in_id DESC LIMIT 51 OFFSET $1`, [offset]);
    res.json({ rows: rows.slice(0, 50), has_more: rows.length > 50 });
  }));

  app.get('/admin/dashboard/payments', handleReport(async (req, res) => {
    const offset = pageOffset(req.query);
    const source = req.query.source ?? 'razorpay';
    if (offset === null || !['razorpay', 'none'].includes(source)) {
      return res.status(400).json({ error: 'invalid_filter' });
    }
    // Show payment attempts individually, but attribute each booking's
    // ledger split once. A payment refunded during checkout has no earnings.
    const { rows } = await pool.query(
      `SELECT p.payment_id, p.reservation_id, p.created_at, p.status, p.amount_paise,
              payer.display_name AS renter_name, payer.email AS renter_email,
              recipient.display_name AS provider_name, recipient.email AS provider_email,
              r.status AS booking_status,
              CASE WHEN m.entries > 0 THEN (COALESCE(m.provider_paise, 0) + COALESCE(m.fee_paise, 0))::bigint
                   WHEN p.status='refunded' THEN 0 END AS charged_paise,
              COALESCE(m.provider_paise, 0)::bigint AS provider_paise,
              COALESCE(m.fee_paise, 0)::bigint AS fee_paise,
              COALESCE(rr.amount_paise, m.refund_paise,
                CASE WHEN p.status='refunded' AND m.entries=0 THEN p.amount_paise END, 0)::bigint AS refund_paise,
              rr.status AS refund_request_status
         FROM payments p JOIN users payer ON payer.user_id=p.user_id
         LEFT JOIN reservations r ON r.reservation_id=p.reservation_id
         LEFT JOIN compute_nodes n ON n.node_id=r.node_id
         LEFT JOIN providers pr ON pr.provider_id=n.provider_id
         LEFT JOIN users recipient ON recipient.user_id=pr.user_id
         LEFT JOIN refund_retries rr ON rr.payment_id=p.payment_id
         LEFT JOIN LATERAL (
           SELECT count(*) AS entries,
                  sum(e.amount_paise) FILTER (WHERE a.kind='provider_balance') AS provider_paise,
                  sum(e.amount_paise) FILTER (WHERE a.kind='platform_revenue') AS fee_paise,
                  sum(e.amount_paise) FILTER (WHERE a.kind='refunds') AS refund_paise
             FROM ledger_transactions t JOIN ledger_entries e USING (txn_id)
             JOIN ledger_accounts a USING (account_id)
            WHERE t.reservation_id=r.reservation_id AND t.kind IN ('settle','release_earnings')
              AND p.payment_id=${capturedPayment}
         ) m ON true
         WHERE p.gateway=$1
         ORDER BY p.created_at DESC, p.payment_id DESC LIMIT 51 OFFSET $2`, [source, offset]);
    res.json({ rows: rows.slice(0, 50), has_more: rows.length > 50 });
  }));

  app.get('/admin/dashboard/earnings', handleReport(async (req, res) => {
    const offset = pageOffset(req.query);
    const source = req.query.source ?? 'razorpay';
    if (offset === null || !['razorpay', 'none'].includes(source)) {
      return res.status(400).json({ error: 'invalid_filter' });
    }
    const { rows } = await pool.query(
      `WITH fees AS (
         SELECT p.payment_id, p.reservation_id, p.amount_paise, payer.display_name AS renter_name,
                max(e.created_at) AS credited_at, sum(e.amount_paise)::bigint AS fee_paise
           FROM ledger_entries e JOIN ledger_transactions t USING (txn_id)
           JOIN ledger_accounts a USING (account_id)
           JOIN reservations r ON r.reservation_id=t.reservation_id
           JOIN payments p ON p.payment_id=${capturedPayment}
           JOIN users payer ON payer.user_id=p.user_id
          WHERE a.kind='platform_revenue' AND t.kind IN ('settle','release_earnings') AND p.gateway=$1
          GROUP BY p.payment_id, payer.display_name
       ), totals AS (
         SELECT COALESCE(sum(fee_paise), 0)::bigint AS total_paise FROM fees
       ), page AS (
         SELECT * FROM fees ORDER BY credited_at DESC, payment_id DESC LIMIT 51 OFFSET $2
       )
       SELECT totals.total_paise, page.* FROM totals LEFT JOIN page ON true
        ORDER BY page.credited_at DESC, page.payment_id DESC`, [source, offset]);
    const totalPaise = rows[0].total_paise;
    const entries = rows.filter(row => row.payment_id !== null)
      .map(({ total_paise, ...row }) => row);
    res.json({ total_paise: totalPaise, rows: entries.slice(0, 50), has_more: entries.length > 50 });
  }));
}
