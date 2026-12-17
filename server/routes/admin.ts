import {Router} from 'express';
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSION_LABELS_AR,
  type PermissionKey,
  type UserRole,
} from '../../shared/types.ts';
import {createDatabase, type DbClient} from '../db/client.ts';
import {
  decryptJsonBackup,
  type EncryptedBackupEnvelope,
  encryptJsonBackup,
  generateTemporaryPassword,
  hashPassword,
  validateBackupKeyStrength,
  verifyPassword,
  verifyTotpCode,
} from '../lib/crypto.ts';
import {getSchoolLocalDateIso} from '../lib/finance.ts';
import {
  type AuthenticatedRequest,
  requireAuth,
  requirePermission,
  type UsageMetrics,
  writeAuditLog,
} from '../middleware/auth.ts';

// Strict parent-before-child topological insertion order matching ALL foreign keys in schema.sql
export const BACKUP_INSERT_ORDER = [
  'academic_years',
  'school_settings',
  'educational_stages',
  'grades',
  'classes',
  'subjects',
  'countries',
  'fee_plans',
  'users',
  'exchange_rates',
  'bootstrap_state',
  'guardians',
  'students',
  'student_guardians',
  'enrollments',
  'student_fee_accounts',
  'installments',
  'payments',
  'payment_reversals',
  'expense_categories',
  'expenses',
  'attendance_sessions',
  'attendance_records',
  'grading_scales',
  'examinations',
  'examination_subjects',
  'student_results',
  'class_schedules',
  'announcements',
  'announcement_reads',
  'notifications',
  'audit_logs',
] as const;

// Strict child-before-parent deletion order matching ALL foreign keys in schema.sql
export const BACKUP_DELETE_ORDER = [...BACKUP_INSERT_ORDER].reverse();

const TABLES_WITHOUT_SERIAL_ID = new Set<string>([
  'countries',
  'announcement_reads',
  'bootstrap_state',
  'school_settings',
]);

const NAMED_SEQUENCES = ['student_code_seq', 'receipt_number_seq'] as const;

export function createAdminRouter(db: DbClient, metrics: UsageMetrics): Router {
  const router = Router();
  const auth = requireAuth(db, metrics);
  let restoreInProgress = false;

  router.get('/users', auth, requirePermission('users.manage'), async (_req, res) => {
    try {
      const r = await db.query(
        `SELECT id, email, full_name, role, permissions_json, totp_enabled, is_active, must_change_password, created_at
         FROM users ORDER BY id ASC`,
      );
      res.json({
        users: r.rows,
        availablePermissions: PERMISSION_LABELS_AR,
        defaultRolePermissions: DEFAULT_ROLE_PERMISSIONS,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر جلب قائمة المستخدمين.'});
    }
  });

  router.post('/users', auth, requirePermission('users.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const fullName = String(req.body?.fullName ?? '').trim();
      const role = String(req.body?.role ?? 'admin_employee') as UserRole;
      const customPerms = Array.isArray(req.body?.permissions) ? req.body.permissions : [];

      if (!email.includes('@') || fullName.length < 3) {
        return res.status(400).json({error: 'يرجى إدخال الاسم الكامل والبريد الإلكتروني الصحيح.'});
      }
      if (!['super_admin', 'accountant', 'academic_supervisor', 'admin_employee'].includes(role)) {
        return res.status(400).json({error: 'الدور الوظيفي غير صالح.'});
      }

      const dup = await db.query('SELECT id FROM users WHERE LOWER(email) = $1', [email]);
      if (dup.rows.length > 0) {
        return res.status(409).json({error: 'يوجد مستخدم مسجل بهذا البريد الإلكتروني مسبقاً.'});
      }

      const tempPassword = generateTemporaryPassword(10);
      const perms = role === 'admin_employee' ? customPerms : DEFAULT_ROLE_PERMISSIONS[role];

      const inserted = await db.query<{id: number; email: string; full_name: string; role: UserRole}>(
        `INSERT INTO users (email, full_name, role, permissions_json, password_hash, is_active, must_change_password)
         VALUES ($1, $2, $3, $4::jsonb, $5, TRUE, TRUE)
         RETURNING id, email, full_name, role`,
        [email, fullName, role, JSON.stringify(perms), hashPassword(tempPassword)],
      );

      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'create_staff_user',
        entityType: 'users',
        entityId: inserted.rows[0].id,
        after: {email, fullName, role, permissionsCount: perms.length},
      });

      res.status(201).json({
        user: inserted.rows[0],
        temporaryPassword: tempPassword, // Displayed once, never stored in plaintext
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر إنشاء حساب الموظف.'});
    }
  });

  router.patch('/users/:id', auth, requirePermission('users.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const targetId = Number(req.params.id);
      if (!Number.isInteger(targetId)) {
        return res.status(400).json({error: 'معرف المستخدم غير صالح.'});
      }

      const cur = await db.query<{id: number; role: UserRole; is_active: boolean; permissions_json: PermissionKey[]}>(
        'SELECT id, role, is_active, permissions_json FROM users WHERE id = $1',
        [targetId],
      );
      if (cur.rows.length === 0) {
        return res.status(404).json({error: 'المستخدم غير موجود.'});
      }
      const existing = cur.rows[0];

      const nextRole = (req.body?.role ?? existing.role) as UserRole;
      const nextActive = typeof req.body?.isActive === 'boolean' ? req.body.isActive : existing.is_active;
      const nextPerms = Array.isArray(req.body?.permissions)
        ? req.body.permissions
        : nextRole === 'admin_employee'
          ? existing.permissions_json
          : DEFAULT_ROLE_PERMISSIONS[nextRole];

      if (targetId === req.actor!.id && (!nextActive || nextRole !== 'super_admin')) {
        return res.status(400).json({error: 'لا يمكنك تعطيل حسابك أو تخفيض صلاحيتك بنفسك.'});
      }

      await db.query(
        'UPDATE users SET role = $1, is_active = $2, permissions_json = $3::jsonb, updated_at = NOW() WHERE id = $4',
        [nextRole, nextActive, JSON.stringify(nextPerms), targetId],
      );

      if (!nextActive) {
        await db.query("DELETE FROM sessions WHERE account_kind = 'staff' AND account_id = $1", [targetId]);
      }

      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'update_staff_user',
        entityType: 'users',
        entityId: targetId,
        before: existing,
        after: {role: nextRole, isActive: nextActive, permissions: nextPerms},
      });

      res.json({ok: true});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحديث حساب المستخدم.'});
    }
  });

  router.get('/audit-logs', auth, requirePermission('audit.view'), async (req, res) => {
    try {
      const action = req.query.action ? String(req.query.action) : null;
      const entity = req.query.entity ? String(req.query.entity) : null;
      const limit = Math.min(200, Math.max(10, Number(req.query.limit ?? 100)));

      const clauses: string[] = [];
      const params: unknown[] = [];
      if (action) {
        params.push(action);
        clauses.push(`action = $${params.length}`);
      }
      if (entity) {
        params.push(entity);
        clauses.push(`entity_type = $${params.length}`);
      }
      params.push(limit);
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const r = await db.query(
        `SELECT id, actor_kind, actor_id, actor_name, action, entity_type, entity_id, before_json, after_json, created_at
         FROM audit_logs ${where} ORDER BY id DESC LIMIT $${params.length}`,
        params,
      );
      res.json({logs: r.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر جلب سجل العمليات.'});
    }
  });

  router.get('/settings', auth, requirePermission('settings.manage'), async (_req, res) => {
    try {
      const r = await db.query('SELECT * FROM school_settings WHERE id = 1');
      res.json({settings: r.rows[0] ?? null});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر جلب إعدادات المدرسة.'});
    }
  });

  router.patch('/settings', auth, requirePermission('settings.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const before = await db.query('SELECT * FROM school_settings WHERE id = 1');
      const responsiblePerson = String(req.body?.responsible_person ?? before.rows[0]?.responsible_person ?? '');
      const websiteUrl = String(req.body?.website_url ?? before.rows[0]?.website_url ?? '');
      const telegramUrl = String(req.body?.telegram_bot_url ?? before.rows[0]?.telegram_bot_url ?? '');
      const defaultCurrency = String(req.body?.default_currency ?? before.rows[0]?.default_currency ?? 'SDG').toUpperCase();
      const activeYearId = req.body?.active_academic_year_id ?? before.rows[0]?.active_academic_year_id;

      await db.query(
        `UPDATE school_settings
         SET responsible_person = $1, website_url = $2, telegram_bot_url = $3,
             default_currency = $4, active_academic_year_id = $5, updated_at = NOW()
         WHERE id = 1`,
        [responsiblePerson, websiteUrl, telegramUrl, defaultCurrency, activeYearId],
      );

      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'update_school_settings',
        entityType: 'school_settings',
        entityId: 1,
        before: before.rows[0],
        after: {responsiblePerson, websiteUrl, telegramUrl, defaultCurrency, activeYearId},
      });

      res.json({ok: true});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر حفظ الإعدادات.'});
    }
  });

  // Free-Tier Quota & Resource Monitor (alerts before hitting Supabase Free 500MB DB / 5GB Egress limits)
  router.get('/usage-monitor', auth, requirePermission('backup.manage'), async (_req, res) => {
    try {
      const stats = await db.getStats();
      const today = getSchoolLocalDateIso();
      const todayActors = metrics.dailyActiveActors.get(today)?.size ?? 0;

      const supabaseDbLimitBytes = 500 * 1024 * 1024;
      const supabaseEgressLimitBytes = 5 * 1024 * 1024 * 1024;
      const dbRatio = stats.databaseSizeBytes / supabaseDbLimitBytes;
      const egressRatio = metrics.estimatedEgressBytes / supabaseEgressLimitBytes;

      const alertLevel =
        dbRatio >= 0.85 || egressRatio >= 0.85
          ? 'critical'
          : dbRatio >= 0.65 || egressRatio >= 0.65
            ? 'warning'
            : 'healthy';

      res.json({
        engine: stats.engine,
        databaseSizeBytes: stats.databaseSizeBytes,
        databaseLimitBytes: supabaseDbLimitBytes,
        dbUsagePercent: Number((dbRatio * 100).toFixed(2)),
        estimatedEgressBytes: metrics.estimatedEgressBytes,
        egressLimitBytes: supabaseEgressLimitBytes,
        egressUsagePercent: Number((egressRatio * 100).toFixed(4)),
        totalApiRequests: metrics.totalRequests,
        todayActiveUsers: todayActors,
        tableCounts: stats.tableCounts,
        startedAt: metrics.startedAt,
        alertLevel,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر قراءة مؤشرات استهلاك الموارد.'});
    }
  });

  // Export Encrypted Full Database Backup
  router.post('/backup/export', auth, requirePermission('backup.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const passphrase =
        typeof req.body?.passphrase === 'string' && req.body.passphrase.trim().length > 0
          ? req.body.passphrase
          : String(process.env.BACKUP_ENCRYPTION_KEY ?? '');
      const keyCheck = validateBackupKeyStrength(passphrase);
      if (!keyCheck.valid) {
        return res.status(400).json({error: keyCheck.reason});
      }

      const tables: Record<string, unknown[]> = {};
      for (const tbl of BACKUP_INSERT_ORDER) {
        const r = await db.query(`SELECT * FROM ${tbl} ORDER BY 1 ASC`);
        tables[tbl] = r.rows;
      }

      const sequences: Record<string, {lastValue: number; isCalled: boolean}> = {};
      for (const seq of NAMED_SEQUENCES) {
        const sRes = await db.query<{last_value: string | number; is_called: boolean}>(
          `SELECT last_value, is_called FROM ${seq}`,
        );
        if (sRes.rows[0]) {
          sequences[seq] = {
            lastValue: Number(sRes.rows[0].last_value),
            isCalled: Boolean(sRes.rows[0].is_called),
          };
        }
      }

      const payload = {
        exportedAt: new Date().toISOString(),
        schemaVersion: '2.0.0',
        sequences,
        tables,
      };

      const envelope = encryptJsonBackup(payload, passphrase);

      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'export_encrypted_backup',
        entityType: 'backup',
        after: {checksumSha256: envelope.checksumSha256, tablesCount: BACKUP_INSERT_ORDER.length},
      });

      res.json({envelope});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر إنشاء النسخة الاحتياطية المشفرة.'});
    }
  });

  // Actual Restore Verification inside a fresh isolated PostgreSQL sandbox!
  router.post('/backup/verify-restore', auth, requirePermission('backup.manage'), async (req: AuthenticatedRequest, res) => {
    let sandboxDb: DbClient | null = null;
    try {
      const passphrase =
        typeof req.body?.passphrase === 'string' && req.body.passphrase.trim().length > 0
          ? req.body.passphrase
          : String(process.env.BACKUP_ENCRYPTION_KEY ?? '');
      const envelope = req.body?.envelope as EncryptedBackupEnvelope;
      if (!envelope || !passphrase) {
        return res.status(400).json({error: 'يرجى إرفاق ملف النسخة المشفرة وعبارة فك التشفير.'});
      }

      const decoded = decryptJsonBackup<{
        exportedAt: string;
        sequences?: Record<string, {lastValue: number; isCalled: boolean}>;
        tables: Record<string, Record<string, unknown>[]>;
      }>(envelope, passphrase);

      if (!decoded || typeof decoded.tables !== 'object' || decoded.tables === null) {
        return res.status(400).json({verified: false, error: 'بنية الجداول داخل النسخة الاحتياطية غير صالحة.'});
      }

      sandboxDb = await createDatabase({inMemory: true});
      const restoredCounts: Record<string, number> = {};
      let totalRowsRestored = 0;

      await sandboxDb.transaction(async (tx) => {
        for (const tbl of BACKUP_INSERT_ORDER) {
          const rows = Array.isArray(decoded.tables[tbl]) ? decoded.tables[tbl] : [];
          restoredCounts[tbl] = rows.length;
          for (const row of rows) {
            const cols = Object.keys(row).filter((c) => /^[a-z_][a-z0-9_]*$/.test(c));
            if (cols.length === 0) continue;
            const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
            const vals = cols.map((c) => {
              const v = row[c];
              if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
                return JSON.stringify(v);
              }
              return v;
            });
            await tx.query(`INSERT INTO ${tbl} (${cols.join(', ')}) VALUES (${placeholders})`, vals);
            totalRowsRestored += 1;
          }
          if (!TABLES_WITHOUT_SERIAL_ID.has(tbl)) {
            await tx.query(
              `SELECT CASE
                 WHEN MAX(id) IS NULL THEN setval(pg_get_serial_sequence($1, 'id'), 1, false)
                 ELSE setval(pg_get_serial_sequence($1, 'id'), MAX(id), true)
               END FROM ${tbl}`,
              [tbl],
            );
          }
        }
        if (decoded.sequences) {
          for (const seq of NAMED_SEQUENCES) {
            const s = decoded.sequences[seq];
            if (s && Number.isFinite(s.lastValue)) {
              await tx.query('SELECT setval($1, $2, $3)', [seq, s.lastValue, s.isCalled]);
            }
          }
        }
      });

      // Verify comprehensive relational integrity in isolated sandbox
      const [
        orphanPayRes,
        orphanAccRes,
        orphanInstRes,
        orphanRevRes,
        orphanEnrRes,
        orphanSgRes,
        invalidPayLinksRes,
        brokenGradesClassesRes,
      ] = await Promise.all([
        sandboxDb.query<{cnt: string}>(
          `SELECT COUNT(*)::text AS cnt FROM payments p
           LEFT JOIN students s ON s.id = p.student_id
           WHERE s.id IS NULL`,
        ),
        sandboxDb.query<{cnt: string}>(
          `SELECT COUNT(*)::text AS cnt FROM student_fee_accounts sfa
           LEFT JOIN students s ON s.id = sfa.student_id
           LEFT JOIN fee_plans fp ON fp.id = sfa.fee_plan_id
           LEFT JOIN academic_years ay ON ay.id = sfa.academic_year_id
           WHERE s.id IS NULL OR fp.id IS NULL OR ay.id IS NULL`,
        ),
        sandboxDb.query<{cnt: string}>(
          `SELECT COUNT(*)::text AS cnt FROM installments i
           LEFT JOIN student_fee_accounts sfa ON sfa.id = i.fee_account_id
           WHERE sfa.id IS NULL`,
        ),
        sandboxDb.query<{cnt: string}>(
          `SELECT COUNT(*)::text AS cnt FROM payment_reversals pr
           LEFT JOIN payments p ON p.id = pr.payment_id
           LEFT JOIN users u ON u.id = pr.reversed_by
           WHERE p.id IS NULL OR u.id IS NULL`,
        ),
        sandboxDb.query<{cnt: string}>(
          `SELECT COUNT(*)::text AS cnt FROM enrollments e
           LEFT JOIN students s ON s.id = e.student_id
           LEFT JOIN academic_years ay ON ay.id = e.academic_year_id
           LEFT JOIN grades g ON g.id = e.grade_id
           LEFT JOIN classes cl ON cl.id = e.class_id
           WHERE s.id IS NULL
              OR ay.id IS NULL
              OR g.id IS NULL
              OR g.stage_id <> e.stage_id
              OR (e.class_id IS NOT NULL AND (cl.id IS NULL OR cl.academic_year_id <> e.academic_year_id OR cl.grade_id <> e.grade_id))`,
        ),
        sandboxDb.query<{cnt: string}>(
          `SELECT COUNT(*)::text AS cnt FROM student_guardians sg
           LEFT JOIN students s ON s.id = sg.student_id
           LEFT JOIN guardians g ON g.id = sg.guardian_id
           WHERE s.id IS NULL OR g.id IS NULL`,
        ),
        sandboxDb.query<{cnt: string}>(
          `SELECT COUNT(*)::text AS cnt FROM payments p
           LEFT JOIN student_fee_accounts sfa ON sfa.id = p.fee_account_id
           WHERE (p.fee_account_id IS NOT NULL AND (sfa.id IS NULL OR sfa.student_id <> p.student_id OR sfa.academic_year_id <> p.academic_year_id))
              OR (p.status = 'confirmed' AND (p.receipt_number IS NULL OR p.fee_account_id IS NULL))`,
        ),
        sandboxDb.query<{cnt: string}>(
          `SELECT COUNT(*)::text AS cnt FROM classes cl
           LEFT JOIN academic_years ay ON ay.id = cl.academic_year_id
           LEFT JOIN grades g ON g.id = cl.grade_id
           WHERE ay.id IS NULL OR g.id IS NULL`,
        ),
      ]);

      const integrityChecks = {
        orphanPayments: Number(orphanPayRes.rows[0].cnt),
        orphanFeeAccounts: Number(orphanAccRes.rows[0].cnt),
        orphanInstallments: Number(orphanInstRes.rows[0].cnt),
        orphanReversals: Number(orphanRevRes.rows[0].cnt),
        orphanEnrollments: Number(orphanEnrRes.rows[0].cnt),
        orphanStudentGuardians: Number(orphanSgRes.rows[0].cnt),
        invalidPaymentLinks: Number(invalidPayLinksRes.rows[0].cnt),
        brokenGradesClasses: Number(brokenGradesClassesRes.rows[0].cnt),
      };
      const totalBrokenLinks = Object.values(integrityChecks).reduce((sum, n) => sum + n, 0);
      const verified = totalBrokenLinks === 0;

      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'verify_backup_restore',
        entityType: 'backup',
        after: {
          checksumSha256: envelope.checksumSha256,
          totalRowsRestored,
          integrityChecks,
          totalBrokenLinks,
          passed: verified,
        },
      });

      res.json({
        verified,
        exportedAt: decoded.exportedAt,
        checksumSha256: envelope.checksumSha256,
        totalRowsRestored,
        restoredCounts,
        orphanPayments: integrityChecks.orphanPayments,
        totalBrokenLinks,
        integrityChecks,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'فشل اختبار استعادة النسخة الاحتياطية.';
      res.status(400).json({verified: false, error: message});
    } finally {
      if (sandboxDb) {
        await sandboxDb.close();
      }
    }
  });

  // Perform actual restore into active database (STRICT: super_admin only + re-auth + TOTP + CSRF + concurrency lock)
  router.post('/backup/restore', auth, requirePermission('backup.manage'), async (req: AuthenticatedRequest, res) => {
    const safeAuditFail = async (reason: string) => {
      try {
        await writeAuditLog(db, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'restore_database_failed',
          entityType: 'backup',
          after: {reason},
        });
      } catch {
        // ignore secondary logging failure
      }
    };

    // 1. Strict Super Admin role enforcement on server
    if (req.actor?.role !== 'super_admin') {
      await safeAuditFail('non_super_admin_attempt');
      return res.status(403).json({error: 'تقتصر عملية استعادة قاعدة البيانات الكاملة على المدير العام (super_admin) فقط.'});
    }

    // 2. Anti-CSRF custom header & same-origin validation
    const csrfHeader = req.get('x-requested-with');
    if (csrfHeader !== 'ESchool-Restore') {
      await safeAuditFail('missing_csrf_header');
      return res.status(403).json({error: 'تم رفض الطلب لعدم تحقق الحماية من هجمات CSRF.'});
    }
    const origin = req.get('origin');
    const host = req.get('host');
    if (origin && host) {
      try {
        const originHost = new URL(origin).host;
        const allowedHosts = new Set<string>([host]);
        if (process.env.APP_URL) {
          allowedHosts.add(new URL(process.env.APP_URL).host);
        }
        if (!allowedHosts.has(originHost)) {
          await safeAuditFail('cross_origin_rejected');
          return res.status(403).json({error: 'تم رفض الطلب لاختلاف مصدر الطلب (Origin mismatch).'});
        }
      } catch {
        await safeAuditFail('invalid_origin');
        return res.status(403).json({error: 'مصدر الطلب غير صالح.'});
      }
    }

    // 3. Double confirmation phrase & re-authentication inputs
    const confirmPhrase = String(req.body?.confirm ?? '');
    if (confirmPhrase !== 'RESTORE_CONFIRMED') {
      return res.status(400).json({error: 'يلزم كتابة عبارة التأكيد الصريحة RESTORE_CONFIRMED قبل استبدال البيانات.'});
    }
    const adminPassword = String(req.body?.adminPassword ?? '');
    const totpCode = req.body?.totpCode ? String(req.body.totpCode).trim() : '';
    if (!adminPassword) {
      return res.status(400).json({error: 'يلزم إعادة إدخال كلمة مرور المدير العام لتأكيد الهوية قبل الاستعادة.'});
    }

    // 4. Acquire concurrency lock BEFORE any async DB reads/writes (reject parallel restores immediately with 409)
    if (restoreInProgress) {
      await safeAuditFail('concurrent_restore_blocked_in_process');
      return res.status(409).json({error: 'توجد عملية استعادة جارية حالياً. يرجى الانتظار وعدم تكرار الطلب.'});
    }

    restoreInProgress = true;
    try {
      // 5. Concurrency-safe DB-backed rate limiting + temporary lockout on Super Admin password + TOTP re-auth
      const MAX_REAUTH_ATTEMPTS = 5;
      const MAX_IP_REAUTH_ATTEMPTS = 25;
      const LOCK_WINDOW_MINUTES = 15;
      const clientIp = (req.ip || req.socket.remoteAddress || 'unknown').slice(0, 80);
      const userScopeKey = `backup_restore:user:${req.actor.id}`;
      const ipScopeKey = `backup_restore:ip:${clientIp}`;
      const lockKeys = [userScopeKey, ipScopeKey].sort();

      type ReauthOutcome = {ok: true} | {ok: false; status: 401 | 403 | 429; error: string};
      const reauthOutcome = await db.transaction<ReauthOutcome>(async (tx) => {
        for (const k of lockKeys) {
          await tx.query('INSERT INTO security_rate_limits (scope_key) VALUES ($1) ON CONFLICT (scope_key) DO NOTHING', [k]);
        }

        const limitsMap = new Map<
          string,
          {failed_attempts: number; window_started_at: string; locked_until: string | null}
        >();
        for (const k of lockKeys) {
          const r = await tx.query<{
            failed_attempts: number;
            window_started_at: string;
            locked_until: string | null;
          }>(
            'SELECT failed_attempts, window_started_at::text, locked_until::text FROM security_rate_limits WHERE scope_key = $1 FOR UPDATE',
            [k],
          );
          limitsMap.set(k, r.rows[0]);
        }

        const nowMs = Date.now();
        const userLimit = limitsMap.get(userScopeKey)!;
        const ipLimit = limitsMap.get(ipScopeKey)!;

        if (
          (userLimit.locked_until && new Date(userLimit.locked_until).getTime() > nowMs) ||
          (ipLimit.locked_until && new Date(ipLimit.locked_until).getTime() > nowMs)
        ) {
          await writeAuditLog(tx, {
            actorKind: 'staff',
            actorId: req.actor!.id,
            actorName: req.actor!.fullName,
            action: 'restore_reauth_locked',
            entityType: 'backup',
            after: {reason: 'temporary_lockout_active'},
          });
          return {
            ok: false,
            status: 429,
            error: 'تم تجاوز عدد محاولات إعادة التحقق المسموح به. أُوقفت عملية الاستعادة مؤقتاً لمدة 15 دقيقة.',
          };
        }

        const adminRes = await tx.query<{
          id: number;
          role: UserRole;
          password_hash: string;
          totp_secret: string | null;
          totp_enabled: boolean;
          is_active: boolean;
        }>(
          'SELECT id, role, password_hash, totp_secret, totp_enabled, is_active FROM users WHERE id = $1',
          [req.actor!.id],
        );
        const adminRow = adminRes.rows[0];
        if (!adminRow || !adminRow.is_active || adminRow.role !== 'super_admin') {
          await writeAuditLog(tx, {
            actorKind: 'staff',
            actorId: req.actor!.id,
            actorName: req.actor!.fullName,
            action: 'restore_database_failed',
            entityType: 'backup',
            after: {reason: 'admin_account_invalid'},
          });
          return {ok: false, status: 403, error: 'حساب المدير العام غير مؤهل أو معطل.'};
        }

        const passwordOk = verifyPassword(adminPassword, adminRow.password_hash);
        const totpOk =
          !adminRow.totp_enabled ||
          !adminRow.totp_secret ||
          (Boolean(totpCode) && verifyTotpCode(adminRow.totp_secret, totpCode));

        if (!passwordOk || !totpOk) {
          const windowMs = LOCK_WINDOW_MINUTES * 60_000;
          const userExpired = nowMs - new Date(userLimit.window_started_at).getTime() > windowMs;
          const ipExpired = nowMs - new Date(ipLimit.window_started_at).getTime() > windowMs;

          const nextUserAttempts = userExpired ? 1 : userLimit.failed_attempts + 1;
          const nextIpAttempts = ipExpired ? 1 : ipLimit.failed_attempts + 1;
          const userLocked = nextUserAttempts >= MAX_REAUTH_ATTEMPTS;
          const ipLocked = nextIpAttempts >= MAX_IP_REAUTH_ATTEMPTS;

          const userLockedUntil = userLocked ? new Date(nowMs + windowMs).toISOString() : null;
          const ipLockedUntil = ipLocked ? new Date(nowMs + windowMs).toISOString() : null;

          await tx.query(
            `UPDATE security_rate_limits
             SET failed_attempts = $1, window_started_at = $2, locked_until = $3, updated_at = NOW()
             WHERE scope_key = $4`,
            [
              nextUserAttempts,
              userExpired ? new Date(nowMs).toISOString() : userLimit.window_started_at,
              userLockedUntil,
              userScopeKey,
            ],
          );
          await tx.query(
            `UPDATE security_rate_limits
             SET failed_attempts = $1, window_started_at = $2, locked_until = $3, updated_at = NOW()
             WHERE scope_key = $4`,
            [
              nextIpAttempts,
              ipExpired ? new Date(nowMs).toISOString() : ipLimit.window_started_at,
              ipLockedUntil,
              ipScopeKey,
            ],
          );

          await writeAuditLog(tx, {
            actorKind: 'staff',
            actorId: req.actor!.id,
            actorName: req.actor!.fullName,
            action: 'restore_database_failed',
            entityType: 'backup',
            after: {
              reason: !passwordOk ? 'reauth_password_failed' : 'reauth_totp_failed',
              failedAttempts: nextUserAttempts,
              locked: userLocked || ipLocked,
            },
          });

          if (userLocked || ipLocked) {
            return {
              ok: false,
              status: 429,
              error: 'تم تجاوز عدد محاولات إعادة التحقق المسموح به. أُوقفت عملية الاستعادة مؤقتاً لمدة 15 دقيقة.',
            };
          }
          return {
            ok: false,
            status: 401,
            error: 'بيانات إعادة التحقق (كلمة مرور المدير العام أو رمز المصادقة الثنائية) غير صحيحة.',
          };
        }

        await tx.query(
          `UPDATE security_rate_limits
           SET failed_attempts = 0, window_started_at = NOW(), locked_until = NULL, updated_at = NOW()
           WHERE scope_key = $1`,
          [userScopeKey],
        );
        return {ok: true};
      });

      if (!reauthOutcome.ok) {
        return res.status(reauthOutcome.status).json({error: reauthOutcome.error});
      }

      const passphrase =
        typeof req.body?.passphrase === 'string' && req.body.passphrase.trim().length > 0
          ? req.body.passphrase
          : String(process.env.BACKUP_ENCRYPTION_KEY ?? '');
      const envelope = req.body?.envelope as EncryptedBackupEnvelope;
      if (!envelope || !passphrase) {
        await safeAuditFail('missing_envelope_or_passphrase');
        return res.status(400).json({error: 'يرجى إرفاق ملف النسخة المشفرة وعبارة فك التشفير.'});
      }

      // 5. Decrypt & validate structure BEFORE opening destructive transaction (ZERO deletes on invalid file!)
      const decoded = decryptJsonBackup<{
        exportedAt?: string;
        schemaVersion?: string;
        sequences?: Record<string, {lastValue: number; isCalled: boolean}>;
        tables: Record<string, Record<string, unknown>[]>;
      }>(envelope, passphrase);

      if (!decoded || typeof decoded.tables !== 'object' || decoded.tables === null || Array.isArray(decoded.tables)) {
        await safeAuditFail('invalid_backup_structure');
        return res.status(400).json({error: 'بنية النسخة الاحتياطية غير صالحة.'});
      }
      for (const reqTbl of ['academic_years', 'school_settings', 'countries', 'users'] as const) {
        if (!Array.isArray(decoded.tables[reqTbl])) {
          await safeAuditFail(`missing_required_table_${reqTbl}`);
          return res.status(400).json({error: `النسخة الاحتياطية ناقصة ولا تحتوي على الجدول الأساسي: ${reqTbl}`});
        }
      }
      const restoredAdmins = decoded.tables.users.filter(
        (u) => u && u.role === 'super_admin' && u.is_active !== false,
      );
      if (restoredAdmins.length === 0) {
        await safeAuditFail('no_active_super_admin_in_backup');
        return res.status(400).json({error: 'ملف النسخة لا يحتوي على أي حساب مدير عام نشط؛ أُلغيت الاستعادة حفاظاً على الوصول للنظام.'});
      }

      let totalRowsRestored = 0;
      await db.transaction(async (tx) => {
        const lockRes = await tx.query<{acquired: boolean}>('SELECT pg_try_advisory_xact_lock(9002002) AS acquired');
        if (!lockRes.rows[0]?.acquired) {
          throw Object.assign(new Error('توجد عملية استعادة أخرى قيد التنفيذ في قاعدة البيانات.'), {statusCode: 409});
        }

        // Clear all active sessions inside the transaction so old tokens cannot survive database replacement
        await tx.query('DELETE FROM sessions');

        // Delete strictly in child-before-parent topological order (never disabling FK constraints!)
        for (const tbl of BACKUP_DELETE_ORDER) {
          await tx.query(`DELETE FROM ${tbl}`);
        }

        // Insert strictly in parent-before-child topological order
        for (const tbl of BACKUP_INSERT_ORDER) {
          const rows = Array.isArray(decoded.tables[tbl]) ? decoded.tables[tbl] : [];
          for (const row of rows) {
            if (!row || typeof row !== 'object') {
              throw new Error(`سجل غير صالح داخل جدول ${tbl}`);
            }
            const cols = Object.keys(row).filter((c) => /^[a-z_][a-z0-9_]*$/.test(c));
            if (cols.length !== Object.keys(row).length) {
              throw new Error(`أسماء أعمدة غير صالحة داخل جدول ${tbl}`);
            }
            if (cols.length === 0) continue;
            const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
            const vals = cols.map((c) => {
              const v = row[c];
              if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
                return JSON.stringify(v);
              }
              return v;
            });
            await tx.query(`INSERT INTO ${tbl} (${cols.join(', ')}) VALUES (${placeholders})`, vals);
            totalRowsRestored += 1;
          }

          if (!TABLES_WITHOUT_SERIAL_ID.has(tbl)) {
            await tx.query(
              `SELECT CASE
                 WHEN MAX(id) IS NULL THEN setval(pg_get_serial_sequence($1, 'id'), 1, false)
                 ELSE setval(pg_get_serial_sequence($1, 'id'), MAX(id), true)
               END FROM ${tbl}`,
              [tbl],
            );
          }
        }

        if (decoded.sequences) {
          for (const seq of NAMED_SEQUENCES) {
            const s = decoded.sequences[seq];
            if (s && Number.isFinite(s.lastValue)) {
              await tx.query('SELECT setval($1, $2, $3)', [seq, s.lastValue, s.isCalled]);
            }
          }
        }

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'restore_database_completed',
          entityType: 'backup',
          after: {
            checksumSha256: envelope.checksumSha256,
            totalRowsRestored,
            sessionsCleared: true,
          },
        });
      });

      res.json({
        ok: true,
        sessionsCleared: true,
        totalRowsRestored,
        message: 'تمت استعادة قاعدة البيانات بنجاح وإبطال الجلسات السابقة؛ يرجى تسجيل الدخول مجدداً.',
      });
    } catch (err) {
      const statusCode = (err as {statusCode?: number})?.statusCode === 409 ? 409 : 400;
      const msg = err instanceof Error ? err.message : 'تعذر استعادة النسخة الاحتياطية.';
      await safeAuditFail(msg);
      res.status(statusCode).json({error: msg});
    } finally {
      restoreInProgress = false;
    }
  });

  return router;
}
