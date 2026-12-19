import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createApp} from '../app.ts';
import {createDatabase, type DbClient} from '../db/client.ts';
import {seedBaselineConfig} from '../db/seed.ts';
import {
  assertPersistentDatabaseConfigured,
  assertProductionSecurityConfig,
  computeTotpCode,
  decryptJsonBackup,
  encryptJsonBackup,
  ensureRuntimeSessionSecret,
  sha256Hex,
  validateBackupKeyStrength,
  validateBootstrapTokenStrength,
  validateSessionSecretStrength,
} from '../lib/crypto.ts';
import {validateStudentImportRows} from '../lib/csv.ts';
import {
  aggregateByCurrency,
  computeFeeAccountPlanTerms,
  convertPaymentCurrency,
  convertTotalsToBaseCurrency,
  reconcileAccountSummary,
} from '../lib/finance.ts';
import {BACKUP_DELETE_ORDER, BACKUP_INSERT_ORDER} from '../routes/admin.ts';
import {ensureBootstrapSetupToken} from '../routes/auth.ts';

async function startTestServer(opts?: {dataDir?: string}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eschool-test-'));
  const tokenFile = path.join(tempDir, '.bootstrap-setup-token');
  const db = opts?.dataDir ? await createDatabase({dataDir: opts.dataDir}) : await createDatabase({inMemory: true});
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
  path: string,
  options?: {method?: string; token?: string; body?: unknown; headers?: Record<string, string>},
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: options?.method ?? 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers ?? {}),
      ...(options?.token ? {Authorization: `Bearer ${options.token}`} : {}),
    },
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return {status: res.status, data};
}

test('Pure finance math: Sudan plan, orphan exemption, registration fee, and multi-currency guards', () => {
  const sdPlan = {
    totalAmount: 440000,
    registrationFee: 40000,
    isRegistrationIncluded: true,
    installments: [
      {installmentNumber: 1, title: 'القسط 1', amount: 110000, dueOffsetDays: 0},
      {installmentNumber: 2, title: 'القسط 2', amount: 110000, dueOffsetDays: 30},
      {installmentNumber: 3, title: 'القسط 3', amount: 110000, dueOffsetDays: 60},
      {installmentNumber: 4, title: 'القسط 4', amount: 110000, dueOffsetDays: 90},
    ],
  };

  // Standard Sudan student (registration included -> no double charge)
  const standard = computeFeeAccountPlanTerms({
    plan: sdPlan,
    isOrphanExempt: false,
    anchorDateIso: '2026-10-11',
  });
  assert.equal(standard.lockedTotalAmount, 440000);
  assert.equal(standard.firstRequiredAmount, 110000);
  assert.equal(standard.schedule.length, 4);

  // Separate registration fee adds once to installment 1
  const sepPlan = {...sdPlan, totalAmount: 400000, registrationFee: 40000, isRegistrationIncluded: false};
  const sepTerms = computeFeeAccountPlanTerms({
    plan: sepPlan,
    isOrphanExempt: false,
    anchorDateIso: '2026-10-11',
  });
  assert.equal(sepTerms.lockedTotalAmount, 440000);

  // Orphan exemption: waives tuition installments, keeps registration fee only
  const orphanTerms = computeFeeAccountPlanTerms({
    plan: sdPlan,
    isOrphanExempt: true,
    anchorDateIso: '2026-10-11',
  });
  assert.equal(orphanTerms.netTotalDue, 40000);
  assert.equal(orphanTerms.firstRequiredAmount, 40000);
  assert.equal(orphanTerms.schedule.length, 1);

  // Cross-currency conversion keeps original & account amounts
  const cross = convertPaymentCurrency({
    receivedAmount: 100,
    receivedCurrency: 'USD',
    accountCurrency: 'EGP',
    exchangeRate: 50,
  });
  assert.equal(cross.receivedAmount, 100);
  assert.equal(cross.receivedCurrency, 'USD');
  assert.equal(cross.accountAmount, 5000);
  assert.equal(cross.accountCurrency, 'EGP');

  // Reconcile partial payment & reversal
  const rec = reconcileAccountSummary({
    netTotalDue: 440000,
    installments: [
      {id: 1, installmentNumber: 1, title: '1', amountDue: 110000, dueDate: '2026-10-11'},
      {id: 2, installmentNumber: 2, title: '2', amountDue: 110000, dueDate: '2026-11-10'},
    ],
    payments: [
      {amountAccountCurrency: 150000, status: 'confirmed'},
      {amountAccountCurrency: 50000, status: 'reversed'},
    ],
    todayIso: '2026-10-20',
  });
  assert.equal(rec.confirmedPaid, 150000);
  assert.equal(rec.remainingBalance, 290000);
  assert.equal(rec.installments[0].status, 'paid');
  assert.equal(rec.installments[1].status, 'partial');
  assert.equal(rec.installments[1].amountPaid, 40000);

  // Never mix currencies without explicit exchange rate
  const byCur = aggregateByCurrency([
    {currencyCode: 'SDG', expectedAmount: 440000, collectedAmount: 110000, remainingAmount: 330000},
    {currencyCode: 'SAR', expectedAmount: 1300, collectedAmount: 325, remainingAmount: 975},
  ]);
  assert.throws(() => convertTotalsToBaseCurrency({byCurrency: byCur, baseCurrency: 'SDG', ratesToBase: {}}));
  const unified = convertTotalsToBaseCurrency({
    byCurrency: byCur,
    baseCurrency: 'SDG',
    ratesToBase: {SAR: {rate: 600, effectiveDate: '2026-10-11'}},
  });
  assert.equal(unified.collectedTotal, 110000 + 325 * 600);
});

test('Security hardening: SESSION_SECRET >= 32 bytes in production & strong BACKUP_ENCRYPTION_KEY rules', () => {
  assert.equal(validateSessionSecretStrength('short-secret').valid, false);
  assert.equal(validateSessionSecretStrength('changeme-123456789012345678901234567890').valid, false);
  assert.equal(validateSessionSecretStrength('a'.repeat(40)).valid, false);
  assert.equal(
    validateSessionSecretStrength('9f4c2b7e81d04a3c9e5f1280ab7734cd8821fe09ac44d102').valid,
    true,
  );

  assert.equal(validateBackupKeyStrength('Short!1').valid, false);
  assert.equal(validateBackupKeyStrength('Weak8Chr').valid, false);
  assert.equal(validateBackupKeyStrength('onlylowercaseletters1234').valid, false);
  assert.equal(validateBackupKeyStrength('StrongBackup#Key!2026').valid, true);

  const prevEnv = process.env.NODE_ENV;
  const prevSess = process.env.SESSION_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.SESSION_SECRET;
    assert.throws(() => assertProductionSecurityConfig());

    process.env.SESSION_SECRET = 'too-short-secret';
    assert.throws(() => assertProductionSecurityConfig());

    process.env.SESSION_SECRET = 'd81c4f92a70e3b5c1928fe47a0123d56bc7890ef1234ab567890cd12ef34ab56';
    assert.doesNotThrow(() => assertProductionSecurityConfig());
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevSess !== undefined) process.env.SESSION_SECRET = prevSess;
    else delete process.env.SESSION_SECRET;
  }
});

test('Production startup: ensureRuntimeSessionSecret generates/persists CSPRNG secret when unset without hiding weak explicit secrets', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eschool-sess-'));
  const secretFile = path.join(tempDir, '.session-secret');
  const prevEnv = process.env.NODE_ENV;
  const prevSess = process.env.SESSION_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.SESSION_SECRET;

    const first = ensureRuntimeSessionSecret(secretFile);
    assert.equal(first.source, 'generated');
    const generated = process.env.SESSION_SECRET ?? '';
    assert.equal(validateSessionSecretStrength(generated).valid, true);
    assert.doesNotThrow(() => assertProductionSecurityConfig());

    delete process.env.SESSION_SECRET;
    const second = ensureRuntimeSessionSecret(secretFile);
    assert.equal(second.source, 'file');
    assert.equal(process.env.SESSION_SECRET, generated);

    process.env.SESSION_SECRET = 'too-short';
    const explicit = ensureRuntimeSessionSecret(secretFile);
    assert.equal(explicit.source, 'env');
    assert.throws(() => assertProductionSecurityConfig());
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevSess !== undefined) process.env.SESSION_SECRET = prevSess;
    else delete process.env.SESSION_SECRET;
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('End-to-end security, single-use bootstrap race guard, session revocation, student enrollment, RBAC, CSV, and backup verify', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startTestServer();
  try {
    const setupToken = fs.readFileSync(tokenFile, 'utf8').trim();
    assert.ok(setupToken.length >= 24);

    // 0. Bootstrap status does NOT leak admin email, and invalid/missing token is rejected
    const statusRes = await api(baseUrl, '/api/auth/bootstrap-status');
    assert.equal(statusRes.data.initialized, false);
    assert.equal((statusRes.data as Record<string, unknown>).initialAdminEmail, undefined);

    const noTokenBoot = await api(baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {email: 'electronic.school.mg@gmail.com', fullName: 'مهاجم', password: 'AttackPass!2026'},
    });
    assert.equal(noTokenBoot.status, 403);

    const wrongTokenBoot = await api(baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'مهاجم',
        password: 'AttackPass!2026',
        bootstrapToken: 'invalid-token',
      },
    });
    assert.equal(wrongTokenBoot.status, 403);

    // 1. Concurrent bootstrap race with valid token: ONLY ONE succeeds, 4 get 409!
    const concurrentBoots = await Promise.all(
      Array.from({length: 5}, () =>
        api(baseUrl, '/api/auth/bootstrap', {
          method: 'POST',
          body: {
            email: 'electronic.school.mg@gmail.com',
            fullName: 'أ. صلاح الدين',
            password: 'StrongAdminPassword!2026',
            bootstrapToken: setupToken,
            enableTotp: true,
          },
        }),
      ),
    );
    const createdBoots = concurrentBoots.filter((r) => r.status === 201);
    const conflictBoots = concurrentBoots.filter((r) => r.status === 409);
    assert.equal(createdBoots.length, 1);
    assert.equal(conflictBoots.length, 4);
    assert.equal(fs.existsSync(tokenFile), false, 'Bootstrap token file must be deleted immediately after use');

    const boot = createdBoots[0];
    const adminToken = boot.data.token as string;
    const totpSecret = boot.data.totpSetup.secret as string;
    const validTotp = computeTotpCode(totpSecret);

    const enableTotpRes = await api(baseUrl, '/api/auth/totp/enable', {
      method: 'POST',
      token: adminToken,
      body: {code: validTotp},
    });
    assert.equal(enableTotpRes.status, 200);

    // Login with TOTP verification (wrong TOTP rejected)
    const loginNoTotp = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'electronic.school.mg@gmail.com', password: 'StrongAdminPassword!2026'},
    });
    assert.equal(loginNoTotp.data.requiresTotp, true);

    const loginBadTotp = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {
        mode: 'staff',
        email: 'electronic.school.mg@gmail.com',
        password: 'StrongAdminPassword!2026',
        totpCode: '000000',
      },
    });
    if (computeTotpCode(totpSecret) !== '000000') {
      assert.equal(loginBadTotp.status, 401);
    }

    const loginWithTotp = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {
        mode: 'staff',
        email: 'electronic.school.mg@gmail.com',
        password: 'StrongAdminPassword!2026',
        totpCode: computeTotpCode(totpSecret),
      },
    });
    assert.equal(loginWithTotp.status, 200);
    assert.ok(loginWithTotp.data.token);

    // 2. Create Accountant user, test session revocation on password change, and verify RBAC restriction
    const accUser = await api(baseUrl, '/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {email: 'acc@school.test', fullName: 'محاسب المدرسة', role: 'accountant'},
    });
    assert.equal(accUser.status, 201);
    const accTempPass = accUser.data.temporaryPassword as string;

    const accLogin1 = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'acc@school.test', password: accTempPass},
    });
    const accLogin2 = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'acc@school.test', password: accTempPass},
    });
    const accToken = accLogin1.data.token as string;
    const accOtherToken = accLogin2.data.token as string;

    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: accToken,
      body: {currentPassword: accTempPass, newPassword: 'AccountantNewPass!2026'},
    });

    // Session 2 MUST be revoked immediately upon password change
    const revokedCheck = await api(baseUrl, '/api/auth/me', {token: accOtherToken});
    assert.equal(revokedCheck.status, 401);

    // Accountant MUST be blocked from user management and school settings
    const accBlocked = await api(baseUrl, '/api/admin/users', {token: accToken});
    assert.equal(accBlocked.status, 403);

    // 3. Get academic overview for IDs
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year2026 = ov.data.academicYears[0];
    const primaryStage = ov.data.stages.find((s: {code: string}) => s.code === 'primary');
    const grade1 = ov.data.grades.find((g: {stage_id: number; grade_number: number}) => g.stage_id === primaryStage.id && g.grade_number === 1);
    const class1 = ov.data.classes.find((c: {grade_id: number}) => c.grade_id === grade1.id);

    // 4. Register Student 1 (Sudan 440,000 SDG) with 1st installment (110,000) -> pending accountant confirmation
    const stu1 = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'محمد أحمد علي',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year2026.id,
        stageId: primaryStage.id,
        gradeId: grade1.id,
        classId: class1.id,
        guardianName: 'أحمد علي محمد',
        guardianPhone: '+249912345678',
        firstPayment: {
          receivedAmount: 110000,
          receivedCurrency: 'SDG',
          paymentMethod: 'تحويل بنكي',
          idempotencyKey: 'first-pay-stu1',
        },
      },
    });
    assert.equal(stu1.status, 201);
    assert.equal(stu1.data.student.status, 'pending_payment');

    // Duplicate idempotency key blocked!
    const dupPay = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'محمد أحمد علي آخر',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: year2026.id,
        stageId: primaryStage.id,
        gradeId: grade1.id,
        guardianName: 'أحمد علي',
        guardianPhone: '+249912345679',
        firstPayment: {
          receivedAmount: 110000,
          paymentMethod: 'نقداً',
          idempotencyKey: 'first-pay-stu1',
        },
      },
    });
    assert.equal(dupPay.status, 409);

    // Accountant confirms 1st installment -> activates student, creates receipt, installments, and auto-creates Guardian!
    const conf1 = await api(baseUrl, `/api/finance/payments/${stu1.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: accToken,
      body: {},
    });
    assert.equal(conf1.status, 200);
    assert.ok(conf1.data.studentCode.startsWith('ES-'));
    assert.ok(conf1.data.receiptNumber.startsWith('RCP-'));
    assert.ok(conf1.data.guardianCredentials.temporaryPassword);
    const guardianTempPass = conf1.data.guardianCredentials.temporaryPassword as string;

    // 5. Register Sibling (Student 2) with SAME guardian phone -> links to SAME guardian without duplicate account!
    const stu2 = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'فاطمة أحمد علي',
        gender: 'female',
        countryCode: 'SD',
        academicYearId: year2026.id,
        stageId: primaryStage.id,
        gradeId: grade1.id,
        classId: class1.id,
        guardianName: 'أحمد علي محمد',
        guardianPhone: '+249912345678',
        firstPayment: {
          receivedAmount: 110000,
          paymentMethod: 'نقداً',
          idempotencyKey: 'first-pay-stu2',
        },
      },
    });
    const conf2 = await api(baseUrl, `/api/finance/payments/${stu2.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: accToken,
      body: {},
    });
    assert.equal(conf2.status, 200);
    assert.equal(conf2.data.guardianCredentials, null); // Linked existing guardian, no duplicate!

    // 6. Register Student 3 in another family (Saudi 1,300 SAR)
    const stu3 = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'خالد عمر حسن',
        gender: 'male',
        countryCode: 'SA',
        academicYearId: year2026.id,
        stageId: primaryStage.id,
        gradeId: grade1.id,
        classId: class1.id,
        guardianName: 'عمر حسن',
        guardianPhone: '+966501234567',
        firstPayment: {
          receivedAmount: 325,
          receivedCurrency: 'SAR',
          paymentMethod: 'تحويل بنكي',
          idempotencyKey: 'first-pay-stu3',
        },
      },
    });
    await api(baseUrl, `/api/finance/payments/${stu3.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: accToken,
      body: {},
    });

    // 7. Guardian 1 login -> forced password change -> views ONLY their 2 children -> 403 on Student 3!
    const gLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'guardian', phone: '+249912345678', password: guardianTempPass},
    });
    assert.equal(gLogin.status, 200);
    assert.equal(gLogin.data.actor.mustChangePassword, true);
    const gToken = gLogin.data.token as string;

    // Blocked before changing password
    const gBlockedBeforeChange = await api(baseUrl, '/api/parent/overview', {token: gToken});
    assert.equal(gBlockedBeforeChange.status, 403);

    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: gToken,
      body: {currentPassword: guardianTempPass, newPassword: 'ParentNewPass!2026'},
    });

    const gOverview = await api(baseUrl, '/api/parent/overview', {token: gToken});
    assert.equal(gOverview.status, 200);
    assert.equal(gOverview.data.children.length, 2);

    // Attempting to view Student 3 (another family!) MUST return 403 Forbidden!
    const gCrossFamily = await api(baseUrl, `/api/parent/child/${stu3.data.student.id}`, {token: gToken});
    assert.equal(gCrossFamily.status, 403);

    // 8. Mid-year fee plan update does NOT alter Student 1's locked 440,000 SDG account!
    await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2026.id,
        countryCode: 'SD',
        title: 'خطة معدلة منتصف العام',
        totalAmount: 500000,
        registrationFee: 50000,
        isRegistrationIncluded: true,
        installmentRules: [{installmentNumber: 1, title: '1', amount: 500000, dueOffsetDays: 0}],
      },
    });
    const stu1Account = await api(baseUrl, `/api/finance/accounts/${stu1.data.student.id}`, {token: accToken});
    assert.equal(Number(stu1Account.data.accounts[0].account.locked_total_amount), 440000);

    // 9. Guarded delete: active student with financial records CANNOT be deleted (409)!
    const delActive = await api(baseUrl, `/api/students/${stu1.data.student.id}`, {
      method: 'DELETE',
      token: adminToken,
    });
    assert.equal(delActive.status, 409);

    // 10. Payment reversal preserves history
    const rev = await api(baseUrl, `/api/finance/payments/${stu2.data.pendingPayment.id}/reverse`, {
      method: 'POST',
      token: accToken,
      body: {reason: 'خطأ في رقم الإشعار البنكي'},
    });
    assert.equal(rev.status, 200);

    // 11. Attendance duplicate prevention
    const att1 = await api(baseUrl, '/api/ops/attendance/session', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2026.id,
        classId: class1.id,
        sessionDate: '2026-10-12',
        records: [{studentId: stu1.data.student.id, status: 'present'}],
      },
    });
    assert.equal(att1.status, 201);
    const attDup = await api(baseUrl, '/api/ops/attendance/session', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2026.id,
        classId: class1.id,
        sessionDate: '2026-10-12',
        records: [{studentId: stu1.data.student.id, status: 'absent'}],
      },
    });
    assert.equal(attDup.status, 400);

    // 12. CSV import validation detects duplicates & invalid rows
    const csvPreview = validateStudentImportRows({
      csvText:
        'full_name,gender,country_code,stage_code,grade_number,guardian_name,guardian_phone\n' +
        'محمد أحمد علي,male,SD,primary,1,أحمد علي محمد,+249912345678\n' +
        'طالب صحيح جديد,female,SA,primary,2,والد جديد,+966551122334\n',
      validCountryCodes: new Set(['SD', 'SA', 'EG']),
      existingStudentNamesWithGuardianPhone: new Set(['محمد أحمد علي::+249912345678']),
    });
    assert.equal(csvPreview.validCount, 1);
    assert.equal(csvPreview.errorCount, 1);

    // 13. Weak backup passphrase rejected, strong AES-256-GCM Export + Sandbox Verify
    const weakBackup = await api(baseUrl, '/api/admin/backup/export', {
      method: 'POST',
      token: adminToken,
      body: {passphrase: 'WeakPass1'},
    });
    assert.equal(weakBackup.status, 400);

    const strongBackupPass = 'BackupSecret#2026!StrongKey99';
    const backupExport = await api(baseUrl, '/api/admin/backup/export', {
      method: 'POST',
      token: adminToken,
      body: {passphrase: strongBackupPass},
    });
    assert.equal(backupExport.status, 200);
    assert.equal(backupExport.data.envelope.format, 'eschool-backup-v2');
    assert.equal(backupExport.data.envelope.algorithm, 'aes-256-gcm');

    const verifyRestore = await api(baseUrl, '/api/admin/backup/verify-restore', {
      method: 'POST',
      token: adminToken,
      body: {envelope: backupExport.data.envelope, passphrase: strongBackupPass},
    });
    assert.equal(verifyRestore.status, 200);
    assert.equal(verifyRestore.data.verified, true);
    assert.equal(verifyRestore.data.orphanPayments, 0);
    assert.ok(verifyRestore.data.totalRowsRestored > 10);

    // Verify wrong passphrase fails decryption
    assert.throws(() =>
      decryptJsonBackup(encryptJsonBackup({a: 1}, 'CorrectStrongPass!2026'), 'WrongStrongPass!2026'),
    );
  } finally {
    server.close();
    await (db as DbClient).close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Strict Foreign-Key topological backup INSERT & DELETE order matches pg_constraint', async () => {
  const db = await createDatabase({inMemory: true});
  try {
    const fkRes = await db.query<{child_table: string; parent_table: string}>(
      `SELECT tc.relname AS child_table, pc.relname AS parent_table
       FROM pg_constraint c
       JOIN pg_class tc ON tc.oid = c.conrelid
       JOIN pg_class pc ON pc.oid = c.confrelid
       JOIN pg_namespace ns ON ns.oid = tc.relnamespace
       WHERE c.contype = 'f' AND ns.nspname = 'public'`,
    );
    assert.ok(fkRes.rows.length > 20, 'Expected full schema FK constraints');

    const insertIdx = new Map<string, number>(BACKUP_INSERT_ORDER.map((t, i) => [t, i]));
    const deleteIdx = new Map<string, number>(BACKUP_DELETE_ORDER.map((t, i) => [t, i]));

    for (const edge of fkRes.rows) {
      assert.ok(insertIdx.has(edge.child_table), `Missing child table in BACKUP_INSERT_ORDER: ${edge.child_table}`);
      assert.ok(insertIdx.has(edge.parent_table), `Missing parent table in BACKUP_INSERT_ORDER: ${edge.parent_table}`);
      if (edge.child_table !== edge.parent_table) {
        assert.ok(
          insertIdx.get(edge.parent_table)! < insertIdx.get(edge.child_table)!,
          `Parent ${edge.parent_table} must precede child ${edge.child_table} in BACKUP_INSERT_ORDER`,
        );
        assert.ok(
          deleteIdx.get(edge.child_table)! < deleteIdx.get(edge.parent_table)!,
          `Child ${edge.child_table} must precede parent ${edge.parent_table} in BACKUP_DELETE_ORDER`,
        );
      }
    }
  } finally {
    await db.close();
  }
});

test('Separate persistent disk PostgreSQL cluster full backup restore + security guards + concurrency lock + sequence continuity', async () => {
  const srcDiskDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eschool-pg-src-'));
  const destDiskDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eschool-pg-dest-'));
  const strongKey = 'ProdBackup#Key!2026_SudanSchool';
  const adminPass = 'StrongAdminPassword!2026';

  let src = await startTestServer({dataDir: srcDiskDir});
  let exportedEnvelope: any;
  let originalStudentCode = '';
  let originalReceipt = '';
  let srcTotpSecret = '';

  try {
    const srcToken = fs.readFileSync(src.tokenFile, 'utf8').trim();
    const boot = await api(src.baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'أ. صلاح الدين',
        password: adminPass,
        bootstrapToken: srcToken,
        enableTotp: true,
      },
    });
    assert.equal(boot.status, 201);
    const adminToken = boot.data.token as string;
    srcTotpSecret = boot.data.totpSetup.secret as string;
    const enableTotp = await api(src.baseUrl, '/api/auth/totp/enable', {
      method: 'POST',
      token: adminToken,
      body: {code: computeTotpCode(srcTotpSecret)},
    });
    assert.equal(enableTotp.status, 200);

    // Create a non-super-admin employee WITH backup.manage permission to verify server blocks non-super_admin
    const empRes = await api(src.baseUrl, '/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {
        email: 'backup.emp@school.test',
        fullName: 'موظف نسخ',
        role: 'admin_employee',
        permissions: ['backup.manage'],
      },
    });
    assert.equal(empRes.status, 201);
    const empLogin = await api(src.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'backup.emp@school.test', password: empRes.data.temporaryPassword},
    });
    const empToken = empLogin.data.token as string;
    await api(src.baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: empToken,
      body: {currentPassword: empRes.data.temporaryPassword, newPassword: 'EmpStrongPass!2026'},
    });

    const ov = await api(src.baseUrl, '/api/academic/overview', {token: adminToken});
    const yearId = ov.data.academicYears[0].id;
    const stageId = ov.data.stages[0].id;
    const gradeId = ov.data.grades[0].id;
    const classItem = ov.data.classes.find((c: {grade_id: number}) => c.grade_id === gradeId);
    let subjectItem = ov.data.subjects.find((s: {grade_id: number}) => s.grade_id === gradeId);
    if (!subjectItem) {
      const subRes = await api(src.baseUrl, '/api/academic/subjects', {
        method: 'POST',
        token: adminToken,
        body: {gradeId, nameAr: 'اللغة العربية', maxMark: 100, passMark: 50},
      });
      assert.equal(subRes.status, 201);
      subjectItem = subRes.data.subject;
    }

    // Seed exchange_rates (entered_by -> users) + expenses + announcement + students + payment + reversal + attendance + exam results
    const rateRes = await api(src.baseUrl, '/api/academic/exchange-rates', {
      method: 'POST',
      token: adminToken,
      body: {fromCurrency: 'SAR', toCurrency: 'SDG', rate: 620, effectiveDate: '2026-10-10', notes: 'سعر مرجعي'},
    });
    assert.equal(rateRes.status, 201);

    const expCats = await api(src.baseUrl, '/api/finance/expenses', {token: adminToken});
    const expenseRes = await api(src.baseUrl, '/api/finance/expenses', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: yearId,
        categoryId: expCats.data.categories[0].id,
        description: 'اشتراك منصة البث',
        amount: 25000,
        currencyCode: 'SDG',
      },
    });
    assert.equal(expenseRes.status, 201);

    const stu = await api(src.baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب حفظ دائم',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: yearId,
        stageId,
        gradeId,
        classId: classItem.id,
        guardianName: 'ولي أمر دائم',
        guardianPhone: '+249911009988',
        firstPayment: {
          receivedAmount: 110000,
          paymentMethod: 'تحويل بنكي',
          idempotencyKey: 'disk-restore-pay-1',
        },
      },
    });
    assert.equal(stu.status, 201);

    const conf = await api(src.baseUrl, `/api/finance/payments/${stu.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(conf.status, 200);
    originalStudentCode = conf.data.studentCode;
    originalReceipt = conf.data.receiptNumber;

    // Add a 2nd payment & reverse it so payment_reversals is populated
    const pay2 = await api(src.baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: stu.data.student.id,
        academicYearId: yearId,
        receivedAmount: 10000,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'disk-restore-pay-rev',
      },
    });
    assert.equal(pay2.status, 201);
    const confPay2 = await api(src.baseUrl, `/api/finance/payments/${pay2.data.payment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confPay2.status, 200);
    const revRes = await api(src.baseUrl, `/api/finance/payments/${pay2.data.payment.id}/reverse`, {
      method: 'POST',
      token: adminToken,
      body: {reason: 'عكس تجريبي لاختبار النسخة الاحتياطية'},
    });
    assert.equal(revRes.status, 200);

    // Attendance session (absent triggers guardian notification)
    const attRes = await api(src.baseUrl, '/api/ops/attendance/session', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: yearId,
        classId: classItem.id,
        sessionDate: '2026-10-15',
        records: [{studentId: stu.data.student.id, status: 'absent', notes: 'عذر صحي'}],
      },
    });
    assert.equal(attRes.status, 201);

    // Examination & student result
    const scaleRes = await api(src.baseUrl, '/api/ops/grading-scales', {
      method: 'POST',
      token: adminToken,
      body: {
        nameAr: 'السلم القياسي',
        passPercentage: 50,
        rules: [
          {label: 'ممتاز', minPercentage: 85},
          {label: 'جيد جداً', minPercentage: 75},
          {label: 'ناجح', minPercentage: 50},
        ],
      },
    });
    assert.equal(scaleRes.status, 201);
    const examRes = await api(src.baseUrl, '/api/ops/exams', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: yearId,
        gradeId,
        gradingScaleId: scaleRes.data.scale.id,
        title: 'امتحان الشهر الأول',
        termName: 'الفصل الأول',
        subjects: [{subjectId: subjectItem.id, maxMark: 100, passMark: 50}],
      },
    });
    assert.equal(examRes.status, 201);
    const marksRes = await api(src.baseUrl, `/api/ops/exams/${examRes.data.exam.id}/marks`, {
      method: 'POST',
      token: adminToken,
      body: {entries: [{studentId: stu.data.student.id, subjectId: subjectItem.id, score: 92}]},
    });
    assert.equal(marksRes.status, 200);

    // Announcement
    const annRes = await api(src.baseUrl, '/api/ops/announcements', {
      method: 'POST',
      token: adminToken,
      body: {title: 'بداية العام الدراسي', body: 'نرحب بجميع الطلاب وأولياء الأمور.', targetScope: 'all'},
    });
    assert.equal(annRes.status, 201);

    const expRes = await api(src.baseUrl, '/api/admin/backup/export', {
      method: 'POST',
      token: adminToken,
      body: {passphrase: strongKey},
    });
    assert.equal(expRes.status, 200);
    exportedEnvelope = expRes.data.envelope;

    // Security guard checks on /backup/restore:
    // 1. Non-super-admin (even with backup.manage) -> 403
    const nonAdminRestore = await api(src.baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: empToken,
      headers: {'X-Requested-With': 'ESchool-Restore'},
      body: {
        envelope: exportedEnvelope,
        passphrase: strongKey,
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: 'EmpStrongPass!2026',
      },
    });
    assert.equal(nonAdminRestore.status, 403);

    // 2. Missing X-Requested-With anti-CSRF header -> 403
    const noCsrfRestore = await api(src.baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: adminToken,
      body: {
        envelope: exportedEnvelope,
        passphrase: strongKey,
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: adminPass,
        totpCode: computeTotpCode(srcTotpSecret),
      },
    });
    assert.equal(noCsrfRestore.status, 403);

    // 3. Cross-origin Origin header -> 403
    const crossOriginRestore = await api(src.baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: adminToken,
      headers: {'X-Requested-With': 'ESchool-Restore', Origin: 'https://evil.example.com'},
      body: {
        envelope: exportedEnvelope,
        passphrase: strongKey,
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: adminPass,
        totpCode: computeTotpCode(srcTotpSecret),
      },
    });
    assert.equal(crossOriginRestore.status, 403);

    // 4. Wrong admin password -> 401
    const badAdminPassRestore = await api(src.baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: adminToken,
      headers: {'X-Requested-With': 'ESchool-Restore'},
      body: {
        envelope: exportedEnvelope,
        passphrase: strongKey,
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: 'WrongAdminPassword!',
        totpCode: computeTotpCode(srcTotpSecret),
      },
    });
    assert.equal(badAdminPassRestore.status, 401);

    // 5. Wrong TOTP when TOTP enabled -> 401
    const badTotpCode = computeTotpCode(srcTotpSecret) === '000000' ? '111111' : '000000';
    const badTotpRestore = await api(src.baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: adminToken,
      headers: {'X-Requested-With': 'ESchool-Restore'},
      body: {
        envelope: exportedEnvelope,
        passphrase: strongKey,
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: adminPass,
        totpCode: badTotpCode,
      },
    });
    assert.equal(badTotpRestore.status, 401);

    // 6. Wrong backup passphrase & tampered envelope -> 400 (ZERO deletes!)
    const badPassRestore = await api(src.baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: adminToken,
      headers: {'X-Requested-With': 'ESchool-Restore'},
      body: {
        envelope: exportedEnvelope,
        passphrase: 'WrongPassphrase!2026',
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: adminPass,
        totpCode: computeTotpCode(srcTotpSecret),
      },
    });
    assert.equal(badPassRestore.status, 400);

    const tamperedEnvelope = {
      ...exportedEnvelope,
      ciphertext: 'AAAA' + exportedEnvelope.ciphertext.slice(4),
    };
    const tamperedRestore = await api(src.baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: adminToken,
      headers: {'X-Requested-With': 'ESchool-Restore'},
      body: {
        envelope: tamperedEnvelope,
        passphrase: strongKey,
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: adminPass,
        totpCode: computeTotpCode(srcTotpSecret),
      },
    });
    assert.equal(tamperedRestore.status, 400);

    // 7. Mid-transaction CHECK constraint violation triggers full ROLLBACK keeping Source DB untouched
    const corruptedSqlEnvelope = encryptJsonBackup(
      {
        exportedAt: new Date().toISOString(),
        schemaVersion: '2.0.0',
        tables: {
          academic_years: [],
          school_settings: [],
          educational_stages: [],
          grades: [],
          classes: [],
          subjects: [],
          countries: [],
          fee_plans: [],
          users: [{id: 1, email: 'a@b.c', full_name: 'Admin', role: 'super_admin', password_hash: 'x', is_active: true}],
          exchange_rates: [],
          bootstrap_state: [],
          guardians: [],
          students: [{id: 1, full_name: 'فاشل', gender: 'invalid_gender', registration_country_code: 'SD', status: 'active'}],
        },
      },
      strongKey,
    );
    const rolledBackRestore = await api(src.baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: adminToken,
      headers: {'X-Requested-With': 'ESchool-Restore'},
      body: {
        envelope: corruptedSqlEnvelope,
        passphrase: strongKey,
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: adminPass,
        totpCode: computeTotpCode(srcTotpSecret),
      },
    });
    assert.equal(rolledBackRestore.status, 400);

    const intactStudents = await api(src.baseUrl, '/api/students', {token: adminToken});
    assert.equal(intactStudents.data.students.length, 1);
    assert.equal(intactStudents.data.students[0].student_code, originalStudentCode);

    const failAudit = await src.db.query<{cnt: string}>(
      "SELECT COUNT(*)::text AS cnt FROM audit_logs WHERE action = 'restore_database_failed'",
    );
    assert.ok(Number(failAudit.rows[0].cnt) >= 4, 'Failed restore attempts must be logged to audit_logs');
  } finally {
    src.server.close();
    await src.db.close();
    fs.rmSync(src.tempDir, {recursive: true, force: true});
  }

  // Restore onto a COMPLETELY SEPARATE persistent disk PostgreSQL cluster B + verify concurrency guard!
  let dest1 = await startTestServer({dataDir: destDiskDir});
  let oldDestToken = '';
  try {
    const destSetupToken = fs.readFileSync(dest1.tokenFile, 'utf8').trim();
    const destPass = 'TempDestPassword!2026';
    const destBoot = await api(dest1.baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'مدير مؤقت قبل الاستعادة',
        password: destPass,
        bootstrapToken: destSetupToken,
        enableTotp: false,
      },
    });
    assert.equal(destBoot.status, 201);
    oldDestToken = destBoot.data.token as string;

    // Pause before the first restore transaction opens so PGlite stays free for r2's auth middleware while restoreInProgress lock is active (409)
    const origDestTransaction = dest1.db.transaction.bind(dest1.db);
    let delayedOnce = false;
    dest1.db.transaction = (async <T>(fn: (tx: typeof dest1.db) => Promise<T>) => {
      if (!delayedOnce) {
        delayedOnce = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      return origDestTransaction(fn);
    }) as typeof dest1.db.transaction;

    // Concurrent restore protection: fire 2 simultaneous restore requests -> ONLY ONE succeeds (200), parallel rejected (409)!
    const [r1, r2] = await Promise.all([
      api(dest1.baseUrl, '/api/admin/backup/restore', {
        method: 'POST',
        token: oldDestToken,
        headers: {'X-Requested-With': 'ESchool-Restore'},
        body: {
          envelope: exportedEnvelope,
          passphrase: strongKey,
          confirm: 'RESTORE_CONFIRMED',
          adminPassword: destPass,
        },
      }),
      api(dest1.baseUrl, '/api/admin/backup/restore', {
        method: 'POST',
        token: oldDestToken,
        headers: {'X-Requested-With': 'ESchool-Restore'},
        body: {
          envelope: exportedEnvelope,
          passphrase: strongKey,
          confirm: 'RESTORE_CONFIRMED',
          adminPassword: destPass,
        },
      }),
    ]);
    dest1.db.transaction = origDestTransaction;
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);

    // Old session token MUST be invalidated immediately inside restore tx!
    const oldSessionCheck = await api(dest1.baseUrl, '/api/auth/me', {token: oldDestToken});
    assert.equal(oldSessionCheck.status, 401);
  } finally {
    dest1.server.close();
    await dest1.db.close();
    fs.rmSync(dest1.tempDir, {recursive: true, force: true});
  }

  // Reopen Cluster B from disk in a brand-new server process to confirm persistence, audit log, metadata & sequence continuity!
  let dest2 = await startTestServer({dataDir: destDiskDir});
  try {
    // Previous session still invalid across process restart
    const stillInvalid = await api(dest2.baseUrl, '/api/auth/me', {token: oldDestToken});
    assert.equal(stillInvalid.status, 401);

    const loginRestored = await api(dest2.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {
        mode: 'staff',
        email: 'electronic.school.mg@gmail.com',
        password: adminPass,
        totpCode: computeTotpCode(srcTotpSecret),
      },
    });
    assert.equal(loginRestored.status, 200);
    const restoredToken = loginRestored.data.token as string;

    const restoredStudents = await api(dest2.baseUrl, '/api/students', {token: restoredToken});
    assert.equal(restoredStudents.data.students.length, 1);
    assert.equal(restoredStudents.data.students[0].student_code, originalStudentCode);

    const receiptCheck = await api(dest2.baseUrl, `/api/finance/receipts/${originalReceipt}`, {token: restoredToken});
    assert.equal(receiptCheck.status, 200);

    // Verify ALL multi-table restored rows & restore_database_completed audit entry
    const [ratesCount, revCount, expCount, attCount, examResCount, annCount, notifCount, restoreAudit] =
      await Promise.all([
        dest2.db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM exchange_rates'),
        dest2.db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM payment_reversals'),
        dest2.db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM expenses'),
        dest2.db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM attendance_records'),
        dest2.db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM student_results'),
        dest2.db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM announcements'),
        dest2.db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM notifications'),
        dest2.db.query<{cnt: string}>("SELECT COUNT(*)::text AS cnt FROM audit_logs WHERE action = 'restore_database_completed'"),
      ]);
    assert.equal(Number(ratesCount.rows[0].cnt), 1);
    assert.equal(Number(revCount.rows[0].cnt), 1);
    assert.equal(Number(expCount.rows[0].cnt), 1);
    assert.equal(Number(attCount.rows[0].cnt), 1);
    assert.equal(Number(examResCount.rows[0].cnt), 1);
    assert.equal(Number(annCount.rows[0].cnt), 1);
    assert.ok(Number(notifCount.rows[0].cnt) >= 1);
    assert.equal(Number(restoreAudit.rows[0].cnt), 1);

    // Verify PostgreSQL schema metadata (indexes, constraints, RPC procedures) remains intact
    const [idxRes, procRes] = await Promise.all([
      dest2.db.query<{cnt: string}>("SELECT COUNT(*)::text AS cnt FROM pg_indexes WHERE schemaname = 'public'"),
      dest2.db.query<{proname: string}>(
        "SELECT proname FROM pg_proc WHERE proname IN ('confirm_payment_rpc', 'reverse_payment_rpc', 'generate_next_student_code')",
      ),
    ]);
    assert.ok(Number(idxRes.rows[0].cnt) >= 10);
    assert.equal(procRes.rows.length, 3);

    // Insert new exchange rate & register 2nd student on restored DB: serial & named sequences MUST continue without collision!
    const newRate = await api(dest2.baseUrl, '/api/academic/exchange-rates', {
      method: 'POST',
      token: restoredToken,
      body: {fromCurrency: 'EGP', toCurrency: 'SDG', rate: 50, effectiveDate: '2026-10-16'},
    });
    assert.equal(newRate.status, 201);

    const ov2 = await api(dest2.baseUrl, '/api/academic/overview', {token: restoredToken});
    const stu2 = await api(dest2.baseUrl, '/api/students', {
      method: 'POST',
      token: restoredToken,
      body: {
        fullName: 'طالب بعد الاستعادة',
        gender: 'female',
        countryCode: 'SD',
        academicYearId: ov2.data.academicYears[0].id,
        stageId: ov2.data.stages[0].id,
        gradeId: ov2.data.grades[0].id,
        guardianName: 'ولي أمر ثان',
        guardianPhone: '+249911007766',
        firstPayment: {
          receivedAmount: 110000,
          paymentMethod: 'بنكك',
          idempotencyKey: 'post-restore-pay-2',
        },
      },
    });
    assert.equal(stu2.status, 201);
    const conf2 = await api(dest2.baseUrl, `/api/finance/payments/${stu2.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: restoredToken,
      body: {},
    });
    assert.equal(conf2.status, 200);
    assert.notEqual(conf2.data.studentCode, originalStudentCode);
    assert.notEqual(conf2.data.receiptNumber, originalReceipt);
  } finally {
    dest2.server.close();
    await dest2.db.close();
    fs.rmSync(dest2.tempDir, {recursive: true, force: true});
    fs.rmSync(srcDiskDir, {recursive: true, force: true});
    fs.rmSync(destDiskDir, {recursive: true, force: true});
  }
});

test('BOOTSTRAP_SETUP_TOKEN validation, SHA-256 non-overwrite guarantee, and single-use closure', async () => {
  assert.equal(validateBootstrapTokenStrength('admin123').valid, false);
  assert.equal(validateBootstrapTokenStrength('aaaaaaaaaaaaaaaaaaaaaaaaaaaa').valid, false);
  assert.equal(validateBootstrapTokenStrength('SetupToken-weak-1234567890').valid, false);
  const strongEnvToken = 'B9xK4mQ7pL2vN8zR5tW1yC6fH3jD9sA';
  assert.equal(validateBootstrapTokenStrength(strongEnvToken).valid, true);

  const prevNodeEnv = process.env.NODE_ENV;
  const prevSess = process.env.SESSION_SECRET;
  const prevBoot = process.env.BOOTSTRAP_SETUP_TOKEN;
  try {
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'd81c4f92a70e3b5c1928fe47a0123d56bc7890ef1234ab567890cd12ef34ab56';
    process.env.BOOTSTRAP_SETUP_TOKEN = 'too-weak-token';
    assert.throws(() => assertProductionSecurityConfig());
    process.env.BOOTSTRAP_SETUP_TOKEN = strongEnvToken;
    assert.doesNotThrow(() => assertProductionSecurityConfig());
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevSess !== undefined) process.env.SESSION_SECRET = prevSess;
    else delete process.env.SESSION_SECRET;
    if (prevBoot !== undefined) process.env.BOOTSTRAP_SETUP_TOKEN = prevBoot;
    else delete process.env.BOOTSTRAP_SETUP_TOKEN;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eschool-envboot-'));
  const tokenFile = path.join(tempDir, '.bootstrap-setup-token');
  const db = await createDatabase({inMemory: true});
  await seedBaselineConfig(db);
  await ensureBootstrapSetupToken(db, tokenFile, strongEnvToken);

  assert.equal(fs.existsSync(tokenFile), false, 'File should not be written when strong env token is supplied');
  const state1 = await db.query<{token_hash: string}>('SELECT token_hash FROM bootstrap_state WHERE id = 1');
  assert.equal(state1.rows[0].token_hash, sha256Hex(strongEnvToken), 'Only SHA-256 hash may be persisted');

  // Calling again with a DIFFERENT strong token must NOT overwrite existing token_hash!
  await ensureBootstrapSetupToken(db, tokenFile, 'Z8nM3kP6rT9wX2cV5bN7qJ4hL1gF8dS');
  const state2 = await db.query<{token_hash: string}>('SELECT token_hash FROM bootstrap_state WHERE id = 1');
  assert.equal(state2.rows[0].token_hash, sha256Hex(strongEnvToken));

  const app = createApp({db, bootstrapTokenFilePath: tokenFile});
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as {port: number};
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const bootRes = await api(baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'مدير التهيئة',
        password: 'StrongAdminPassword!2026',
        bootstrapToken: strongEnvToken,
        enableTotp: false,
      },
    });
    assert.equal(bootRes.status, 201);

    // After bootstrap completion, restarting/calling ensureBootstrapSetupToken does NOT reopen bootstrap
    await ensureBootstrapSetupToken(db, tokenFile, 'AnotherStrongToken1234567890ABCD');
    const st = await api(baseUrl, '/api/auth/bootstrap-status');
    assert.equal(st.data.initialized, true);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Account lockout after 5 consecutive failed logins + Academic year closing & student promotion/retention/graduation', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startTestServer();
  try {
    const setupToken = fs.readFileSync(tokenFile, 'utf8').trim();
    const boot = await api(baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'مدير النظام',
        password: 'StrongAdminPassword!2026',
        bootstrapToken: setupToken,
        enableTotp: false,
      },
    });
    assert.equal(boot.status, 201);
    const adminToken = boot.data.token as string;

    // 1. Account lockout after 5 failed password attempts (create dedicated staff user so admin stays unlocked)
    const lockUser = await api(baseUrl, '/api/admin/users', {
      method: 'POST',
      token: adminToken,
      body: {email: 'lock.test@school.test', fullName: 'مستخدم قفل', role: 'academic_supervisor'},
    });
    assert.equal(lockUser.status, 201);
    const realPass = lockUser.data.temporaryPassword as string;

    for (let i = 0; i < 5; i += 1) {
      const failAttempt = await api(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: {mode: 'staff', email: 'lock.test@school.test', password: `WrongPass#${i}`},
      });
      assert.equal(failAttempt.status, 401);
    }

    // 6th attempt even with CORRECT password MUST return 429 Locked!
    const lockedAttempt = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'lock.test@school.test', password: realPass},
    });
    assert.equal(lockedAttempt.status, 429);

    // 2. Academic Year Closing & Promotion / Retention / Graduation
    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1 = ov.data.academicYears[0];
    const grades = ov.data.grades as Array<{id: number; stage_id: number; grade_number: number}>;
    const firstGrade = grades[0];
    const secondGrade = grades[1];
    const topGrade = grades[grades.length - 1];

    // Create next academic year (open)
    const nextYearRes = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2027-2028', startDate: '2027-09-01', isActive: false},
    });
    assert.equal(nextYearRes.status, 201);
    const year2Id = nextYearRes.data.year.id as number;

    // Enroll 3 students in year1: promoteStu (grade1), retainStu (grade1), gradStu (topGrade)
    const createAndConfirm = async (name: string, gradeObj: {id: number; stage_id: number}, phone: string, key: string) => {
      const res = await api(baseUrl, '/api/students', {
        method: 'POST',
        token: adminToken,
        body: {
          fullName: name,
          gender: 'male',
          countryCode: 'SD',
          academicYearId: year1.id,
          stageId: gradeObj.stage_id,
          gradeId: gradeObj.id,
          guardianName: `ولي ${name}`,
          guardianPhone: phone,
          firstPayment: {receivedAmount: 110000, paymentMethod: 'نقداً', idempotencyKey: key},
        },
      });
      assert.equal(res.status, 201);
      return res.data;
    };

    const sPromote = await createAndConfirm('طالب مترقي', firstGrade, '+249900000001', 'promo-k1');
    const sRetain = await createAndConfirm('طالب معيد', firstGrade, '+249900000002', 'promo-k2');
    const sGrad = await createAndConfirm('طالب خريج', topGrade, '+249900000003', 'promo-k3');

    // Confirm sPromote & sRetain, leave sGrad pending first to prove close is blocked when pending payment exists!
    const cPromo1 = await api(baseUrl, `/api/finance/payments/${sPromote.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(cPromo1.status, 200);
    const promoGuardianPass = cPromo1.data.guardianCredentials.temporaryPassword as string;
    await api(baseUrl, `/api/finance/payments/${sRetain.pendingPayment.id}/confirm`, {method: 'POST', token: adminToken, body: {}});

    const blockedClose = await api(baseUrl, `/api/academic/years/${year1.id}/close`, {
      method: 'POST',
      token: adminToken,
    });
    assert.equal(blockedClose.status, 409);

    // Confirm last payment -> close succeeds
    await api(baseUrl, `/api/finance/payments/${sGrad.pendingPayment.id}/confirm`, {method: 'POST', token: adminToken, body: {}});
    const closedRes = await api(baseUrl, `/api/academic/years/${year1.id}/close`, {
      method: 'POST',
      token: adminToken,
    });
    assert.equal(closedRes.status, 200);
    assert.equal(closedRes.data.completedEnrollments, 3);

    // Closed year cannot be reactivated or promoted INTO
    const reactivateClosed = await api(baseUrl, `/api/academic/years/${year1.id}/activate`, {
      method: 'POST',
      token: adminToken,
    });
    assert.equal(reactivateClosed.status, 400);

    // Bulk promotion is disabled in favor of individual financially-approved renewal (410 Gone)
    const promoteDisabled = await api(baseUrl, `/api/academic/years/${year1.id}/promote`, {
      method: 'POST',
      token: adminToken,
      body: {
        targetAcademicYearId: year2Id,
        decisions: [
          {studentId: sPromote.student.id, action: 'promote'},
          {studentId: sRetain.student.id, action: 'retain'},
          {studentId: sGrad.student.id, action: 'promote'},
        ],
      },
    });
    assert.equal(promoteDisabled.status, 410);

    // Zero Year 2 enrollments should exist before individual renewal + accountant confirmation
    const zeroY2Enr = await db.query<{cnt: string}>(
      'SELECT COUNT(*)::text AS cnt FROM enrollments WHERE academic_year_id = $1',
      [year2Id],
    );
    assert.equal(Number(zeroY2Enr.rows[0].cnt), 0);

    // Old year fee account must remain untouched!
    const oldAcc = await db.query<{locked_total_amount: string}>(
      'SELECT locked_total_amount::text FROM student_fee_accounts WHERE student_id = $1 AND academic_year_id = $2',
      [sPromote.student.id, year1.id],
    );
    assert.equal(Number(oldAcc.rows[0].locked_total_amount), 440000);

    // 3. Tuition fee policy across years:
    // Closed year cannot receive new fee plan or renewal (409)
    const closedPlanRes = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year1.id,
        countryCode: 'SD',
        title: 'محاولة تعديل خطة عام مغلق',
        totalAmount: 500000,
        registrationFee: 50000,
        isRegistrationIncluded: true,
        installmentRules: [{installmentNumber: 1, title: '1', amount: 500000, dueOffsetDays: 0}],
      },
    });
    assert.equal(closedPlanRes.status, 409);

    const closedRenewRes = await api(baseUrl, `/api/students/${sPromote.student.id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year1.id,
        stageId: secondGrade.stage_id,
        gradeId: secondGrade.id,
        firstPayment: {receivedAmount: 150000, paymentMethod: 'نقداً', idempotencyKey: 'renew-closed-y1'},
      },
    });
    assert.equal(closedRenewRes.status, 409);

    // Approve NEW increased Year 2 fee plan: 600,000 SDG (4 x 150,000)
    const year2PlanRes = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        countryCode: 'SD',
        title: 'خطة السودان للعام الجديد 2027-2028',
        totalAmount: 600000,
        registrationFee: 60000,
        isRegistrationIncluded: true,
        installmentRules: [
          {installmentNumber: 1, title: 'القسط 1', amount: 150000, dueOffsetDays: 0},
          {installmentNumber: 2, title: 'القسط 2', amount: 150000, dueOffsetDays: 30},
          {installmentNumber: 3, title: 'القسط 3', amount: 150000, dueOffsetDays: 60},
          {installmentNumber: 4, title: 'القسط 4', amount: 150000, dueOffsetDays: 90},
        ],
      },
    });
    assert.equal(year2PlanRes.status, 201);

    // Activate Year 2
    const actY2 = await api(baseUrl, `/api/academic/years/${year2Id}/activate`, {method: 'POST', token: adminToken});
    assert.equal(actY2.status, 200);

    // Returning promoted student CANNOT renew with old Year 1 installment (110,000) — must pay Year 2's 150,000!
    const underpayRenew = await api(baseUrl, `/api/students/${sPromote.student.id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: secondGrade.stage_id,
        gradeId: secondGrade.id,
        firstPayment: {receivedAmount: 110000, paymentMethod: 'تحويل بنكي', idempotencyKey: 'renew-old-fee-reject'},
      },
    });
    assert.equal(underpayRenew.status, 400);

    // Renew BOTH promoted student (Grade 2) AND retained student (stays Grade 1) at new 150,000 fee + register brand-new student in Year 2
    const renewPromoteRes = await api(baseUrl, `/api/students/${sPromote.student.id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: secondGrade.stage_id,
        gradeId: secondGrade.id,
        firstPayment: {receivedAmount: 150000, paymentMethod: 'تحويل بنكي', idempotencyKey: 'renew-promo-y2'},
      },
    });
    assert.equal(renewPromoteRes.status, 201);

    // Duplicate idempotencyKey on renew -> 409; second pending renew for same student/year -> 409
    const dupKeyRenew = await api(baseUrl, `/api/students/${sRetain.student.id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: firstGrade.stage_id,
        gradeId: firstGrade.id,
        firstPayment: {receivedAmount: 150000, paymentMethod: 'نقداً', idempotencyKey: 'renew-promo-y2'},
      },
    });
    assert.equal(dupKeyRenew.status, 409);

    const dupPendingRenew = await api(baseUrl, `/api/students/${sPromote.student.id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: secondGrade.stage_id,
        gradeId: secondGrade.id,
        firstPayment: {receivedAmount: 150000, paymentMethod: 'نقداً', idempotencyKey: 'renew-promo-y2-dup'},
      },
    });
    assert.equal(dupPendingRenew.status, 409);

    const renewRetainRes = await api(baseUrl, `/api/students/${sRetain.student.id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: firstGrade.stage_id,
        gradeId: firstGrade.id,
        firstPayment: {receivedAmount: 150000, paymentMethod: 'نقداً', idempotencyKey: 'renew-retain-y2'},
      },
    });
    assert.equal(renewRetainRes.status, 201);

    const newY2StudentRes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب جديد عام 2027',
        gender: 'female',
        countryCode: 'SD',
        academicYearId: year2Id,
        stageId: firstGrade.stage_id,
        gradeId: firstGrade.id,
        guardianName: 'ولي طالب جديد',
        guardianPhone: '+249900000099',
        firstPayment: {receivedAmount: 150000, paymentMethod: 'تحويل بنكي', idempotencyKey: 'new-y2-stu'},
      },
    });
    assert.equal(newY2StudentRes.status, 201);

    // Accountant confirms all 3 Year 2 first-installment payments
    const confPromoY2 = await api(baseUrl, `/api/finance/payments/${renewPromoteRes.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confPromoY2.status, 200);
    const confRetainY2 = await api(baseUrl, `/api/finance/payments/${renewRetainRes.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confRetainY2.status, 200);
    const confNewY2 = await api(baseUrl, `/api/finance/payments/${newY2StudentRes.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confNewY2.status, 200);

    // Duplicate renewal after confirmation -> 409
    const dupAfterConfirm = await api(baseUrl, `/api/students/${sPromote.student.id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year2Id,
        stageId: secondGrade.stage_id,
        gradeId: secondGrade.id,
        firstPayment: {receivedAmount: 150000, paymentMethod: 'نقداً', idempotencyKey: 'renew-promo-y2-again'},
      },
    });
    assert.equal(dupAfterConfirm.status, 409);

    // Check statements for Promoted, Retained, and New student:
    // All 3 MUST have Year 2 fee account at 600,000 (150k paid, 450k remaining), NOT 440k and NOT merged with Year 1 arrears!
    for (const sid of [sPromote.student.id, sRetain.student.id, newY2StudentRes.data.student.id]) {
      const stmt = await api(baseUrl, `/api/finance/accounts/${sid}`, {token: adminToken});
      assert.equal(stmt.status, 200);
      const y2Stmt = stmt.data.accounts.find((a: any) => a.account.academic_year_id === year2Id);
      assert.ok(y2Stmt, 'Year 2 fee account must exist');
      assert.equal(Number(y2Stmt.account.locked_total_amount), 600000);
      assert.equal(Number(y2Stmt.account.net_total_due), 600000);
      assert.equal(y2Stmt.summary.confirmedPaid, 150000);
      assert.equal(y2Stmt.summary.remainingBalance, 450000);
      assert.equal(y2Stmt.summary.installments.length, 4);
    }

    // Promoted student's Year 1 fee account, receipt, and 330,000 unpaid arrears remain completely intact!
    const promoStmtBeforeArrears = await api(baseUrl, `/api/finance/accounts/${sPromote.student.id}`, {token: adminToken});
    assert.equal(promoStmtBeforeArrears.data.accounts.length, 2);
    const y1StmtBefore = promoStmtBeforeArrears.data.accounts.find((a: any) => a.account.academic_year_id === year1.id);
    assert.equal(Number(y1StmtBefore.account.locked_total_amount), 440000);
    assert.equal(y1StmtBefore.summary.confirmedPaid, 110000);
    assert.equal(y1StmtBefore.summary.remainingBalance, 330000);

    // Paying off part of Year 1 arrears (130,000) credits ONLY Year 1 and leaves Year 2 untouched!
    const payY1Arrears = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: adminToken,
      body: {
        studentId: sPromote.student.id,
        academicYearId: year1.id,
        receivedAmount: 130000,
        receivedCurrency: 'SDG',
        paymentMethod: 'نقداً',
        idempotencyKey: 'pay-y1-arrears-1',
      },
    });
    assert.equal(payY1Arrears.status, 201);
    const confY1Arrears = await api(baseUrl, `/api/finance/payments/${payY1Arrears.data.payment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(confY1Arrears.status, 200);

    const promoStmtAfterArrears = await api(baseUrl, `/api/finance/accounts/${sPromote.student.id}`, {token: adminToken});
    const y1StmtAfter = promoStmtAfterArrears.data.accounts.find((a: any) => a.account.academic_year_id === year1.id);
    const y2StmtAfter = promoStmtAfterArrears.data.accounts.find((a: any) => a.account.academic_year_id === year2Id);
    assert.equal(y1StmtAfter.summary.confirmedPaid, 240000);
    assert.equal(y1StmtAfter.summary.remainingBalance, 200000);
    assert.equal(y2StmtAfter.summary.confirmedPaid, 150000);
    assert.equal(y2StmtAfter.summary.remainingBalance, 450000);

    // Guardian portal also shows independent multi-year statements cleanly
    const gLoginRes = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'guardian', phone: '+249900000001', password: promoGuardianPass},
    });
    assert.equal(gLoginRes.status, 200);
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: gLoginRes.data.token,
      body: {currentPassword: promoGuardianPass, newPassword: 'PromoGuardian!2027'},
    });
    const gChildRes = await api(baseUrl, `/api/parent/child/${sPromote.student.id}`, {
      token: gLoginRes.data.token,
    });
    assert.equal(gChildRes.status, 200);
    assert.equal(gChildRes.data.financialStatements.length, 2);
    const gY1 = gChildRes.data.financialStatements.find((f: any) => f.account.academic_year_id === year1.id);
    const gY2 = gChildRes.data.financialStatements.find((f: any) => f.account.academic_year_id === year2Id);
    assert.equal(Number(gY1.summary.netTotalDue), 440000);
    assert.equal(Number(gY1.summary.confirmedPaid), 240000);
    assert.equal(Number(gY1.summary.remainingBalance), 200000);
    assert.equal(Number(gY2.summary.netTotalDue), 600000);
    assert.equal(Number(gY2.summary.confirmedPaid), 150000);
    assert.equal(Number(gY2.summary.remainingBalance), 450000);

    // Inactive grade during individual renewal must throw 400!
    const year3Res = await api(baseUrl, '/api/academic/years', {
      method: 'POST',
      token: adminToken,
      body: {name: '2028-2029', startDate: '2028-09-01', isActive: false},
    });
    assert.equal(year3Res.status, 201);
    await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year3Res.data.year.id,
        countryCode: 'SD',
        title: 'خطة 2028',
        totalAmount: 600000,
        registrationFee: 60000,
        isRegistrationIncluded: true,
        installmentRules: [{installmentNumber: 1, title: 'القسط 1', amount: 600000, dueOffsetDays: 0}],
      },
    });
    await db.query('UPDATE grades SET is_active = FALSE WHERE id = $1', [secondGrade.id]);
    const inactiveGradeRenew = await api(baseUrl, `/api/students/${sPromote.student.id}/renew`, {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year3Res.data.year.id,
        stageId: secondGrade.stage_id,
        gradeId: secondGrade.id,
        firstPayment: {receivedAmount: 600000, paymentMethod: 'نقداً', idempotencyKey: 'renew-inactive-grade'},
      },
    });
    assert.equal(inactiveGradeRenew.status, 400);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 1 Security: RBAC & mustChangePassword enforcement across internal routes, notifications, receipts, and /auth/me', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startTestServer();
  try {
    const setupToken = fs.readFileSync(tokenFile, 'utf8').trim();
    const bootRes = await api(baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'المدير العام',
        password: 'SuperAdminStrong!2026',
        bootstrapToken: setupToken,
        enableTotp: false,
      },
    });
    assert.equal(bootRes.status, 201);
    const adminToken = bootRes.data.token as string;

    // Create 3 staff profiles:
    // 1) backupOnly employee (lacks academic.view, schedules.manage, settings.manage, finance.*)
    // 2) accountant (has academic.view, finance.*, lacks settings.manage)
    // 3) staff with mustChangePassword = true
    const [empBackup, empAcc, empPendingPw] = await Promise.all([
      api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {
          email: 'backup.only@eschool.test',
          fullName: 'موظف نسخ فقط',
          role: 'admin_employee',
          permissions: ['backup.manage'],
        },
      }),
      api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {
          email: 'acc.phase1@eschool.test',
          fullName: 'محاسب مخول',
          role: 'accountant',
        },
      }),
      api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {
          email: 'pending.pw@eschool.test',
          fullName: 'موظف بكلمة مؤقتة',
          role: 'academic_supervisor',
        },
      }),
    ]);
    assert.equal(empBackup.status, 201);
    assert.equal(empAcc.status, 201);
    assert.equal(empPendingPw.status, 201);

    // Login backupOnly & accountant & change their temporary passwords
    const backupLogin1 = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'backup.only@eschool.test', password: empBackup.data.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: backupLogin1.data.token,
      body: {currentPassword: empBackup.data.temporaryPassword, newPassword: 'BackupOnlyStrong!2026'},
    });

    const accLogin1 = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'acc.phase1@eschool.test', password: empAcc.data.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: accLogin1.data.token,
      body: {currentPassword: empAcc.data.temporaryPassword, newPassword: 'AccStrong!2026'},
    });

    // Keep empPendingPw in mustChangePassword = true state!
    const pendingPwLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'pending.pw@eschool.test', password: empPendingPw.data.temporaryPassword},
    });
    assert.equal(pendingPwLogin.status, 200);
    assert.equal(pendingPwLogin.data.actor.mustChangePassword, true);
    const pendingPwToken = pendingPwLogin.data.token as string;
    const backupToken = backupLogin1.data.token as string;
    const accToken = accLogin1.data.token as string;

    // Seed academic structure + active student + receipt + guardian + active/inactive announcements + notifications
    const ovAdmin = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    assert.equal(ovAdmin.status, 200);
    const yearId = ovAdmin.data.academicYears[0].id as number;
    const stageId = ovAdmin.data.stages[0].id as number;
    const gradeId = ovAdmin.data.grades.find((g: any) => g.stage_id === stageId).id as number;

    const stu1 = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب الاختبار الأمني',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: yearId,
        stageId,
        gradeId,
        guardianName: 'ولي أمر أول أمني',
        guardianPhone: '+249911111111',
        firstPayment: {receivedAmount: 200000, receivedCurrency: 'SDG', paymentMethod: 'نقداً', idempotencyKey: 'sec-p1'},
      },
    });
    assert.equal(stu1.status, 201);
    const conf1 = await api(baseUrl, `/api/finance/payments/${stu1.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(conf1.status, 200);
    const receipt1 = conf1.data.receiptNumber as string;

    // Guardian 1 completes password change; Guardian 2 owns another student
    const g1Login = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'guardian', phone: '+249911111111', password: conf1.data.guardianCredentials.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: g1Login.data.token,
      body: {currentPassword: conf1.data.guardianCredentials.temporaryPassword, newPassword: 'G1Strong!2026'},
    });
    const g1Token = g1Login.data.token as string;

    const stu2 = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب آخر معزول',
        gender: 'female',
        countryCode: 'SD',
        academicYearId: yearId,
        stageId,
        gradeId,
        guardianName: 'ولي أمر ثاني معزول',
        guardianPhone: '+249922222222',
        firstPayment: {receivedAmount: 200000, receivedCurrency: 'SDG', paymentMethod: 'نقداً', idempotencyKey: 'sec-p2'},
      },
    });
    const conf2 = await api(baseUrl, `/api/finance/payments/${stu2.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    const receipt2 = conf2.data.receiptNumber as string;

    await api(baseUrl, '/api/ops/announcements', {
      method: 'POST',
      token: adminToken,
      body: {title: 'إعلان عام مفعل', body: 'نص الإعلان العام المفعل للجميع.', targetScope: 'all'},
    });
    await db.query(
      `INSERT INTO announcements (title, body, target_scope, is_active) VALUES ('إعلان معطل داخلي', 'مسودة لا تظهر إلا للمدير', 'all', FALSE)`,
    );
    const notifInsert = await db.query<{id: number}>(
      `INSERT INTO notifications (recipient_kind, recipient_id, event_type, title, message)
       VALUES ('staff', $1, 'system', 'إشعار اختبار', 'رسالة اختبار') RETURNING id`,
      [empPendingPw.data.user.id],
    );

    // 1) Guardian direct HTTP access -> MUST get 403 on all 4 internal routes + dashboard-summary + other child's receipt!
    const gAnn = await api(baseUrl, '/api/ops/announcements', {token: g1Token});
    const gSch = await api(baseUrl, '/api/academic/schedules', {token: g1Token});
    const gOv = await api(baseUrl, '/api/academic/overview', {token: g1Token});
    const gSet = await api(baseUrl, '/api/admin/settings', {token: g1Token});
    const gDash = await api(baseUrl, '/api/ops/dashboard-summary', {token: g1Token});
    const gOtherReceipt = await api(baseUrl, `/api/finance/receipts/${receipt2}`, {token: g1Token});
    assert.equal(gAnn.status, 403);
    assert.equal(gSch.status, 403);
    assert.equal(gOv.status, 403);
    assert.equal(gSet.status, 403);
    assert.equal(gDash.status, 403);
    assert.equal(gOtherReceipt.status, 403);
    // Guardian CAN still access own receipt, own notifications, and /me
    assert.equal((await api(baseUrl, `/api/finance/receipts/${receipt1}`, {token: g1Token})).status, 200);
    assert.equal((await api(baseUrl, '/api/ops/notifications', {token: g1Token})).status, 200);
    assert.equal((await api(baseUrl, '/api/auth/me', {token: g1Token})).status, 200);

    // 2) Staff WITHOUT required permissions (backupOnly) -> 403 on schedules, overview, settings, receipts; 200 on announcements (active only!)
    const bSch = await api(baseUrl, '/api/academic/schedules', {token: backupToken});
    const bOv = await api(baseUrl, '/api/academic/overview', {token: backupToken});
    const bSet = await api(baseUrl, '/api/admin/settings', {token: backupToken});
    const bReceipt = await api(baseUrl, `/api/finance/receipts/${receipt1}`, {token: backupToken});
    const bAnn = await api(baseUrl, '/api/ops/announcements', {token: backupToken});
    assert.equal(bSch.status, 403);
    assert.equal(bOv.status, 403);
    assert.equal(bSet.status, 403);
    assert.equal(bReceipt.status, 403);
    assert.equal(bAnn.status, 200);
    assert.equal(bAnn.data.announcements.some((a: any) => !a.is_active), false);

    // 3) Staff with mustChangePassword = true -> 403 on ALL protected routes, notifications, and receipts, while /auth/me & /auth/change-password stay accessible!
    assert.equal((await api(baseUrl, '/api/ops/announcements', {token: pendingPwToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/academic/schedules', {token: pendingPwToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/academic/overview', {token: pendingPwToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/admin/settings', {token: pendingPwToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/ops/dashboard-summary', {token: pendingPwToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/ops/notifications', {token: pendingPwToken})).status, 403);
    assert.equal(
      (await api(baseUrl, `/api/ops/notifications/${notifInsert.rows[0].id}/read`, {method: 'POST', token: pendingPwToken})).status,
      403,
    );
    assert.equal((await api(baseUrl, `/api/finance/receipts/${receipt1}`, {token: pendingPwToken})).status, 403);
    const mePending = await api(baseUrl, '/api/auth/me', {token: pendingPwToken});
    assert.equal(mePending.status, 200);
    assert.equal(mePending.data.actor.mustChangePassword, true);
    const chgPending = await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: pendingPwToken,
      body: {currentPassword: empPendingPw.data.temporaryPassword, newPassword: 'SupervisorStrong!2026'},
    });
    assert.equal(chgPending.status, 200);
    // After changing password, supervisor can now access allowed endpoints + notifications
    assert.equal((await api(baseUrl, '/api/academic/schedules', {token: pendingPwToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/ops/notifications', {token: pendingPwToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/admin/settings', {token: pendingPwToken})).status, 403);

    // 4) Authorized Accountant -> 200 on overview, schedules, announcements, receipts; 403 on settings
    assert.equal((await api(baseUrl, '/api/ops/announcements', {token: accToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/academic/schedules', {token: accToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/academic/overview', {token: accToken})).status, 200);
    assert.equal((await api(baseUrl, `/api/finance/receipts/${receipt1}`, {token: accToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/admin/settings', {token: accToken})).status, 403);

    // 5) Super Admin -> 200 on all 4 routes including settings + sees inactive announcements
    const saAnn = await api(baseUrl, '/api/ops/announcements', {token: adminToken});
    assert.equal(saAnn.status, 200);
    assert.equal(saAnn.data.announcements.some((a: any) => !a.is_active), true);
    assert.equal((await api(baseUrl, '/api/academic/schedules', {token: adminToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/academic/overview', {token: adminToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/admin/settings', {token: adminToken})).status, 200);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 1 Security: Backup restore re-auth brute-force protection (sequential + concurrent), audit safety, and non-permanent recovery', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startTestServer();
  try {
    const setupToken = fs.readFileSync(tokenFile, 'utf8').trim();
    const adminPass = 'RestoreAdminStrong!2026';
    const bootRes = await api(baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'مدير عام استعادة',
        password: adminPass,
        bootstrapToken: setupToken,
        enableTotp: true,
      },
    });
    assert.equal(bootRes.status, 201);
    const adminToken = bootRes.data.token as string;
    const totpSecret = bootRes.data.totpSetup.secret as string;
    await api(baseUrl, '/api/auth/totp/enable', {
      method: 'POST',
      token: adminToken,
      body: {code: computeTotpCode(totpSecret)},
    });

    const strongKey = 'BackupPhase1StrongKey!2026#VeryLong';
    const expRes = await api(baseUrl, '/api/admin/backup/export', {
      method: 'POST',
      token: adminToken,
      body: {passphrase: strongKey},
    });
    assert.equal(expRes.status, 200);
    const envelope = expRes.data.envelope;
    const badTotp = computeTotpCode(totpSecret) === '000000' ? '111111' : '000000';

    // 4 consecutive wrong attempts (mixing bad password and bad TOTP) -> 401
    for (let i = 0; i < 4; i++) {
      const r = await api(baseUrl, '/api/admin/backup/restore', {
        method: 'POST',
        token: adminToken,
        headers: {'X-Requested-With': 'ESchool-Restore'},
        body: {
          envelope,
          passphrase: strongKey,
          confirm: 'RESTORE_CONFIRMED',
          adminPassword: i % 2 === 0 ? `WrongPass_${i}` : adminPass,
          totpCode: i % 2 === 0 ? computeTotpCode(totpSecret) : badTotp,
        },
      });
      assert.equal(r.status, 401);
    }

    // 5th consecutive wrong attempt triggers temporary 15-minute lockout -> 429
    const fifth = await api(baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: adminToken,
      headers: {'X-Requested-With': 'ESchool-Restore'},
      body: {
        envelope,
        passphrase: strongKey,
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: adminPass,
        totpCode: badTotp,
      },
    });
    assert.equal(fifth.status, 429);

    // 15 concurrent attempts (even with valid credentials!) cannot bypass lock -> only 429 or 409, ZERO 200!
    const concurrentBatch = await Promise.all(
      Array.from({length: 15}, (_, i) =>
        api(baseUrl, '/api/admin/backup/restore', {
          method: 'POST',
          token: adminToken,
          headers: {'X-Requested-With': 'ESchool-Restore'},
          body: {
            envelope,
            passphrase: strongKey,
            confirm: 'RESTORE_CONFIRMED',
            adminPassword: i === 0 ? adminPass : `Guess_${i}`,
            totpCode: computeTotpCode(totpSecret),
          },
        }),
      ),
    );
    assert.equal(
      concurrentBatch.every((r) => r.status === 429 || r.status === 409),
      true,
    );

    // Verify account itself is NOT permanently disabled & audit logs contain ZERO secrets
    const meWhileLocked = await api(baseUrl, '/api/auth/me', {token: adminToken});
    assert.equal(meWhileLocked.status, 200);
    const auditLogs = await db.query<{action: string; after_json: unknown}>(
      `SELECT action, after_json FROM audit_logs WHERE action IN ('restore_database_failed', 'restore_reauth_locked')`,
    );
    assert.equal(auditLogs.rows.length >= 5, true);
    const serializedAudit = JSON.stringify(auditLogs.rows);
    assert.equal(serializedAudit.includes('WrongPass_0'), false);
    assert.equal(serializedAudit.includes(adminPass), false);
    assert.equal(serializedAudit.includes(badTotp), false);

    // Simulate 15-minute cooldown expiry -> legitimate restore with valid password + TOTP succeeds cleanly!
    await db.query(`UPDATE security_rate_limits SET locked_until = NOW() - INTERVAL '1 second'`);
    const legitRestore = await api(baseUrl, '/api/admin/backup/restore', {
      method: 'POST',
      token: adminToken,
      headers: {'X-Requested-With': 'ESchool-Restore'},
      body: {
        envelope,
        passphrase: strongKey,
        confirm: 'RESTORE_CONFIRMED',
        adminPassword: adminPass,
        totpCode: computeTotpCode(totpSecret),
      },
    });
    assert.equal(legitRestore.status, 200);
    assert.equal(legitRestore.data.sessionsCleared, true);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 1 Security: Guardian announcement read authorization & Exam marks student enrollment validation', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startTestServer();
  try {
    const setupToken = fs.readFileSync(tokenFile, 'utf8').trim();
    const bootRes = await api(baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'مدير التدقيق',
        password: 'AdminStrong!2026',
        bootstrapToken: setupToken,
        enableTotp: false,
      },
    });
    const adminToken = bootRes.data.token as string;

    const ov = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    const year1 = ov.data.academicYears[0];
    const stage1 = ov.data.stages[0];
    const stage2 = ov.data.stages[1];
    const grade1 = ov.data.grades.find((g: any) => g.stage_id === stage1.id && g.grade_number === 1);
    const grade2 = ov.data.grades.find((g: any) => g.stage_id === stage2.id);

    const [cls1Res, cls2Res, sub1Res] = await Promise.all([
      api(baseUrl, '/api/academic/classes', {
        method: 'POST',
        token: adminToken,
        body: {academicYearId: year1.id, gradeId: grade1.id, nameAr: 'أ-أول'},
      }),
      api(baseUrl, '/api/academic/classes', {
        method: 'POST',
        token: adminToken,
        body: {academicYearId: year1.id, gradeId: grade2.id, nameAr: 'ب-متوسط'},
      }),
      api(baseUrl, '/api/academic/subjects', {
        method: 'POST',
        token: adminToken,
        body: {gradeId: grade1.id, nameAr: 'الرياضيات', maxMark: 100, passMark: 50},
      }),
    ]);
    assert.equal(cls1Res.status, 201);
    assert.equal(cls2Res.status, 201);
    assert.equal(sub1Res.status, 201);

    // Enroll Student 1 (Stage 1, Grade 1, Class 1) with Guardian 1
    // Enroll Student 2 (Stage 2, Grade 2, Class 2) with Guardian 2
    // Create Draft Student 3 (not enrolled!)
    const [s1, s2, sDraft] = await Promise.all([
      api(baseUrl, '/api/students', {
        method: 'POST',
        token: adminToken,
        body: {
          fullName: 'طالب الصف الأول',
          gender: 'male',
          countryCode: 'SD',
          academicYearId: year1.id,
          stageId: stage1.id,
          gradeId: grade1.id,
          classId: cls1Res.data.classItem.id,
          guardianName: 'ولي أمر الصف الأول',
          guardianPhone: '+249933333331',
          firstPayment: {receivedAmount: 200000, receivedCurrency: 'SDG', paymentMethod: 'نقداً', idempotencyKey: 'g1-k1'},
        },
      }),
      api(baseUrl, '/api/students', {
        method: 'POST',
        token: adminToken,
        body: {
          fullName: 'طالب المرحلة المتوسطة',
          gender: 'female',
          countryCode: 'SD',
          academicYearId: year1.id,
          stageId: stage2.id,
          gradeId: grade2.id,
          classId: cls2Res.data.classItem.id,
          guardianName: 'ولي أمر المتوسطة',
          guardianPhone: '+249933333332',
          firstPayment: {receivedAmount: 200000, receivedCurrency: 'SDG', paymentMethod: 'نقداً', idempotencyKey: 'g2-k1'},
        },
      }),
      api(baseUrl, '/api/students', {
        method: 'POST',
        token: adminToken,
        body: {
          fullName: 'طالب مسودة غير معتمد',
          gender: 'male',
          countryCode: 'SD',
          academicYearId: year1.id,
          stageId: stage1.id,
          gradeId: grade1.id,
          guardianName: 'ولي أمر مسودة',
          guardianPhone: '+249933333333',
        },
      }),
    ]);

    const c1 = await api(baseUrl, `/api/finance/payments/${s1.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    const c2 = await api(baseUrl, `/api/finance/payments/${s2.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });

    const g1Login = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'guardian', phone: '+249933333331', password: c1.data.guardianCredentials.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: g1Login.data.token,
      body: {currentPassword: c1.data.guardianCredentials.temporaryPassword, newPassword: 'G1ReadPass!2026'},
    });
    const g1Token = g1Login.data.token as string;

    const g2Login = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'guardian', phone: '+249933333332', password: c2.data.guardianCredentials.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: g2Login.data.token,
      body: {currentPassword: c2.data.guardianCredentials.temporaryPassword, newPassword: 'G2ReadPass!2026'},
    });
    const g2Token = g2Login.data.token as string;

    // Create announcements for each target_scope + 1 disabled announcement
    const [annAll, annPrivateG2, annClass2, annGrade2, annStage2] = await Promise.all([
      api(baseUrl, '/api/ops/announcements', {
        method: 'POST',
        token: adminToken,
        body: {title: 'تعميم عام', body: 'إعلان موجه لجميع أولياء الأمور.', targetScope: 'all'},
      }),
      api(baseUrl, '/api/ops/announcements', {
        method: 'POST',
        token: adminToken,
        body: {
          title: 'إشعار خاص بولي الأمر الثاني',
          body: 'رسالة خاصة بولي الأمر الثاني فقط.',
          targetScope: 'guardian',
          targetId: c2.data.guardianCredentials.guardianId,
        },
      }),
      api(baseUrl, '/api/ops/announcements', {
        method: 'POST',
        token: adminToken,
        body: {
          title: 'إعلان فصل المتوسطة',
          body: 'خاص بفصل المتوسطة فقط.',
          targetScope: 'class',
          targetId: cls2Res.data.classItem.id,
        },
      }),
      api(baseUrl, '/api/ops/announcements', {
        method: 'POST',
        token: adminToken,
        body: {title: 'إعلان صف المتوسطة', body: 'خاص بصف المتوسطة.', targetScope: 'grade', targetId: grade2.id},
      }),
      api(baseUrl, '/api/ops/announcements', {
        method: 'POST',
        token: adminToken,
        body: {title: 'إعلان مرحلة المتوسطة', body: 'خاص بالمرحلة المتوسطة.', targetScope: 'stage', targetId: stage2.id},
      }),
    ]);
    const disabledAnn = await db.query<{id: number}>(
      `INSERT INTO announcements (title, body, target_scope, is_active) VALUES ('إعلان معطل', 'غير نشط', 'all', FALSE) RETURNING id`,
    );

    // Guardian 1 MUST NOT be able to mark disabled, non-existent, or Guardian 2's scoped announcements as read!
    assert.equal((await api(baseUrl, '/api/parent/announcements/999999/read', {method: 'POST', token: g1Token})).status, 404);
    assert.equal(
      (await api(baseUrl, `/api/parent/announcements/${disabledAnn.rows[0].id}/read`, {method: 'POST', token: g1Token})).status,
      403,
    );
    assert.equal(
      (await api(baseUrl, `/api/parent/announcements/${annPrivateG2.data.announcement.id}/read`, {method: 'POST', token: g1Token})).status,
      403,
    );
    assert.equal(
      (await api(baseUrl, `/api/parent/announcements/${annClass2.data.announcement.id}/read`, {method: 'POST', token: g1Token})).status,
      403,
    );
    assert.equal(
      (await api(baseUrl, `/api/parent/announcements/${annGrade2.data.announcement.id}/read`, {method: 'POST', token: g1Token})).status,
      403,
    );
    assert.equal(
      (await api(baseUrl, `/api/parent/announcements/${annStage2.data.announcement.id}/read`, {method: 'POST', token: g1Token})).status,
      403,
    );

    // Verify 0 unauthorized reads in DB, while legitimate reads succeed (200)
    const unauthReads = await db.query(
      `SELECT * FROM announcement_reads WHERE guardian_id = $1 AND announcement_id <> $2`,
      [c1.data.guardianCredentials.guardianId, annAll.data.announcement.id],
    );
    assert.equal(unauthReads.rows.length, 0);
    assert.equal(
      (await api(baseUrl, `/api/parent/announcements/${annAll.data.announcement.id}/read`, {method: 'POST', token: g1Token})).status,
      200,
    );
    assert.equal(
      (await api(baseUrl, `/api/parent/announcements/${annPrivateG2.data.announcement.id}/read`, {method: 'POST', token: g2Token})).status,
      200,
    );
    assert.equal(
      (await api(baseUrl, `/api/parent/announcements/${annClass2.data.announcement.id}/read`, {method: 'POST', token: g2Token})).status,
      200,
    );

    // Exam marks relationship validation: exam is for (year1, grade1)
    const scaleRes = await api(baseUrl, '/api/ops/grading-scales', {
      method: 'POST',
      token: adminToken,
      body: {nameAr: 'سلم أمني', passPercentage: 50, rules: [{label: 'ناجح', minPercentage: 50}]},
    });
    const examRes = await api(baseUrl, '/api/ops/exams', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: year1.id,
        gradeId: grade1.id,
        gradingScaleId: scaleRes.data.scale.id,
        title: 'اختبار الصف الأول',
        termName: 'الفصل الأول',
        subjects: [{subjectId: sub1Res.data.subject.id, maxMark: 100, passMark: 50}],
      },
    });
    assert.equal(examRes.status, 201);
    const examId = examRes.data.exam.id as number;

    // 1. Reject student enrolled in grade2 (wrong grade!)
    const wrongGradeMark = await api(baseUrl, `/api/ops/exams/${examId}/marks`, {
      method: 'POST',
      token: adminToken,
      body: {entries: [{studentId: s2.data.student.id, subjectId: sub1Res.data.subject.id, score: 80}]},
    });
    assert.equal(wrongGradeMark.status, 400);

    // 2. Reject draft student (not actively enrolled!)
    const draftMark = await api(baseUrl, `/api/ops/exams/${examId}/marks`, {
      method: 'POST',
      token: adminToken,
      body: {entries: [{studentId: sDraft.data.student.id, subjectId: sub1Res.data.subject.id, score: 80}]},
    });
    assert.equal(draftMark.status, 400);

    // 3. Reject student when mismatched classId is passed
    const anotherClassInGrade1 = await api(baseUrl, '/api/academic/classes', {
      method: 'POST',
      token: adminToken,
      body: {academicYearId: year1.id, gradeId: grade1.id, nameAr: 'ب-أول'},
    });
    const wrongClassMark = await api(baseUrl, `/api/ops/exams/${examId}/marks`, {
      method: 'POST',
      token: adminToken,
      body: {
        classId: anotherClassInGrade1.data.classItem.id,
        entries: [{studentId: s1.data.student.id, subjectId: sub1Res.data.subject.id, score: 85}],
      },
    });
    assert.equal(wrongClassMark.status, 400);

    // Verify 0 marks leaked into student_results from rejected attempts
    const leakedResults = await db.query('SELECT * FROM student_results WHERE examination_id = $1', [examId]);
    assert.equal(leakedResults.rows.length, 0);

    // 4. Legitimate student in matching year1 + grade1 + class1 succeeds -> 200
    const okMark = await api(baseUrl, `/api/ops/exams/${examId}/marks`, {
      method: 'POST',
      token: adminToken,
      body: {
        classId: cls1Res.data.classItem.id,
        entries: [{studentId: s1.data.student.id, subjectId: sub1Res.data.subject.id, score: 95}],
      },
    });
    assert.equal(okMark.status, 200);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Phase 1 Security Addendum: Strict separation of /api/academic/overview from financial plans & exchange rates across roles', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startTestServer();
  try {
    const setupToken = fs.readFileSync(tokenFile, 'utf8').trim();
    const bootRes = await api(baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'المدير العام',
        password: 'SuperAdminSplit!2026',
        bootstrapToken: setupToken,
        enableTotp: false,
      },
    });
    assert.equal(bootRes.status, 201);
    const adminToken = bootRes.data.token as string;

    const ovAdmin = await api(baseUrl, '/api/academic/overview', {token: adminToken});
    assert.equal(ovAdmin.status, 200);
    // Verify /api/academic/overview NEVER leaks financial fields even for super_admin
    assert.deepEqual(Object.keys(ovAdmin.data).sort(), ['academicYears', 'classes', 'grades', 'stages', 'subjects']);
    assert.equal('feePlans' in ovAdmin.data, false);
    assert.equal('exchangeRates' in ovAdmin.data, false);
    assert.equal('countries' in ovAdmin.data, false);

    // Seed an exchange rate and an inactive fee plan alongside active seeded plans
    const yearId = ovAdmin.data.academicYears[0].id as number;
    const rateRes = await api(baseUrl, '/api/academic/exchange-rates', {
      method: 'POST',
      token: adminToken,
      body: {fromCurrency: 'SAR', toCurrency: 'SDG', rate: 650, effectiveDate: '2026-10-12'},
    });
    assert.equal(rateRes.status, 201);
    const inactivePlan = await api(baseUrl, '/api/academic/fee-plans', {
      method: 'POST',
      token: adminToken,
      body: {
        academicYearId: yearId,
        countryCode: 'SD',
        title: 'خطة موقوفة تاريخية',
        totalAmount: 300000,
        registrationFee: 30000,
        isRegistrationIncluded: true,
        deactivatePrevious: false,
        installmentRules: [{installmentNumber: 1, title: 'القسط الأول', amount: 300000, dueOffsetDays: 0}],
      },
    });
    assert.equal(inactivePlan.status, 201);
    await api(baseUrl, `/api/academic/fee-plans/${inactivePlan.data.feePlan.id}/toggle`, {
      method: 'POST',
      token: adminToken,
      body: {isActive: false},
    });

    // Create staff profiles covering every role type
    const usersToCreate = [
      {email: 'att.only@eschool.test', fullName: 'موظف حضور', role: 'admin_employee', permissions: ['attendance.view', 'attendance.manage']},
      {email: 'ann.only@eschool.test', fullName: 'مسؤول إعلانات', role: 'admin_employee', permissions: ['announcements.manage']},
      {email: 'exm.only@eschool.test', fullName: 'موظف امتحانات', role: 'admin_employee', permissions: ['exams.view', 'exams.manage']},
      {email: 'sup.acad@eschool.test', fullName: 'مشرف أكاديمي', role: 'academic_supervisor'},
      {email: 'emp.reg@eschool.test', fullName: 'موظف إداري', role: 'admin_employee'},
      {email: 'acc.full@eschool.test', fullName: 'محاسب عام', role: 'accountant'},
      {email: 'pending.split@eschool.test', fullName: 'كلمة مؤقتة', role: 'accountant'},
    ];

    const tokens: Record<string, string> = {};
    for (const u of usersToCreate) {
      const created = await api(baseUrl, '/api/admin/users', {method: 'POST', token: adminToken, body: u});
      assert.equal(created.status, 201);
      const login = await api(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: {mode: 'staff', email: u.email, password: created.data.temporaryPassword},
      });
      assert.equal(login.status, 200);
      if (u.email !== 'pending.split@eschool.test') {
        const chg = await api(baseUrl, '/api/auth/change-password', {
          method: 'POST',
          token: login.data.token,
          body: {currentPassword: created.data.temporaryPassword, newPassword: 'StrongSplitPass!2026'},
        });
        assert.equal(chg.status, 200);
      }
      tokens[u.email] = login.data.token as string;
    }

    // Also create a guardian session
    const stu = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: adminToken,
      body: {
        fullName: 'طالب فصل الصلاحيات',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: yearId,
        stageId: ovAdmin.data.stages[0].id,
        gradeId: ovAdmin.data.grades[0].id,
        guardianName: 'ولي أمر فصل',
        guardianPhone: '+249955555551',
        firstPayment: {receivedAmount: 200000, receivedCurrency: 'SDG', paymentMethod: 'نقداً', idempotencyKey: 'split-g-1'},
      },
    });
    assert.equal(stu.status, 201);
    const conf = await api(baseUrl, `/api/finance/payments/${stu.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: adminToken,
      body: {},
    });
    assert.equal(conf.status, 200);
    const gLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'guardian', phone: '+249955555551', password: conf.data.guardianCredentials.temporaryPassword},
    });
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: gLogin.data.token,
      body: {currentPassword: conf.data.guardianCredentials.temporaryPassword, newPassword: 'GuardianSplit!2026'},
    });
    const guardianToken = gLogin.data.token as string;

    // 1. Attendance-only, Announcements-only, Exams-only:
    //    200 on /overview (academic structure only), 403 on /countries, /fee-plans, /exchange-rates
    for (const email of ['att.only@eschool.test', 'ann.only@eschool.test', 'exm.only@eschool.test']) {
      const t = tokens[email];
      const ov = await api(baseUrl, '/api/academic/overview', {token: t});
      assert.equal(ov.status, 200);
      assert.deepEqual(Object.keys(ov.data).sort(), ['academicYears', 'classes', 'grades', 'stages', 'subjects']);
      assert.equal((await api(baseUrl, '/api/academic/countries', {token: t})).status, 403);
      assert.equal((await api(baseUrl, '/api/finance/fee-plans', {token: t})).status, 403);
      assert.equal((await api(baseUrl, '/api/finance/exchange-rates', {token: t})).status, 403);
    }

    // 2. Academic Supervisor (students.view + academic.*, NO finance.*):
    //    200 on /overview & /countries, 403 on /fee-plans & /exchange-rates
    const supToken = tokens['sup.acad@eschool.test'];
    assert.equal((await api(baseUrl, '/api/academic/overview', {token: supToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/academic/countries', {token: supToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/finance/fee-plans', {token: supToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/finance/exchange-rates', {token: supToken})).status, 403);

    // 3. Admin Employee (finance.record_payment ONLY, no finance.view/manage_plans):
    //    200 on /overview, /countries, /fee-plans (active plans only!), 403 on /exchange-rates
    const empToken = tokens['emp.reg@eschool.test'];
    assert.equal((await api(baseUrl, '/api/academic/overview', {token: empToken})).status, 200);
    assert.equal((await api(baseUrl, '/api/academic/countries', {token: empToken})).status, 200);
    const empPlans = await api(baseUrl, '/api/finance/fee-plans', {token: empToken});
    assert.equal(empPlans.status, 200);
    assert.equal(empPlans.data.feePlans.length >= 1, true);
    assert.equal(empPlans.data.feePlans.every((p: any) => p.is_active === true), true);
    assert.equal((await api(baseUrl, '/api/finance/exchange-rates', {token: empToken})).status, 403);

    // 4. Accountant & Super Admin:
    //    200 on all endpoints, including inactive fee plans & exchange rates
    for (const t of [tokens['acc.full@eschool.test'], adminToken]) {
      assert.equal((await api(baseUrl, '/api/academic/overview', {token: t})).status, 200);
      const ct = await api(baseUrl, '/api/academic/countries', {token: t});
      assert.equal(ct.status, 200);
      assert.equal(ct.data.countries.length >= 1, true);
      const fp = await api(baseUrl, '/api/finance/fee-plans', {token: t});
      assert.equal(fp.status, 200);
      assert.equal(fp.data.feePlans.some((p: any) => p.is_active === false), true);
      const er = await api(baseUrl, '/api/finance/exchange-rates', {token: t});
      assert.equal(er.status, 200);
      assert.equal(er.data.exchangeRates.length >= 1, true);
    }

    // 5. Guardian & mustChangePassword=true: 403 on ALL four endpoints
    for (const t of [guardianToken, tokens['pending.split@eschool.test']]) {
      assert.equal((await api(baseUrl, '/api/academic/overview', {token: t})).status, 403);
      assert.equal((await api(baseUrl, '/api/academic/countries', {token: t})).status, 403);
      assert.equal((await api(baseUrl, '/api/finance/fee-plans', {token: t})).status, 403);
      assert.equal((await api(baseUrl, '/api/finance/exchange-rates', {token: t})).status, 403);
    }
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('finance.record_payment-only staff workflow: registration, same/foreign currency conversion, documented rate enforcement, and accountant confirmation', async () => {
  const {db, server, baseUrl, tokenFile, tempDir} = await startTestServer();
  try {
    const setupToken = fs.readFileSync(tokenFile, 'utf8').trim();
    const bootRes = await api(baseUrl, '/api/auth/bootstrap', {
      method: 'POST',
      body: {
        email: 'electronic.school.mg@gmail.com',
        fullName: 'المدير العام',
        password: 'SuperAdminRate!2026',
        bootstrapToken: setupToken,
        enableTotp: false,
      },
    });
    assert.equal(bootRes.status, 201);
    const adminToken = bootRes.data.token as string;

    // Seed documented exchange rate SAR -> SDG = 650
    const rateRes = await api(baseUrl, '/api/academic/exchange-rates', {
      method: 'POST',
      token: adminToken,
      body: {fromCurrency: 'SAR', toCurrency: 'SDG', rate: 650, effectiveDate: '2026-10-12'},
    });
    assert.equal(rateRes.status, 201);

    // Create (1) staff with ONLY finance.record_payment (zero other finance.* perms) + student/academic view/create
    // and (2) accountant
    const [recOnlyCreate, accCreate] = await Promise.all([
      api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {
          email: 'record.only@eschool.test',
          fullName: 'موظف تحصيل مبدئي فقط',
          role: 'admin_employee',
          permissions: ['students.view', 'students.create', 'academic.view', 'finance.record_payment'],
        },
      }),
      api(baseUrl, '/api/admin/users', {
        method: 'POST',
        token: adminToken,
        body: {
          email: 'acc.reviewer@eschool.test',
          fullName: 'محاسب المراجعة',
          role: 'accountant',
        },
      }),
    ]);
    assert.equal(recOnlyCreate.status, 201);
    assert.equal(accCreate.status, 201);

    const recLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'record.only@eschool.test', password: recOnlyCreate.data.temporaryPassword},
    });
    assert.equal(recLogin.status, 200);
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: recLogin.data.token,
      body: {currentPassword: recOnlyCreate.data.temporaryPassword, newPassword: 'RecordOnly!2026'},
    });
    const recToken = recLogin.data.token as string;

    const accLogin = await api(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {mode: 'staff', email: 'acc.reviewer@eschool.test', password: accCreate.data.temporaryPassword},
    });
    assert.equal(accLogin.status, 200);
    await api(baseUrl, '/api/auth/change-password', {
      method: 'POST',
      token: accLogin.data.token,
      body: {currentPassword: accCreate.data.temporaryPassword, newPassword: 'AccReview!2026'},
    });
    const accToken = accLogin.data.token as string;

    // 6. Verify lacking exchange-rates & finance.view permissions returns 403 there, while overview/countries/active fee-plans return 200
    assert.equal((await api(baseUrl, '/api/finance/exchange-rates', {token: recToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/finance/dashboard', {token: recToken})).status, 403);
    assert.equal((await api(baseUrl, '/api/finance/payments', {token: recToken})).status, 403);
    assert.equal(
      (
        await api(baseUrl, '/api/academic/exchange-rates', {
          method: 'POST',
          token: recToken,
          body: {fromCurrency: 'EUR', toCurrency: 'SDG', rate: 700},
        })
      ).status,
      403,
    );

    const [ovRes, countriesRes, plansRes] = await Promise.all([
      api(baseUrl, '/api/academic/overview', {token: recToken}),
      api(baseUrl, '/api/academic/countries', {token: recToken}),
      api(baseUrl, '/api/finance/fee-plans', {token: recToken}),
    ]);
    assert.equal(ovRes.status, 200);
    assert.equal(countriesRes.status, 200);
    assert.equal(plansRes.status, 200);
    assert.equal(plansRes.data.feePlans.some((p: any) => p.country_code === 'SD' && p.is_active === true), true);

    const yearId = ovRes.data.academicYears[0].id as number;
    const stageId = ovRes.data.stages[0].id as number;
    const gradeId = ovRes.data.grades.find((g: any) => g.stage_id === stageId).id as number;

    // 1 & 2. Register Student A under active SD fee plan with 1st payment in registration currency (SDG)
    const stuARes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: recToken,
      body: {
        fullName: 'طالب الاختبار الأول',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: yearId,
        stageId,
        gradeId,
        guardianName: 'ولي أمر الاختبار الأول',
        guardianPhone: '+249988881111',
        firstPayment: {
          receivedAmount: 110000,
          receivedCurrency: 'SDG',
          paymentMethod: 'تحويل بنكي',
          referenceNumber: 'REC-SDG-1',
          idempotencyKey: 'rec-only-sdg-1',
        },
      },
    });
    assert.equal(stuARes.status, 201);
    assert.equal(stuARes.data.pendingPayment.received_currency, 'SDG');
    assert.equal(Number(stuARes.data.pendingPayment.received_amount), 110000);
    assert.equal(Number(stuARes.data.pendingPayment.exchange_rate_applied), 1);
    assert.equal(Number(stuARes.data.pendingPayment.account_amount), 110000);
    assert.equal(stuARes.data.pendingPayment.account_currency, 'SDG');

    // Employee with finance.record_payment only CANNOT confirm their own or any payment -> 403
    assert.equal(
      (
        await api(baseUrl, `/api/finance/payments/${stuARes.data.pendingPayment.id}/confirm`, {
          method: 'POST',
          token: recToken,
          body: {},
        })
      ).status,
      403,
    );

    // Accountant confirms 1st installment so Student A becomes active with open SDG fee account
    const confARes = await api(baseUrl, `/api/finance/payments/${stuARes.data.pendingPayment.id}/confirm`, {
      method: 'POST',
      token: accToken,
      body: {},
    });
    assert.equal(confARes.status, 200);
    assert.ok(confARes.data.receiptNumber);

    // 3 & 4. Record subsequent payment in a DIFFERENT currency (200 SAR -> 130,000 SDG) WITHOUT passing exchangeRate
    const sarPayRes = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: recToken,
      body: {
        studentId: stuARes.data.student.id,
        academicYearId: yearId,
        receivedAmount: 200,
        receivedCurrency: 'SAR',
        paymentMethod: 'حوالة خارجية',
        referenceNumber: 'SAR-TRANSFER-200',
        idempotencyKey: 'rec-only-sar-2',
      },
    });
    assert.equal(sarPayRes.status, 201);
    assert.equal(sarPayRes.data.payment.received_currency, 'SAR');
    assert.equal(Number(sarPayRes.data.payment.received_amount), 200);
    assert.equal(Number(sarPayRes.data.payment.exchange_rate_applied), 650);
    assert.equal(Number(sarPayRes.data.payment.account_amount), 130000);
    assert.equal(sarPayRes.data.payment.account_currency, 'SDG');
    assert.equal(sarPayRes.data.payment.status, 'pending');

    // Also test 1st-installment registration directly in SAR (200 SAR -> 130,000 SDG) on SD plan without passing exchangeRate
    const stuBRes = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: recToken,
      body: {
        fullName: 'طالب الاختبار بعملة مختلفة',
        gender: 'female',
        countryCode: 'SD',
        academicYearId: yearId,
        stageId,
        gradeId,
        guardianName: 'ولي أمر الاختبار الثاني',
        guardianPhone: '+249988882222',
        firstPayment: {
          receivedAmount: 200,
          receivedCurrency: 'SAR',
          paymentMethod: 'حوالة خارجية',
          referenceNumber: 'SAR-REG-200',
          idempotencyKey: 'rec-only-sar-reg-b',
        },
      },
    });
    assert.equal(stuBRes.status, 201);
    assert.equal(stuBRes.data.pendingPayment.received_currency, 'SAR');
    assert.equal(Number(stuBRes.data.pendingPayment.received_amount), 200);
    assert.equal(Number(stuBRes.data.pendingPayment.exchange_rate_applied), 650);
    assert.equal(Number(stuBRes.data.pendingPayment.account_amount), 130000);
    assert.equal(stuBRes.data.pendingPayment.account_currency, 'SDG');

    // 5. Reject undocumented currency & unauthorized/spoofed exchange rates
    // 5a. Undocumented currency EUR -> SDG on /api/finance/payments (400) and /api/students (400)
    const undocPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: recToken,
      body: {
        studentId: stuARes.data.student.id,
        academicYearId: yearId,
        receivedAmount: 200,
        receivedCurrency: 'EUR',
        exchangeRate: 700,
        paymentMethod: 'حوالة خارجية',
        idempotencyKey: 'undoc-eur-pay',
      },
    });
    assert.equal(undocPay.status, 400);

    const undocStu = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: recToken,
      body: {
        fullName: 'طالب عملة غير موثقة',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: yearId,
        stageId,
        gradeId,
        guardianName: 'ولي عملة غير موثقة',
        guardianPhone: '+249988883333',
        firstPayment: {
          receivedAmount: 200,
          receivedCurrency: 'EUR',
          exchangeRate: 700,
          paymentMethod: 'حوالة خارجية',
          idempotencyKey: 'undoc-eur-stu',
        },
      },
    });
    assert.equal(undocStu.status, 400);

    // 5b. Spoofed / unauthorized exchangeRate on documented pair SAR -> SDG (403)
    const spoofPay = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: recToken,
      body: {
        studentId: stuARes.data.student.id,
        academicYearId: yearId,
        receivedAmount: 200,
        receivedCurrency: 'SAR',
        exchangeRate: 9999,
        paymentMethod: 'حوالة خارجية',
        idempotencyKey: 'spoof-sar-pay',
      },
    });
    assert.equal(spoofPay.status, 403);

    const spoofDefaultOneStu = await api(baseUrl, '/api/students', {
      method: 'POST',
      token: recToken,
      body: {
        fullName: 'طالب سعر صرف مصطنع',
        gender: 'male',
        countryCode: 'SD',
        academicYearId: yearId,
        stageId,
        gradeId,
        guardianName: 'ولي سعر مصطنع',
        guardianPhone: '+249988884444',
        firstPayment: {
          receivedAmount: 200,
          receivedCurrency: 'SAR',
          exchangeRate: 1,
          paymentMethod: 'حوالة خارجية',
          idempotencyKey: 'spoof-sar-stu',
        },
      },
    });
    assert.equal(spoofDefaultOneStu.status, 403);

    // 5c. Non-1 exchangeRate on same currency SDG -> SDG (400)
    const sameCurBadRate = await api(baseUrl, '/api/finance/payments', {
      method: 'POST',
      token: recToken,
      body: {
        studentId: stuARes.data.student.id,
        academicYearId: yearId,
        receivedAmount: 10000,
        receivedCurrency: 'SDG',
        exchangeRate: 5,
        paymentMethod: 'نقداً',
        idempotencyKey: 'same-cur-bad-rate',
      },
    });
    assert.equal(sameCurBadRate.status, 400);

    // 7. Accountant reviews pending payments & confirms the SAR payment
    const accDash = await api(baseUrl, '/api/finance/dashboard', {token: accToken});
    assert.equal(accDash.status, 200);
    const pendingSar = accDash.data.pendingPayments.find((p: any) => p.id === sarPayRes.data.payment.id);
    assert.ok(pendingSar, 'Accountant must see pending SAR payment in pendingPayments');
    assert.equal(pendingSar.received_currency, 'SAR');
    assert.equal(Number(pendingSar.received_amount), 200);
    assert.equal(Number(pendingSar.account_amount), 130000);
    assert.equal(pendingSar.account_currency, 'SDG');

    const confSar = await api(baseUrl, `/api/finance/payments/${sarPayRes.data.payment.id}/confirm`, {
      method: 'POST',
      token: accToken,
      body: {},
    });
    assert.equal(confSar.status, 200);
    assert.ok(confSar.data.receiptNumber);

    const accStmt = await api(baseUrl, `/api/finance/accounts/${stuARes.data.student.id}`, {token: accToken});
    assert.equal(accStmt.status, 200);
    assert.equal(accStmt.data.accounts[0].summary.confirmedPaid, 240000);
    assert.equal(accStmt.data.accounts[0].summary.remainingBalance, 200000);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('Production startup: assertPersistentDatabaseConfigured refuses an ephemeral database unless explicitly allowed', () => {
  const env = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(assertPersistentDatabaseConfigured(env({NODE_ENV: 'development'})).mode, 'not-production');
    assert.equal(assertPersistentDatabaseConfigured(env({})).mode, 'not-production');
    assert.throws(() => assertPersistentDatabaseConfigured(env({NODE_ENV: 'production'})), /DATABASE_URI/);
    assert.throws(() => assertPersistentDatabaseConfigured(env({NODE_ENV: 'production', DATABASE_URI: '   '})));
    assert.throws(() => assertPersistentDatabaseConfigured(env({NODE_ENV: 'production', ALLOW_EPHEMERAL_DB: 'yes'})));
    assert.equal(
      assertPersistentDatabaseConfigured(env({NODE_ENV: 'production', DATABASE_URI: 'postgres://user:pass@host/db'})).mode,
      'external',
    );
    assert.equal(
      assertPersistentDatabaseConfigured(env({NODE_ENV: 'production', ALLOW_EPHEMERAL_DB: 'true'})).mode,
      'ephemeral-allowed',
    );
  } finally {
    console.warn = originalWarn;
  }
});

