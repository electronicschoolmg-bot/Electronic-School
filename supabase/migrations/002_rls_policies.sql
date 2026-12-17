-- Supabase Migration 002: Comprehensive Row-Level Security (RLS) Policies
-- Architecture Boundary Note:
--   * When exposed via Supabase PostgREST (anon / authenticated roles), these RLS policies enforce strict DB-level isolation
--     so guardians can only read their own profile, linked children, and linked child records, while internal auth/rate-limit/audit
--     tables are denied to public PostgREST clients.
--   * The Node.js Express server uses custom HMAC-signed session tokens (`sessions` table) over a privileged server PostgreSQL
--     connection (`PgPoolAdapter` / DB owner or service_role); therefore, Express endpoints enforce RBAC/ownership in server middleware
--     unless Supabase Auth JWT `auth.uid()` claims are explicitly mapped per connection.

-- 1. Enable RLS across all identity, security, financial, academic, and operational tables
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE bootstrap_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE guardians ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE students ENABLE ROW LEVEL SECURITY;
ALTER TABLE student_guardians ENABLE ROW LEVEL SECURITY;
ALTER TABLE enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE student_fee_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE installments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_reversals ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE examinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE examination_subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE student_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE announcement_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_years ENABLE ROW LEVEL SECURITY;
ALTER TABLE educational_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE grades ENABLE ROW LEVEL SECURITY;
ALTER TABLE classes ENABLE ROW LEVEL SECURITY;
ALTER TABLE subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE countries ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE exchange_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE grading_scales ENABLE ROW LEVEL SECURITY;
ALTER TABLE class_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE announcements ENABLE ROW LEVEL SECURITY;

-- 2. Helper functions evaluated inside PostgreSQL
CREATE OR REPLACE FUNCTION is_active_staff()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1 FROM users
    WHERE auth_uid = auth.uid() AND is_active = TRUE
  );
$$;

CREATE OR REPLACE FUNCTION current_staff_role()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT role FROM users
  WHERE auth_uid = auth.uid() AND is_active = TRUE
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION current_guardian_id()
RETURNS INTEGER
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT id FROM guardians
  WHERE auth_uid = auth.uid() AND is_active = TRUE
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION guardian_owns_student(p_student_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1 FROM student_guardians sg
    WHERE sg.student_id = p_student_id
      AND sg.guardian_id = current_guardian_id()
  );
$$;

-- 3. Staff & Guardian Identity Policies (idempotent)
DROP POLICY IF EXISTS staff_read_own_or_admin ON users;
CREATE POLICY staff_read_own_or_admin ON users
  FOR SELECT
  USING (auth_uid = auth.uid() OR current_staff_role() = 'super_admin');

DROP POLICY IF EXISTS guardian_isolation_select ON guardians;
CREATE POLICY guardian_isolation_select ON guardians
  FOR SELECT
  USING (is_active_staff() OR auth_uid = auth.uid());

-- Internal security/audit/settings tables: staff/admin only (no public anon/guardian PostgREST access)
DROP POLICY IF EXISTS audit_logs_admin_select ON audit_logs;
CREATE POLICY audit_logs_admin_select ON audit_logs
  FOR SELECT
  USING (current_staff_role() = 'super_admin');

DROP POLICY IF EXISTS school_settings_staff_select ON school_settings;
CREATE POLICY school_settings_staff_select ON school_settings
  FOR SELECT
  USING (is_active_staff());

-- (bootstrap_state, sessions, security_rate_limits intentionally have NO permissive policies for anon/authenticated)

-- 4. Student & Family Isolation Policies
DROP POLICY IF EXISTS students_staff_or_linked_guardian ON students;
CREATE POLICY students_staff_or_linked_guardian ON students
  FOR SELECT
  USING (is_active_staff() OR guardian_owns_student(students.id));

DROP POLICY IF EXISTS student_guardians_isolation ON student_guardians;
CREATE POLICY student_guardians_isolation ON student_guardians
  FOR SELECT
  USING (is_active_staff() OR guardian_id = current_guardian_id());

DROP POLICY IF EXISTS enrollments_staff_or_guardian ON enrollments;
CREATE POLICY enrollments_staff_or_guardian ON enrollments
  FOR SELECT
  USING (is_active_staff() OR guardian_owns_student(enrollments.student_id));

-- 5. Financial Isolation Policies
DROP POLICY IF EXISTS fee_accounts_staff_or_guardian ON student_fee_accounts;
CREATE POLICY fee_accounts_staff_or_guardian ON student_fee_accounts
  FOR SELECT
  USING (is_active_staff() OR guardian_owns_student(student_fee_accounts.student_id));

DROP POLICY IF EXISTS installments_staff_or_guardian ON installments;
CREATE POLICY installments_staff_or_guardian ON installments
  FOR SELECT
  USING (
    is_active_staff()
    OR EXISTS (
      SELECT 1 FROM student_fee_accounts sfa
      WHERE sfa.id = installments.fee_account_id
        AND guardian_owns_student(sfa.student_id)
    )
  );

DROP POLICY IF EXISTS payments_staff_or_guardian ON payments;
CREATE POLICY payments_staff_or_guardian ON payments
  FOR SELECT
  USING (is_active_staff() OR guardian_owns_student(payments.student_id));

DROP POLICY IF EXISTS payment_reversals_staff_select ON payment_reversals;
CREATE POLICY payment_reversals_staff_select ON payment_reversals
  FOR SELECT
  USING (is_active_staff());

DROP POLICY IF EXISTS expense_categories_staff_select ON expense_categories;
CREATE POLICY expense_categories_staff_select ON expense_categories
  FOR SELECT
  USING (is_active_staff());

DROP POLICY IF EXISTS expenses_staff_select ON expenses;
CREATE POLICY expenses_staff_select ON expenses
  FOR SELECT
  USING (is_active_staff());

-- 6. Attendance, Examinations & Results Policies
DROP POLICY IF EXISTS attendance_sessions_staff_or_guardian ON attendance_sessions;
CREATE POLICY attendance_sessions_staff_or_guardian ON attendance_sessions
  FOR SELECT
  USING (
    is_active_staff()
    OR EXISTS (
      SELECT 1 FROM attendance_records ar
      WHERE ar.session_id = attendance_sessions.id
        AND guardian_owns_student(ar.student_id)
    )
  );

DROP POLICY IF EXISTS attendance_records_staff_or_guardian ON attendance_records;
CREATE POLICY attendance_records_staff_or_guardian ON attendance_records
  FOR SELECT
  USING (is_active_staff() OR guardian_owns_student(attendance_records.student_id));

DROP POLICY IF EXISTS examinations_staff_or_guardian ON examinations;
CREATE POLICY examinations_staff_or_guardian ON examinations
  FOR SELECT
  USING (
    is_active_staff()
    OR EXISTS (
      SELECT 1 FROM student_results sr
      WHERE sr.examination_id = examinations.id
        AND guardian_owns_student(sr.student_id)
    )
  );

DROP POLICY IF EXISTS examination_subjects_staff_or_guardian ON examination_subjects;
CREATE POLICY examination_subjects_staff_or_guardian ON examination_subjects
  FOR SELECT
  USING (
    is_active_staff()
    OR EXISTS (
      SELECT 1 FROM student_results sr
      WHERE sr.examination_id = examination_subjects.examination_id
        AND sr.subject_id = examination_subjects.subject_id
        AND guardian_owns_student(sr.student_id)
    )
  );

DROP POLICY IF EXISTS student_results_staff_or_guardian ON student_results;
CREATE POLICY student_results_staff_or_guardian ON student_results
  FOR SELECT
  USING (is_active_staff() OR guardian_owns_student(student_results.student_id));

-- 7. Notifications & Announcement Reads Policies
DROP POLICY IF EXISTS notifications_actor_isolation ON notifications;
CREATE POLICY notifications_actor_isolation ON notifications
  FOR SELECT
  USING (
    is_active_staff()
    OR (recipient_kind = 'guardian' AND recipient_id = current_guardian_id())
  );

DROP POLICY IF EXISTS announcement_reads_guardian_isolation ON announcement_reads;
CREATE POLICY announcement_reads_guardian_isolation ON announcement_reads
  FOR ALL
  USING (is_active_staff() OR guardian_id = current_guardian_id())
  WITH CHECK (guardian_id = current_guardian_id());

-- 8. Financial Configuration & Reference Catalog Policies (No public anon access!)
DROP POLICY IF EXISTS fee_plans_staff_select ON fee_plans;
CREATE POLICY fee_plans_staff_select ON fee_plans
  FOR SELECT
  USING (is_active_staff());

DROP POLICY IF EXISTS exchange_rates_staff_select ON exchange_rates;
CREATE POLICY exchange_rates_staff_select ON exchange_rates
  FOR SELECT
  USING (is_active_staff());

DROP POLICY IF EXISTS academic_years_authenticated_select ON academic_years;
CREATE POLICY academic_years_authenticated_select ON academic_years
  FOR SELECT
  USING (is_active_staff() OR current_guardian_id() IS NOT NULL);

DROP POLICY IF EXISTS educational_stages_authenticated_select ON educational_stages;
CREATE POLICY educational_stages_authenticated_select ON educational_stages
  FOR SELECT
  USING (is_active_staff() OR current_guardian_id() IS NOT NULL);

DROP POLICY IF EXISTS grades_authenticated_select ON grades;
CREATE POLICY grades_authenticated_select ON grades
  FOR SELECT
  USING (is_active_staff() OR current_guardian_id() IS NOT NULL);

DROP POLICY IF EXISTS subjects_authenticated_select ON subjects;
CREATE POLICY subjects_authenticated_select ON subjects
  FOR SELECT
  USING (is_active_staff() OR current_guardian_id() IS NOT NULL);

DROP POLICY IF EXISTS countries_authenticated_select ON countries;
CREATE POLICY countries_authenticated_select ON countries
  FOR SELECT
  USING (is_active_staff() OR current_guardian_id() IS NOT NULL);

DROP POLICY IF EXISTS grading_scales_authenticated_select ON grading_scales;
CREATE POLICY grading_scales_authenticated_select ON grading_scales
  FOR SELECT
  USING (is_active_staff() OR current_guardian_id() IS NOT NULL);

DROP POLICY IF EXISTS classes_staff_or_guardian_child ON classes;
CREATE POLICY classes_staff_or_guardian_child ON classes
  FOR SELECT
  USING (
    is_active_staff()
    OR EXISTS (
      SELECT 1
      FROM student_guardians sg
      JOIN students s ON s.id = sg.student_id
      JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
      WHERE sg.guardian_id = current_guardian_id()
        AND s.status <> 'archived'
        AND e.class_id = classes.id
    )
  );

-- 9. Class Schedules & Live Links + Targeted Announcements Isolation
DROP POLICY IF EXISTS class_schedules_staff_or_guardian_child ON class_schedules;
CREATE POLICY class_schedules_staff_or_guardian_child ON class_schedules
  FOR SELECT
  USING (
    is_active_staff()
    OR EXISTS (
      SELECT 1
      FROM student_guardians sg
      JOIN students s ON s.id = sg.student_id
      JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
      WHERE sg.guardian_id = current_guardian_id()
        AND s.status <> 'archived'
        AND e.academic_year_id = class_schedules.academic_year_id
        AND e.class_id = class_schedules.class_id
    )
  );

DROP POLICY IF EXISTS announcements_staff_or_targeted_guardian ON announcements;
CREATE POLICY announcements_staff_or_targeted_guardian ON announcements
  FOR SELECT
  USING (
    is_active_staff()
    OR (
      is_active = TRUE
      AND current_guardian_id() IS NOT NULL
      AND (
        target_scope = 'all'
        OR (target_scope = 'guardian' AND target_id = current_guardian_id())
        OR (
          target_scope IN ('stage', 'grade', 'class')
          AND EXISTS (
            SELECT 1
            FROM student_guardians sg
            JOIN students s ON s.id = sg.student_id
            JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
            WHERE sg.guardian_id = current_guardian_id()
              AND s.status <> 'archived'
              AND (
                (announcements.target_scope = 'stage' AND e.stage_id = announcements.target_id)
                OR (announcements.target_scope = 'grade' AND e.grade_id = announcements.target_id)
                OR (announcements.target_scope = 'class' AND e.class_id = announcements.target_id)
              )
          )
        )
      )
    )
  );
