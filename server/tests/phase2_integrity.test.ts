import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createApp} from '../app.ts';
import {createDatabase} from '../db/client.ts';
import {seedBaselineConfig} from '../db/seed.ts';
import {
  addDaysIso,
  convertPaymentCurrency,
  isValidIsoDate,
  roundMoney,
  toIsoDate,
  validateAndNormalizeFeePlanInput,
} from '../lib/finance.ts';
import {ensureBootstrapSetupToken} from '../routes/auth.ts';

async function startPhase2Server() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eschool-p2-'));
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
      password: 'P2Admin!StrongPassword99',
      bootstrapToken,
    },
  });
  assert.equal(boot.status, 201);
  return boot.data.token as string;
}

test('Phase 2 Unit: roundMoney precision, ISO date validation/offset bounds, and fee-plan validation', () => {
  assert.equal(roundMoney(0.1 + 0.2), 0.3);
  assert.equal(roundMoney(1.005), 1.01);
  assert.equal(roundMoney(1000.005), 1000.01);
  assert.equal(Object.is(roundMoney(-0.0001), -0), false);
  assert.equal(roundMoney(-0.0001), 0);

  const conv = convertPaymentCurrency({
    receivedAmount: 33.33,
    receivedCurrency: 'SAR',
    accountCurrency: 'SDG',
    exchangeRate: 3.755,
  });
  assert.equal(conv.accountAmount, 125.15);

  assert.equal(isValidIsoDate('2026-02-28'), true);
  assert.equal(isValidIsoDate('2024-02-29'), true);
  assert.equal(isValidIsoDate('2026-02-29'), false);
  assert.equal(isValidIsoDate('2026-02-31'), false);
  assert.equal(isValidIsoDate('not-a-date'), false);

  assert.equal(toIsoDate('2026-10-15T12:00:00Z'), '2026-10-15');
  assert.equal(addDaysIso('2026-02-28', 2), '2026-03-02');
  assert.throws(() => toIsoDate('2026-02-31'));
  assert.throws(() => addDaysIso('2026-10-15', Number.NaN));
  assert.throws(() => addDaysIso('2026-10-15', 999999999));

  assert.throws(() =>
    validateAndNormalizeFeePlanInput({
      academicYearId: 1,
      countryCode: 'SD',
      title: 'خطة خاطئة',
      totalAmount: 1000,
      registrationFee: 200,
      isRegistrationIncluded: true,
      effectiveFrom: '2026-02-31',
      installmentRules: [{installmentNumber: 1, title: 'قسط 1', amount: 1000, dueOffsetDays: 0}],
    }),
  );

  assert.throws(() =>
    validateAndNormalizeFeePlanInput({
      academicYearId: 1,
      countryCode: 'SD',
      title: 'خطة أيام خاطئة',
      totalAmount: 1000,
      registrationFee: 200,
      isRegistrationIncluded: true,
      effectiveFrom: '2026-10-01',
      installmentRules: [{installmentNumber: 1, title: 'قسط 1', amount: 1000, dueOffsetDays: 'abc'}],
    }),
  );

  assert.throws(() =>
    validateAndNormalizeFeePlanInput({
      academicYearId: 1,
      countryCode: 'SD',
      title: 'خطة مجموع غير متطابق',
      totalAmount: 1000,
      registrationFee: 200,
      isRegistrationIncluded: true,
      effectiveFrom: '2026-10-01',
      installmentRules: [{installmentNumber: 1, title: 'قسط 1', amount: 900, dueOffsetDays: 0}],
    }),
  );

  const valid = validateAndNormalizeFeePlanInput({
    academicYearId: 1,
    countryCode: 'sd',
    title: 'خطة صحيحة',
    totalAmount: 1000,
    registrationFee: 200,
    isRegistrationIncluded: true,
    effectiveFrom: '2026-10-01',
    installmentRules: [
      {installmentNumber: 1, title: 'قسط 1', amount: 500, dueOffsetDays: 0},
      {installmentNumber: 2, title: 'قسط 2', amount: 500, dueOffsetDays: 30},
    ],
  });
  assert.equal(valid.countryCode, 'SD');
  assert.equal(valid.installmentRules.length, 2);
});

test('Phase 2 Integration: Historical years & receipts stay isolated across country change during renewal (before & after confirm)', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const grade1 = ov.data.grades.find((g: any) => g.stage_id === stageId && g.grade_number === 1);
    const grade2 = ov.data.grades.find((g: any) => g.stage_id === stageId && g.grade_number === 2);

    // 1. Register student in Sudan (SD) for Year 1 and confirm 1st payment
    const stuRes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'محمد عمر السوداني',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId: grade1.id,
        guardianName: 'عمر محمد',
        guardianPhone: '+249911001122',
        firstPayment: {
          receivedAmount: 110000,
          receivedCurrency: 'SDG',
          paymentMethod: 'تحويل بنكي',
          referenceNumber: 'SD-Y1-01',
          idempotencyKey: 'p2-hist-sd-1',
        },
      },
    });
    assert.equal(stuRes.status, 201);
    const studentId = stuRes.data.student.id as number;
    const pay1Id = stuRes.data.pendingPayment.id as number;

    const conf1 = await api(baseUrl, `/api/finance/payments/${pay1Id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(conf1.status, 200);
    const receipt1 = conf1.data.receiptNumber as string;
    assert.ok(conf1.data.guardianCredentials?.temporaryPassword);

    // Log in as Guardian to also verify Parent Portal historical isolation
    const gLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {
        mode: 'guardian',
        phone: '+249911001122',
        password: conf1.data.guardianCredentials.temporaryPassword,
      },
    });
    assert.equal(gLogin.status, 200);
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: gLogin.data.token,
      body: {
        currentPassword: conf1.data.guardianCredentials.temporaryPassword,
        newPassword: 'Guardian!StrongPass2026',
      },
    });
    const guardianToken = gLogin.data.token as string;

    // 2. Create Year 2 + active Saudi (SA) fee plan
    const y2Res = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2027-2028', startDate: '2027-09-01', endDate: '2028-06-30', isActive: false},
    });
    assert.equal(y2Res.status, 201);
    const year2Id = y2Res.data.year.id as number;

    const saPlanRes = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        countryCode: 'SA',
        title: 'خطة السعودية 2027-2028',
        totalAmount: 2400,
        registrationFee: 400,
        isRegistrationIncluded: true,
        effectiveFrom: '2027-09-01',
        installmentRules: [
          {installmentNumber: 1, title: 'القسط 1', amount: 1200, dueOffsetDays: 0},
          {installmentNumber: 2, title: 'القسط 2', amount: 1200, dueOffsetDays: 60},
        ],
      },
    });
    assert.equal(saPlanRes.status, 201);

    // 3. Initiate renewal in SA for Year 2 (BEFORE Accountant confirms!)
    const renewRes = await api(baseUrl, `/api/students/${studentId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId,
        gradeId: grade2.id,
        countryCode: 'SA',
        firstPayment: {
          receivedAmount: 1200,
          receivedCurrency: 'SAR',
          paymentMethod: 'تحويل بنكي',
          referenceNumber: 'SA-Y2-01',
          idempotencyKey: 'p2-hist-sa-2',
        },
      },
    });
    assert.equal(renewRes.status, 201);
    const pay2Id = renewRes.data.pendingPayment.id as number;

    // CRITICAL ASSERTIONS BEFORE CONFIRMATION:
    // Student master registration_country_code & draft placement MUST NOT have mutated yet
    const sqlStuBefore = await db.query<{
      registration_country_code: string;
      draft_academic_year_id: number;
      draft_grade_id: number;
    }>('SELECT registration_country_code, draft_academic_year_id, draft_grade_id FROM students WHERE id = $1', [studentId]);
    assert.equal(sqlStuBefore.rows[0].registration_country_code, 'SD');
    assert.equal(sqlStuBefore.rows[0].draft_academic_year_id, year1Id);
    assert.equal(sqlStuBefore.rows[0].draft_grade_id, grade1.id);

    // Historical Receipt 1 MUST still show SD / السودان
    const rcp1Before = await api(baseUrl, `/api/finance/receipts/${receipt1}`, {token: adminToken});
    assert.equal(rcp1Before.status, 200);
    assert.equal(rcp1Before.data.receipt.registration_country_code, 'SD');
    assert.equal(rcp1Before.data.receipt.country_name, 'السودان');

    // Dashboard pending payments shows target_country_name = السعودية for the pending Year 2 payment
    const dashBefore = await api(baseUrl, '/api/finance/dashboard', {token: adminToken});
    const pendingY2 = dashBefore.data.pendingPayments.find((p: any) => p.id === pay2Id);
    assert.ok(pendingY2);
    assert.equal(pendingY2.registration_country_code, 'SA');
    assert.equal(pendingY2.target_country_name, 'السعودية');

    // 4. Accountant confirms Year 2 SA renewal -> Receipt 2 issued
    const conf2 = await api(baseUrl, `/api/finance/payments/${pay2Id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(conf2.status, 200);
    const receipt2 = conf2.data.receiptNumber as string;

    // CRITICAL ASSERTIONS AFTER CONFIRMATION:
    // Receipt 1 MUST STILL permanently show SD / السودان!
    const rcp1After = await api(baseUrl, `/api/finance/receipts/${receipt1}`, {token: adminToken});
    assert.equal(rcp1After.status, 200);
    assert.equal(rcp1After.data.receipt.registration_country_code, 'SD');
    assert.equal(rcp1After.data.receipt.country_code, 'SD');
    assert.equal(rcp1After.data.receipt.country_name, 'السودان');

    // Receipt 2 shows SA / السعودية!
    const rcp2After = await api(baseUrl, `/api/finance/receipts/${receipt2}`, {token: adminToken});
    assert.equal(rcp2After.status, 200);
    assert.equal(rcp2After.data.receipt.registration_country_code, 'SA');
    assert.equal(rcp2After.data.receipt.country_code, 'SA');
    assert.equal(rcp2After.data.receipt.country_name, 'السعودية');

    // Student Profile & Parent Portal keep Year 1 (SD, SDG, arrears 330,000) independent from Year 2 (SA, SAR, arrears 1,200)
    const profileRes = await api(baseUrl, `/api/students/${studentId}`, {token: adminToken});
    assert.equal(profileRes.status, 200);
    assert.equal(profileRes.data.feeAccounts.length, 2);
    const y1Acc = profileRes.data.feeAccounts.find((a: any) => a.academic_year_id === year1Id);
    const y2Acc = profileRes.data.feeAccounts.find((a: any) => a.academic_year_id === year2Id);
    assert.equal(y1Acc.country_code, 'SD');
    assert.equal(y1Acc.currency_code, 'SDG');
    assert.equal(y2Acc.country_code, 'SA');
    assert.equal(y2Acc.currency_code, 'SAR');

    const pay1InProfile = profileRes.data.payments.find((p: any) => p.receipt_number === receipt1);
    const pay2InProfile = profileRes.data.payments.find((p: any) => p.receipt_number === receipt2);
    assert.equal(pay1InProfile.country_code, 'SD');
    assert.equal(pay2InProfile.country_code, 'SA');

    const parentChild = await api(baseUrl, `/api/parent/child/${studentId}`, {token: guardianToken});
    assert.equal(parentChild.status, 200);
    assert.equal(parentChild.data.financialStatements.length, 2);
    const pY1 = parentChild.data.financialStatements.find((f: any) => f.account.academic_year_id === year1Id);
    const pY2 = parentChild.data.financialStatements.find((f: any) => f.account.academic_year_id === year2Id);
    assert.equal(pY1.account.country_code, 'SD');
    assert.equal(pY1.summary.remainingBalance, 330000);
    assert.equal(pY2.account.country_code, 'SA');
    assert.equal(pY2.summary.remainingBalance, 1200);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 2 Integration: Reject invalid renewals (disallowed statuses, no prior enrollment, invalid placement/grade/class/country)', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stage1 = ov.data.stages[0];
    const stage2 = ov.data.stages[1];
    const grade1 = ov.data.grades.find((g: any) => g.stage_id === stage1.id);
    const gradeStage2 = ov.data.grades.find((g: any) => g.stage_id === stage2.id);

    const y2Res = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2027-2028', startDate: '2027-09-01', endDate: '2028-06-30', isActive: false},
    });
    const year2Id = y2Res.data.year.id as number;

    await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        countryCode: 'SD',
        title: 'خطة السودان 2027',
        totalAmount: 500000,
        registrationFee: 50000,
        isRegistrationIncluded: true,
        effectiveFrom: '2027-09-01',
        installmentRules: [
          {installmentNumber: 1, title: 'قسط 1', amount: 250000, dueOffsetDays: 0},
          {installmentNumber: 2, title: 'قسط 2', amount: 250000, dueOffsetDays: 60},
        ],
      },
    });

    // Create a class in Year 2 for gradeStage2 (so we can test mismatched gradeId/academicYearId on classId)
    const clsRes = await api(baseUrl, '/api/academic/classes', {
      method: 'POST',
      token: adminToken,
      body: {academicYearId: year2Id, gradeId: gradeStage2.id, nameAr: 'شعبة متوسطة أ'},
    });
    assert.equal(clsRes.status, 201);
    const wrongClassId = clsRes.data.classItem.id as number;

    // 1. Draft student (no first payment) -> MUST be rejected (409)
    const draftStu = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب مسودة',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId: stage1.id,
        gradeId: grade1.id,
        guardianName: 'ولي مسودة',
        guardianPhone: '+249911111001',
      },
    });
    assert.equal(draftStu.status, 201);
    assert.equal(
      (
        await api(baseUrl, `/api/students/${draftStu.data.student.id}/renew`, {
          method: 'POST',
          token: adminToken,
          body: {
            academicYearId: year2Id,
            stageId: stage1.id,
            gradeId: grade1.id,
            countryCode: 'SD',
            firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: 'inv-draft'},
          },
        })
      ).status,
      409,
    );

    // 2. Register active student with 1st payment confirmed -> then test disallowed statuses via SQL updates
    const actStu = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب حالات',
        gender: 'female',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId: stage1.id,
        gradeId: grade1.id,
        guardianName: 'ولي حالات',
        guardianPhone: '+249911111002',
        firstPayment: {receivedAmount: 110000, receivedCurrency: 'SDG', idempotencyKey: 'inv-act-1'},
      },
    });
    const actId = actStu.data.student.id as number;

    // pending_payment MUST be rejected (409)
    assert.equal(
      (
        await api(baseUrl, `/api/students/${actId}/renew`, {
          method: 'POST',
          token: adminToken,
          body: {
            academicYearId: year2Id,
            stageId: stage1.id,
            gradeId: grade1.id,
            countryCode: 'SD',
            firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: 'inv-pend'},
          },
        })
      ).status,
      409,
    );

    await api(baseUrl, `/api/finance/payments/${actStu.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });

    for (const forbiddenStatus of ['graduated', 'suspended', 'archived']) {
      await db.query('UPDATE students SET status = $1 WHERE id = $2', [forbiddenStatus, actId]);
      const r = await api(baseUrl, `/api/students/${actId}/renew`, {
        method: 'POST',
        token: adminToken,
        body: {
          academicYearId: year2Id,
          stageId: stage1.id,
          gradeId: grade1.id,
          countryCode: 'SD',
          firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: `inv-${forbiddenStatus}`},
        },
      });
      assert.equal(r.status, 409, `Status ${forbiddenStatus} must be blocked from renewal`);
    }

    // Restore active status and test placement validations
    await db.query("UPDATE students SET status = 'active' WHERE id = $1", [actId]);

    // Grade from wrong stage -> 400
    const badStageGrade = await api(baseUrl, `/api/students/${actId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: stage1.id,
        gradeId: gradeStage2.id,
        countryCode: 'SD',
        firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: 'inv-bad-sg'},
      },
    });
    assert.equal(badStageGrade.status, 400);

    // Class belonging to wrong grade -> 400
    const badClass = await api(baseUrl, `/api/students/${actId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: stage1.id,
        gradeId: grade1.id,
        classId: wrongClassId,
        countryCode: 'SD',
        firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: 'inv-bad-cls'},
      },
    });
    assert.equal(badClass.status, 400);

    // Inactive grade -> 400
    await db.query('UPDATE grades SET is_active = FALSE WHERE id = $1', [grade1.id]);
    const inactiveGrade = await api(baseUrl, `/api/students/${actId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: stage1.id,
        gradeId: grade1.id,
        countryCode: 'SD',
        firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: 'inv-inact-g'},
      },
    });
    assert.equal(inactiveGrade.status, 400);
    await db.query('UPDATE grades SET is_active = TRUE WHERE id = $1', [grade1.id]);

    // Empty curriculum_note grade -> 400
    await db.query("UPDATE grades SET curriculum_note = '' WHERE id = $1", [grade1.id]);
    const emptyCurrGrade = await api(baseUrl, `/api/students/${actId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: stage1.id,
        gradeId: grade1.id,
        countryCode: 'SD',
        firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: 'inv-empty-curr'},
      },
    });
    assert.equal(emptyCurrGrade.status, 400);
    await db.query("UPDATE grades SET curriculum_note = 'المنهج السوداني المعتمد' WHERE id = $1", [grade1.id]);

    // Inactive country -> 400
    await db.query("UPDATE countries SET is_active = FALSE WHERE code = 'SA'");
    const inactiveCountry = await api(baseUrl, `/api/students/${actId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: stage1.id,
        gradeId: grade1.id,
        countryCode: 'SA',
        firstPayment: {receivedAmount: 1000, receivedCurrency: 'SAR', idempotencyKey: 'inv-inact-c'},
      },
    });
    assert.equal(inactiveCountry.status, 400);
    await db.query("UPDATE countries SET is_active = TRUE WHERE code = 'SA'");

    // Withdrawn student WITH prior enrollment CAN renew -> 201
    await db.query("UPDATE students SET status = 'withdrawn' WHERE id = $1", [actId]);
    const withdrawnOk = await api(baseUrl, `/api/students/${actId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: stage1.id,
        gradeId: grade1.id,
        countryCode: 'SD',
        firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: 'ok-withdrawn'},
      },
    });
    assert.equal(withdrawnOk.status, 201);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 2 Concurrency & DB Constraint: Concurrent renewals with distinct idempotency keys & partial unique index', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const grade1 = ov.data.grades.find((g: any) => g.stage_id === stageId);

    const stuRes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب السباق',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId: grade1.id,
        guardianName: 'ولي السباق',
        guardianPhone: '+249911112000',
        firstPayment: {receivedAmount: 110000, receivedCurrency: 'SDG', idempotencyKey: 'race-init-1'},
      },
    });
    const studentId = stuRes.data.student.id as number;
    await api(baseUrl, `/api/finance/payments/${stuRes.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });

    const y2Res = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2027-2028', startDate: '2027-09-01', endDate: '2028-06-30', isActive: false},
    });
    const year2Id = y2Res.data.year.id as number;
    await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        countryCode: 'SD',
        title: 'خطة السباق 2027',
        totalAmount: 500000,
        registrationFee: 50000,
        isRegistrationIncluded: true,
        effectiveFrom: '2027-09-01',
        installmentRules: [
          {installmentNumber: 1, title: 'قسط 1', amount: 250000, dueOffsetDays: 0},
          {installmentNumber: 2, title: 'قسط 2', amount: 250000, dueOffsetDays: 60},
        ],
      },
    });

    // Fire 5 parallel renewal requests with 5 DIFFERENT idempotency keys
    const attempts = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        api(baseUrl, `/api/students/${studentId}/renew`, {
          method: 'POST',
          token: adminToken,
          body: {
            academicYearId: year2Id,
            stageId,
            gradeId: grade1.id,
            countryCode: 'SD',
            firstPayment: {
              receivedAmount: 250000,
              receivedCurrency: 'SDG',
              idempotencyKey: `concurrent-renew-${i}`,
            },
          },
        }),
      ),
    );
    const successes = attempts.filter((a) => a.status === 201);
    const conflicts = attempts.filter((a) => a.status === 409);
    assert.equal(successes.length, 1, 'Strictly 1 concurrent renewal must succeed');
    assert.equal(conflicts.length, 4, 'All 4 competing renewals must fail with 409');

    const pendingY2 = await db.query<{cnt: string}>(
      "SELECT COUNT(*)::text AS cnt FROM payments WHERE student_id = $1 AND academic_year_id = $2 AND is_first_installment = TRUE AND status IN ('pending', 'confirmed')",
      [studentId, year2Id],
    );
    assert.equal(Number(pendingY2.rows[0].cnt), 1);

    // Direct SQL level verification of partial unique index uq_payments_first_installment_active
    await assert.rejects(
      async () => {
        await db.query(
          `INSERT INTO payments (
            student_id, academic_year_id, received_amount, received_currency,
            exchange_rate_applied, account_amount, account_currency, payment_method,
            payment_date, idempotency_key, is_first_installment, status
          ) VALUES ($1, $2, 250000, 'SDG', 1, 250000, 'SDG', 'نقداً', CURRENT_DATE, 'sql-bypass-1', TRUE, 'pending')`,
          [studentId, year2Id],
        );
      },
      (err: any) => err?.code === '23505' || String(err?.message ?? '').includes('uq_payments_first_installment_active'),
    );

    // If the pending renewal payment is rejected, a fresh renewal attempt for that year MUST succeed again
    const firstRenewPayId = successes[0].data.pendingPayment.id as number;
    await db.query("UPDATE payments SET status = 'rejected' WHERE id = $1", [firstRenewPayId]);

    const retryRes = await api(baseUrl, `/api/students/${studentId}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId,
        gradeId: grade1.id,
        countryCode: 'SD',
        firstPayment: {
          receivedAmount: 250000,
          receivedCurrency: 'SDG',
          idempotencyKey: 'concurrent-renew-after-reject',
        },
      },
    });
    assert.equal(retryRes.status, 201);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 2 Integration: Reversing confirmed payment recalculates account status (settled <-> open) & blocks double-reverse', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const gradeId = ov.data.grades.find((g: any) => g.stage_id === stageId).id as number;

    // 1. Register Student 1 and pay full 440,000 SDG upfront -> settled
    const s1 = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب عكس السداد الكامل',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId,
        guardianName: 'ولي أمر عكس 1',
        guardianPhone: '+249911113001',
        firstPayment: {receivedAmount: 440000, receivedCurrency: 'SDG', idempotencyKey: 'rev-full-1'},
      },
    });
    const stu1Id = s1.data.student.id as number;
    const payFullId = s1.data.pendingPayment.id as number;
    await api(baseUrl, `/api/finance/payments/${payFullId}/confirm`, {method: 'POST', token: adminToken, body: {}});

    const accBefore = await db.query<{status: string}>(
      'SELECT status FROM student_fee_accounts WHERE student_id = $1 AND academic_year_id = $2',
      [stu1Id, year1Id],
    );
    assert.equal(accBefore.rows[0].status, 'settled');

    // Reverse full payment -> account MUST flip back to 'open'
    const rev1 = await api(baseUrl, `/api/finance/payments/${payFullId}/reverse`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'إشعار بنكي مرفوض من المصرف'},
    });
    assert.equal(rev1.status, 200);
    assert.ok(rev1.data.reversalId);

    const accAfter = await db.query<{status: string}>(
      'SELECT status FROM student_fee_accounts WHERE student_id = $1 AND academic_year_id = $2',
      [stu1Id, year1Id],
    );
    assert.equal(accAfter.rows[0].status, 'open');

    const stmtAfter = await api(baseUrl, `/api/finance/accounts/${stu1Id}`, {token: adminToken});
    assert.equal(stmtAfter.data.accounts[0].summary.confirmedPaid, 0);
    assert.equal(stmtAfter.data.accounts[0].summary.remainingBalance, 440000);

    // Double reversal MUST fail with 409 Conflict
    const revAgain = await api(baseUrl, `/api/finance/payments/${payFullId}/reverse`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'محاولة عكس مكررة'},
    });
    assert.equal(revAgain.status, 409);

    // Original payment & payment_reversals record both preserved
    const payCheck = await db.query<{status: string}>('SELECT status FROM payments WHERE id = $1', [payFullId]);
    assert.equal(payCheck.rows[0].status, 'reversed');
    const revCount = await db.query<{cnt: string}>(
      'SELECT COUNT(*)::text AS cnt FROM payment_reversals WHERE payment_id = $1',
      [payFullId],
    );
    assert.equal(Number(revCount.rows[0].cnt), 1);

    // 2. Multi-payment + overpayment reversal check
    const pA = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: stu1Id,
        academicYearId: year1Id,
        receivedAmount: 110000,
        receivedCurrency: 'SDG',
        idempotencyKey: 'rev-part-a',
      },
    });
    const pB = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: stu1Id,
        academicYearId: year1Id,
        receivedAmount: 330000,
        receivedCurrency: 'SDG',
        idempotencyKey: 'rev-part-b',
      },
    });
    const pC = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: stu1Id,
        academicYearId: year1Id,
        receivedAmount: 100000,
        receivedCurrency: 'SDG',
        idempotencyKey: 'rev-over-c',
      },
    });
    for (const id of [pA.data.payment.id, pB.data.payment.id, pC.data.payment.id]) {
      await api(baseUrl, `/api/finance/payments/${id}/confirm`, {method: 'POST', token: adminToken, body: {}});
    }

    // Reversing excess pC leaves 440,000 >= 440,000 -> remains 'settled'
    await api(baseUrl, `/api/finance/payments/${pC.data.payment.id}/reverse`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'استرداد مبلغ زائد عن الرسوم'},
    });
    const accStillSettled = await db.query<{status: string}>(
      'SELECT status FROM student_fee_accounts WHERE student_id = $1 AND academic_year_id = $2',
      [stu1Id, year1Id],
    );
    assert.equal(accStillSettled.rows[0].status, 'settled');

    // Reversing pB leaves 110,000 < 440,000 -> flips back to 'open'
    await api(baseUrl, `/api/finance/payments/${pB.data.payment.id}/reverse`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'عكس القسط الثاني'},
    });
    const accFlippedOpen = await db.query<{status: string}>(
      'SELECT status FROM student_fee_accounts WHERE student_id = $1 AND academic_year_id = $2',
      [stu1Id, year1Id],
    );
    assert.equal(accFlippedOpen.rows[0].status, 'open');
    const stmtMulti = await api(baseUrl, `/api/finance/accounts/${stu1Id}`, {token: adminToken});
    assert.equal(stmtMulti.data.accounts[0].summary.confirmedPaid, 110000);
    assert.equal(stmtMulti.data.accounts[0].summary.remainingBalance, 330000);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 2 Integration: Confirming pending payment with fee_account_id = NULL links account and syncs statement, dashboard, and parent portal', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const gradeId = ov.data.grades.find((g: any) => g.stage_id === stageId).id as number;

    const stuRes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب ربط الدفعات',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId,
        guardianName: 'ولي أمر الربط',
        guardianPhone: '+249911114001',
        firstPayment: {receivedAmount: 110000, receivedCurrency: 'SDG', idempotencyKey: 'null-link-1'},
      },
    });
    const studentId = stuRes.data.student.id as number;
    const conf1 = await api(baseUrl, `/api/finance/payments/${stuRes.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(conf1.status, 200);
    const feeAccountId = conf1.data.feeAccountId as number;

    const gLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'guardian', phone: '+249911114001', password: conf1.data.guardianCredentials.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: gLogin.data.token,
      body: {
        currentPassword: conf1.data.guardianCredentials.temporaryPassword,
        newPassword: 'Guardian!NullLink2026',
      },
    });
    const guardianToken = gLogin.data.token as string;

    // Simulate a pending payment stored with fee_account_id = NULL even though fee account already exists
    const unlinkedIns = await db.query<{id: number}>(
      `INSERT INTO payments (
        fee_account_id, student_id, academic_year_id, received_amount, received_currency,
        exchange_rate_applied, account_amount, account_currency, payment_method,
        payment_date, idempotency_key, is_first_installment, status
      ) VALUES (NULL, $1, $2, 330000, 'SDG', 1, 330000, 'SDG', 'تحويل بنكي', CURRENT_DATE, 'null-link-sub-2', FALSE, 'pending')
      RETURNING id`,
      [studentId, year1Id],
    );
    const unlinkedPayId = unlinkedIns.rows[0].id;

    // Confirm the unlinked payment
    const conf2 = await api(baseUrl, `/api/finance/payments/${unlinkedPayId}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(conf2.status, 200);
    assert.equal(conf2.data.feeAccountId, feeAccountId);

    // Verify DB payment row now has fee_account_id linked and student_fee_accounts became 'settled'
    const linkedPay = await db.query<{fee_account_id: number | null}>(
      'SELECT fee_account_id FROM payments WHERE id = $1',
      [unlinkedPayId],
    );
    assert.equal(linkedPay.rows[0].fee_account_id, feeAccountId);

    const accStatus = await db.query<{status: string}>('SELECT status FROM student_fee_accounts WHERE id = $1', [
      feeAccountId,
    ]);
    assert.equal(accStatus.rows[0].status, 'settled');

    // Verify Account Statement, Finance Dashboard, and Parent Portal all include 440,000
    const stmt = await api(baseUrl, `/api/finance/accounts/${studentId}`, {token: adminToken});
    assert.equal(stmt.data.accounts[0].summary.confirmedPaid, 440000);
    assert.equal(stmt.data.accounts[0].summary.remainingBalance, 0);

    const dash = await api(baseUrl, '/api/finance/dashboard', {token: adminToken});
    const sdRow = dash.data.byCountry.find((c: any) => c.countryCode === 'SD');
    assert.equal(sdRow.collected, 440000);
    assert.equal(sdRow.remaining, 0);

    const parentChild = await api(baseUrl, `/api/parent/child/${studentId}`, {token: guardianToken});
    assert.equal(parentChild.data.financialStatements[0].summary.confirmedPaid, 440000);
    assert.equal(parentChild.data.financialStatements[0].summary.remainingBalance, 0);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 2 Integration: Fee plan strict server validation & exchange rate immutability after later rate changes', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const gradeId = ov.data.grades.find((g: any) => g.stage_id === stageId).id as number;

    // 1. Fee plan validation via HTTP API (400 errors, no 500 Invalid time value)
    const badOffset = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year1Id,
        countryCode: 'SA',
        title: 'خطة بمدة غير صالحة',
        totalAmount: 1000,
        registrationFee: 200,
        isRegistrationIncluded: true,
        effectiveFrom: '2026-09-01',
        installmentRules: [{installmentNumber: 1, title: 'القسط 1', amount: 1000, dueOffsetDays: 'invalid-days'}],
      },
    });
    assert.equal(badOffset.status, 400);

    const badSum = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year1Id,
        countryCode: 'SA',
        title: 'خطة بمجموع مختلف',
        totalAmount: 1200,
        registrationFee: 200,
        isRegistrationIncluded: true,
        effectiveFrom: '2026-09-01',
        installmentRules: [{installmentNumber: 1, title: 'القسط 1', amount: 1000, dueOffsetDays: 0}],
      },
    });
    assert.equal(badSum.status, 400);

    const badDate = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year1Id,
        countryCode: 'SA',
        title: 'خطة بتاريخ مستحيل',
        totalAmount: 1000,
        registrationFee: 200,
        isRegistrationIncluded: true,
        effectiveFrom: '2026-02-31',
        installmentRules: [{installmentNumber: 1, title: 'القسط 1', amount: 1000, dueOffsetDays: 0}],
      },
    });
    assert.equal(badDate.status, 400);

    const badRegGreater = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year1Id,
        countryCode: 'SA',
        title: 'رسوم تسجيل أكبر من الإجمالي',
        totalAmount: 1000,
        registrationFee: 1500,
        isRegistrationIncluded: true,
        effectiveFrom: '2026-09-01',
        installmentRules: [{installmentNumber: 1, title: 'القسط 1', amount: 1000, dueOffsetDays: 0}],
      },
    });
    assert.equal(badRegGreater.status, 400);

    // 2. Exchange rate immutability across later rate update & fractional conversion accuracy
    const todayIso = new Date().toISOString().slice(0, 10);
    const rate1 = await api(baseUrl, '/api/academic/exchange-rates', {
      method: 'POST',
      token: adminToken,
      body: {fromCurrency: 'SAR', toCurrency: 'SDG', rate: 650.125, effectiveDate: todayIso},
    });
    assert.equal(rate1.status, 201);

    // Register student with 173.33 SAR -> expected 173.33 * 650.125 = 112686.16625 -> 112686.17 SDG
    const stuRes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب ثبات سعر الصرف',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId,
        guardianName: 'ولي أمر الصرف',
        guardianPhone: '+249911115001',
        firstPayment: {
          receivedAmount: 173.33,
          receivedCurrency: 'SAR',
          paymentMethod: 'حوالة خارجية',
          idempotencyKey: 'rate-immut-1',
        },
      },
    });
    assert.equal(stuRes.status, 201);
    assert.equal(Number(stuRes.data.pendingPayment.exchange_rate_applied), 650.125);
    assert.equal(Number(stuRes.data.pendingPayment.account_amount), 112686.17);

    // Also record a subsequent 33.33 SAR payment AFTER confirming 1st payment? First test 1st payment immutability!
    // Update SAR -> SDG exchange rate to 740.00 BEFORE Accountant confirms 1st payment!
    const rate2 = await api(baseUrl, '/api/academic/exchange-rates', {
      method: 'POST',
      token: adminToken,
      body: {fromCurrency: 'SAR', toCurrency: 'SDG', rate: 740, effectiveDate: todayIso},
    });
    assert.equal(rate2.status, 201);

    const confRes = await api(baseUrl, `/api/finance/payments/${stuRes.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confRes.status, 200);

    // Receipt, statement, and DB payment MUST retain historical rate 650.125 & amount 112686.17!
    const rcpRes = await api(baseUrl, `/api/finance/receipts/${confRes.data.receiptNumber}`, {token: adminToken});
    assert.equal(rcpRes.status, 200);
    assert.equal(Number(rcpRes.data.receipt.exchange_rate_applied), 650.125);
    assert.equal(Number(rcpRes.data.receipt.account_amount), 112686.17);

    const stmtRes = await api(baseUrl, `/api/finance/accounts/${stuRes.data.student.id}`, {token: adminToken});
    assert.equal(stmtRes.data.accounts[0].summary.confirmedPaid, 112686.17);
    assert.equal(stmtRes.data.accounts[0].summary.remainingBalance, roundMoney(440000 - 112686.17));

    // Also verify subsequent payment at 740 rate stays 740 even if rate changes to 800 before confirmation
    const subPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: stuRes.data.student.id,
        academicYearId: year1Id,
        receivedAmount: 33.33,
        receivedCurrency: 'SAR',
        paymentMethod: 'حوالة خارجية',
        idempotencyKey: 'rate-immut-sub-2',
      },
    });
    assert.equal(subPay.status, 201);
    assert.equal(Number(subPay.data.payment.exchange_rate_applied), 740);
    assert.equal(Number(subPay.data.payment.account_amount), 24664.2);

    await api(baseUrl, '/api/academic/exchange-rates', {
      method: 'POST',
      token: adminToken,
      body: {fromCurrency: 'SAR', toCurrency: 'SDG', rate: 800, effectiveDate: todayIso},
    });
    const confSub = await api(baseUrl, `/api/finance/payments/${subPay.data.payment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confSub.status, 200);
    const rcpSub = await api(baseUrl, `/api/finance/receipts/${confSub.data.receiptNumber}`, {token: adminToken});
    assert.equal(Number(rcpSub.data.receipt.exchange_rate_applied), 740);
    assert.equal(Number(rcpSub.data.receipt.account_amount), 24664.2);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 2 Integration: Fee plan pinning across plan updates while pending & non-included registration fee calculation', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const gradeId = ov.data.grades.find((g: any) => g.stage_id === stageId).id as number;

    // 1. Create Plan A for SA with isRegistrationIncluded = false (1000 tuition + 100 registration = 1100 total, 1st installment = 600)
    const planARes = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year1Id,
        countryCode: 'SA',
        title: 'خطة السعودية أ (غير شاملة للتسجيل)',
        totalAmount: 1000,
        registrationFee: 100,
        isRegistrationIncluded: false,
        effectiveFrom: '2026-09-01',
        installmentRules: [
          {installmentNumber: 1, title: 'القسط الأول', amount: 500, dueOffsetDays: 0},
          {installmentNumber: 2, title: 'القسط الثاني', amount: 500, dueOffsetDays: 60},
        ],
        deactivatePrevious: true,
      },
    });
    assert.equal(planARes.status, 201);
    const planAId = planARes.data.feePlan.id as number;

    // 2. Register student under Plan A with 1st installment 600 SAR (pending)
    const stuRes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب تثبيت خطة الرسوم',
        gender: 'male',
        countryCode: 'SA',
        academicYearId: year1Id,
        stageId,
        gradeId,
        guardianName: 'ولي أمر الخطة أ',
        guardianPhone: '+966501119001',
        firstPayment: {receivedAmount: 600, receivedCurrency: 'SAR', idempotencyKey: 'pin-plan-a-1'},
      },
    });
    assert.equal(stuRes.status, 201);
    const pendingPayId = stuRes.data.pendingPayment.id as number;
    assert.equal(stuRes.data.pendingPayment.fee_plan_id, planAId);

    // 3. Deactivate Plan A and replace it with Plan B (2000 SAR + 300 reg) BEFORE Accountant confirms Plan A's pending payment
    const planBRes = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year1Id,
        countryCode: 'SA',
        title: 'خطة السعودية ب الجديدة',
        totalAmount: 2000,
        registrationFee: 300,
        isRegistrationIncluded: true,
        effectiveFrom: '2026-09-15',
        installmentRules: [{installmentNumber: 1, title: 'دفعة كاملة', amount: 2000, dueOffsetDays: 0}],
        deactivatePrevious: true,
      },
    });
    assert.equal(planBRes.status, 201);
    const planBId = planBRes.data.feePlan.id as number;
    assert.notEqual(planBId, planAId);

    // 4. Confirm student's pending payment -> MUST lock Plan A (1100 SAR total, 600 + 500 installments), NOT Plan B!
    const confRes = await api(baseUrl, `/api/finance/payments/${pendingPayId}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confRes.status, 200);

    const accRes = await db.query<{
      fee_plan_id: number;
      locked_total_amount: string;
      locked_registration_fee: string;
      net_total_due: string;
      status: string;
    }>('SELECT fee_plan_id, locked_total_amount::text, locked_registration_fee::text, net_total_due::text, status FROM student_fee_accounts WHERE id = $1', [
      confRes.data.feeAccountId,
    ]);
    assert.equal(accRes.rows[0].fee_plan_id, planAId);
    assert.equal(Number(accRes.rows[0].locked_total_amount), 1100);
    assert.equal(Number(accRes.rows[0].locked_registration_fee), 100);
    assert.equal(Number(accRes.rows[0].net_total_due), 1100);
    assert.equal(accRes.rows[0].status, 'open');

    const stmt = await api(baseUrl, `/api/finance/accounts/${stuRes.data.student.id}`, {token: adminToken});
    assert.equal(stmt.status, 200);
    assert.equal(stmt.data.accounts[0].summary.netTotalDue, 1100);
    assert.equal(stmt.data.accounts[0].summary.confirmedPaid, 600);
    assert.equal(stmt.data.accounts[0].summary.remainingBalance, 500);
    assert.equal(stmt.data.accounts[0].summary.installments[0].amountDue, 600);
    assert.equal(stmt.data.accounts[0].summary.installments[0].status, 'paid');
    assert.equal(stmt.data.accounts[0].summary.installments[1].amountDue, 500);
    assert.equal(stmt.data.accounts[0].summary.installments[1].status, 'unpaid');
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 2 Integration: Pending payment rejection workflow, audit trail, status revert, and retry', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const gradeId = ov.data.grades.find((g: any) => g.stage_id === stageId).id as number;

    const year2Res = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2027-2028', startDate: '2027-09-01', endDate: '2028-06-01', isActive: false},
    });
    assert.equal(year2Res.status, 201);
    const year2Id = year2Res.data.year.id as number;

    await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        countryCode: 'SD',
        title: 'خطة السودان 2027',
        totalAmount: 500000,
        registrationFee: 60000,
        isRegistrationIncluded: true,
        effectiveFrom: '2027-09-01',
        installmentRules: [
          {installmentNumber: 1, title: 'القسط 1', amount: 250000, dueOffsetDays: 0},
          {installmentNumber: 2, title: 'القسط 2', amount: 250000, dueOffsetDays: 60},
        ],
      },
    });

    // 1. Register Student 1 with wrong pending payment
    const stu1 = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب رفض دفعة مبدئية',
        gender: 'female',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId,
        guardianName: 'ولي أمر الرفض',
        guardianPhone: '+249911116001',
        firstPayment: {receivedAmount: 110000, receivedCurrency: 'SDG', idempotencyKey: 'rej-first-1'},
      },
    });
    assert.equal(stu1.status, 201);
    const stu1Id = stu1.data.student.id as number;
    const firstPayId = stu1.data.pendingPayment.id as number;

    // Short/empty reason -> 400; nonexistent -> 404
    const badReason = await api(baseUrl, `/api/finance/payments/${firstPayId}/reject`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'لا'},
    });
    assert.equal(badReason.status, 400);

    const notFound = await api(baseUrl, '/api/finance/payments/999999/reject', {
      method: 'POST',
      token: adminToken,
      body: {reason: 'دفعة غير موجودة'},
    });
    assert.equal(notFound.status, 404);

    // Reject first installment -> payment='rejected', student status reverts from 'pending_payment' to 'draft'
    const rej1 = await api(baseUrl, `/api/finance/payments/${firstPayId}/reject`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'إشعار بنكي غير مطابق للمبلغ'},
    });
    assert.equal(rej1.status, 200);
    assert.equal(rej1.data.status, 'rejected');
    assert.equal(rej1.data.revertedStudentStatus, 'draft');

    // Rejecting again fails with 409
    const rejAgain = await api(baseUrl, `/api/finance/payments/${firstPayId}/reject`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'محاولة رفض مكررة'},
    });
    assert.equal(rejAgain.status, 409);

    const stuAfterRej = await db.query<{status: string}>('SELECT status FROM students WHERE id = $1', [stu1Id]);
    assert.equal(stuAfterRej.rows[0].status, 'draft');

    // Re-submit 1st installment & confirm -> succeeds and leaves rejected row unlinked/excluded
    const retryPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: stu1Id,
        academicYearId: year1Id,
        receivedAmount: 110000,
        receivedCurrency: 'SDG',
        idempotencyKey: 'rej-retry-1',
      },
    });
    assert.equal(retryPay.status, 201);
    const conf1 = await api(baseUrl, `/api/finance/payments/${retryPay.data.payment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(conf1.status, 200);

    // Confirming an already confirmed payment cannot be rejected (409)
    const rejConfirmed = await api(baseUrl, `/api/finance/payments/${retryPay.data.payment.id}/reject`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'محاولة رفض دفعة مؤكدة'},
    });
    assert.equal(rejConfirmed.status, 409);

    const rejectedRowCheck = await db.query<{fee_account_id: number | null; status: string; notes: string}>(
      'SELECT fee_account_id, status, notes FROM payments WHERE id = $1',
      [firstPayId],
    );
    assert.equal(rejectedRowCheck.rows[0].status, 'rejected');
    assert.equal(rejectedRowCheck.rows[0].fee_account_id, null);
    assert.ok(rejectedRowCheck.rows[0].notes.includes('إشعار بنكي غير مطابق للمبلغ'));

    // 2. Reject pending renewal payment for an ACTIVE student -> keeps student 'active', allows fresh renewal
    const renewPending = await api(baseUrl, `/api/students/${stu1Id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId,
        gradeId,
        countryCode: 'SD',
        firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: 'rej-renew-1'},
      },
    });
    assert.equal(renewPending.status, 201);
    const renewPayId = renewPending.data.pendingPayment.id as number;

    const rejRenew = await api(baseUrl, `/api/finance/payments/${renewPayId}/reject`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'تعديل الصف قبل التجديد'},
    });
    assert.equal(rejRenew.status, 200);
    assert.equal(rejRenew.data.revertedStudentStatus, null);

    const stuStillActive = await db.query<{status: string}>('SELECT status FROM students WHERE id = $1', [stu1Id]);
    assert.equal(stuStillActive.rows[0].status, 'active');

    const renewRetry = await api(baseUrl, `/api/students/${stu1Id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId,
        gradeId,
        countryCode: 'SD',
        firstPayment: {receivedAmount: 250000, receivedCurrency: 'SDG', idempotencyKey: 'rej-renew-2'},
      },
    });
    assert.equal(renewRetry.status, 201);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 2 Integration & Concurrency: Student PATCH/duplicate-race guards & RBAC separation for financial vs academic actions', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const grade1 = ov.data.grades.find((g: any) => g.stage_id === stageId && g.grade_number === 1);
    const grade2 = ov.data.grades.find((g: any) => g.stage_id === stageId && g.grade_number === 2);
    const classG1 = ov.data.classes.find((c: any) => c.grade_id === grade1.id && c.academic_year_id === year1Id);
    const classG2 = ov.data.classes.find((c: any) => c.grade_id === grade2.id && c.academic_year_id === year1Id);

    // Create academic-only staff (students.create + students.edit, NO finance.record_payment)
    const acadStaffCreate = await api(baseUrl, '/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {
        email: 'acad.only@school.test',
        fullName: 'موظف قبول بدون مالية',
        role: 'admin_employee',
        permissions: ['students.view', 'students.create', 'students.edit', 'academic.view'],
      },
    });
    assert.equal(acadStaffCreate.status, 201);
    const acadLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'acad.only@school.test', password: acadStaffCreate.data.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: acadLogin.data.token,
      body: {currentPassword: acadStaffCreate.data.temporaryPassword, newPassword: 'AcadOnly!2026'},
    });
    const acadToken = acadLogin.data.token as string;

    // 1. Academic-only staff CANNOT create student with firstPayment (403), CAN create draft (201)
    const deniedFinancialCreate = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: acadToken,
      body: {
        fullName: 'طالب مرفوض الصلاحية المالية',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId: grade1.id,
        guardianName: 'ولي أمر',
        guardianPhone: '+249911117001',
        firstPayment: {receivedAmount: 110000, receivedCurrency: 'SDG', idempotencyKey: 'no-fin-perm-1'},
      },
    });
    assert.equal(deniedFinancialCreate.status, 403);

    const draftOk = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: acadToken,
      body: {
        fullName: 'طالب مسودة مسموح',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId: grade1.id,
        guardianName: 'ولي أمر مسودة',
        guardianPhone: '+249911117002',
      },
    });
    assert.equal(draftOk.status, 201);
    const draftId = draftOk.data.student.id as number;

    // PATCH draft -> active MUST fail with 409! Invalid DOB MUST fail with 400!
    const badTransition = await api(baseUrl, `/api/students/${draftId}`, {
      method: 'PATCH',
      token: acadToken,
      body: {status: 'active'},
    });
    assert.equal(badTransition.status, 409);

    const badDob = await api(baseUrl, `/api/students/${draftId}`, {
      method: 'PATCH',
      token: acadToken,
      body: {dateOfBirth: '2026-02-31'},
    });
    assert.equal(badDob.status, 400);

    // 2. Concurrent duplicate registration race guard (same fullName + guardianPhone)
    const raceResults = await Promise.all(
      [1, 2, 3].map((i) =>
        api(baseUrl, '/api/students', {
          method: 'POST',
          token: adminToken,
          body: {
            fullName: 'طالب سباق التسجيل المكرر',
            gender: 'male',
            countryCode: 'SD',
            academicYearId: year1Id,
            stageId,
            gradeId: grade1.id,
            classId: classG1?.id ?? null,
            guardianName: 'ولي أمر السباق',
            guardianPhone: '+249911117099',
            firstPayment: {receivedAmount: 110000, receivedCurrency: 'SDG', idempotencyKey: `dup-race-${i}`},
          },
        }),
      ),
    );
    assert.equal(raceResults.filter((r) => r.status === 201).length, 1);
    assert.equal(raceResults.filter((r) => r.status === 409).length, 2);

    const activeStu = raceResults.find((r) => r.status === 201)!.data;
    const activeStuId = activeStu.student.id as number;

    // Academic-only staff CANNOT call /renew (requires BOTH students.create AND finance.record_payment -> 403)
    const deniedRenew = await api(baseUrl, `/api/students/${activeStuId}/renew`, {
      method: 'POST',
      token: acadToken,
      body: {
        academicYearId: year1Id,
        stageId,
        gradeId: grade1.id,
        countryCode: 'SD',
        firstPayment: {receivedAmount: 110000, receivedCurrency: 'SDG', idempotencyKey: 'no-fin-renew'},
      },
    });
    assert.equal(deniedRenew.status, 403);

    // Confirm activeStu first payment -> 'active'
    await api(baseUrl, `/api/finance/payments/${activeStu.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });

    // PATCH active -> graduated blocked (409); cross-grade classId blocked (400); valid active <-> suspended allowed (200)
    assert.equal(
      (await api(baseUrl, `/api/students/${activeStuId}`, {method: 'PATCH', token: adminToken, body: {status: 'graduated'}}))
        .status,
      409,
    );
    if (classG2) {
      assert.equal(
        (await api(baseUrl, `/api/students/${activeStuId}`, {method: 'PATCH', token: adminToken, body: {classId: classG2.id}}))
          .status,
        400,
      );
    }
    assert.equal(
      (await api(baseUrl, `/api/students/${activeStuId}`, {method: 'PATCH', token: adminToken, body: {status: 'suspended'}}))
        .status,
      200,
    );
    assert.equal(
      (
        await api(baseUrl, `/api/students/${activeStuId}`, {
          method: 'PATCH',
          token: adminToken,
          body: {status: 'active', ...(classG1 ? {classId: classG1.id} : {})},
        })
      ).status,
      200,
    );
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 2 Integration & Concurrency: Dashboard overpayment reconciliation, scoped payments listing, academic date/retain guards, and confirm/reverse lock', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const grade1 = ov.data.grades.find((g: any) => g.stage_id === stageId && g.grade_number === 1);
    const grade2 = ov.data.grades.find((g: any) => g.stage_id === stageId && g.grade_number === 2);

    // 1. Academic year date validation & promote retain inactive grade guard
    const badYearDate = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2028-bad', startDate: '2028-02-30', endDate: '2029-05-01'},
    });
    assert.equal(badYearDate.status, 400);

    const badYearOrder = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2028-order', startDate: '2028-09-01', endDate: '2028-01-01'},
    });
    assert.equal(badYearOrder.status, 400);

    const year2Res = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2027-2028', startDate: '2027-09-01', endDate: '2028-06-01', isActive: false},
    });
    assert.equal(year2Res.status, 201);
    const year2Id = year2Res.data.year.id as number;

    // 2. Scoped confirm-only & reverse-only permissions on GET /api/finance/payments
    const [confUser, revUser] = await Promise.all([
      api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {
          email: 'conf.only@school.test',
          fullName: 'محاسب اعتماد فقط',
          role: 'admin_employee',
          permissions: ['finance.confirm_payment', 'academic.view'],
        },
      }),
      api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {
          email: 'rev.only@school.test',
          fullName: 'مراجع عكس قيود فقط',
          role: 'admin_employee',
          permissions: ['finance.reverse_payment', 'academic.view'],
        },
      }),
    ]);
    const confLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'conf.only@school.test', password: confUser.data.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: confLogin.data.token,
      body: {currentPassword: confUser.data.temporaryPassword, newPassword: 'ConfOnly!2026'},
    });
    const revLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'rev.only@school.test', password: revUser.data.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: revLogin.data.token,
      body: {currentPassword: revUser.data.temporaryPassword, newPassword: 'RevOnly!2026'},
    });

    assert.equal((await api(baseUrl, '/api/finance/payments?status=pending', {token: confLogin.data.token})).status, 200);
    assert.equal((await api(baseUrl, '/api/finance/payments?status=confirmed', {token: confLogin.data.token})).status, 403);
    assert.equal((await api(baseUrl, '/api/finance/payments', {token: confLogin.data.token})).status, 403);
    assert.equal((await api(baseUrl, '/api/finance/payments?status=confirmed', {token: revLogin.data.token})).status, 200);
    assert.equal((await api(baseUrl, '/api/finance/payments?status=pending', {token: revLogin.data.token})).status, 403);

    // 3. Overpayment student -> byCountry must cap collected to expected and equal byCurrency & unifiedReport
    const overStu = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب سداد فائض للمطابقة',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId: grade1.id,
        guardianName: 'ولي أمر فائض',
        guardianPhone: '+249911118001',
        firstPayment: {receivedAmount: 500000, receivedCurrency: 'SDG', idempotencyKey: 'over-dash-1'},
      },
    });
    assert.equal(overStu.status, 201);
    const overPayId = overStu.data.pendingPayment.id as number;

    // Pending year-2 student to test academicYearId filter on dashboard
    const y2PendingStu = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب معلق سنة أخرى',
        gender: 'female',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId: grade2.id,
        guardianName: 'ولي أمر سنة 2',
        guardianPhone: '+249911118002',
        firstPayment: {receivedAmount: 110000, receivedCurrency: 'SDG', idempotencyKey: 'dash-filter-y1'},
      },
    });
    assert.equal(y2PendingStu.status, 201);

    // Concurrent confirmation attempts on overPayId -> strictly 1 succeeds, others return 409
    const confRace = await Promise.all(
      [1, 2, 3].map(() =>
        api(baseUrl, `/api/finance/payments/${overPayId}/confirm`, {
          method: 'POST',
          token: confLogin.data.token,
          body: {},
        }),
      ),
    );
    assert.equal(confRace.filter((r) => r.status === 200).length, 1);
    assert.equal(confRace.filter((r) => r.status === 409).length, 2);

    const dashAll = await api(baseUrl, '/api/finance/dashboard?targetCurrency=SDG', {token: adminToken});
    assert.equal(dashAll.status, 200);
    const sdCountry = dashAll.data.byCountry.find((r: any) => r.countryCode === 'SD');
    const sdgCurr = dashAll.data.byCurrency.SDG;
    assert.equal(sdCountry.expected, 440000);
    assert.equal(sdCountry.collected, 440000);
    assert.equal(sdCountry.remaining, 0);
    assert.equal(sdCountry.collected, sdgCurr.collectedAmount);
    assert.equal(dashAll.data.unifiedReport.collectedTotal, 440000);
    assert.equal(dashAll.data.pendingPayments.length, 1);

    const dashY2 = await api(baseUrl, `/api/finance/dashboard?academicYearId=${year2Id}`, {token: adminToken});
    assert.equal(dashY2.status, 200);
    assert.equal(dashY2.data.pendingPayments.length, 0);

    // 4. Bulk promotion endpoint is disabled (410 Gone) and must create zero enrollments
    const promoteDisabledRes = await api(baseUrl, `/api/academic/years/${year1Id}/promote`, {
      method: 'POST',
      token: adminToken,
      body: {
        targetAcademicYearId: year2Id,
        decisions: [{studentId: overStu.data.student.id, action: 'promote'}],
      },
    });
    assert.equal(promoteDisabledRes.status, 410);
    const y2EnrollmentsAfterPromote = await db.query<{cnt: string}>(
      'SELECT COUNT(*)::text AS cnt FROM enrollments WHERE academic_year_id = $1',
      [year2Id],
    );
    assert.equal(Number(y2EnrollmentsAfterPromote.rows[0].cnt), 0);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Least privilege: finance.expenses & finance.reverse_payment get 200 on GET /api/academic/years (narrow fields) and 403 on GET /api/academic/overview', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);

    const createAndLogin = async (email: string, fullName: string, permissions: string[]) => {
      const u = await api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {email, fullName, role: 'admin_employee', permissions},
      });
      assert.equal(u.status, 201);
      const l = await api(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: {mode: 'staff', email, password: u.data.temporaryPassword},
      });
      assert.equal(l.status, 200);
      const ch = await api(baseUrl, '/api/auth/change-password', {
        method: 'POST',
        token: l.data.token,
        body: {currentPassword: u.data.temporaryPassword, newPassword: 'StaffYears!2026'},
      });
      assert.equal(ch.status, 200);
      return l.data.token as string;
    };

    const [expToken, revToken, attToken] = await Promise.all([
      createAndLogin('exp.years@school.test', 'موظف مصروفات', ['finance.expenses']),
      createAndLogin('rev.years@school.test', 'مراجع عكس', ['finance.reverse_payment']),
      createAndLogin('att.years@school.test', 'موظف حضور', ['attendance.view']),
    ]);

    for (const token of [expToken, revToken]) {
      const ovRes = await api(baseUrl, '/api/academic/overview', {token});
      assert.equal(ovRes.status, 403);

      const yrRes = await api(baseUrl, '/api/academic/years', {token});
      assert.equal(yrRes.status, 200);
      assert.deepEqual(Object.keys(yrRes.data), ['academicYears']);
      assert.equal(Array.isArray(yrRes.data.academicYears), true);
      assert.equal(yrRes.data.academicYears.length >= 1, true);
      assert.equal('stages' in yrRes.data, false);
      assert.equal('grades' in yrRes.data, false);
      assert.equal('classes' in yrRes.data, false);
      assert.equal('subjects' in yrRes.data, false);
      assert.deepEqual(Object.keys(yrRes.data.academicYears[0]).sort(), [
        'id',
        'is_active',
        'is_closed',
        'name',
      ]);
    }

    // Non-finance user without finance.* gets 403 on /api/academic/years
    const attYears = await api(baseUrl, '/api/academic/years', {token: attToken});
    assert.equal(attYears.status, 403);

    // Expenses user can record an expense using academicYears[0].id from /api/academic/years
    const yrForExp = await api(baseUrl, '/api/academic/years', {token: expToken});
    const expCatalog = await api(baseUrl, '/api/finance/expenses', {token: expToken});
    assert.equal(expCatalog.status, 200);
    const addExp = await api(baseUrl, '/api/finance/expenses', {
      method: 'POST',
      token: expToken,
      body: {
        academicYearId: yrForExp.data.academicYears[0].id,
        categoryId: expCatalog.data.categories[0].id,
        description: 'مصروف تشغيلي عبر مسار السنوات الضيق',
        amount: 2500,
        currencyCode: 'SDG',
      },
    });
    assert.equal(addExp.status, 201);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Least privilege: guardians directory separation, narrow lookups, server verification, duplicate link 409, and CommunicationsView compatibility', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const grade1 = ov.data.grades.find((g: any) => g.stage_id === stageId && g.grade_number === 1);

    // Register two confirmed students with distinct guardians
    const createConfirmedStudent = async (opts: {
      fullName: string;
      guardianName: string;
      guardianPhone: string;
      altPhone?: string;
      idemKey: string;
    }) => {
      const stuRes = await api(baseUrl, '/api/students', {
        method: 'POST',
        token: adminToken,
        body: {
          fullName: opts.fullName,
          gender: 'male',
          countryCode: 'SD',
          academicYearId: year1Id,
          stageId,
          gradeId: grade1.id,
          guardianName: opts.guardianName,
          guardianPhone: opts.guardianPhone,
          guardianAltPhone: opts.altPhone,
          firstPayment: {
            receivedAmount: 110000,
            receivedCurrency: 'SDG',
            paymentMethod: 'نقداً',
            idempotencyKey: opts.idemKey,
          },
        },
      });
      assert.equal(stuRes.status, 201);
      const conf = await api(baseUrl, `/api/finance/payments/${stuRes.data.pendingPayment.id}/confirm`, {
        method: 'POST',
        token: adminToken,
        body: {},
      });
      assert.equal(conf.status, 200);
      const profile = await api(baseUrl, `/api/students/${stuRes.data.student.id}`, {token: adminToken});
      assert.equal(profile.status, 200);
      return {
        studentId: stuRes.data.student.id as number,
        studentCode: profile.data.student.student_code as string,
        guardianId: profile.data.guardians[0].id as number,
        guardianPhone: opts.guardianPhone,
      };
    };

    const s1 = await createConfirmedStudent({
      fullName: 'أحمد حسن الطالب',
      guardianName: 'حسن أحمد',
      guardianPhone: '+249911009901',
      altPhone: '+249911009999',
      idemKey: 'guard-lp-1',
    });
    const s2 = await createConfirmedStudent({
      fullName: 'خالد صالح الطالب',
      guardianName: 'صالح خالد',
      guardianPhone: '+249911009902',
      idemKey: 'guard-lp-2',
    });

    const createAndLogin = async (email: string, fullName: string, permissions: string[]) => {
      const u = await api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {email, fullName, role: 'admin_employee', permissions},
      });
      assert.equal(u.status, 201);
      const l = await api(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: {mode: 'staff', email, password: u.data.temporaryPassword},
      });
      assert.equal(l.status, 200);
      const ch = await api(baseUrl, '/api/auth/change-password', {
        method: 'POST',
        token: l.data.token,
        body: {currentPassword: u.data.temporaryPassword, newPassword: 'GuardLp!2026'},
      });
      assert.equal(ch.status, 200);
      return l.data.token as string;
    };

    const [viewOnlyToken, editOnlyToken, resetOnlyToken, commWithViewToken, commNoViewToken] =
      await Promise.all([
        createAndLogin('g.view@school.test', 'عارض أولياء', ['guardians.view']),
        createAndLogin('g.edit@school.test', 'معدل أولياء', ['guardians.edit']),
        createAndLogin('g.reset@school.test', 'مسؤول تحقق', ['guardians.reset_auth']),
        createAndLogin('comm.view@school.test', 'إعلانات مع عرض', ['announcements.manage', 'guardians.view']),
        createAndLogin('comm.noview@school.test', 'إعلانات بدون عرض', ['announcements.manage']),
      ]);

    // 1. Directory isolation: ONLY guardians.view can read /api/students/guardians/all
    assert.equal((await api(baseUrl, '/api/students/guardians/all', {token: viewOnlyToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/students/guardians/all', {token: commWithViewToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/students/guardians/all', {token: editOnlyToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/students/guardians/all', {token: resetOnlyToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/students/guardians/all', {token: commNoViewToken})).status, 403);

    // Neither editOnly nor resetOnly can list all students
    assert.equal((await api(baseUrl, '/api/students', {token: editOnlyToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/students', {token: resetOnlyToken})).status, 403);

    // 2. Narrow lookup: empty & partial rejected (400), exact phone returns narrow fields only
    for (const token of [editOnlyToken, resetOnlyToken]) {
      assert.equal((await api(baseUrl, '/api/students/guardians/lookup', {token})).status, 400);
      assert.equal((await api(baseUrl, '/api/students/guardians/lookup?phone=2499', {token})).status, 400);
      const lk = await api(
        baseUrl,
        `/api/students/guardians/lookup?phone=${encodeURIComponent(s1.guardianPhone)}`,
        {token},
      );
      assert.equal(lk.status, 200);
      assert.ok(lk.data.guardian);
      assert.deepEqual(Object.keys(lk.data.guardian).sort(), [
        'full_name',
        'id',
        'is_active',
        'must_change_password',
        'phone',
        'relation',
      ]);
      assert.equal('children' in lk.data.guardian, false);
      assert.equal('alt_phone' in lk.data.guardian, false);
    }

    // Narrow student lookup for linking
    assert.equal((await api(baseUrl, '/api/students/lookup-for-link', {token: editOnlyToken})).status, 400);
    assert.equal(
      (await api(baseUrl, '/api/students/lookup-for-link?studentCode=ab', {token: editOnlyToken})).status,
      400,
    );
    assert.equal(
      (
        await api(
          baseUrl,
          `/api/students/lookup-for-link?studentCode=${encodeURIComponent(s2.studentCode)}`,
          {token: resetOnlyToken},
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await api(
          baseUrl,
          `/api/students/lookup-for-link?studentCode=${encodeURIComponent(s2.studentCode)}`,
          {token: viewOnlyToken},
        )
      ).status,
      403,
    );
    const stuLk = await api(
      baseUrl,
      `/api/students/lookup-for-link?studentCode=${encodeURIComponent(s2.studentCode)}`,
      {token: editOnlyToken},
    );
    assert.equal(stuLk.status, 200);
    assert.deepEqual(Object.keys(stuLk.data.student).sort(), ['full_name', 'id', 'status', 'student_code']);
    assert.equal(stuLk.data.student.id, s2.studentId);

    // 3. Direct API permission bypass blocked (403)
    assert.equal(
      (
        await api(baseUrl, `/api/students/guardians/${s1.guardianId}/reset-password`, {
          method: 'POST',
          token: editOnlyToken,
          body: {
            identityVerified: true,
            verificationNote: 'تجاوز صلاحية',
            expectedPhone: s1.guardianPhone,
            verifiedStudentCode: s1.studentCode,
          },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await api(baseUrl, `/api/students/guardians/${s1.guardianId}/reset-password`, {
          method: 'POST',
          token: viewOnlyToken,
          body: {
            identityVerified: true,
            verificationNote: 'تجاوز صلاحية',
            expectedPhone: s1.guardianPhone,
            verifiedStudentCode: s1.studentCode,
          },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await api(baseUrl, `/api/students/guardians/${s1.guardianId}/link-student`, {
          method: 'POST',
          token: resetOnlyToken,
          body: {
            studentId: s2.studentId,
            identityVerified: true,
            expectedGuardianPhone: s1.guardianPhone,
            expectedStudentCode: s2.studentCode,
          },
        })
      ).status,
      403,
    );

    // 4. Reject blind identityVerified: true without server-verified phone & student code
    const blindReset = await api(baseUrl, `/api/students/guardians/${s1.guardianId}/reset-password`, {
      method: 'POST',
      token: resetOnlyToken,
      body: {identityVerified: true, verificationNote: 'تحقق شكلي فقط'},
    });
    assert.equal(blindReset.status, 403);

    const wrongCodeReset = await api(baseUrl, `/api/students/guardians/${s1.guardianId}/reset-password`, {
      method: 'POST',
      token: resetOnlyToken,
      body: {
        identityVerified: true,
        verificationNote: 'رمز ابن خاطئ',
        expectedPhone: s1.guardianPhone,
        verifiedStudentCode: s2.studentCode,
      },
    });
    assert.equal(wrongCodeReset.status, 403);

    // Valid reset-password + change-phone succeed and log to audit_logs
    const validReset = await api(baseUrl, `/api/students/guardians/${s1.guardianId}/reset-password`, {
      method: 'POST',
      token: resetOnlyToken,
      body: {
        identityVerified: true,
        verificationNote: 'مكالمة موثقة ومطابقة رمز الطالب',
        expectedPhone: s1.guardianPhone,
        verifiedStudentCode: s1.studentCode,
      },
    });
    assert.equal(validReset.status, 200);
    assert.ok(validReset.data.temporaryPassword);

    const newPhone = '+249911009955';
    const validPhoneChange = await api(baseUrl, `/api/students/guardians/${s1.guardianId}/change-phone`, {
      method: 'POST',
      token: resetOnlyToken,
      body: {
        newPhone,
        identityVerified: true,
        verificationNote: 'طلب تغيير هاتف موثق',
        expectedPhone: s1.guardianPhone,
        verifiedStudentCode: s1.studentCode,
      },
    });
    assert.equal(validPhoneChange.status, 200);

    // 5. Link student: reject mismatched expectedStudentCode, succeed on valid match, reject duplicate with 409 & no extra audit log
    const badCodeLink = await api(baseUrl, `/api/students/guardians/${s1.guardianId}/link-student`, {
      method: 'POST',
      token: editOnlyToken,
      body: {
        studentId: s2.studentId,
        identityVerified: true,
        expectedGuardianPhone: newPhone,
        expectedStudentCode: 'WRONG-CODE',
      },
    });
    assert.equal(badCodeLink.status, 403);

    const validLink = await api(baseUrl, `/api/students/guardians/${s1.guardianId}/link-student`, {
      method: 'POST',
      token: editOnlyToken,
      body: {
        studentId: s2.studentId,
        identityVerified: true,
        expectedGuardianPhone: newPhone,
        expectedStudentCode: s2.studentCode,
      },
    });
    assert.equal(validLink.status, 200);

    const dupLink = await api(baseUrl, `/api/students/guardians/${s1.guardianId}/link-student`, {
      method: 'POST',
      token: editOnlyToken,
      body: {
        studentId: s2.studentId,
        identityVerified: true,
        expectedGuardianPhone: newPhone,
        expectedStudentCode: s2.studentCode,
      },
    });
    assert.equal(dupLink.status, 409);

    const linkAudits = await db.query<{cnt: string}>(
      `SELECT COUNT(*)::text AS cnt FROM audit_logs
       WHERE action = 'link_student_to_guardian' AND entity_id = $1`,
      [`${s2.studentId}:${s1.guardianId}`],
    );
    assert.equal(Number(linkAudits.rows[0].cnt), 1);

    const resetAudits = await db.query<{cnt: string}>(
      `SELECT COUNT(*)::text AS cnt FROM audit_logs
       WHERE action IN ('admin_reset_guardian_password', 'admin_change_guardian_phone') AND entity_id = $1`,
      [String(s1.guardianId)],
    );
    assert.equal(Number(resetAudits.rows[0].cnt), 2);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Least privilege: guardian lookups and failed identity checks are rate limited per staff user', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startPhase2Server();
  try {
    const adminToken = await bootstrapAdmin(baseUrl, tokenFile);
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1Id = ov.data.academicYears[0].id as number;
    const stageId = ov.data.stages[0].id as number;
    const grade1 = ov.data.grades.find((g: any) => g.stage_id === stageId && g.grade_number === 1);

    const guardianPhone = '+249911008801';
    const stuRes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب اختبار حد المحاولات',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year1Id,
        stageId,
        gradeId: grade1.id,
        guardianName: 'ولي أمر اختبار الحد',
        guardianPhone,
        firstPayment: {
          receivedAmount: 110000,
          receivedCurrency: 'SDG',
          paymentMethod: 'نقداً',
          idempotencyKey: 'guard-rl-1',
        },
      },
    });
    assert.equal(stuRes.status, 201);
    const conf = await api(baseUrl, `/api/finance/payments/${stuRes.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(conf.status, 200);
    const profile = await api(baseUrl, `/api/students/${stuRes.data.student.id}`, {token: adminToken});
    assert.equal(profile.status, 200);
    const guardianId = profile.data.guardians[0].id as number;
    const studentCode = profile.data.student.student_code as string;

    const createAndLogin = async (email: string, fullName: string, permissions: string[]) => {
      const u = await api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {email, fullName, role: 'admin_employee', permissions},
      });
      assert.equal(u.status, 201);
      const l = await api(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: {mode: 'staff', email, password: u.data.temporaryPassword},
      });
      assert.equal(l.status, 200);
      const ch = await api(baseUrl, '/api/auth/change-password', {
        method: 'POST',
        token: l.data.token,
        body: {currentPassword: u.data.temporaryPassword, newPassword: 'GuardRl!2026'},
      });
      assert.equal(ch.status, 200);
      return l.data.token as string;
    };

    const resetToken = await createAndLogin('rl.reset@school.test', 'مسؤول تحقق للحد', ['guardians.reset_auth']);
    const editToken = await createAndLogin('rl.edit@school.test', 'معدل للحد', ['guardians.edit']);

    // 1. Five wrong identity checks are allowed (403), then even the correct code is blocked (429)
    const resetBody = (code: string) => ({
      method: 'POST',
      token: resetToken,
      body: {
        identityVerified: true,
        verificationNote: 'محاولة اختبار حد المحاولات',
        expectedPhone: guardianPhone,
        verifiedStudentCode: code,
      },
    });
    for (let i = 0; i < 5; i += 1) {
      const bad = await api(baseUrl, `/api/students/guardians/${guardianId}/reset-password`, resetBody('ES-0000-00000'));
      assert.equal(bad.status, 403);
    }
    const blockedCorrect = await api(
      baseUrl,
      `/api/students/guardians/${guardianId}/reset-password`,
      resetBody(studentCode),
    );
    assert.equal(blockedCorrect.status, 429);
    const resetAudits = await db.query<{cnt: string}>(
      `SELECT COUNT(*)::text AS cnt FROM audit_logs WHERE action = 'admin_reset_guardian_password'`,
    );
    assert.equal(Number(resetAudits.rows[0].cnt), 0);

    // 2. Thirty lookups are allowed, the 31st is blocked (429)
    for (let i = 0; i < 30; i += 1) {
      const lk = await api(baseUrl, '/api/students/lookup-for-link?studentCode=ES-9999-00001', {token: editToken});
      assert.equal(lk.status, 200);
      assert.equal(lk.data.student, null);
    }
    const lookupBlocked = await api(baseUrl, '/api/students/lookup-for-link?studentCode=ES-9999-00001', {
      token: editToken,
    });
    assert.equal(lookupBlocked.status, 429);

    // 3. Limits are per staff user: another user is not affected
    const otherUserLookup = await api(
      baseUrl,
      `/api/students/guardians/lookup?phone=${encodeURIComponent(guardianPhone)}`,
      {token: resetToken},
    );
    assert.equal(otherUserLookup.status, 200);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});


