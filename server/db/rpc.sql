-- Atomic PostgreSQL RPC Functions (compatible with both local PostgreSQL/PGlite and Supabase RPC)

CREATE OR REPLACE FUNCTION generate_next_student_code()
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  seq_val BIGINT;
BEGIN
  seq_val := nextval('student_code_seq');
  RETURN 'ES-' || TO_CHAR(NOW(), 'YYYY') || '-' || LPAD(seq_val::TEXT, 5, '0');
END;
$$;

CREATE OR REPLACE FUNCTION generate_next_receipt_number()
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  seq_val BIGINT;
BEGIN
  seq_val := nextval('receipt_number_seq');
  RETURN 'RCP-' || TO_CHAR(NOW(), 'YYYYMM') || '-' || LPAD(seq_val::TEXT, 6, '0');
END;
$$;

CREATE OR REPLACE FUNCTION confirm_payment_rpc(
  p_payment_id INTEGER,
  p_confirmed_by INTEGER
)
RETURNS TABLE (
  payment_id INTEGER,
  receipt_number TEXT,
  student_id INTEGER,
  new_status TEXT
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_pay payments%ROWTYPE;
  v_receipt TEXT;
BEGIN
  SELECT * INTO v_pay FROM payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'الدفعة غير موجودة';
  END IF;
  IF v_pay.status <> 'pending' THEN
    RAISE EXCEPTION 'لا يمكن تأكيد دفعة حالتها الحالية: %', v_pay.status;
  END IF;

  v_receipt := generate_next_receipt_number();

  UPDATE payments
  SET status = 'confirmed',
      confirmed_by = p_confirmed_by,
      confirmed_at = NOW(),
      receipt_number = v_receipt
  WHERE id = p_payment_id;

  RETURN QUERY SELECT p_payment_id, v_receipt, v_pay.student_id, 'confirmed'::TEXT;
END;
$$;

CREATE OR REPLACE FUNCTION reverse_payment_rpc(
  p_payment_id INTEGER,
  p_reversed_by INTEGER,
  p_reason TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_pay payments%ROWTYPE;
  v_reversal_id INTEGER;
  v_net_due NUMERIC(14,2);
  v_acc_status TEXT;
  v_confirmed_paid NUMERIC(14,2);
BEGIN
  IF p_reason IS NULL OR LENGTH(TRIM(p_reason)) < 3 THEN
    RAISE EXCEPTION 'يجب ذكر سبب واضح لعكس القيد المالي';
  END IF;

  SELECT * INTO v_pay FROM payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'الدفعة غير موجودة';
  END IF;
  IF v_pay.status <> 'confirmed' THEN
    RAISE EXCEPTION 'يمكن عكس الدفعات المؤكدة فقط';
  END IF;

  IF v_pay.fee_account_id IS NOT NULL THEN
    SELECT net_total_due, status
    INTO v_net_due, v_acc_status
    FROM student_fee_accounts
    WHERE id = v_pay.fee_account_id
    FOR UPDATE;
  END IF;

  UPDATE payments SET status = 'reversed' WHERE id = p_payment_id;

  INSERT INTO payment_reversals (
    payment_id, fee_account_id, reversed_amount, currency_code, reason, reversed_by
  )
  VALUES (
    v_pay.id, v_pay.fee_account_id, v_pay.account_amount, v_pay.account_currency, TRIM(p_reason), p_reversed_by
  )
  RETURNING id INTO v_reversal_id;

  IF v_pay.fee_account_id IS NOT NULL AND v_acc_status IS DISTINCT FROM 'archived' THEN
    SELECT COALESCE(SUM(account_amount), 0)
    INTO v_confirmed_paid
    FROM payments
    WHERE fee_account_id = v_pay.fee_account_id AND status = 'confirmed';

    UPDATE student_fee_accounts
    SET status = CASE
      WHEN v_confirmed_paid >= v_net_due - 0.01 THEN 'settled'
      ELSE 'open'
    END
    WHERE id = v_pay.fee_account_id;
  END IF;

  RETURN v_reversal_id;
END;
$$;
