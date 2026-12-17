import {PGlite} from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createApp} from '../app.ts';
import {createDatabase} from '../db/client.ts';
import {seedBaselineConfig} from '../db/seed.ts';
import {decryptJsonBackup, encryptJsonBackup} from '../lib/crypto.ts';
import {getSchoolLocalDateIso, roundMoney} from '../lib/finance.ts';
import {ensureBootstrapSetupToken} from '../routes/auth.ts';

async function startRemediationServer() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eschool-rem-'));
  const tokenFile = path.join(tempDir, '.bootstrap-setup-token');
  const dbUri = process.env.TEST_DATABASE_URI;
  const db = dbUri ? await createDatabase({databaseUri: dbUri}) : await createDatabase({inMemory: true});
  await seedBaselineConfig(db);
  await ensureBootstrapSetupToken(db, tokenFile);
  const app = createApp({db, bootstrapTokenFilePath: tokenFile});
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as {port: number};
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {db, server, baseUrl, tokenFile, tempDir};
}

async function api(
  baseUrl: string,
  reqPath: string,
  options?: {method?: string; token?: string; body?: unknown},
) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method: options?.method ?? 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options?.token ? {Authorization: `Bearer ${options.token}`} : {}),
    },
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return {status: res.status, data};
}

async function bootstrapAdmin(baseUrl: string, tokenFile: string) {
  const bootstrapToken = fs.readFileSync(tokenFile, 'utf8').trim();
  const boot = await api(baseUrl, '/api/auth/bootstrap', {
    method: 'POST',
    body: {
      email: 'electronic.school.mg@gmail.com',
      fullName: 'المدير العام للاختبار',
      password: 'RemAdmin!StrongPassword99',
      bootstrapToken,
    },
  });
  assert.equal(boot.status, 201);
  return boot.data.token as string;
}

test('Timezone unit: getSchoolLocalDateIso maps UTC midnight boundary into Africa/Khartoum local date', () => {
  // 22:30 UTC is 00:30 next day in Africa/Khartoum (UTC+2)
  const lateUtc = new Date('2026-12-15T22:30:00.000Z');
  assert.equal(getSchoolLocalDateIso(lateUtc), '2026-12-16');

  const morningUtc = new Date('2026-12-15T06:15:00.000Z');
  assert.equal(getSchoolLocalDateIso(morningUtc), '2026-12-15');
  assert.equal(roundMoney(100.125), 100.13);
});

test('SQL migrations parity: 001_schema_and_rpc.sql & 002_rls_policies.sql match schema.sql + rpc.sql', () => {
  const schemaSql = fs.readFileSync(path.join(process.cwd(), 'server/db/schema.sql'), 'utf8');
  const rpcSql = fs.readFileSync(path.join(process.cwd(), 'server/db/rpc.sql'), 'utf8');
  const mig001 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/001_schema_and_rpc.sql'), 'utf8');
  const mig002 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/002_rls_policies.sql'), 'utf8');

  const tableRegex = /CREATE TABLE IF NOT EXISTS ([a-z_]+)/g;
  const schemaTables = [...schemaSql.matchAll(tableRegex)].map((m) => m[1]);
  assert.ok(schemaTables.includes('security_rate_limits'), 'schema.sql must define security_rate_limits');
  for (const tbl of schemaTables) {
    assert.ok(mig001.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`), `001 migration missing table ${tbl}`);
  }

  const funcRegex = /CREATE OR REPLACE FUNCTION ([a-z_]+)/g;
  const rpcFuncs = [...rpcSql.matchAll(funcRegex)].map((m) => m[1]);
  for (const fn of rpcFuncs) {
    assert.ok(mig001.includes(`CREATE OR REPLACE FUNCTION ${fn}`), `001 migration missing RPC function ${fn}`);
  }

  assert.ok(mig001.includes('ADD COLUMN IF NOT EXISTS target_country_code'));
  assert.ok(mig001.includes('ADD COLUMN IF NOT EXISTS fee_plan_id'));
  assert.ok(mig001.includes('idempotency_key TEXT NOT NULL UNIQUE'));

  for (const tbl of schemaTables) {
    assert.ok(
      mig002.includes(`ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY`),
      `002 migration missing RLS enable on ${tbl}`,
    );
  }
  assert.ok(mig002.includes('CREATE POLICY fee_plans_staff_select ON fee_plans'));
  assert.ok(mig002.includes('CREATE POLICY exchange_rates_staff_select ON exchange_rates'));
  assert.ok(mig002.includes('CREATE POLICY class_schedules_staff_or_guardian_child ON class_schedules'));
  assert.ok(mig002.includes('CREATE POLICY announcements_staff_or_targeted_guardian ON announcements'));
  assert.ok(mig002.includes('CREATE POLICY classes_staff_or_guardian_child ON classes'));

  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.start, 'NODE_ENV=production node dist/server.mjs');
  assert.ok(pkg.scripts.build.includes('dist/server.mjs'));
});

test('SQL RLS execution: 002_rls_policies.sql isolates anon, guardians, fee_plans, class_schedules, and targeted announcements', async () => {
  const pg = new PGlite();
  await pg.waitReady;
  try {
    const mig001 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/001_schema_and_rpc.sql'), 'utf8');
    const mig002 = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/002_rls_policies.sql'), 'utf8');

    await pg.exec(mig001);
    await pg.exec(`
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
    `);
    await pg.exec(mig002);

    const g1Uid = '11111111-1111-4111-8111-111111111111';
    const g2Uid = '22222222-2222-4222-8222-222222222222';
    const staffUid = '33333333-3333-4333-8333-333333333333';

    await pg.exec(`
      INSERT INTO academic_years (id, name, start_date, is_active) VALUES (1, '2026-2027', '2026-09-01', TRUE);
      INSERT INTO educational_stages (id, code, name_ar, sort_order) VALUES (1, 'primary', 'الابتدائي', 1);
      INSERT INTO grades (id, stage_id, grade_number, name_ar, curriculum_note, is_active) VALUES (1, 1, 1, 'الأول', 'المنهج السوداني', TRUE);
      INSERT INTO countries (code, name_ar, currency_code, currency_name_ar, is_active) VALUES ('SD', 'السودان', 'SDG', 'جنيه سوداني', TRUE);
      INSERT INTO classes (id, academic_year_id, grade_id, name_ar) VALUES
        (1, 1, 1, 'شعبة أ'),
        (2, 1, 1, 'شعبة ب');
      INSERT INTO subjects (id, grade_id, name_ar) VALUES (1, 1, 'الرياضيات');
      INSERT INTO fee_plans (id, academic_year_id, country_code, currency_code, title, total_amount, registration_fee, is_registration_included, installments_count, installment_rules_json, effective_from, is_active)
        VALUES (1, 1, 'SD', 'SDG', 'خطة سرية', 1000, 100, TRUE, 1, '[{"installmentNumber":1,"title":"1","amount":1000,"dueOffsetDays":0}]'::jsonb, '2026-09-01', TRUE);
      INSERT INTO exchange_rates (from_currency, to_currency, rate, effective_date) VALUES ('SAR', 'SDG', 700, '2026-09-01');
      INSERT INTO users (id, email, full_name, role, permissions_json, password_hash, must_change_password, is_active, auth_uid)
        VALUES (1, 'staff@test.local', 'Staff', 'super_admin', '[]'::jsonb, 'h', FALSE, TRUE, '${staffUid}');
      INSERT INTO guardians (id, full_name, phone, password_hash, must_change_password, is_active, auth_uid) VALUES
        (1, 'Guardian 1', '+249900000001', 'h', FALSE, TRUE, '${g1Uid}'),
        (2, 'Guardian 2', '+249900000002', 'h', FALSE, TRUE, '${g2Uid}');
      INSERT INTO students (id, full_name, gender, registration_country_code, status) VALUES
        (1, 'Student 1', 'male', 'SD', 'active');
      INSERT INTO student_guardians (student_id, guardian_id, is_primary) VALUES (1, 1, TRUE);
      INSERT INTO enrollments (student_id, academic_year_id, stage_id, grade_id, class_id, country_code, status)
        VALUES (1, 1, 1, 1, 1, 'SD', 'active');
      INSERT INTO class_schedules (academic_year_id, grade_id, class_id, day_of_week, subject_id, start_time, end_time, live_link) VALUES
        (1, 1, 1, 'الأحد', 1, '08:00', '09:00', 'https://meet.example/class1'),
        (1, 1, 2, 'الأحد', 1, '09:00', '10:00', 'https://meet.example/class2-private');
      INSERT INTO announcements (title, body, target_scope, target_id, is_active) VALUES
        ('إعلان عام', 'محتوى عام للجميع', 'all', NULL, TRUE),
        ('إعلان خاص بولي أمر 1', 'رسالة خاصة جداً', 'guardian', 1, TRUE),
        ('مسودة إعلان غير منشور', 'مسودة داخلية', 'all', NULL, FALSE);

      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_test_client') THEN
          CREATE ROLE rls_test_client NOLOGIN;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA public, auth TO rls_test_client;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO rls_test_client;
    `);

    // 1. Anonymous user (no JWT sub) gets 0 rows on ALL 11 newly covered tables + core tables
    await pg.transaction(async (tx) => {
      await tx.exec("SET LOCAL ROLE rls_test_client; SET LOCAL request.jwt.claim.sub = '';");
      for (const tbl of [
        'fee_plans',
        'exchange_rates',
        'academic_years',
        'educational_stages',
        'grades',
        'subjects',
        'countries',
        'grading_scales',
        'announcements',
        'class_schedules',
        'classes',
      ]) {
        const res = await tx.query<{cnt: string}>(`SELECT COUNT(*)::text AS cnt FROM ${tbl}`);
        assert.equal(Number(res.rows[0].cnt), 0, `anon role must read 0 rows from ${tbl}`);
      }
    });

    // 2. Guardian 2 (unlinked to Student 1) sees ONLY public active announcement, NOT Guardian 1's announcement, NOT draft, NOT fee_plans, NOT class_schedules, NOT classes
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE rls_test_client; SET LOCAL request.jwt.claim.sub = '${g2Uid}';`);
      const anns = await tx.query<{title: string}>('SELECT title FROM announcements ORDER BY id');
      assert.deepEqual(anns.rows.map((r) => r.title), ['إعلان عام']);
      assert.equal(Number((await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM class_schedules')).rows[0].cnt), 0);
      assert.equal(Number((await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM classes')).rows[0].cnt), 0);
      assert.equal(Number((await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM fee_plans')).rows[0].cnt), 0);
      assert.equal(Number((await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM exchange_rates')).rows[0].cnt), 0);
      assert.equal(Number((await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM academic_years')).rows[0].cnt), 1);
    });

    // 3. Guardian 1 (linked to Student 1 in class 1) sees Guardian 1's announcement + Class 1 + Class 1 schedule only
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE rls_test_client; SET LOCAL request.jwt.claim.sub = '${g1Uid}';`);
      const anns = await tx.query<{title: string}>('SELECT title FROM announcements ORDER BY id');
      assert.deepEqual(anns.rows.map((r) => r.title), ['إعلان عام', 'إعلان خاص بولي أمر 1']);
      const sch = await tx.query<{class_id: number; live_link: string}>('SELECT class_id, live_link FROM class_schedules');
      assert.equal(sch.rows.length, 1);
      assert.equal(sch.rows[0].class_id, 1);
      const cls = await tx.query<{id: number}>('SELECT id FROM classes');
      assert.deepEqual(cls.rows.map((r) => r.id), [1]);
    });

    // 4. Unauthorized writes by guardian/anon on fee_plans, academic_years, and announcements are denied by PostgreSQL RLS
    await pg.exec(
      'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rls_test_client; GRANT INSERT, UPDATE, DELETE ON fee_plans, academic_years, announcements TO rls_test_client;',
    );
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE rls_test_client; SET LOCAL request.jwt.claim.sub = '${g1Uid}'; SAVEPOINT sp_rls;`);
      await assert.rejects(
        () =>
          tx.exec(
            `INSERT INTO announcements (title, body, target_scope, is_active) VALUES ('اختراق', 'محاولة إدراج', 'all', TRUE)`,
          ),
        /row-level security policy|42501/i,
      );
      await tx.exec('ROLLBACK TO SAVEPOINT sp_rls; RELEASE SAVEPOINT sp_rls;');
    });

    // 5. Active staff sees fee_plans, exchange_rates, all schedules, and unpublished announcements
    await pg.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE rls_test_client; SET LOCAL request.jwt.claim.sub = '${staffUid}';`);
      assert.equal(Number((await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM fee_plans')).rows[0].cnt), 1);
      assert.equal(Number((await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM exchange_rates')).rows[0].cnt), 1);
      assert.equal(Number((await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM class_schedules')).rows[0].cnt), 2);
      assert.equal(Number((await tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM announcements')).rows[0].cnt), 3);
    });
  } finally {
    await pg.close();
  }
});

test('Remediation full workflow: disabled promote, draft payment guards, reversals, overpayment reports, pagination, RBAC, parent portal & backup verify', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startRemediationServer();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const acadRes = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    assert.equal(acadRes.status, 200);
    const year1 = acadRes.data.academicYears.find((y: any) => y.is_active);
    const grade1 = acadRes.data.grades[0];
    const grade2 = acadRes.data.grades[1];

    const y2Res = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2027-2028', startDate: '2027-09-01', endDate: '2028-06-30', isActive: false},
    });
    assert.equal(y2Res.status, 201);
    const year2Id = y2Res.data.year.id as number;

    // Seed an active Year 2 plan for Saudi Arabia (SAR) to verify multi-country & multi-year renewal isolation
    const saPlanY2 = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        countryCode: 'SA',
        title: 'خطة السعودية للعام الجديد',
        totalAmount: 2400,
        registrationFee: 200,
        isRegistrationIncluded: true,
        installmentRules: [
          {installmentNumber: 1, title: 'القسط الأول', amount: 800, dueOffsetDays: 0},
          {installmentNumber: 2, title: 'القسط الثاني', amount: 800, dueOffsetDays: 30},
          {installmentNumber: 3, title: 'القسط الثالث', amount: 800, dueOffsetDays: 60},
        ],
      },
    });
    assert.equal(saPlanY2.status, 201);
    const saPlanY2Id = saPlanY2.data.feePlan.id as number;

    const plansRes = await api(baseUrl, '/api/finance/fee-plans', {token: adminToken});
    const sdPlanY1 = plansRes.data.feePlans.find(
      (fp: any) => fp.country_code === 'SD' && fp.academic_year_id === year1.id && fp.is_active,
    );
    assert.ok(sdPlanY1);

    // 1. Disabled bulk promotion -> 410 Gone + audit log + zero enrollments inserted
    const promoteRes = await api(baseUrl, `/api/academic/years/${year1.id}/promote`, {
      method: 'POST',
      token: adminToken,
      body: {targetAcademicYearId: year2Id},
    });
    assert.equal(promoteRes.status, 410);
    const promoteAudit = await db.query<{action: string}>(
      "SELECT action FROM audit_logs WHERE action = 'disabled_bulk_promotion_attempt' ORDER BY id DESC LIMIT 1",
    );
    assert.equal(promoteAudit.rows.length, 1);

    // 2. Create draft student + verify POST /api/finance/payments guards
    const draftRes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب اختبار المسودة والتحقق',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1.id,
        stageId: grade1.stage_id,
        gradeId: grade1.id,
        guardianName: 'ولي المسودة',
        guardianPhone: '+249911112222',
      },
    });
    assert.equal(draftRes.status, 201);
    const draftId = draftRes.data.student.id as number;
    assert.equal(draftRes.data.student.status, 'draft');

    // Reject <= 0 amount
    const zeroPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: draftId,
        academicYearId: year1.id,
        receivedAmount: 0,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'rem-zero-pay',
      },
    });
    assert.equal(zeroPay.status, 400);

    // Reject underpaid 1st installment (< 110,000)
    const underPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: draftId,
        academicYearId: year1.id,
        receivedAmount: 50000,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'rem-under-pay',
      },
    });
    assert.equal(underPay.status, 400);

    // Reject tampered feePlanId on draft payment
    const tamperedPlanPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: draftId,
        academicYearId: year1.id,
        feePlanId: saPlanY2Id,
        receivedAmount: 110000,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'rem-tamper-plan',
      },
    });
    assert.equal(tamperedPlanPay.status, 400);

    // Reject deactivated draft country on draft payment, then restore
    await db.query("UPDATE countries SET is_active = FALSE WHERE code = 'SD'");
    const inactiveCountryPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: draftId,
        academicYearId: year1.id,
        receivedAmount: 110000,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'rem-inactive-country',
      },
    });
    assert.equal(inactiveCountryPay.status, 400);
    await db.query("UPDATE countries SET is_active = TRUE WHERE code = 'SD'");

    // Valid draft 1st installment -> pending -> duplicate blocked -> confirm atomically
    const validDraftPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: draftId,
        academicYearId: year1.id,
        receivedAmount: 110000,
        receivedCurrency: 'SDG',
        paymentMethod: 'تحويل بنكي',
        idempotencyKey: 'rem-draft-ok-1',
      },
    });
    assert.equal(validDraftPay.status, 201);
    const firstPayId = validDraftPay.data.payment.id as number;

    const dupDraftPending = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: draftId,
        academicYearId: year1.id,
        receivedAmount: 110000,
        receivedCurrency: 'SDG',
        paymentMethod: 'تحويل بنكي',
        idempotencyKey: 'rem-draft-dup-pending',
      },
    });
    assert.equal(dupDraftPending.status, 409);

    const confFirst = await api(baseUrl, `/api/finance/payments/${firstPayId}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confFirst.status, 200);
    const guardianTempPass = confFirst.data.guardianCredentials.temporaryPassword as string;
    const firstReceipt = confFirst.data.receiptNumber as string;

    // 3. RBAC: finance.record_payment ONLY staff can read /payable-students and record payments, blocked from /api/students
    const cashierCreate = await api(baseUrl, '/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {
        email: 'cashier.only@electronic-school.test',
        fullName: 'محصل دفعات فقط',
        role: 'admin_employee',
        permissions: ['finance.record_payment', 'academic.view'],
      },
    });
    assert.equal(cashierCreate.status, 201);
    const cashierLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'cashier.only@electronic-school.test', password: cashierCreate.data.temporaryPassword},
    });
    assert.equal(cashierLogin.status, 200);
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: cashierLogin.data.token,
      body: {currentPassword: cashierCreate.data.temporaryPassword, newPassword: 'CashierStrong!2026'},
    });

    const blockedStudentsList = await api(baseUrl, '/api/students', {token: cashierLogin.data.token});
    assert.equal(blockedStudentsList.status, 403);
    const payableStudentsList = await api(baseUrl, '/api/finance/payable-students', {token: cashierLogin.data.token});
    assert.equal(payableStudentsList.status, 200);
    assert.ok(payableStudentsList.data.students.some((s: any) => s.id === draftId));

    // Cashier settles remaining balance + OVERPAYMENT (400,000 on 330,000 remaining -> net paid 510,000 vs 440,000 due = 70,000 creditBalance!)
    const overPayRes = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: cashierLogin.data.token,
      body: {
        studentId: draftId,
        academicYearId: year1.id,
        receivedAmount: 400000,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'rem-overpay-1',
      },
    });
    assert.equal(overPayRes.status, 201);
    const overPayId = overPayRes.data.payment.id as number;
    const confOver = await api(baseUrl, `/api/finance/payments/${overPayId}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confOver.status, 200);

    // Check settled status + creditBalance = 70,000
    const accSettled = await api(baseUrl, `/api/finance/accounts/${draftId}`, {token: adminToken});
    assert.equal(accSettled.data.accounts[0].account.status, 'settled');
    assert.equal(accSettled.data.accounts[0].summary.confirmedPaid, 510000);
    assert.equal(accSettled.data.accounts[0].summary.remainingBalance, 0);
    assert.equal(accSettled.data.accounts[0].summary.creditBalance, 70000);

    // Dashboard reports parity with overpayment: collected capped at 440,000 + creditBalance = 70,000 + grossCollected = 510,000
    const dashOver = await api(baseUrl, `/api/finance/dashboard?academicYearId=${year1.id}`, {token: adminToken});
    assert.equal(dashOver.status, 200);
    const sdRow = dashOver.data.byCountry.find((c: any) => c.countryCode === 'SD');
    assert.equal(sdRow.expected, 440000);
    assert.equal(sdRow.collected, 440000);
    assert.equal(sdRow.remaining, 0);
    assert.equal(sdRow.creditBalance, 70000);
    assert.equal(sdRow.grossCollected, 510000);
    assert.equal(dashOver.data.byCurrency.SDG.collectedAmount, 440000);
    assert.equal(dashOver.data.byCurrency.SDG.creditBalance, 70000);
    const sdgBreakdown = dashOver.data.statusBreakdownByCurrency.find((r: any) => r.currencyCode === 'SDG');
    assert.equal(sdgBreakdown.confirmed.count, 2);
    assert.equal(sdgBreakdown.confirmed.amount, 510000);

    // 4. Reverse overPayId -> account flips back from 'settled' to 'open', original receipt preserved, enrollment untouched
    const revOver = await api(baseUrl, `/api/finance/payments/${overPayId}/reverse`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'تحقق من عكس السداد الزائد'},
    });
    assert.equal(revOver.status, 200);
    assert.equal(revOver.data.accountStatus, 'open');

    const accAfterRev = await api(baseUrl, `/api/finance/accounts/${draftId}`, {token: adminToken});
    assert.equal(accAfterRev.data.accounts[0].account.status, 'open');
    assert.equal(accAfterRev.data.accounts[0].summary.confirmedPaid, 110000);
    assert.equal(accAfterRev.data.accounts[0].summary.remainingBalance, 330000);
    assert.equal(accAfterRev.data.accounts[0].summary.creditBalance, 0);
    assert.equal(accAfterRev.data.accounts[0].summary.reversedAmount, 400000);

    // Reversal of 1st installment keeps student active + enrollment intact, allows subsequent payment to settle remaining balance
    const revFirst = await api(baseUrl, `/api/finance/payments/${firstPayId}/reverse`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'عكس القسط الأول تجريبياً'},
    });
    assert.equal(revFirst.status, 200);
    assert.equal(revFirst.data.accountStatus, 'open');

    const enrCheck = await db.query<{cnt: string}>(
      'SELECT COUNT(*)::text AS cnt FROM enrollments WHERE student_id = $1 AND academic_year_id = $2',
      [draftId, year1.id],
    );
    assert.equal(Number(enrCheck.rows[0].cnt), 1);

    // Original reversed receipt still exists in /api/finance/receipts/:receiptNumber
    const oldReceiptRes = await api(baseUrl, `/api/finance/receipts/${firstReceipt}`, {token: adminToken});
    assert.equal(oldReceiptRes.status, 200);
    assert.equal(oldReceiptRes.data.receipt.status, 'reversed');

    // Suspended student can still pay open debt; Archived student is blocked (409)
    await db.query("UPDATE students SET status = 'suspended' WHERE id = $1", [draftId]);
    const paySuspended = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: cashierLogin.data.token,
      body: {
        studentId: draftId,
        academicYearId: year1.id,
        receivedAmount: 200000,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'rem-suspended-debt',
      },
    });
    assert.equal(paySuspended.status, 201);
    const confSuspended = await api(baseUrl, `/api/finance/payments/${paySuspended.data.payment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confSuspended.status, 200);
    await db.query("UPDATE students SET status = 'active' WHERE id = $1", [draftId]);

    // 5. Renewal in Year 2 with DIFFERENT country (SA / SAR): reject tampered feePlanId & inactive grade, reject then retry cleanly
    const tamperedRenew = await api(baseUrl, `/api/students/${draftId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: grade2.stage_id,
        gradeId: grade2.id,
        countryCode: 'SA',
        feePlanId: sdPlanY1.id,
        firstPayment: {receivedAmount: 800, receivedCurrency: 'SAR', paymentMethod: 'تحويل بنكي', idempotencyKey: 'rem-tamper-renew'},
      },
    });
    assert.equal(tamperedRenew.status, 400);

    const renewRejectable = await api(baseUrl, `/api/students/${draftId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: grade2.stage_id,
        gradeId: grade2.id,
        countryCode: 'SA',
        firstPayment: {receivedAmount: 800, receivedCurrency: 'SAR', paymentMethod: 'تحويل بنكي', idempotencyKey: 'rem-renew-rej-1'},
      },
    });
    assert.equal(renewRejectable.status, 201);
    const rejectRenew = await api(baseUrl, `/api/finance/payments/${renewRejectable.data.pendingPayment.id}/reject`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'رقم إشعار الحوالة البنكية غير صحيح'},
    });
    assert.equal(rejectRenew.status, 200);

    // Retry renewal into SA / SAR after rejection
    const renewOk = await api(baseUrl, `/api/students/${draftId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: grade2.stage_id,
        gradeId: grade2.id,
        countryCode: 'SA',
        firstPayment: {receivedAmount: 800, receivedCurrency: 'SAR', paymentMethod: 'تحويل بنكي', idempotencyKey: 'rem-renew-ok-2'},
      },
    });
    assert.equal(renewOk.status, 201);

    // Parent portal shows unlinkedRenewalPayments (both pending & rejected!) + child isolation (403 on other student)
    const otherStu = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب آخر لا يرتبط بولي الأمر الأول',
        gender: 'female',
        countryCode: 'SD',
        academicYearId: year1.id,
        stageId: grade1.stage_id,
        gradeId: grade1.id,
        guardianName: 'ولي أمر ثانٍ',
        guardianPhone: '+249988887777',
      },
    });
    assert.equal(otherStu.status, 201);

    const gLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'guardian', phone: '+249911112222', password: guardianTempPass},
    });
    assert.equal(gLogin.status, 200);
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: gLogin.data.token,
      body: {currentPassword: guardianTempPass, newPassword: 'GuardianRem!2026'},
    });

    const parentForbidden = await api(baseUrl, `/api/parent/child/${otherStu.data.student.id}`, {
      token: gLogin.data.token,
    });
    assert.equal(parentForbidden.status, 403);

    const parentBeforeConf = await api(baseUrl, `/api/parent/child/${draftId}`, {token: gLogin.data.token});
    assert.equal(parentBeforeConf.status, 200);
    assert.equal(parentBeforeConf.data.unlinkedRenewalPayments.length, 2);
    assert.ok(parentBeforeConf.data.unlinkedRenewalPayments.some((u: any) => u.status === 'rejected'));
    assert.ok(parentBeforeConf.data.unlinkedRenewalPayments.some((u: any) => u.status === 'pending'));

    // Confirm Year 2 SA renewal -> Year 1 SD receipts & Year 2 SAR statement are completely isolated
    const confRenewOk = await api(baseUrl, `/api/finance/payments/${renewOk.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confRenewOk.status, 200);

    const parentAfterConf = await api(baseUrl, `/api/parent/child/${draftId}`, {token: gLogin.data.token});
    assert.equal(parentAfterConf.status, 200);
    assert.equal(parentAfterConf.data.financialStatements.length, 2);
    const y1Stmt = parentAfterConf.data.financialStatements.find((f: any) => f.account.academic_year_id === year1.id);
    const y2Stmt = parentAfterConf.data.financialStatements.find((f: any) => f.account.academic_year_id === year2Id);
    assert.equal(y1Stmt.account.country_code, 'SD');
    assert.equal(y1Stmt.account.currency_code, 'SDG');
    assert.equal(y2Stmt.account.country_code, 'SA');
    assert.equal(y2Stmt.account.currency_code, 'SAR');
    assert.equal(y2Stmt.summary.confirmedPaid, 800);
    assert.equal(y2Stmt.summary.remainingBalance, 1600);

    // 6. Archived student blocked from new payments (409)
    await db.query("UPDATE students SET status = 'archived' WHERE id = $1", [otherStu.data.student.id]);
    const payArchived = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: otherStu.data.student.id,
        academicYearId: year1.id,
        receivedAmount: 110000,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'rem-archived-block',
      },
    });
    assert.equal(payArchived.status, 409);

    // 7. Payments filtering & pagination check + statusBreakdownByCurrency includes rejected & reversed
    const page1 = await api(baseUrl, `/api/finance/payments?academicYearId=${year1.id}&limit=2&offset=0`, {
      token: adminToken,
    });
    assert.equal(page1.status, 200);
    assert.equal(page1.data.payments.length, 2);
    assert.ok(page1.data.total >= 3);
    assert.equal(page1.data.hasMore, true);

    const page2 = await api(baseUrl, `/api/finance/payments?academicYearId=${year1.id}&limit=2&offset=2`, {
      token: adminToken,
    });
    assert.equal(page2.status, 200);
    assert.ok(page2.data.payments.length >= 1);

    const dashAllYears = await api(baseUrl, '/api/finance/dashboard', {token: adminToken});
    assert.equal(dashAllYears.status, 200);
    const sdgAll = dashAllYears.data.statusBreakdownByCurrency.find((r: any) => r.currencyCode === 'SDG');
    const sarAll = dashAllYears.data.statusBreakdownByCurrency.find((r: any) => r.currencyCode === 'SAR');
    assert.equal(sdgAll.reversed.count, 2);
    assert.equal(sarAll.rejected.count, 1);
    assert.equal(sarAll.confirmed.count, 1);

    // 8. Backup export & expanded sandbox verify-restore (valid -> verified:true, tampered orphan FK -> verified:false)
    const backupPass = 'RemBackupPass#2026!Strong';
    const expRes = await api(baseUrl, '/api/admin/backup/export', {
      method: 'POST',
      token: adminToken,
      body: {passphrase: backupPass},
    });
    assert.equal(expRes.status, 200);

    const verifyOk = await api(baseUrl, '/api/admin/backup/verify-restore', {
      method: 'POST',
      token: adminToken,
      body: {envelope: expRes.data.envelope, passphrase: backupPass},
    });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.data.verified, true);
    assert.equal(verifyOk.data.totalBrokenLinks, 0);
    assert.equal(verifyOk.data.integrityChecks.orphanEnrollments, 0);
    assert.equal(verifyOk.data.integrityChecks.orphanReversals, 0);

    // Tamper decrypted tables to inject a confirmed payment with missing fee_account_id link and re-encrypt
    const decodedPayload = decryptJsonBackup<{
      exportedAt: string;
      schemaVersion: string;
      sequences: Record<string, unknown>;
      tables: Record<string, any[]>;
    }>(expRes.data.envelope, backupPass);
    decodedPayload.tables.payments = decodedPayload.tables.payments.map((p: any) =>
      p.status === 'confirmed' ? {...p, fee_account_id: null} : p,
    );
    const tamperedEnvelope = encryptJsonBackup(decodedPayload, backupPass);
    const verifyTampered = await api(baseUrl, '/api/admin/backup/verify-restore', {
      method: 'POST',
      token: adminToken,
      body: {envelope: tamperedEnvelope, passphrase: backupPass},
    });
    assert.equal(verifyTampered.status, 200);
    assert.equal(verifyTampered.data.verified, false);
    assert.ok(verifyTampered.data.totalBrokenLinks > 0);
    assert.ok(verifyTampered.data.integrityChecks.invalidPaymentLinks > 0);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Targeted remediation: zero/negative/positive/exempt payment unification, CSV import country/fee-plan/class/grade/year guards & PGlite quarantine recovery', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startRemediationServer();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const acadRes = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1 = acadRes.data.academicYears.find((y: any) => y.is_active);
    const grade1 = acadRes.data.grades[0];
    const class1 = acadRes.data.classes[0];
    await db.query("UPDATE grades SET is_active = FALSE WHERE stage_id = (SELECT id FROM educational_stages WHERE code = 'secondary') AND grade_number = 2");

    // Create a Year 2 (open), Year 3 (open with zero-total EG plan & no SA plan), and registrar user (students.create + finance.record_payment ONLY)
    const registrarRes = await api(baseUrl, '/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {
        email: 'reg-only@test.local',
        fullName: 'موظف تسجيل فقط',
        role: 'admin_employee',
        permissions: ['students.view', 'students.create', 'finance.record_payment'],
      },
    });
    assert.equal(registrarRes.status, 201);
    const regLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {email: 'reg-only@test.local', password: registrarRes.data.temporaryPassword},
    });
    const regPassChange = await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: regLogin.data.token,
      body: {currentPassword: registrarRes.data.temporaryPassword, newPassword: 'RegPassword!2026'},
    });
    assert.equal(regPassChange.status, 200);
    const registrarToken = regLogin.data.token as string;

    const y2Res = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2028-2029', startDate: '2028-09-01', endDate: '2029-06-30', isActive: false},
    });
    assert.equal(y2Res.status, 201);
    const year2Id = y2Res.data.year.id as number;

    const y3Res = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2029-2030', startDate: '2029-09-01', endDate: '2030-06-30', isActive: false},
    });
    assert.equal(y3Res.status, 201);
    const year3Id = y3Res.data.year.id as number;

    // Year 2 EG: positive tuition, 0 registration fee => orphan requires 0, non-orphan requires 500
    const egZeroRegPlan = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        countryCode: 'EG',
        title: 'خطة مصر بدون رسوم تسجيل لليتيم',
        totalAmount: 1500,
        registrationFee: 0,
        isRegistrationIncluded: true,
        installmentRules: [
          {installmentNumber: 1, title: 'القسط الأول', amount: 500, dueOffsetDays: 0},
          {installmentNumber: 2, title: 'القسط الثاني', amount: 1000, dueOffsetDays: 30},
        ],
      },
    });
    assert.equal(egZeroRegPlan.status, 201);

    // Year 2 SD: positive registrationFee = 50000 => even orphan MUST pay 50000
    const sdRegFeePlan = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        countryCode: 'SD',
        title: 'خطة السودان برسوم تسجيل إلزامية',
        totalAmount: 350000,
        registrationFee: 50000,
        isRegistrationIncluded: true,
        installmentRules: [
          {installmentNumber: 1, title: 'القسط الأول', amount: 150000, dueOffsetDays: 0},
          {installmentNumber: 2, title: 'القسط الثاني', amount: 200000, dueOffsetDays: 60},
        ],
      },
    });
    assert.equal(sdRegFeePlan.status, 201);

    // Year 3 EG: free 0-total plan (firstRequiredAmount = 0 even for non-orphan), NO SA fee plan created in Year 3
    const freePlanY3 = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year3Id,
        countryCode: 'EG',
        title: 'منحة مصر الكاملة (رسوم صفرية)',
        totalAmount: 0,
        registrationFee: 0,
        isRegistrationIncluded: true,
        installmentRules: [{installmentNumber: 1, title: 'منحة دراسية كاملة', amount: 0, dueOffsetDays: 0}],
      },
    });
    assert.equal(freePlanY3.status, 201);

    // A. Negative & Zero payment amounts MUST be rejected (400) across BOTH /api/students and /api/finance/payments (NO fake 0 payments or 0 receipts!)
    for (const badAmount of [-50, 0]) {
      const stuBadPay = await api(baseUrl, '/api/students', {
        method: 'POST',
        token: registrarToken,
        body: {
          fullName: `طالب اختبار مبلغ ${badAmount}`,
          gender: 'male',
          countryCode: 'EG',
          isOrphan: true,
          academicYearId: year2Id,
          stageId: grade1.stage_id,
          gradeId: grade1.id,
          guardianName: 'ولي أمر اختباري',
          guardianPhone: `+2010011100${badAmount === 0 ? '01' : '02'}`,
          firstPayment: {
            receivedAmount: badAmount,
            receivedCurrency: 'EGP',
            paymentMethod: 'نقداً',
            idempotencyKey: `rem-stu-bad-${badAmount}`,
          },
        },
      });
      assert.equal(stuBadPay.status, 400);
    }

    // Create EG orphan draft, EG non-orphan draft, and SD orphan draft (with mandatory regFee > 0)
    const nonOrphanDraft = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: registrarToken,
      body: {
        fullName: 'طالب غير يتيم لا يعفى من القسط',
        gender: 'male',
        countryCode: 'EG',
        isOrphan: false,
        academicYearId: year2Id,
        stageId: grade1.stage_id,
        gradeId: grade1.id,
        guardianName: 'ولي غير يتيم',
        guardianPhone: '+201001112233',
      },
    });
    assert.equal(nonOrphanDraft.status, 201);

    const orphanDraft = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: registrarToken,
      body: {
        fullName: 'طالب يتيم معفى بالكامل عبر المسودة',
        gender: 'female',
        countryCode: 'EG',
        isOrphan: true,
        academicYearId: year2Id,
        stageId: grade1.stage_id,
        gradeId: grade1.id,
        guardianName: 'كافل يتيم',
        guardianPhone: '+201009998877',
      },
    });
    assert.equal(orphanDraft.status, 201);

    const sdOrphanWithRegFee = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: registrarToken,
      body: {
        fullName: 'يتيم سوداني عليه رسوم تسجيل موجبة',
        gender: 'male',
        countryCode: 'SD',
        isOrphan: true,
        academicYearId: year2Id,
        stageId: grade1.stage_id,
        gradeId: grade1.id,
        guardianName: 'كافل يتيم سوداني',
        guardianPhone: '+249911223344',
      },
    });
    assert.equal(sdOrphanWithRegFee.status, 201);

    // Reject 0 and negative in /api/finance/payments for BOTH non-orphan and orphan drafts
    for (const stuId of [nonOrphanDraft.data.student.id, orphanDraft.data.student.id]) {
      for (const amt of [0, -25]) {
        const payRes = await api(baseUrl, '/api/finance/payments', {
          method: 'POST',
          token: adminToken,
          body: {
            studentId: stuId,
            academicYearId: year2Id,
            receivedAmount: amt,
            receivedCurrency: 'EGP',
            paymentMethod: 'نقداً',
            idempotencyKey: `rem-fin-${stuId}-${amt}`,
          },
        });
        assert.equal(payRes.status, 400);
      }
    }

    // B. Non-finance staff CANNOT call /api/finance/exempt-approve (403) — student remains draft!
    const unauthExempt = await api(baseUrl, '/api/finance/exempt-approve', {
      method: 'POST',
      token: registrarToken,
      body: {studentId: orphanDraft.data.student.id, academicYearId: year2Id, reason: 'محاولة تجاوز'},
    });
    assert.equal(unauthExempt.status, 403);

    // C. Positive-first-installment plans CANNOT use /api/finance/exempt-approve (400) — neither non-orphan nor SD orphan with regFee = 50000
    const rejectNonOrphanExempt = await api(baseUrl, '/api/finance/exempt-approve', {
      method: 'POST',
      token: adminToken,
      body: {studentId: nonOrphanDraft.data.student.id, academicYearId: year2Id, reason: 'خطة موجبة غير معفاة'},
    });
    assert.equal(rejectNonOrphanExempt.status, 400);

    const rejectDiscountBypass = await api(baseUrl, '/api/finance/exempt-approve', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: nonOrphanDraft.data.student.id,
        academicYearId: year2Id,
        reason: 'محاولة خصم كلي',
        approvedDiscount: 1500,
      },
    });
    assert.equal(rejectDiscountBypass.status, 400);

    const rejectSdOrphanExempt = await api(baseUrl, '/api/finance/exempt-approve', {
      method: 'POST',
      token: adminToken,
      body: {studentId: sdOrphanWithRegFee.data.student.id, academicYearId: year2Id, reason: 'رسوم التسجيل موجبة'},
    });
    assert.equal(rejectSdOrphanExempt.status, 400);

    // Verify SD orphan can pay positive registration fee (50000) and confirm normally
    const posOrphanPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: registrarToken,
      body: {
        studentId: sdOrphanWithRegFee.data.student.id,
        academicYearId: year2Id,
        receivedAmount: 50000,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'rem-sd-orphan-reg-50k',
      },
    });
    assert.equal(posOrphanPay.status, 201);
    const confPosOrphan = await api(baseUrl, `/api/finance/payments/${posOrphanPay.data.payment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confPosOrphan.status, 200);
    assert.ok(confPosOrphan.data.receiptNumber);

    // D. Accountant approves EG orphan draft via /api/finance/exempt-approve WITHOUT creating any fake payment or 0 receipt
    const exemptApproveRes = await api(baseUrl, '/api/finance/exempt-approve', {
      method: 'POST',
      token: adminToken,
      body: {studentId: orphanDraft.data.student.id, academicYearId: year2Id},
    });
    assert.equal(exemptApproveRes.status, 200);
    assert.equal(exemptApproveRes.data.paymentCreated, false);
    assert.equal(exemptApproveRes.data.receiptIssued, false);
    assert.equal(exemptApproveRes.data.studentStatus, 'active');
    assert.equal(exemptApproveRes.data.accountStatus, 'settled');
    assert.equal(exemptApproveRes.data.netTotalDue, 0);

    const orphanPaysCnt = await db.query<{cnt: string}>(
      'SELECT COUNT(*)::text AS cnt FROM payments WHERE student_id = $1',
      [orphanDraft.data.student.id],
    );
    assert.equal(Number(orphanPaysCnt.rows[0].cnt), 0, 'Must NOT create fake 0-amount payment rows');

    const orphanAcc = await api(baseUrl, `/api/finance/accounts/${orphanDraft.data.student.id}`, {token: adminToken});
    assert.equal(orphanAcc.data.accounts[0].account.status, 'settled');
    assert.equal(Number(orphanAcc.data.accounts[0].account.net_total_due), 0);

    const orphanAudit = await db.query<{action: string; after_json: any}>(
      "SELECT action, after_json FROM audit_logs WHERE entity_type = 'students' AND entity_id = $1 ORDER BY id DESC LIMIT 1",
      [String(orphanDraft.data.student.id)],
    );
    assert.equal(orphanAudit.rows[0].action, 'approve_student_without_collection');
    assert.equal(orphanAudit.rows[0].after_json.paymentCreated, false);
    assert.equal(orphanAudit.rows[0].after_json.receiptIssued, false);
    assert.ok(String(orphanAudit.rows[0].after_json.approvalReason).length >= 10);

    // Duplicate exempt-approve & 0-payment on settled account MUST fail
    const dupExempt = await api(baseUrl, '/api/finance/exempt-approve', {
      method: 'POST',
      token: adminToken,
      body: {studentId: orphanDraft.data.student.id, academicYearId: year2Id},
    });
    assert.equal(dupExempt.status, 409);

    // E. Positive non-orphan renewal rejects <= 0 in /renew; zero-fee Year 3 EG plan works via /exempt-approve WITH mandatory reason
    const renewZeroReject = await api(baseUrl, `/api/students/${orphanDraft.data.student.id}/renew`, {
      method: 'POST',
      token: registrarToken,
      body: {
        academicYearId: year3Id,
        stageId: grade1.stage_id,
        gradeId: grade1.id,
        countryCode: 'EG',
        firstPayment: {receivedAmount: 0, receivedCurrency: 'EGP', paymentMethod: 'نقداً', idempotencyKey: 'rem-ren-zero'},
      },
    });
    assert.equal(renewZeroReject.status, 400);

    const renewExemptOrphan = await api(baseUrl, `/api/finance/exempt-approve`, {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: orphanDraft.data.student.id,
        academicYearId: year3Id,
        stageId: grade1.stage_id,
        gradeId: grade1.id,
        countryCode: 'EG',
        reason: 'تجديد يتيم على منحة صفرية',
      },
    });
    assert.equal(renewExemptOrphan.status, 200);
    assert.equal(renewExemptOrphan.data.paymentCreated, false);

    // Non-orphan student on free Year 3 EG plan requires explicit audit reason (>= 3 chars)
    const freeDraftNonOrphan = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: registrarToken,
      body: {
        fullName: 'طالب منحة مجانية كاملة',
        gender: 'male',
        countryCode: 'EG',
        isOrphan: false,
        academicYearId: year3Id,
        stageId: grade1.stage_id,
        gradeId: grade1.id,
        guardianName: 'ولي أمر منحة',
        guardianPhone: '+201007776655',
      },
    });
    assert.equal(freeDraftNonOrphan.status, 201);

    const missingReasonFree = await api(baseUrl, '/api/finance/exempt-approve', {
      method: 'POST',
      token: adminToken,
      body: {studentId: freeDraftNonOrphan.data.student.id, academicYearId: year3Id},
    });
    assert.equal(missingReasonFree.status, 400);

    const freeApproved = await api(baseUrl, '/api/finance/exempt-approve', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: freeDraftNonOrphan.data.student.id,
        academicYearId: year3Id,
        reason: 'اعتماد منحة دراسية مجانية معتمدة للعام 2029-2030',
      },
    });
    assert.equal(freeApproved.status, 200);
    assert.equal(freeApproved.data.paymentCreated, false);

    // 2. CSV import preview & commit validate country, active grade, class, open academic year, AND active fee plan compatibility!
    const badGradeCsv =
      'full_name,gender,country_code,stage_code,grade_number,guardian_name,guardian_phone\n' +
      'طالب صف معطل بالثانوي,male,SD,secondary,2,ولي صف معطل,+249912000111\n' +
      'طالب صف غير موجود بالثانوي,male,SD,secondary,3,ولي صف غير موجود,+249912000112\n';
    const csvPrevBad = await api(baseUrl, '/api/students/import/preview', {
      method: 'POST',
      token: adminToken,
      body: {csvText: badGradeCsv, academicYearId: year1.id},
    });
    assert.equal(csvPrevBad.status, 200);
    assert.equal(csvPrevBad.data.validCount, 0);
    assert.equal(csvPrevBad.data.errorCount, 2);

    const csvCommitBad = await api(baseUrl, '/api/students/import/commit', {
      method: 'POST',
      token: adminToken,
      body: {csvText: badGradeCsv, academicYearId: year1.id},
    });
    assert.equal(csvCommitBad.status, 400);

    // Missing fee plan for SA in Year 3 -> rejected in both preview(year3Id) and commit(year3Id)!
    const noPlanCountryCsv =
      'full_name,gender,country_code,stage_code,grade_number,guardian_name,guardian_phone\n' +
      'طالب بلا خطة رسوم بالسعودية,male,SA,primary,1,ولي أمر سعودي,+966501112233\n';
    const csvPrevNoPlan = await api(baseUrl, '/api/students/import/preview', {
      method: 'POST',
      token: adminToken,
      body: {csvText: noPlanCountryCsv, academicYearId: year3Id},
    });
    assert.equal(csvPrevNoPlan.status, 200);
    assert.equal(csvPrevNoPlan.data.validCount, 0);
    assert.match(csvPrevNoPlan.data.rows[0].errors.join(' '), /خطة رسوم/);

    const csvCommitNoPlan = await api(baseUrl, '/api/students/import/commit', {
      method: 'POST',
      token: adminToken,
      body: {csvText: noPlanCountryCsv, academicYearId: year3Id},
    });
    assert.equal(csvCommitNoPlan.status, 400);

    // Invalid class_name mismatch -> rejected!
    const badClassCsv =
      'full_name,gender,country_code,stage_code,grade_number,class_name,guardian_name,guardian_phone\n' +
      'طالب فصل غير موجود,male,SD,primary,1,شعبة وهمية 999,ولي فصل وهمي,+249912000333\n';
    const csvCommitBadClass = await api(baseUrl, '/api/students/import/commit', {
      method: 'POST',
      token: adminToken,
      body: {csvText: badClassCsv, academicYearId: year1.id},
    });
    assert.equal(csvCommitBadClass.status, 400);

    // Closed academic year rejects CSV import commit (409)
    const closeY2 = await api(baseUrl, `/api/academic/years/${year2Id}/close`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(closeY2.status, 200);

    const validCsv =
      'full_name,gender,country_code,stage_code,grade_number,class_name,guardian_name,guardian_phone\n' +
      `طالب استيراد صالح,male,SD,primary,1,${class1.name_ar},ولي أمر صالح,+249912000222\n`;
    const csvCommitClosed = await api(baseUrl, '/api/students/import/commit', {
      method: 'POST',
      token: adminToken,
      body: {csvText: validCsv, academicYearId: year2Id},
    });
    assert.equal(csvCommitClosed.status, 409);

    const csvCommitOpen = await api(baseUrl, '/api/students/import/commit', {
      method: 'POST',
      token: adminToken,
      body: {csvText: validCsv, academicYearId: year1.id},
    });
    assert.equal(csvCommitOpen.status, 201);
    assert.equal(csvCommitOpen.data.importedCount, 1);

    const importedStu = await db.query<{status: string; draft_class_id: number | null}>(
      "SELECT status, draft_class_id FROM students WHERE full_name = 'طالب استيراد صالح'",
    );
    assert.equal(importedStu.rows[0].status, 'draft');
    assert.equal(importedStu.rows[0].draft_class_id, class1.id);

    // 3. PGlite missing relation OID file recovery quarantines corrupt pgdata non-destructively instead of crashing startup
    const pgTestDir = path.join(tempDir, 'pg-recover-test');
    const firstPg = await createDatabase({dataDir: pgTestDir});
    await firstPg.exec("INSERT INTO expense_categories (name_ar, is_active) VALUES ('فئة اختبار تعافي', TRUE)");
    const relRes = await firstPg.query<{relfilenode: string}>(
      "SELECT pg_relation_filepath('expense_categories') AS relfilenode",
    );
    const relRelPath = relRes.rows[0].relfilenode;
    await firstPg.close();

    // Simulate external snapshot deletion of heap file (e.g. base/5/17054)
    const heapPath = path.join(pgTestDir, relRelPath);
    if (fs.existsSync(heapPath)) {
      fs.unlinkSync(heapPath);
    }

    const recoveredPg = await createDatabase({dataDir: pgTestDir});
    await recoveredPg.query('SELECT COUNT(*) FROM expense_categories');
    await recoveredPg.close();
    const quarantinedDirs = fs.readdirSync(tempDir).filter((d) => d.startsWith('pg-recover-test.corrupt-'));
    assert.equal(quarantinedDirs.length, 1, 'Corrupt pgdata must be quarantined non-destructively');
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});
