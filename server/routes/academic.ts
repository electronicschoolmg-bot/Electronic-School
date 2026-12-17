import {Router} from 'express';
import type {DbClient} from '../db/client.ts';
import {getSchoolLocalDateIso, isValidIsoDate, validateAndNormalizeFeePlanInput} from '../lib/finance.ts';
import {
  type AuthenticatedRequest,
  requireAnyPermission,
  requireAuth,
  requirePermission,
  type UsageMetrics,
  writeAuditLog,
} from '../middleware/auth.ts';

function parsePositiveInt(value: unknown): number | null {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export function createAcademicRouter(db: DbClient, metrics: UsageMetrics): Router {
  const router = Router();
  const auth = requireAuth(db, metrics);
  const canReadAcademicOverview = requireAnyPermission([
    'academic.view',
    'academic.manage',
    'schedules.manage',
    'students.view',
    'students.create',
    'finance.view',
    'finance.record_payment',
    'finance.confirm_payment',
    'finance.manage_plans',
    'attendance.view',
    'attendance.manage',
    'exams.view',
    'exams.manage',
    'announcements.manage',
  ]);

  router.get('/overview', auth, canReadAcademicOverview, async (_req, res) => {
    try {
      const [years, stages, grades, classes, subjects] = await Promise.all([
        db.query('SELECT * FROM academic_years ORDER BY start_date DESC'),
        db.query('SELECT * FROM educational_stages ORDER BY sort_order ASC'),
        db.query(
          `SELECT g.*, s.code AS stage_code, s.name_ar AS stage_name
           FROM grades g JOIN educational_stages s ON s.id = g.stage_id
           ORDER BY s.sort_order ASC, g.grade_number ASC`,
        ),
        db.query(
          `SELECT c.*, g.name_ar AS grade_name, ay.name AS academic_year_name
           FROM classes c
           JOIN grades g ON g.id = c.grade_id
           JOIN academic_years ay ON ay.id = c.academic_year_id
           ORDER BY ay.start_date DESC, g.stage_id ASC, g.grade_number ASC, c.name_ar ASC`,
        ),
        db.query(
          `SELECT sub.*, g.name_ar AS grade_name
           FROM subjects sub JOIN grades g ON g.id = sub.grade_id
           ORDER BY g.stage_id ASC, g.grade_number ASC, sub.name_ar ASC`,
        ),
      ]);

      res.json({
        academicYears: years.rows,
        stages: stages.rows,
        grades: grades.rows,
        classes: classes.rows,
        subjects: subjects.rows,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل الهيكل الأكاديمي.'});
    }
  });

  const canReadAcademicYears = requireAnyPermission([
    'finance.view',
    'finance.record_payment',
    'finance.confirm_payment',
    'finance.reverse_payment',
    'finance.manage_plans',
    'finance.expenses',
  ]);

  router.get('/years', auth, canReadAcademicYears, async (_req, res) => {
    try {
      const r = await db.query(
        'SELECT id, name, is_active, is_closed FROM academic_years ORDER BY start_date DESC',
      );
      res.json({academicYears: r.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل قائمة السنوات الدراسية.'});
    }
  });

  const canReadCountries = requireAnyPermission([
    'students.view',
    'students.create',
    'students.edit',
    'finance.view',
    'finance.record_payment',
    'finance.confirm_payment',
    'finance.manage_plans',
  ]);

  router.get('/countries', auth, canReadCountries, async (_req, res) => {
    try {
      const r = await db.query('SELECT * FROM countries ORDER BY name_ar ASC');
      res.json({countries: r.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل قائمة الدول والعملات.'});
    }
  });

  // Academic Years
  router.post('/years', auth, requirePermission('academic.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const name = String(req.body?.name ?? '').trim();
      const startDate = String(req.body?.startDate ?? '').trim();
      const endDate = req.body?.endDate ? String(req.body.endDate).trim() : null;
      const setActive = Boolean(req.body?.isActive);

      if (!name || !startDate) {
        return res.status(400).json({error: 'اسم العام الدراسي وتاريخ البداية مطلوبان.'});
      }
      if (!isValidIsoDate(startDate)) {
        return res.status(400).json({error: 'صيغة تاريخ بداية العام الدراسي غير صالحة (المطلوب YYYY-MM-DD).'});
      }
      if (endDate !== null && !isValidIsoDate(endDate)) {
        return res.status(400).json({error: 'صيغة تاريخ نهاية العام الدراسي غير صالحة (المطلوب YYYY-MM-DD).'});
      }
      if (endDate !== null && endDate < startDate) {
        return res.status(400).json({error: 'تاريخ نهاية العام الدراسي يجب أن يكون مساوياً أو بعد تاريخ البداية.'});
      }

      const year = await db.transaction(async (tx) => {
        if (setActive) {
          await tx.query('UPDATE academic_years SET is_active = FALSE');
        }
        const inserted = await tx.query<{id: number}>(
          `INSERT INTO academic_years (name, start_date, end_date, is_active)
           VALUES ($1, $2, $3, $4) RETURNING *`,
          [name, startDate, endDate, setActive],
        );
        if (setActive) {
          await tx.query('UPDATE school_settings SET active_academic_year_id = $1 WHERE id = 1', [
            inserted.rows[0].id,
          ]);
        }
        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'create_academic_year',
          entityType: 'academic_years',
          entityId: inserted.rows[0].id,
          after: {name, startDate, endDate, setActive},
        });
        return inserted.rows[0];
      });

      res.status(201).json({year});
    } catch (err) {
      console.error(err);
      res.status(400).json({error: 'تعذر إضافة العام الدراسي (تحقق من عدم تكرار الاسم).'});
    }
  });

  router.post('/years/:id/activate', auth, requirePermission('academic.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const id = parsePositiveInt(req.params.id);
      if (!id) {
        return res.status(400).json({error: 'معرّف العام الدراسي غير صالح.'});
      }
      await db.transaction(async (tx) => {
        const cur = await tx.query<{is_closed: boolean}>('SELECT is_closed FROM academic_years WHERE id = $1 FOR UPDATE', [id]);
        if (cur.rows.length === 0) {
          throw Object.assign(new Error('العام الدراسي غير موجود.'), {statusCode: 404});
        }
        if (cur.rows[0].is_closed) {
          throw Object.assign(new Error('لا يمكن تفعيل عام دراسي مغلق.'), {statusCode: 400});
        }
        await tx.query('UPDATE academic_years SET is_active = FALSE');
        await tx.query('UPDATE academic_years SET is_active = TRUE WHERE id = $1', [id]);
        await tx.query('UPDATE school_settings SET active_academic_year_id = $1 WHERE id = 1', [id]);
        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'activate_academic_year',
          entityType: 'academic_years',
          entityId: id,
        });
      });
      res.json({ok: true});
    } catch (err) {
      const statusCode = (err as {statusCode?: number})?.statusCode ?? 400;
      res.status(statusCode).json({error: err instanceof Error ? err.message : 'تعذر تفعيل العام الدراسي.'});
    }
  });

  router.post('/years/:id/close', auth, requirePermission('academic.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const id = parsePositiveInt(req.params.id);
      if (!id) {
        return res.status(400).json({error: 'معرّف العام الدراسي غير صالح.'});
      }
      const outcome = await db.transaction(async (tx) => {
        const yRes = await tx.query<{id: number; name: string; is_closed: boolean}>(
          'SELECT id, name, is_closed FROM academic_years WHERE id = $1 FOR UPDATE',
          [id],
        );
        if (yRes.rows.length === 0) {
          throw Object.assign(new Error('العام الدراسي غير موجود.'), {statusCode: 404});
        }
        if (yRes.rows[0].is_closed) {
          throw Object.assign(new Error('تم إغلاق هذا العام الدراسي مسبقاً.'), {statusCode: 409});
        }

        const pendingRes = await tx.query<{cnt: string}>(
          "SELECT COUNT(*)::text AS cnt FROM payments WHERE academic_year_id = $1 AND status = 'pending'",
          [id],
        );
        if (Number(pendingRes.rows[0].cnt) > 0) {
          throw Object.assign(new Error('لا يمكن إغلاق العام الدراسي مع وجود دفعات مالية معلقة بانتظار اعتماد المحاسب.'), {
            statusCode: 409,
          });
        }

        await tx.query(
          `UPDATE academic_years
           SET is_closed = TRUE, is_active = FALSE, end_date = COALESCE(end_date, CURRENT_DATE)
           WHERE id = $1`,
          [id],
        );

        const completedEnr = await tx.query<{id: number}>(
          `UPDATE enrollments SET status = 'completed'
           WHERE academic_year_id = $1 AND status = 'active'
           RETURNING id`,
          [id],
        );

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'close_academic_year',
          entityType: 'academic_years',
          entityId: id,
          after: {yearName: yRes.rows[0].name, completedEnrollments: completedEnr.rows.length},
        });

        return {yearId: id, yearName: yRes.rows[0].name, completedEnrollments: completedEnr.rows.length};
      });
      res.json({ok: true, ...outcome});
    } catch (err) {
      const statusCode = (err as {statusCode?: number})?.statusCode ?? 400;
      res.status(statusCode).json({error: err instanceof Error ? err.message : 'تعذر إغلاق العام الدراسي.'});
    }
  });

  router.post('/years/:id/promote', auth, requirePermission('academic.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'disabled_bulk_promotion_attempt',
        entityType: 'academic_years',
        entityId: String(req.params.id ?? ''),
        after: {
          targetAcademicYearId: req.body?.targetAcademicYearId ?? null,
          rejectedStatus: 410,
        },
      });
    } catch {
      // ignore secondary audit log failure on rejected endpoint
    }
    return res.status(410).json({
      error:
        'تم إلغاء الترقية الجماعية في هذا الإصدار؛ يجب تجديد قيد كل طالب فردياً عبر مسار التجديد والاعتماد المالي لضمان ربط القيد بالحساب المالي وخطة رسوم العام الجديد.',
    });
  });

  // Grades (allows adding Grade 3 Secondary with old curriculum later!)
  router.post('/grades', auth, requirePermission('academic.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const stageId = Number(req.body?.stageId);
      const gradeNumber = Number(req.body?.gradeNumber);
      const nameAr = String(req.body?.nameAr ?? '').trim();
      const curriculumNote = String(req.body?.curriculumNote ?? 'المنهج السوداني الجديد').trim();
      if (!stageId || !gradeNumber || !nameAr) {
        return res.status(400).json({error: 'بيانات الصف الدراسي غير مكتملة.'});
      }
      const inserted = await db.query<{id: number}>(
        `INSERT INTO grades (stage_id, grade_number, name_ar, curriculum_note, is_active)
         VALUES ($1, $2, $3, $4, TRUE) RETURNING *`,
        [stageId, gradeNumber, nameAr, curriculumNote],
      );
      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'create_grade',
        entityType: 'grades',
        entityId: inserted.rows[0].id,
        after: inserted.rows[0],
      });
      res.status(201).json({grade: inserted.rows[0]});
    } catch {
      res.status(400).json({error: 'تعذر إضافة الصف (قد يكون مكرراً في نفس المرحلة).'});
    }
  });

  // Classes / Sections
  router.post('/classes', auth, requirePermission('academic.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const academicYearId = Number(req.body?.academicYearId);
      const gradeId = Number(req.body?.gradeId);
      const nameAr = String(req.body?.nameAr ?? '').trim();
      const capacity = Math.max(1, Number(req.body?.capacity ?? 40));
      if (!academicYearId || !gradeId || !nameAr) {
        return res.status(400).json({error: 'العام الدراسي والصف واسم الفصل مطلوبة.'});
      }
      const inserted = await db.query(
        `INSERT INTO classes (academic_year_id, grade_id, name_ar, capacity)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [academicYearId, gradeId, nameAr, capacity],
      );
      res.status(201).json({classItem: inserted.rows[0]});
    } catch {
      res.status(400).json({error: 'تعذر إضافة الفصل (تحقق من عدم التكرار).'});
    }
  });

  // Subjects
  router.post('/subjects', auth, requirePermission('academic.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const gradeId = Number(req.body?.gradeId);
      const nameAr = String(req.body?.nameAr ?? '').trim();
      const curriculumTag = String(req.body?.curriculumTag ?? 'المنهج السوداني الجديد').trim();
      const maxMark = Number(req.body?.maxMark ?? 100);
      const passMark = Number(req.body?.passMark ?? 50);
      if (!gradeId || !nameAr || maxMark <= 0 || passMark < 0 || passMark > maxMark) {
        return res.status(400).json({error: 'بيانات المادة الدراسية غير صالحة.'});
      }
      const inserted = await db.query(
        `INSERT INTO subjects (grade_id, name_ar, curriculum_tag, max_mark, pass_mark)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [gradeId, nameAr, curriculumTag, maxMark, passMark],
      );
      res.status(201).json({subject: inserted.rows[0]});
    } catch {
      res.status(400).json({error: 'تعذر إضافة المادة (ربما مسجلة مسبقاً لهذا الصف).'});
    }
  });

  // Class Schedules
  router.get('/schedules', auth, requireAnyPermission(['academic.view', 'schedules.manage']), async (req, res) => {
    try {
      const classId = req.query.classId ? Number(req.query.classId) : null;
      const academicYearId = req.query.academicYearId ? Number(req.query.academicYearId) : null;
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (classId) {
        params.push(classId);
        clauses.push(`cs.class_id = $${params.length}`);
      }
      if (academicYearId) {
        params.push(academicYearId);
        clauses.push(`cs.academic_year_id = $${params.length}`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const r = await db.query(
        `SELECT cs.*, sub.name_ar AS subject_name, g.name_ar AS grade_name,
                c.name_ar AS class_name, ay.name AS academic_year_name
         FROM class_schedules cs
         JOIN subjects sub ON sub.id = cs.subject_id
         JOIN grades g ON g.id = cs.grade_id
         JOIN classes c ON c.id = cs.class_id
         JOIN academic_years ay ON ay.id = cs.academic_year_id
         ${where}
         ORDER BY cs.day_of_week ASC, cs.start_time ASC`,
        params,
      );
      res.json({schedules: r.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر جلب الجداول الدراسية.'});
    }
  });

  router.post('/schedules', auth, requirePermission('schedules.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const academicYearId = Number(req.body?.academicYearId);
      const gradeId = Number(req.body?.gradeId);
      const classId = Number(req.body?.classId);
      const subjectId = Number(req.body?.subjectId);
      const dayOfWeek = String(req.body?.dayOfWeek ?? '').trim();
      const startTime = String(req.body?.startTime ?? '').trim();
      const endTime = String(req.body?.endTime ?? '').trim();
      const liveLink = req.body?.liveLink ? String(req.body.liveLink).trim() : null;
      const notes = req.body?.notes ? String(req.body.notes).trim() : null;

      if (!academicYearId || !gradeId || !classId || !subjectId || !dayOfWeek || !startTime || !endTime) {
        return res.status(400).json({error: 'جميع حقول الحصة الأساسية مطلوبة.'});
      }
      if (liveLink && !/^https?:\/\//i.test(liveLink)) {
        return res.status(400).json({error: 'رابط الحصة المباشرة يجب أن يبدأ بـ https:// أو http://'});
      }

      const inserted = await db.query<{id: number}>(
        `INSERT INTO class_schedules (
          academic_year_id, grade_id, class_id, day_of_week, subject_id, start_time, end_time, live_link, notes
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [academicYearId, gradeId, classId, dayOfWeek, subjectId, startTime, endTime, liveLink, notes],
      );

      // Notify guardians of enrolled students in this class
      const guardiansRes = await db.query<{guardian_id: number}>(
        `SELECT DISTINCT sg.guardian_id
         FROM enrollments e
         JOIN student_guardians sg ON sg.student_id = e.student_id
         WHERE e.academic_year_id = $1 AND e.class_id = $2 AND e.status = 'active'`,
        [academicYearId, classId],
      );
      for (const g of guardiansRes.rows) {
        await db.query(
          `INSERT INTO notifications (recipient_kind, recipient_id, event_type, title, message)
           VALUES ('guardian', $1, 'schedule_updated', $2, $3)`,
          [g.guardian_id, 'تحديث الجدول الدراسي', `تمت إضافة/تحديث حصة يوم ${dayOfWeek} (${startTime} - ${endTime}).`],
        );
      }

      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'create_schedule_entry',
        entityType: 'class_schedules',
        entityId: inserted.rows[0].id,
        after: inserted.rows[0],
      });

      res.status(201).json({schedule: inserted.rows[0]});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر حفظ الحصة في الجدول.'});
    }
  });

  router.delete('/schedules/:id', auth, requirePermission('schedules.manage'), async (req, res) => {
    try {
      const id = parsePositiveInt(req.params.id);
      if (!id) {
        return res.status(400).json({error: 'معرّف الحصة غير صالح.'});
      }
      const deleted = await db.query<{id: number}>('DELETE FROM class_schedules WHERE id = $1 RETURNING id', [id]);
      if (deleted.rows.length === 0) {
        return res.status(404).json({error: 'الحصة المطلوبة غير موجودة.'});
      }
      res.json({ok: true});
    } catch {
      res.status(400).json({error: 'تعذر حذف الحصة.'});
    }
  });

  // Countries & Currencies
  router.post('/countries', auth, requirePermission('finance.manage_plans'), async (req: AuthenticatedRequest, res) => {
    try {
      const code = String(req.body?.code ?? '').trim().toUpperCase();
      const nameAr = String(req.body?.nameAr ?? '').trim();
      const currencyCode = String(req.body?.currencyCode ?? '').trim().toUpperCase();
      const currencyNameAr = String(req.body?.currencyNameAr ?? '').trim();

      if (!/^[A-Z]{2,5}$/.test(code) || !nameAr || !/^[A-Z]{3}$/.test(currencyCode) || !currencyNameAr) {
        return res.status(400).json({error: 'يرجى إدخال رمز الدولة، اسمها، ورمز العملة الدولي (3 أحرف).'});
      }

      const inserted = await db.query(
        `INSERT INTO countries (code, name_ar, currency_code, currency_name_ar, is_active)
         VALUES ($1, $2, $3, $4, TRUE)
         ON CONFLICT (code) DO UPDATE SET name_ar = EXCLUDED.name_ar, currency_code = EXCLUDED.currency_code, currency_name_ar = EXCLUDED.currency_name_ar, is_active = TRUE
         RETURNING *`,
        [code, nameAr, currencyCode, currencyNameAr],
      );

      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'upsert_country',
        entityType: 'countries',
        entityId: code,
        after: inserted.rows[0],
      });
      res.status(201).json({country: inserted.rows[0]});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر حفظ الدولة والعملة.'});
    }
  });

  // Country & Year Fee Plans (modifying/creating never alters already locked student_fee_accounts!)
  router.post('/fee-plans', auth, requirePermission('finance.manage_plans'), async (req: AuthenticatedRequest, res) => {
    try {
      let validated;
      try {
        validated = validateAndNormalizeFeePlanInput({
          academicYearId: req.body?.academicYearId,
          countryCode: req.body?.countryCode,
          title: req.body?.title,
          totalAmount: req.body?.totalAmount,
          registrationFee: req.body?.registrationFee,
          isRegistrationIncluded: req.body?.isRegistrationIncluded,
          effectiveFrom: req.body?.effectiveFrom,
          installmentRules: req.body?.installmentRules,
        });
      } catch (valErr) {
        return res.status(400).json({error: valErr instanceof Error ? valErr.message : 'بيانات خطة الرسوم غير صالحة.'});
      }
      const deactivatePrevious = Boolean(req.body?.deactivatePrevious ?? true);

      const [cRes, yRes] = await Promise.all([
        db.query<{currency_code: string; is_active: boolean}>(
          'SELECT currency_code, is_active FROM countries WHERE code = $1',
          [validated.countryCode],
        ),
        db.query<{id: number; is_closed: boolean}>('SELECT id, is_closed FROM academic_years WHERE id = $1', [
          validated.academicYearId,
        ]),
      ]);
      if (yRes.rows.length === 0) {
        return res.status(404).json({error: 'العام الدراسي المحدد غير موجود.'});
      }
      if (yRes.rows[0].is_closed) {
        return res.status(409).json({error: 'لا يمكن إضافة أو تفعيل خطة رسوم لعام دراسي مغلق.'});
      }
      if (cRes.rows.length === 0) {
        return res.status(404).json({error: 'الدولة المحددة غير موجودة.'});
      }
      if (!cRes.rows[0].is_active) {
        return res.status(400).json({error: 'الدولة المحددة غير مفعلة حالياً.'});
      }
      const currencyCode = cRes.rows[0].currency_code;

      const plan = await db.transaction(async (tx) => {
        if (deactivatePrevious) {
          await tx.query(
            'UPDATE fee_plans SET is_active = FALSE WHERE academic_year_id = $1 AND country_code = $2',
            [validated.academicYearId, validated.countryCode],
          );
        }
        const inserted = await tx.query<{id: number}>(
          `INSERT INTO fee_plans (
            academic_year_id, country_code, currency_code, title, total_amount,
            registration_fee, is_registration_included, installments_count,
            installment_rules_json, effective_from, is_active
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, TRUE)
          RETURNING *`,
          [
            validated.academicYearId,
            validated.countryCode,
            currencyCode,
            validated.title,
            validated.totalAmount,
            validated.registrationFee,
            validated.isRegistrationIncluded,
            validated.installmentRules.length,
            JSON.stringify(validated.installmentRules),
            validated.effectiveFrom,
          ],
        );

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'create_fee_plan',
          entityType: 'fee_plans',
          entityId: inserted.rows[0].id,
          after: inserted.rows[0],
        });
        return inserted.rows[0];
      });

      res.status(201).json({feePlan: plan});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر حفظ خطة الرسوم.'});
    }
  });

  router.post('/fee-plans/:id/toggle', auth, requirePermission('finance.manage_plans'), async (req: AuthenticatedRequest, res) => {
    try {
      const id = parsePositiveInt(req.params.id);
      if (!id) {
        return res.status(400).json({error: 'معرّف خطة الرسوم غير صالح.'});
      }
      const isActive = Boolean(req.body?.isActive);
      const updated = await db.query<{id: number}>(
        'UPDATE fee_plans SET is_active = $1 WHERE id = $2 RETURNING id',
        [isActive, id],
      );
      if (updated.rows.length === 0) {
        return res.status(404).json({error: 'خطة الرسوم غير موجودة.'});
      }
      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'toggle_fee_plan',
        entityType: 'fee_plans',
        entityId: id,
        after: {isActive},
      });
      res.json({ok: true});
    } catch {
      res.status(400).json({error: 'تعذر تحديث حالة خطة الرسوم.'});
    }
  });

  // Exchange Rates
  router.post('/exchange-rates', auth, requirePermission('finance.manage_plans'), async (req: AuthenticatedRequest, res) => {
    try {
      const fromCurrency = String(req.body?.fromCurrency ?? '').trim().toUpperCase();
      const toCurrency = String(req.body?.toCurrency ?? '').trim().toUpperCase();
      const rate = Number(req.body?.rate);
      const hasEffDate =
        req.body?.effectiveDate !== undefined &&
        req.body?.effectiveDate !== null &&
        String(req.body.effectiveDate).trim() !== '';
      const effectiveDate = hasEffDate
        ? String(req.body.effectiveDate).trim()
        : getSchoolLocalDateIso();
      const notes = req.body?.notes ? String(req.body.notes).trim() : null;

      if (!fromCurrency || !toCurrency || fromCurrency === toCurrency || !Number.isFinite(rate) || rate <= 0) {
        return res.status(400).json({error: 'بيانات سعر الصرف غير صالحة.'});
      }
      if (!isValidIsoDate(effectiveDate)) {
        return res.status(400).json({error: 'صيغة تاريخ سريان سعر الصرف غير صالحة (المطلوب YYYY-MM-DD).'});
      }

      const inserted = await db.query<{id: number}>(
        `INSERT INTO exchange_rates (from_currency, to_currency, rate, effective_date, entered_by, notes)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [fromCurrency, toCurrency, rate, effectiveDate, req.actor!.id, notes],
      );

      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'add_exchange_rate',
        entityType: 'exchange_rates',
        entityId: inserted.rows[0].id,
        after: inserted.rows[0],
      });

      res.status(201).json({exchangeRate: inserted.rows[0]});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر حفظ سعر الصرف.'});
    }
  });

  return router;
}
