const PAGE_SIZE = 20;

const earnings = `
  SELECT e.entry_id::text AS id, t.reservation_id, e.created_at AS recorded_at,
         e.amount_paise, p.gateway AS payment_source
    FROM providers pr
    JOIN ledger_accounts a ON a.owner_provider_id=pr.provider_id AND a.kind='provider_balance'
    JOIN ledger_entries e ON e.account_id=a.account_id AND e.amount_paise > 0
    JOIN ledger_transactions t ON t.txn_id=e.txn_id AND t.kind IN ('settle','release_earnings')
    JOIN reservations r ON r.reservation_id=t.reservation_id
    LEFT JOIN LATERAL (
      SELECT gateway FROM payments
       WHERE reservation_id=r.reservation_id AND status IN ('captured','refunded')
       ORDER BY (payment_id IS NOT DISTINCT FROM r.captured_payment_id) DESC,
                (status='captured') DESC, created_at, payment_id LIMIT 1
    ) p ON true
   WHERE pr.user_id=$1`;

const refunds = `
  WITH settled AS (
    SELECT r.reservation_id, p.payment_id, p.gateway, p.status AS payment_status,
           sum(e.amount_paise)::bigint AS amount_paise, max(e.created_at) AS recorded_at
      FROM reservations r
      JOIN ledger_transactions t ON t.reservation_id=r.reservation_id AND t.kind='settle'
      JOIN ledger_entries e ON e.txn_id=t.txn_id AND e.amount_paise > 0
      JOIN ledger_accounts a ON a.account_id=e.account_id AND a.kind='refunds'
      LEFT JOIN LATERAL (
        SELECT payment_id, gateway, status FROM payments
         WHERE reservation_id=r.reservation_id AND user_id=$1 AND status IN ('captured','refunded')
         ORDER BY (payment_id IS NOT DISTINCT FROM r.captured_payment_id) DESC,
                  (status='captured') DESC, created_at, payment_id LIMIT 1
      ) p ON true
     WHERE r.user_id=$1
     GROUP BY r.reservation_id, p.payment_id, p.gateway, p.status
  )
  SELECT s.reservation_id::text AS id, s.reservation_id, s.recorded_at,
         COALESCE(rr.amount_paise,s.amount_paise) AS amount_paise, s.gateway AS payment_source,
         CASE WHEN s.gateway IS DISTINCT FROM 'razorpay' THEN 'ledger_credit'
              WHEN s.payment_status='refunded' THEN 'refunded'
              WHEN rr.status='exhausted' THEN 'needs_review'
              ELSE 'pending' END AS status
    FROM settled s LEFT JOIN refund_retries rr ON rr.payment_id=s.payment_id
  UNION ALL
  SELECT p.payment_id::text AS id, p.reservation_id, COALESCE(rr.created_at,p.created_at) AS recorded_at,
         COALESCE(rr.amount_paise,p.amount_paise), p.gateway,
         CASE WHEN p.gateway='none' THEN 'ledger_credit'
              WHEN p.status='refunded' THEN 'refunded'
              WHEN rr.status='exhausted' THEN 'needs_review'
              ELSE 'pending' END
    FROM payments p LEFT JOIN refund_retries rr ON rr.payment_id=p.payment_id
   WHERE p.user_id=$1 AND (p.status='refunded' OR rr.payment_id IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM settled s WHERE s.payment_id=p.payment_id)`;

export function registerBilling(app, pool, auth) {
  app.get('/billing', auth, async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const { kind } = req.query;
    const page = Number(req.query.page ?? 1);
    if (!['earnings', 'refunds'].includes(kind) || !Number.isInteger(page) || page < 1 || page > 100000) {
      return res.status(400).json({ error: 'invalid_billing_filter' });
    }

    try {
      const query = kind === 'earnings' ? earnings : refunds;
      const { rows } = await pool.query(
        `${query} ORDER BY recorded_at DESC, id DESC LIMIT ${PAGE_SIZE + 1} OFFSET $2`,
        [req.userId, (page - 1) * PAGE_SIZE],
      );
      res.json({ rows: rows.slice(0, PAGE_SIZE), has_more: rows.length > PAGE_SIZE });
    } catch (error) { next(error); }
  });
}
