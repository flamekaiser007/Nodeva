CREATE TABLE account_sign_ins (
    sign_in_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    event TEXT NOT NULL CHECK (event IN ('signup', 'login', 'admin_login')),
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX account_sign_ins_recent ON account_sign_ins (occurred_at DESC, sign_in_id DESC);
ALTER TABLE reservations ADD COLUMN captured_payment_id UUID REFERENCES payments(payment_id);
CREATE INDEX payments_recent ON payments (created_at DESC, payment_id DESC);
CREATE INDEX ledger_transactions_by_reservation ON ledger_transactions (reservation_id, kind);
