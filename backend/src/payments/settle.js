// Settlement math. All amounts are integer paise.
//
// Two rules that are not negotiable:
//   1. No floats. 0.1 + 0.2 problems in a ledger become audit findings.
//   2. Splits must be exact: provider + platform === total, always. We give the
//      provider the floor and the platform the remainder, so rounding dust
//      lands on the platform rather than being invented or destroyed.

export const PLATFORM_FEE_BPS = 1000; // 10.00% in basis points

export function split(totalPaise, feeBps = PLATFORM_FEE_BPS) {
  if (!Number.isInteger(totalPaise) || totalPaise < 0) {
    throw new Error(`totalPaise must be a non-negative integer, got ${totalPaise}`);
  }
  const platform = Math.ceil((totalPaise * feeBps) / 10000);
  const provider = totalPaise - platform;
  return { provider, platform, total: totalPaise };
}

// Quote the entire reserved window up front. A completed job can earn a
// partial refund based on its measured runtime.
export function quote(pricePaiseHr, startsAt, endsAt) {
  const seconds = Math.round((endsAt - startsAt) / 1000);
  if (seconds <= 0) throw new Error('reservation window must be positive');
  // Round up to the minute — sub-minute slivers are not worth metering and
  // rounding down lets a user shave the provider.
  const minutes = Math.ceil(seconds / 60);
  return Math.ceil((pricePaiseHr * minutes) / 60);
}

// Billing when the USER's workload failed (bad code, missing dependency).
// The provider held and powered the GPU, so they are paid for what ran — but
// capped at the quote, and with a floor so a job that dies in 2 seconds does
// not bill zero while still having occupied the slot.
export function meteredCharge(quotedPaise, pricePaiseHr, computeSeconds, {
  minimumMinutes = 5,
} = {}) {
  const billableMinutes = Math.max(
    minimumMinutes,
    Math.ceil(computeSeconds / 60),
  );
  const metered = Math.ceil((pricePaiseHr * billableMinutes) / 60);
  return Math.min(metered, quotedPaise);
}

// The platform fee is based on metered compute. A renter who ends early
// pays it from the unused balance, capped by that balance.
export function sessionShares(quotedPaise, usagePaise, renterEndedEarly) {
  const { platform, provider } = split(usagePaise);
  if (renterEndedEarly) {
    const charged = usagePaise + Math.min(platform, quotedPaise - usagePaise);
    return { charged, provider: usagePaise, refund: quotedPaise - charged };
  }
  return { charged: usagePaise, provider, refund: quotedPaise - usagePaise };
}

export function sessionUsageCharge(reservation, seconds, failed) {
  return meteredCharge(reservation.quoted_paise, reservation.price_paise_hr, seconds,
    { minimumMinutes: failed ? 5 : 0 });
}

// Claim due earnings and post both sides of the transfer in one statement.
// A rollback restores the claim. Concurrent sweeps skip locked reservations.
export async function releaseProviderEarnings(pool, reservationId = null) {
  const result = await pool.query(
    `WITH due AS (
       SELECT reservation_id FROM provider_earnings
        WHERE released_at IS NULL AND release_at <= statement_timestamp()
          AND ($1::uuid IS NULL OR reservation_id=$1)
        ORDER BY release_at, reservation_id LIMIT 100 FOR UPDATE SKIP LOCKED
     ), released AS (
       UPDATE provider_earnings SET released_at=statement_timestamp()
        WHERE reservation_id IN (SELECT reservation_id FROM due)
        RETURNING reservation_id, provider_id, charge_paise, provider_paise
     ), transfers AS (
       INSERT INTO ledger_transactions (kind, reservation_id, idempotency_key)
       SELECT 'release_earnings', reservation_id, 'release-earnings-' || reservation_id FROM released
       RETURNING txn_id, reservation_id
     )
     INSERT INTO ledger_entries (txn_id, account_id, amount_paise)
     SELECT t.txn_id, a.account_id, movement.amount
       FROM transfers t JOIN released e USING (reservation_id)
       JOIN reservations r USING (reservation_id)
       CROSS JOIN LATERAL (VALUES
         ('user_escrow', r.user_id, NULL::uuid, -e.charge_paise),
         ('provider_balance', NULL::uuid, e.provider_id, e.provider_paise),
         ('platform_revenue', NULL::uuid, NULL::uuid, e.charge_paise-e.provider_paise)
       ) AS movement(kind, user_id, provider_id, amount)
       JOIN ledger_accounts a ON a.kind=movement.kind
         AND a.owner_user_id IS NOT DISTINCT FROM movement.user_id
         AND a.owner_provider_id IS NOT DISTINCT FROM movement.provider_id
       WHERE movement.amount <> 0`, [reservationId]);
  return result.rowCount;
}
