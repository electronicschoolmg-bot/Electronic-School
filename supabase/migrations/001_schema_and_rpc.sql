-- Supabase Free Migration 001: Complete Normalized Schema + Atomic RPC Functions
-- Run inside Supabase SQL Editor when provisioning a free Supabase PostgreSQL project.

CREATE SEQUENCE IF NOT EXISTS student_code_seq START 1001;
CREATE SEQUENCE IF NOT EXISTS receipt_number_seq START 10001;

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  auth_uid UUID UNIQUE,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('super_admin', 'accountant', 'academic_supervisor', 'admin_employee')),
  permissions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  password_hash TEXT NOT NULL,
  totp_secret TEXT,
  totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bootstrap_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token_hash TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  consumed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS guardians (
  id SERIAL PRIMARY KEY,
  auth_uid UUID UNIQUE,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  alt_phone TEXT,
  relation TEXT NOT NULL DEFAULT 'ولي أمر',
  password_hash TEXT NOT NULL,
  must_change_password BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('staff', 'guardian')),
  account_id INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS security_rate_limits (
  scope_key TEXT PRIMARY KEY,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  actor_kind TEXT NOT NULL,
  actor_id INTEGER,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  before_json JSONB,
  after_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS academic_years (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  start_date DATE NOT NULL,
  end_date DATE,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  is_closed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS school_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  official_name_ar TEXT NOT NULL,
  institutional_identity_ar TEXT NOT NULL,
  english_name TEXT NOT NULL,
  responsible_person TEXT NOT NULL,
  website_url TEXT NOT NULL,
  telegram_bot_url TEXT NOT NULL,
  accreditation_text TEXT NOT NULL,
  slogans_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  default_currency TEXT NOT NULL DEFAULT 'SDG',
  active_academic_year_id INTEGER REFERENCES academic_years(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS educational_stages (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name_ar TEXT NOT NULL,
  sort_order INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS grades (
  id SERIAL PRIMARY KEY,
  stage_id INTEGER NOT NULL REFERENCES educational_stages(id) ON DELETE RESTRICT,
  grade_number INTEGER NOT NULL,
  name_ar TEXT NOT NULL,
  curriculum_note TEXT NOT NULL DEFAULT 'المنهج السوداني الجديد',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE(stage_id, grade_number)
);

CREATE TABLE IF NOT EXISTS classes (
  id SERIAL PRIMARY KEY,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  grade_id INTEGER NOT NULL REFERENCES grades(id) ON DELETE RESTRICT,
  name_ar TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 40,
  UNIQUE(academic_year_id, grade_id, name_ar)
);

CREATE TABLE IF NOT EXISTS subjects (
  id SERIAL PRIMARY KEY,
  grade_id INTEGER NOT NULL REFERENCES grades(id) ON DELETE RESTRICT,
  name_ar TEXT NOT NULL,
  curriculum_tag TEXT NOT NULL DEFAULT 'المنهج السوداني الجديد',
  max_mark NUMERIC(8,2) NOT NULL DEFAULT 100,
  pass_mark NUMERIC(8,2) NOT NULL DEFAULT 50,
  UNIQUE(grade_id, name_ar)
);

CREATE TABLE IF NOT EXISTS countries (
  code TEXT PRIMARY KEY,
  name_ar TEXT NOT NULL,
  currency_code TEXT NOT NULL,
  currency_name_ar TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS fee_plans (
  id SERIAL PRIMARY KEY,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  country_code TEXT NOT NULL REFERENCES countries(code) ON DELETE RESTRICT,
  currency_code TEXT NOT NULL,
  title TEXT NOT NULL,
  total_amount NUMERIC(14,2) NOT NULL CHECK (total_amount >= 0),
  registration_fee NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (registration_fee >= 0),
  is_registration_included BOOLEAN NOT NULL DEFAULT TRUE,
  installments_count INTEGER NOT NULL DEFAULT 4 CHECK (installments_count >= 1),
  installment_rules_json JSONB NOT NULL,
  effective_from DATE NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS exchange_rates (
  id SERIAL PRIMARY KEY,
  from_currency TEXT NOT NULL,
  to_currency TEXT NOT NULL,
  rate NUMERIC(16,6) NOT NULL CHECK (rate > 0),
  effective_date DATE NOT NULL,
  entered_by INTEGER REFERENCES users(id),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS students (
  id SERIAL PRIMARY KEY,
  student_code TEXT UNIQUE,
  full_name TEXT NOT NULL,
  gender TEXT NOT NULL CHECK (gender IN ('male', 'female')),
  date_of_birth DATE,
  phone TEXT,
  photo_url TEXT,
  registration_country_code TEXT NOT NULL REFERENCES countries(code),
  is_orphan BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN ('draft', 'pending_payment', 'active', 'suspended', 'withdrawn', 'graduated', 'archived')),
  notes TEXT,
  draft_academic_year_id INTEGER REFERENCES academic_years(id),
  draft_stage_id INTEGER REFERENCES educational_stages(id),
  draft_grade_id INTEGER REFERENCES grades(id),
  draft_class_id INTEGER REFERENCES classes(id),
  draft_guardian_name TEXT,
  draft_guardian_phone TEXT,
  draft_guardian_alt_phone TEXT,
  draft_guardian_relation TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS student_guardians (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  guardian_id INTEGER NOT NULL REFERENCES guardians(id) ON DELETE RESTRICT,
  is_primary BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE(student_id, guardian_id)
);

CREATE TABLE IF NOT EXISTS enrollments (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  stage_id INTEGER NOT NULL REFERENCES educational_stages(id) ON DELETE RESTRICT,
  grade_id INTEGER NOT NULL REFERENCES grades(id) ON DELETE RESTRICT,
  class_id INTEGER REFERENCES classes(id) ON DELETE RESTRICT,
  country_code TEXT NOT NULL REFERENCES countries(code) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'withdrawn', 'archived')),
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(student_id, academic_year_id)
);

CREATE TABLE IF NOT EXISTS student_fee_accounts (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  fee_plan_id INTEGER NOT NULL REFERENCES fee_plans(id) ON DELETE RESTRICT,
  country_code TEXT NOT NULL REFERENCES countries(code) ON DELETE RESTRICT,
  currency_code TEXT NOT NULL,
  locked_total_amount NUMERIC(14,2) NOT NULL CHECK (locked_total_amount >= 0),
  locked_registration_fee NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (locked_registration_fee >= 0),
  is_registration_included BOOLEAN NOT NULL DEFAULT TRUE,
  is_orphan_exempt BOOLEAN NOT NULL DEFAULT FALSE,
  approved_discount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (approved_discount >= 0),
  net_total_due NUMERIC(14,2) NOT NULL CHECK (net_total_due >= 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(student_id, academic_year_id)
);

CREATE TABLE IF NOT EXISTS installments (
  id SERIAL PRIMARY KEY,
  fee_account_id INTEGER NOT NULL REFERENCES student_fee_accounts(id) ON DELETE RESTRICT,
  installment_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  amount_due NUMERIC(14,2) NOT NULL CHECK (amount_due >= 0),
  due_date DATE NOT NULL,
  UNIQUE(fee_account_id, installment_number)
);

CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  fee_account_id INTEGER REFERENCES student_fee_accounts(id) ON DELETE RESTRICT,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  received_amount NUMERIC(14,2) NOT NULL CHECK (received_amount >= 0),
  received_currency TEXT NOT NULL,
  exchange_rate_applied NUMERIC(16,6) NOT NULL DEFAULT 1 CHECK (exchange_rate_applied > 0),
  account_amount NUMERIC(14,2) NOT NULL CHECK (account_amount >= 0),
  account_currency TEXT NOT NULL,
  payment_method TEXT NOT NULL,
  reference_number TEXT,
  payment_date DATE NOT NULL,
  received_by INTEGER REFERENCES users(id),
  confirmed_by INTEGER REFERENCES users(id),
  confirmed_at TIMESTAMPTZ,
  receipt_number TEXT UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  is_first_installment BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'reversed', 'rejected')),
  target_country_code TEXT REFERENCES countries(code),
  target_stage_id INTEGER REFERENCES educational_stages(id),
  target_grade_id INTEGER REFERENCES grades(id),
  target_class_id INTEGER REFERENCES classes(id),
  fee_plan_id INTEGER REFERENCES fee_plans(id),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE payments ADD COLUMN IF NOT EXISTS target_country_code TEXT REFERENCES countries(code);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS target_stage_id INTEGER REFERENCES educational_stages(id);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS target_grade_id INTEGER REFERENCES grades(id);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS target_class_id INTEGER REFERENCES classes(id);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS fee_plan_id INTEGER REFERENCES fee_plans(id);

CREATE TABLE IF NOT EXISTS payment_reversals (
  id SERIAL PRIMARY KEY,
  payment_id INTEGER NOT NULL UNIQUE REFERENCES payments(id) ON DELETE RESTRICT,
  fee_account_id INTEGER REFERENCES student_fee_accounts(id) ON DELETE RESTRICT,
  reversed_amount NUMERIC(14,2) NOT NULL CHECK (reversed_amount >= 0),
  currency_code TEXT NOT NULL,
  reason TEXT NOT NULL,
  reversed_by INTEGER NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS expense_categories (
  id SERIAL PRIMARY KEY,
  name_ar TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS expenses (
  id SERIAL PRIMARY KEY,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  category_id INTEGER NOT NULL REFERENCES expense_categories(id) ON DELETE RESTRICT,
  description TEXT NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  currency_code TEXT NOT NULL DEFAULT 'SDG',
  expense_date DATE NOT NULL,
  payment_method TEXT NOT NULL,
  responsible_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('pending', 'approved', 'rejected')),
  recorded_by INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS attendance_sessions (
  id SERIAL PRIMARY KEY,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE RESTRICT,
  session_date DATE NOT NULL,
  recorded_by INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(class_id, session_date)
);

CREATE TABLE IF NOT EXISTS attendance_records (
  id SERIAL PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES attendance_sessions(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('present', 'absent', 'late', 'excused')),
  notes TEXT,
  UNIQUE(session_id, student_id)
);

CREATE TABLE IF NOT EXISTS grading_scales (
  id SERIAL PRIMARY KEY,
  name_ar TEXT NOT NULL UNIQUE,
  pass_percentage NUMERIC(5,2) NOT NULL CHECK (pass_percentage >= 0 AND pass_percentage <= 100),
  rules_json JSONB NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS examinations (
  id SERIAL PRIMARY KEY,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  grade_id INTEGER NOT NULL REFERENCES grades(id) ON DELETE RESTRICT,
  grading_scale_id INTEGER NOT NULL REFERENCES grading_scales(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  term_name TEXT NOT NULL,
  exam_date DATE NOT NULL,
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS examination_subjects (
  id SERIAL PRIMARY KEY,
  examination_id INTEGER NOT NULL REFERENCES examinations(id) ON DELETE CASCADE,
  subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
  max_mark NUMERIC(8,2) NOT NULL CHECK (max_mark > 0),
  pass_mark NUMERIC(8,2) NOT NULL CHECK (pass_mark >= 0),
  UNIQUE(examination_id, subject_id)
);

CREATE TABLE IF NOT EXISTS student_results (
  id SERIAL PRIMARY KEY,
  examination_id INTEGER NOT NULL REFERENCES examinations(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
  score NUMERIC(8,2) NOT NULL CHECK (score >= 0),
  entered_by INTEGER REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(examination_id, student_id, subject_id)
);

CREATE TABLE IF NOT EXISTS class_schedules (
  id SERIAL PRIMARY KEY,
  academic_year_id INTEGER NOT NULL REFERENCES academic_years(id) ON DELETE RESTRICT,
  grade_id INTEGER NOT NULL REFERENCES grades(id) ON DELETE RESTRICT,
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE RESTRICT,
  day_of_week TEXT NOT NULL,
  subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  live_link TEXT,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS announcements (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  target_scope TEXT NOT NULL CHECK (target_scope IN ('all', 'stage', 'grade', 'class', 'guardian')),
  target_id INTEGER,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  published_by INTEGER REFERENCES users(id),
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS announcement_reads (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  guardian_id INTEGER NOT NULL REFERENCES guardians(id) ON DELETE CASCADE,
  read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(announcement_id, guardian_id)
);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('staff', 'guardian')),
  recipient_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_students_status ON students(status);
CREATE INDEX IF NOT EXISTS idx_students_country ON students(registration_country_code);
CREATE INDEX IF NOT EXISTS idx_enrollments_year_grade ON enrollments(academic_year_id, grade_id);
CREATE INDEX IF NOT EXISTS idx_payments_student_year ON payments(student_id, academic_year_id);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_first_installment_active
  ON payments(student_id, academic_year_id)
  WHERE is_first_installment = TRUE AND status IN ('pending', 'confirmed');
CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient_kind, recipient_id, is_read);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

-- Atomic Receipt & Confirmation RPC Functions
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
