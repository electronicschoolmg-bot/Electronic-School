import {Router, type Response as ExpressResponse} from 'express';
import type {InstallmentRule} from '../../shared/types.ts';
import type {DbClient} from '../db/client.ts';
import {
  parseOptionalPositiveId,
  parsePositiveInt,
  RouteError,
  validateAcademicPlacement,
} from '../lib/academicValidation.ts';
import {generateTemporaryPassword, hashPassword} from '../lib/crypto.ts';
import {toUtf8BomCsv, validateStudentImportRows} from '../lib/csv.ts';
import {computeFeeAccountPlanTerms, getSchoolLocalDateIso, isValidIsoDate} from '../lib/finance.ts';
import {ExchangeRateError, resolvePaymentWithDocumentedRate} from '../lib/paymentCurrency.ts';
import {peekRateLimit, recordRateLimitHit, type RateLimitRule} from '../lib/rateLimit.ts';
import {
  type AuthenticatedRequest,
  requireAnyPermission,
  requireAuth,
  requirePermission,
  type UsageMetrics,
  writeAuditLog,
} from '../middleware/auth.ts';

const ALLOWED_PATCH_STATUS_TRANSITIONS: Record<string, readonly string[]> = {
  draft: ['draft'],
  pending_payment: ['pending_payment'],
  active: ['active', 'suspended', 'withdrawn'],
  suspended: ['suspended', 'active', 'withdrawn'],
  withdrawn: ['withdrawn'],
  graduated: ['graduated'],
  archived: ['archived'],
};

// حدود المحاولات لعمليات البحث والتحقق الخاصة بأولياء الأمور (لكل موظف)
const GUARDIAN_LOOKUP_RULE: RateLimitRule = {max: 30, windowSeconds: 10 * 60};
const GUARDIAN_VERIFY_FAIL_RULE: RateLimitRule = {max: 5, windowSeconds: 15 * 60};

export function createStudentsRouter(db: DbClient, metrics: UsageMetrics): Router {
  const router = Router();
  const auth = requireAuth(db, metrics);

  const guardianLookupKey = (actorId: number) => `guardian_lookup:user:${actorId}`;
  const guardianVerifyFailKey = (actorId: number) => `guardian_verify_fail:user:${actorId}`;

  function rateLimitMessage(retryAfterSeconds: number): string {
    const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return `تم تجاوز عدد المحاولات المسموح به مؤقتاً. حاول مرة أخرى بعد ${minutes} دقيقة.`;
  }

  // يعيد true إذا حُجب الطلب (وأُرسل الرد 429)؛ وإلا يسجّل عملية البحث ويكمل
  async function blockIfLookupLimited(actorId: number, res: ExpressResponse): Promise<boolean> {
    const status = await peekRateLimit(db, guardianLookupKey(actorId), GUARDIAN_LOOKUP_RULE);
    if (status.blocked) {
      res.setHeader('Retry-After', String(status.retryAfterSeconds));
      res.status(429).json({error: rateLimitMessage(status.retryAfterSeconds)});
      return true;
    }
    await recordRateLimitHit(db, guardianLookupKey(actorId), GUARDIAN_LOOKUP_RULE);
    return false;
  }

  async function blockIfVerifyLocked(actorId: number, res: ExpressResponse): Promise<boolean> {
    const status = await peekRateLimit(db, guardianVerifyFailKey(actorId), GUARDIAN_VERIFY_FAIL_RULE);
    if (status.blocked) {
      res.setHeader('Retry-After', String(status.retryAfterSeconds));
      res.status(429).json({error: rateLimitMessage(status.retryAfterSeconds)});
      return true;
    }
    return false;
  }

  async function recordVerifyFailure(actorId: number): Promise<void> {
    await recordRateLimitHit(db, guardianVerifyFailKey(actorId), GUARDIAN_VERIFY_FAIL_RULE);
  }

  // Search & Filter Students
  router.get('/', auth, requirePermission('students.view'), async (req, res) => {
    try {
      const q = req.query.q ? String(req.query.q).trim() : '';
      const status = req.query.status ? String(req.query.status).trim() : '';
      const countryCode = req.query.countryCode ? String(req.query.countryCode).trim().toUpperCase() : '';
      const gradeId = req.query.gradeId ? Number(req.query.gradeId) : null;
      const stageId = req.query.stageId ? Number(req.query.stageId) : null;
      const academicYearId = req.query.academicYearId ? Number(req.query.academicYearId) : null;
      const includeArchived = req.query.includeArchived === 'true';

      const clauses: string[] = [];
      const params: unknown[] = [];

      if (!includeArchived && !status) {
        clauses.push(`s.status <> 'archived'`);
      }
      if (status) {
        params.push(status);
        clauses.push(`s.status = $${params.length}`);
      }
      if (countryCode) {
        params.push(countryCode);
        clauses.push(`s.registration_country_code = $${params.length}`);
      }
      if (gradeId) {
        params.push(gradeId);
        clauses.push(`COALESCE(e.grade_id, s.draft_grade_id) = $${params.length}`);
      }
      if (stageId) {
        params.push(stageId);
        clauses.push(`COALESCE(e.stage_id, s.draft_stage_id) = $${params.length}`);
      }
      if (academicYearId) {
        params.push(academicYearId);
        clauses.push(`COALESCE(e.academic_year_id, s.draft_academic_year_id) = $${params.length}`);
      }
      if (q) {
        params.push(`%${q.toLowerCase()}%`);
        clauses.push(
          `(LOWER(s.full_name) LIKE $${params.length}
            OR LOWER(COALESCE(s.student_code, '')) LIKE $${params.length}
            OR LOWER(COALESCE(g.full_name, s.draft_guardian_name, '')) LIKE $${params.length}
            OR LOWER(COALESCE(g.phone, s.draft_guardian_phone, '')) LIKE $${params.length})`,
        );
      }

      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const r = await db.query(
        `SELECT DISTINCT ON (s.id)
           s.*,
           c.name_ar AS country_name,
           c.currency_code AS country_currency,
           COALESCE(e.academic_year_id, s.draft_academic_year_id) AS current_year_id,
           ay.name AS academic_year_name,
           st.name_ar AS stage_name,
           gr.name_ar AS grade_name,
           cl.name_ar AS class_name,
           COALESCE(g.id, NULL) AS guardian_id,
           COALESCE(g.full_name, s.draft_guardian_name) AS guardian_name,
           COALESCE(g.phone, s.draft_guardian_phone) AS guardian_phone
         FROM students s
         JOIN countries c ON c.code = s.registration_country_code
         LEFT JOIN enrollments e ON e.student_id = s.id
         LEFT JOIN academic_years ay ON ay.id = COALESCE(e.academic_year_id, s.draft_academic_year_id)
         LEFT JOIN educational_stages st ON st.id = COALESCE(e.stage_id, s.draft_stage_id)
         LEFT JOIN grades gr ON gr.id = COALESCE(e.grade_id, s.draft_grade_id)
         LEFT JOIN classes cl ON cl.id = COALESCE(e.class_id, s.draft_class_id)
         LEFT JOIN student_guardians sg ON sg.student_id = s.id AND sg.is_primary = TRUE
         LEFT JOIN guardians g ON g.id = sg.guardian_id
         ${where}
         ORDER BY s.id DESC, ay.start_date DESC NULLS LAST, e.id DESC NULLS LAST`,
        params,
      );

      res.json({students: r.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر جلب قائمة الطلاب.'});
    }
  });

  // Narrow student lookup by exact student_code for sibling linking (without requiring students.view)
  router.get(
    '/lookup-for-link',
    auth,
    requireAnyPermission(['guardians.edit', 'students.view']),
    async (req: AuthenticatedRequest, res) => {
      try {
        if (await blockIfLookupLimited(req.actor!.id, res)) return;
        const studentCode = String(req.query.studentCode ?? '').trim();
        if (studentCode.length < 3) {
          return res.status(400).json({error: 'يرجى إدخال رمز الطالب الكامل للبحث.'});
        }
        const r = await db.query<{
          id: number;
          student_code: string;
          full_name: string;
          status: string;
        }>(
          `SELECT id, student_code, full_name, status
           FROM students
           WHERE student_code IS NOT NULL
             AND LOWER(TRIM(student_code)) = LOWER($1)
           LIMIT 1`,
          [studentCode],
        );
        res.json({student: r.rows[0] ?? null});
      } catch (err) {
        console.error(err);
        res.status(500).json({error: 'تعذر البحث عن الطالب.'});
      }
    },
  );

  // Full Student Profile (includes multi-year enrollments, financials, attendance, exam results)
  router.get('/:id', auth, requirePermission('students.view'), async (req, res) => {
    try {
      const id = parsePositiveInt(req.params.id);
      if (!id) {
        return res.status(400).json({error: 'معرف الطالب غير صالح.'});
      }
      const sRes = await db.query(
        `SELECT s.*, c.name_ar AS country_name, c.currency_code
         FROM students s
         JOIN countries c ON c.code = s.registration_country_code
         WHERE s.id = $1`,
        [id],
      );
      if (sRes.rows.length === 0) {
        return res.status(404).json({error: 'الطالب غير موجود.'});
      }

      const [guardians, enrollments, feeAccounts, installments, payments, attendance, results] = await Promise.all([
        db.query(
          `SELECT g.id, g.full_name, g.phone, g.alt_phone, g.relation, g.is_active, sg.is_primary
           FROM student_guardians sg JOIN guardians g ON g.id = sg.guardian_id
           WHERE sg.student_id = $1`,
          [id],
        ),
        db.query(
          `SELECT e.*, ay.name AS academic_year_name, st.name_ar AS stage_name, gr.name_ar AS grade_name,
                  cl.name_ar AS class_name, c.name_ar AS country_name
           FROM enrollments e
           JOIN academic_years ay ON ay.id = e.academic_year_id
           JOIN educational_stages st ON st.id = e.stage_id
           JOIN grades gr ON gr.id = e.grade_id
           LEFT JOIN classes cl ON cl.id = e.class_id
           JOIN countries c ON c.code = e.country_code
           WHERE e.student_id = $1 ORDER BY ay.start_date DESC`,
          [id],
        ),
        db.query(
          `SELECT sfa.*, ay.name AS academic_year_name, c.name_ar AS country_name
           FROM student_fee_accounts sfa
           JOIN academic_years ay ON ay.id = sfa.academic_year_id
           JOIN countries c ON c.code = sfa.country_code
           WHERE sfa.student_id = $1 ORDER BY ay.start_date DESC`,
          [id],
        ),
        db.query(
          `SELECT i.* FROM installments i
           JOIN student_fee_accounts sfa ON sfa.id = i.fee_account_id
           WHERE sfa.student_id = $1 ORDER BY i.fee_account_id DESC, i.installment_number ASC`,
          [id],
        ),
        db.query(
          `SELECT p.*,
                  COALESCE(sfa.country_code, p.target_country_code, s.registration_country_code) AS country_code,
                  c.name_ar AS country_name,
                  ay.name AS academic_year_name,
                  u1.full_name AS received_by_name, u2.full_name AS confirmed_by_name
           FROM payments p
           JOIN students s ON s.id = p.student_id
           JOIN academic_years ay ON ay.id = p.academic_year_id
           LEFT JOIN student_fee_accounts sfa ON sfa.id = p.fee_account_id
           LEFT JOIN countries c ON c.code = COALESCE(sfa.country_code, p.target_country_code, s.registration_country_code)
           LEFT JOIN users u1 ON u1.id = p.received_by
           LEFT JOIN users u2 ON u2.id = p.confirmed_by
           WHERE p.student_id = $1 ORDER BY p.id DESC`,
          [id],
        ),
        db.query(
          `SELECT ar.*, ats.session_date, cl.name_ar AS class_name
           FROM attendance_records ar
           JOIN attendance_sessions ats ON ats.id = ar.session_id
           JOIN classes cl ON cl.id = ats.class_id
           WHERE ar.student_id = $1 ORDER BY ats.session_date DESC`,
          [id],
        ),
        db.query(
          `SELECT sr.*, ex.title AS exam_title, ex.term_name, ex.exam_date,
                  sub.name_ar AS subject_name, es.max_mark, es.pass_mark
           FROM student_results sr
           JOIN examinations ex ON ex.id = sr.examination_id
           JOIN subjects sub ON sub.id = sr.subject_id
           JOIN examination_subjects es ON es.examination_id = sr.examination_id AND es.subject_id = sr.subject_id
           WHERE sr.student_id = $1 ORDER BY ex.exam_date DESC, sub.name_ar ASC`,
          [id],
        ),
      ]);

      res.json({
        student: sRes.rows[0],
        guardians: guardians.rows,
        enrollments: enrollments.rows,
        feeAccounts: feeAccounts.rows,
        installments: installments.rows,
        payments: payments.rows,
        attendance: attendance.rows,
        results: results.rows,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل ملف الطالب.'});
    }
  });

  // Direct Student Registration from Admin Dashboard (Draft OR Pending Accountant 1st Installment Confirmation)
  router.post('/', auth, requirePermission('students.create'), async (req: AuthenticatedRequest, res) => {
    try {
      const fullName = String(req.body?.fullName ?? '').trim();
      const gender = req.body?.gender === 'female' ? 'female' : 'male';
      const dateOfBirth = req.body?.dateOfBirth ? String(req.body.dateOfBirth).trim() : null;
      const phone = req.body?.phone ? String(req.body.phone).trim() : null;
      const countryCode = String(req.body?.countryCode ?? 'SD').trim().toUpperCase();
      const isOrphan = Boolean(req.body?.isOrphan);
      const academicYearId = Number(req.body?.academicYearId);
      const stageId = Number(req.body?.stageId);
      const gradeId = Number(req.body?.gradeId);
      const parsedClass = parseOptionalPositiveId(req.body?.classId);
      if (!parsedClass.ok) {
        return res.status(400).json({error: 'معرف الشعبة/الفصل غير صالح.'});
      }
      const classId = parsedClass.value;
      const guardianName = String(req.body?.guardianName ?? '').trim();
      const guardianPhone = String(req.body?.guardianPhone ?? '').replace(/\s+/g, '');
      const guardianAltPhone = req.body?.guardianAltPhone ? String(req.body.guardianAltPhone).replace(/\s+/g, '') : null;
      const guardianRelation = String(req.body?.guardianRelation ?? 'ولي أمر').trim() || 'ولي أمر';
      const notes = req.body?.notes ? String(req.body.notes).trim() : null;

      // Optional first installment payment submitted alongside registration
      const firstPayment = req.body?.firstPayment as
        | {
            receivedAmount: number;
            receivedCurrency?: string;
            exchangeRate?: number;
            paymentMethod: string;
            paymentDate?: string;
            referenceNumber?: string;
            idempotencyKey: string;
            notes?: string;
          }
        | undefined;

      if (
        fullName.length < 3 ||
        !Number.isInteger(academicYearId) ||
        academicYearId <= 0 ||
        !Number.isInteger(stageId) ||
        stageId <= 0 ||
        !Number.isInteger(gradeId) ||
        gradeId <= 0 ||
        guardianName.length < 3 ||
        !/^\+?\d{8,15}$/.test(guardianPhone)
      ) {
        return res.status(400).json({error: 'يرجى استيفاء بيانات الطالب، المرحلة/الصف، واسم ورقم هاتف ولي الأمر.'});
      }

      if (dateOfBirth !== null && !isValidIsoDate(dateOfBirth)) {
        return res.status(400).json({error: 'صيغة تاريخ الميلاد غير صالحة (المطلوب YYYY-MM-DD).'});
      }

      if (firstPayment) {
        if (!req.actor!.permissions.includes('finance.record_payment')) {
          return res.status(403).json({error: 'ليس لديك صلاحية تسجيل الدفعات المالية عند تسجيل الطالب.'});
        }
        if (!String(firstPayment.idempotencyKey ?? '').trim()) {
          return res.status(400).json({error: 'مفتاح منع التكرار للدفعة الأولى مطلوب.'});
        }
        const firstAmount = Number(firstPayment.receivedAmount);
        if (!Number.isFinite(firstAmount) || firstAmount <= 0) {
          return res.status(400).json({
            error:
              'يجب أن يكون مبلغ الدفعة الأولى أكبر من صفر؛ للحالات المعفاة أو الصفرية يُحفظ الطالب كمسودة ويُعتمد دون تحصيل عبر المحاسب.',
          });
        }
        if (firstPayment.paymentDate !== undefined && firstPayment.paymentDate !== null && !isValidIsoDate(firstPayment.paymentDate)) {
          return res.status(400).json({error: 'صيغة تاريخ الدفع غير صالحة (المطلوب YYYY-MM-DD).'});
        }
      }

      const yearCheck = await db.query<{id: number; is_closed: boolean}>(
        'SELECT id, is_closed FROM academic_years WHERE id = $1',
        [academicYearId],
      );
      if (yearCheck.rows.length === 0) {
        return res.status(404).json({error: 'العام الدراسي المحدد غير موجود.'});
      }
      if (yearCheck.rows[0].is_closed) {
        return res.status(409).json({error: 'لا يمكن تسجيل طالب جديد في عام دراسي مغلق.'});
      }

      await validateAcademicPlacement(db, {academicYearId, countryCode, stageId, gradeId, classId});

      const planRes = await db.query<{
        id: number;
        currency_code: string;
        total_amount: string;
        registration_fee: string;
        is_registration_included: boolean;
        installment_rules_json: InstallmentRule[];
      }>(
        `SELECT * FROM fee_plans
         WHERE academic_year_id = $1 AND country_code = $2 AND is_active = TRUE
         ORDER BY effective_from DESC, id DESC LIMIT 1`,
        [academicYearId, countryCode],
      );

      if (firstPayment && planRes.rows.length === 0) {
        return res.status(400).json({error: 'لا توجد خطة رسوم مفعلة لهذه الدولة في العام الدراسي المحدد.'});
      }

      const result = await db.transaction(async (tx) => {
        // Serialize concurrent registrations for same (full_name, guardian_phone) to prevent duplicate non-archived students
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${fullName.toLowerCase()}::${guardianPhone}`]);
        const dupCheck = await tx.query<{id: number}>(
          `SELECT s.id FROM students s
           LEFT JOIN student_guardians sg ON sg.student_id = s.id
           LEFT JOIN guardians g ON g.id = sg.guardian_id
           WHERE LOWER(s.full_name) = $1
             AND (s.draft_guardian_phone = $2 OR g.phone = $2)
             AND s.status <> 'archived'`,
          [fullName.toLowerCase(), guardianPhone],
        );
        if (dupCheck.rows.length > 0) {
          throw new RouteError('يوجد طالب مسجل أو مسودة بنفس الاسم ورقم هاتف ولي الأمر مسبقاً.', 409);
        }

        const initialStatus = firstPayment ? 'pending_payment' : 'draft';
        const insertedStudent = await tx.query<{id: number}>(
          `INSERT INTO students (
            full_name, gender, date_of_birth, phone, registration_country_code,
            is_orphan, status, notes, draft_academic_year_id, draft_stage_id,
            draft_grade_id, draft_class_id, draft_guardian_name, draft_guardian_phone,
            draft_guardian_alt_phone, draft_guardian_relation, created_by
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
          RETURNING *`,
          [
            fullName,
            gender,
            dateOfBirth,
            phone,
            countryCode,
            isOrphan,
            initialStatus,
            notes,
            academicYearId,
            stageId,
            gradeId,
            classId,
            guardianName,
            guardianPhone,
            guardianAltPhone,
            guardianRelation,
            req.actor!.id,
          ],
        );
        const studentId = insertedStudent.rows[0].id;

        let pendingPayment: Record<string, unknown> | null = null;
        if (firstPayment) {
          const plan = planRes.rows[0];
          const requestedPlanId = (firstPayment as {feePlanId?: unknown}).feePlanId ?? req.body?.feePlanId;
          if (requestedPlanId !== undefined && requestedPlanId !== null && Number(requestedPlanId) !== plan.id) {
            throw new RouteError('لا يمكن تمرير خطة رسوم غير مطابقة للخطة النشطة المعتمدة للدولة والعام.', 400);
          }
          const resolvedPaymentDate = firstPayment.paymentDate ?? getSchoolLocalDateIso();
          const terms = computeFeeAccountPlanTerms({
            plan: {
              totalAmount: Number(plan.total_amount),
              registrationFee: Number(plan.registration_fee),
              isRegistrationIncluded: plan.is_registration_included,
              installments: plan.installment_rules_json,
            },
            isOrphanExempt: isOrphan,
            anchorDateIso: resolvedPaymentDate,
          });

          const conv = await resolvePaymentWithDocumentedRate(tx, {
            receivedAmount: Number(firstPayment.receivedAmount),
            receivedCurrency: firstPayment.receivedCurrency ?? plan.currency_code,
            accountCurrency: plan.currency_code,
            providedExchangeRate: firstPayment.exchangeRate,
          });

          if (conv.accountAmount < terms.firstRequiredAmount) {
            throw new RouteError(
              `القسط الأول المطلوب لاعتماد الطالب في خطة هذه الدولة هو ${terms.firstRequiredAmount} ${plan.currency_code} على الأقل.`,
              400,
            );
          }

          const payIns = await tx.query(
            `INSERT INTO payments (
              student_id, academic_year_id, received_amount, received_currency,
              exchange_rate_applied, account_amount, account_currency, payment_method,
              reference_number, payment_date, received_by, idempotency_key,
              is_first_installment, status, target_country_code, target_stage_id,
              target_grade_id, target_class_id, fee_plan_id, notes
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,TRUE,'pending',$13,$14,$15,$16,$17,$18)
            RETURNING *`,
            [
              studentId,
              academicYearId,
              conv.receivedAmount,
              conv.receivedCurrency,
              conv.exchangeRateApplied,
              conv.accountAmount,
              conv.accountCurrency,
              String(firstPayment.paymentMethod || 'نقداً'),
              firstPayment.referenceNumber ?? null,
              firstPayment.paymentDate ?? getSchoolLocalDateIso(),
              req.actor!.id,
              String(firstPayment.idempotencyKey).trim(),
              countryCode,
              stageId,
              gradeId,
              classId,
              plan.id,
              firstPayment.notes ?? 'القسط الأول عند التسجيل',
            ],
          );
          pendingPayment = payIns.rows[0];
        }

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: firstPayment ? 'create_student_pending_confirmation' : 'create_student_draft',
          entityType: 'students',
          entityId: studentId,
          after: {fullName, countryCode, isOrphan, status: initialStatus},
        });

        return {student: insertedStudent.rows[0], pendingPayment};
      });

      res.status(201).json(result);
    } catch (err) {
      if (err instanceof RouteError || err instanceof ExchangeRateError) {
        return res.status(err.status).json({error: err.message});
      }
      const pgCode = (err as {code?: string})?.code;
      const msg = err instanceof Error ? err.message : 'تعذر حفظ بيانات الطالب.';
      if (pgCode === '23505' || msg.includes('idempotency_key')) {
        return res.status(409).json({error: 'تم استلام هذا الطلب المالي مسبقاً (منع تكرار الدفع).'});
      }
      res.status(400).json({error: msg});
    }
  });

  // Update Student Profile / Draft (strict state-machine and class-placement validation)
  router.patch('/:id', auth, requirePermission('students.edit'), async (req: AuthenticatedRequest, res) => {
    try {
      const id = parsePositiveInt(req.params.id);
      if (!id) {
        return res.status(400).json({error: 'معرف الطالب غير صالح.'});
      }

      const beforeRes = await db.query<{
        full_name: string;
        gender: string;
        date_of_birth: string | null;
        phone: string | null;
        notes: string | null;
        status: string;
        draft_academic_year_id: number | null;
        draft_grade_id: number | null;
      }>('SELECT * FROM students WHERE id = $1', [id]);
      if (beforeRes.rows.length === 0) {
        return res.status(404).json({error: 'الطالب غير موجود.'});
      }
      const b = beforeRes.rows[0];

      const fullName = req.body?.fullName !== undefined ? String(req.body.fullName).trim() : b.full_name;
      if (!fullName || fullName.length < 3) {
        return res.status(400).json({error: 'اسم الطالب يجب أن لا يقل عن 3 أحرف.'});
      }

      const gender = req.body?.gender !== undefined ? (req.body.gender === 'female' ? 'female' : 'male') : b.gender;
      let dateOfBirth = b.date_of_birth;
      if (req.body?.dateOfBirth !== undefined) {
        const rawDob = req.body.dateOfBirth === null ? '' : String(req.body.dateOfBirth).trim();
        if (rawDob === '') {
          dateOfBirth = null;
        } else if (!isValidIsoDate(rawDob)) {
          return res.status(400).json({error: 'صيغة تاريخ الميلاد غير صالحة (المطلوب YYYY-MM-DD).'});
        } else {
          dateOfBirth = rawDob;
        }
      }

      const phone = req.body?.phone !== undefined ? (req.body.phone ? String(req.body.phone).trim() : null) : b.phone;
      const notes = req.body?.notes !== undefined ? (req.body.notes ? String(req.body.notes).trim() : null) : b.notes;
      const status = req.body?.status !== undefined ? String(req.body.status).trim() : b.status;

      const allowedNext = ALLOWED_PATCH_STATUS_TRANSITIONS[b.status] ?? [b.status];
      if (!allowedNext.includes(status)) {
        return res.status(409).json({
          error: `لا يمكن تغيير حالة الطالب من (${b.status}) إلى (${status}) مباشرة؛ يجب إتمام المسار المالي أو الأكاديمي المعتمد.`,
        });
      }

      const hasClassIdField = req.body?.classId !== undefined;
      const parsedClass = hasClassIdField ? parseOptionalPositiveId(req.body.classId) : {ok: true as const, value: null};
      if (!parsedClass.ok) {
        return res.status(400).json({error: 'معرف الشعبة/الفصل غير صالح.'});
      }

      await db.transaction(async (tx) => {
        if (hasClassIdField && parsedClass.value !== null) {
          const targetClassId = parsedClass.value;
          const activeEnr = await tx.query<{id: number; academic_year_id: number; grade_id: number}>(
            "SELECT id, academic_year_id, grade_id FROM enrollments WHERE student_id = $1 AND status = 'active' ORDER BY id DESC LIMIT 1",
            [id],
          );
          const expectedYearId = activeEnr.rows[0]?.academic_year_id ?? b.draft_academic_year_id;
          const expectedGradeId = activeEnr.rows[0]?.grade_id ?? b.draft_grade_id;
          const clsRes = await tx.query<{id: number; academic_year_id: number; grade_id: number}>(
            'SELECT id, academic_year_id, grade_id FROM classes WHERE id = $1',
            [targetClassId],
          );
          if (clsRes.rows.length === 0) {
            throw new RouteError('الشعبة/الفصل المحدد غير موجود.', 404);
          }
          if (
            !expectedYearId ||
            !expectedGradeId ||
            clsRes.rows[0].academic_year_id !== Number(expectedYearId) ||
            clsRes.rows[0].grade_id !== Number(expectedGradeId)
          ) {
            throw new RouteError('الشعبة/الفصل المحدد لا يتبع للعام الدراسي أو الصف الدراسي الحالي للطالب.', 400);
          }
          if (activeEnr.rows.length > 0) {
            await tx.query('UPDATE enrollments SET class_id = $1 WHERE id = $2', [targetClassId, activeEnr.rows[0].id]);
          }
          await tx.query('UPDATE students SET draft_class_id = $1 WHERE id = $2', [targetClassId, id]);
        } else if (hasClassIdField && parsedClass.value === null) {
          await tx.query("UPDATE enrollments SET class_id = NULL WHERE student_id = $1 AND status = 'active'", [id]);
          await tx.query('UPDATE students SET draft_class_id = NULL WHERE id = $1', [id]);
        }

        await tx.query(
          `UPDATE students
           SET full_name = $1, gender = $2, date_of_birth = $3, phone = $4, notes = $5,
               status = $6, updated_at = NOW()
           WHERE id = $7`,
          [fullName, gender, dateOfBirth, phone, notes, status, id],
        );

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'update_student',
          entityType: 'students',
          entityId: id,
          before: b,
          after: {fullName, gender, phone, status, classId: hasClassIdField ? parsedClass.value : undefined},
        });
      });

      res.json({ok: true});
    } catch (err) {
      if (err instanceof RouteError) {
        return res.status(err.status).json({error: err.message});
      }
      console.error(err);
      res.status(400).json({error: 'تعذر تحديث بيانات الطالب.'});
    }
  });

  // Archive Student (preserves all financial & academic history!)
  router.post('/:id/archive', auth, requirePermission('students.archive'), async (req: AuthenticatedRequest, res) => {
    try {
      const id = parsePositiveInt(req.params.id);
      if (!id) {
        return res.status(400).json({error: 'معرف الطالب غير صالح.'});
      }
      const found = await db.transaction(async (tx) => {
        const cur = await tx.query<{id: number}>('SELECT id FROM students WHERE id = $1 FOR UPDATE', [id]);
        if (cur.rows.length === 0) return false;
        await tx.query("UPDATE students SET status = 'archived', updated_at = NOW() WHERE id = $1", [id]);
        await tx.query("UPDATE enrollments SET status = 'archived' WHERE student_id = $1 AND status = 'active'", [id]);
        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'archive_student',
          entityType: 'students',
          entityId: id,
        });
        return true;
      });
      if (!found) return res.status(404).json({error: 'الطالب غير موجود.'});
      res.json({ok: true});
    } catch {
      res.status(400).json({error: 'تعذر أرشفة الطالب.'});
    }
  });

  // Guarded Hard Delete: ONLY allowed if student has ZERO financial or academic records!
  router.delete('/:id', auth, requirePermission('students.delete_draft'), async (req: AuthenticatedRequest, res) => {
    try {
      const id = parsePositiveInt(req.params.id);
      if (!id) {
        return res.status(400).json({error: 'معرف الطالب غير صالح.'});
      }
      const sCheck = await db.query<{id: number}>('SELECT id FROM students WHERE id = $1', [id]);
      if (sCheck.rows.length === 0) {
        return res.status(404).json({error: 'الطالب غير موجود.'});
      }
      const [payCnt, accCnt, enrCnt, attCnt, resCnt] = await Promise.all([
        db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM payments WHERE student_id = $1', [id]),
        db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM student_fee_accounts WHERE student_id = $1', [id]),
        db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM enrollments WHERE student_id = $1', [id]),
        db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM attendance_records WHERE student_id = $1', [id]),
        db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM student_results WHERE student_id = $1', [id]),
      ]);

      const totalLinked =
        Number(payCnt.rows[0].cnt) +
        Number(accCnt.rows[0].cnt) +
        Number(enrCnt.rows[0].cnt) +
        Number(attCnt.rows[0].cnt) +
        Number(resCnt.rows[0].cnt);

      if (totalLinked > 0) {
        return res.status(409).json({
          error: 'لا يمكن حذف طالب مرتبط بسجلات مالية أو أكاديمية نهائياً. استخدم الأرشفة للحفاظ على السجل التاريخي.',
        });
      }

      await db.transaction(async (tx) => {
        await tx.query('DELETE FROM students WHERE id = $1', [id]);
        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'delete_unlinked_student_draft',
          entityType: 'students',
          entityId: id,
        });
      });

      res.json({ok: true});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر حذف سجل الطالب.'});
    }
  });

  // Annual Re-Enrollment / Renewal into a New Academic Year (applies new year's country fee plan without mutating prior years or student master record before Accountant confirmation!)
  router.post(
    '/:id/renew',
    auth,
    requirePermission('students.create'),
    requirePermission('finance.record_payment'),
    async (req: AuthenticatedRequest, res) => {
    try {
      const studentId = Number(req.params.id);
      const academicYearId = Number(req.body?.academicYearId);
      const stageId = Number(req.body?.stageId);
      const gradeId = Number(req.body?.gradeId);
      const parsedClass = parseOptionalPositiveId(req.body?.classId);
      if (!parsedClass.ok) {
        return res.status(400).json({error: 'معرف الشعبة/الفصل غير صالح.'});
      }
      const classId = parsedClass.value;
      const newCountryCode = req.body?.countryCode ? String(req.body.countryCode).trim().toUpperCase() : null;
      const firstPayment = req.body?.firstPayment as {
        receivedAmount: number;
        receivedCurrency?: string;
        exchangeRate?: number;
        paymentMethod: string;
        paymentDate?: string;
        referenceNumber?: string;
        idempotencyKey: string;
        notes?: string;
      };

      const idempotencyKey = String(firstPayment?.idempotencyKey ?? '').trim();
      if (
        !Number.isInteger(studentId) ||
        studentId <= 0 ||
        !Number.isInteger(academicYearId) ||
        academicYearId <= 0 ||
        !Number.isInteger(stageId) ||
        stageId <= 0 ||
        !Number.isInteger(gradeId) ||
        gradeId <= 0 ||
        !idempotencyKey
      ) {
        return res.status(400).json({error: 'بيانات التجديد والدفع الأول للعام الجديد مطلوبة.'});
      }
      const renewAmount = Number(firstPayment?.receivedAmount);
      if (!Number.isFinite(renewAmount) || renewAmount <= 0) {
        return res.status(400).json({
          error:
            'يجب أن يكون مبلغ الدفعة الأولى للتجديد أكبر من صفر؛ للحالات المعفاة أو الصفرية يُعتمد التجديد بدون تحصيل عبر المحاسب.',
        });
      }
      if (firstPayment?.paymentDate !== undefined && firstPayment?.paymentDate !== null && !isValidIsoDate(firstPayment.paymentDate)) {
        return res.status(400).json({error: 'صيغة تاريخ الدفع غير صالحة (المطلوب YYYY-MM-DD).'});
      }

      const pay = await db.transaction(async (tx) => {
        // Row-level lock on student prevents concurrent duplicate renewal races
        const sRes = await tx.query<{
          id: number;
          status: string;
          registration_country_code: string;
          is_orphan: boolean;
        }>(
          'SELECT id, status, registration_country_code, is_orphan FROM students WHERE id = $1 FOR UPDATE',
          [studentId],
        );
        if (sRes.rows.length === 0) {
          throw new RouteError('الطالب غير موجود.', 404);
        }
        const student = sRes.rows[0];
        if (student.status !== 'active' && student.status !== 'withdrawn') {
          throw new RouteError(
            'لا يمكن تجديد تسجيل طالب متخرج أو معلق أو مسودة أو مؤرشف؛ يُسمح بالتجديد للطلاب النشطين أو المنسحبين فقط.',
            409,
          );
        }

        const priorEnrollment = await tx.query<{id: number}>(
          'SELECT id FROM enrollments WHERE student_id = $1 LIMIT 1',
          [studentId],
        );
        if (priorEnrollment.rows.length === 0) {
          throw new RouteError('لا يوجد قيد أكاديمي سابق معتمد لهذا الطالب يؤهله للتجديد.', 409);
        }

        const yearRes = await tx.query<{id: number; is_closed: boolean}>(
          'SELECT id, is_closed FROM academic_years WHERE id = $1',
          [academicYearId],
        );
        if (yearRes.rows.length === 0) {
          throw new RouteError('العام الدراسي الجديد غير موجود.', 404);
        }
        if (yearRes.rows[0].is_closed) {
          throw new RouteError('لا يمكن تجديد التسجيل في عام دراسي مغلق.', 409);
        }

        const targetCountry = newCountryCode || student.registration_country_code;
        await validateAcademicPlacement(tx, {
          academicYearId,
          countryCode: targetCountry,
          stageId,
          gradeId,
          classId,
        });

        // Re-check financial account & active first-installment payment INSIDE locked transaction
        const [existingFeeAcc, existingFirstPay] = await Promise.all([
          tx.query('SELECT id FROM student_fee_accounts WHERE student_id = $1 AND academic_year_id = $2 FOR UPDATE', [
            studentId,
            academicYearId,
          ]),
          tx.query(
            `SELECT id FROM payments
             WHERE student_id = $1 AND academic_year_id = $2 AND is_first_installment = TRUE AND status IN ('pending', 'confirmed')
             FOR UPDATE`,
            [studentId, academicYearId],
          ),
        ]);
        if (existingFeeAcc.rows.length > 0 || existingFirstPay.rows.length > 0) {
          throw new RouteError('الطالب لديه حساب رسوم أو طلب تجديد مسجل بالفعل في هذا العام الدراسي.', 409);
        }

        const planRes = await tx.query<{
          id: number;
          currency_code: string;
          total_amount: string;
          registration_fee: string;
          is_registration_included: boolean;
          installment_rules_json: InstallmentRule[];
        }>(
          `SELECT * FROM fee_plans WHERE academic_year_id = $1 AND country_code = $2 AND is_active = TRUE
           ORDER BY effective_from DESC, id DESC LIMIT 1`,
          [academicYearId, targetCountry],
        );
        if (planRes.rows.length === 0) {
          throw new RouteError('لا توجد خطة رسوم مفعلة لهذه الدولة في العام الدراسي الجديد.', 400);
        }
        const plan = planRes.rows[0];
        const requestedPlanId = (firstPayment as {feePlanId?: unknown}).feePlanId ?? req.body?.feePlanId;
        if (requestedPlanId !== undefined && requestedPlanId !== null && Number(requestedPlanId) !== plan.id) {
          throw new RouteError('لا يمكن تمرير خطة رسوم غير مطابقة للخطة النشطة المعتمدة للتجديد.', 400);
        }

        const resolvedRenewDate = firstPayment.paymentDate ?? getSchoolLocalDateIso();
        const terms = computeFeeAccountPlanTerms({
          plan: {
            totalAmount: Number(plan.total_amount),
            registrationFee: Number(plan.registration_fee),
            isRegistrationIncluded: plan.is_registration_included,
            installments: plan.installment_rules_json,
          },
          isOrphanExempt: student.is_orphan,
          anchorDateIso: resolvedRenewDate,
        });

        const conv = await resolvePaymentWithDocumentedRate(tx, {
          receivedAmount: Number(firstPayment.receivedAmount),
          receivedCurrency: firstPayment.receivedCurrency ?? plan.currency_code,
          accountCurrency: plan.currency_code,
          providedExchangeRate: firstPayment.exchangeRate,
        });
        if (conv.accountAmount < terms.firstRequiredAmount) {
          throw new RouteError(
            `القسط الأول المطلوب للتجديد هو ${terms.firstRequiredAmount} ${plan.currency_code} على الأقل.`,
            400,
          );
        }

        // Store target placement, country, and pinned fee_plan_id on the pending payment row WITHOUT mutating student's historical fields!
        const insertedPay = await tx.query(
          `INSERT INTO payments (
            student_id, academic_year_id, received_amount, received_currency,
            exchange_rate_applied, account_amount, account_currency, payment_method,
            reference_number, payment_date, received_by, idempotency_key,
            is_first_installment, status, target_country_code, target_stage_id,
            target_grade_id, target_class_id, fee_plan_id, notes
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,TRUE,'pending',$13,$14,$15,$16,$17,$18)
          RETURNING *`,
          [
            studentId,
            academicYearId,
            conv.receivedAmount,
            conv.receivedCurrency,
            conv.exchangeRateApplied,
            conv.accountAmount,
            conv.accountCurrency,
            String(firstPayment.paymentMethod || 'نقداً'),
            firstPayment.referenceNumber ?? null,
            firstPayment.paymentDate ?? getSchoolLocalDateIso(),
            req.actor!.id,
            idempotencyKey,
            targetCountry,
            stageId,
            gradeId,
            classId,
            plan.id,
            firstPayment.notes ?? 'تجديد تسجيل عام دراسي جديد',
          ],
        );

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'initiate_student_renewal',
          entityType: 'students',
          entityId: studentId,
          after: {academicYearId, targetCountry, stageId, gradeId, classId, paymentId: insertedPay.rows[0].id},
        });

        return insertedPay.rows[0];
      });

      res.status(201).json({pendingPayment: pay});
    } catch (err) {
      if (err instanceof RouteError || err instanceof ExchangeRateError) {
        return res.status(err.status).json({error: err.message});
      }
      const pgCode = (err as {code?: string; constraint?: string})?.code;
      const constraint = (err as {constraint?: string})?.constraint ?? '';
      const msg = err instanceof Error ? err.message : 'تعذر تسجيل طلب التجديد.';
      if (
        pgCode === '23505' ||
        constraint === 'uq_payments_first_installment_active' ||
        msg.includes('uq_payments_first_installment_active') ||
        msg.includes('idempotency_key')
      ) {
        return res.status(409).json({error: 'تم استلام طلب التجديد المالي هذا مسبقاً أو يوجد طلب تجديد نشط للعام نفسه.'});
      }
      res.status(400).json({error: msg});
    }
  });

  // Guardians Management (Centralized directory for guardians.view + narrow lookup & server-verified actions)
  router.get('/guardians/all', auth, requirePermission('guardians.view'), async (req, res) => {
    try {
      const q = req.query.q ? `%${String(req.query.q).trim().toLowerCase()}%` : null;
      const where = q ? 'WHERE LOWER(g.full_name) LIKE $1 OR LOWER(g.phone) LIKE $1' : '';
      const params = q ? [q] : [];
      const r = await db.query(
        `SELECT g.id, g.full_name, g.phone, g.alt_phone, g.relation, g.must_change_password, g.is_active, g.created_at,
                COALESCE(
                  JSON_AGG(
                    JSON_BUILD_OBJECT('id', s.id, 'studentCode', s.student_code, 'fullName', s.full_name, 'status', s.status)
                  ) FILTER (WHERE s.id IS NOT NULL),
                  '[]'::json
                ) AS children
         FROM guardians g
         LEFT JOIN student_guardians sg ON sg.guardian_id = g.id
         LEFT JOIN students s ON s.id = sg.student_id
         ${where}
         GROUP BY g.id
         ORDER BY g.id DESC`,
        params,
      );
      res.json({guardians: r.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر جلب قائمة أولياء الأمور.'});
    }
  });

  // Narrow exact-phone guardian lookup for edit/reset_auth without exposing directory or children
  router.get(
    '/guardians/lookup',
    auth,
    requireAnyPermission(['guardians.view', 'guardians.edit', 'guardians.reset_auth']),
    async (req: AuthenticatedRequest, res) => {
      try {
        if (await blockIfLookupLimited(req.actor!.id, res)) return;
        const phone = String(req.query.phone ?? '').replace(/\s+/g, '');
        if (!/^\+?\d{8,15}$/.test(phone)) {
          return res.status(400).json({error: 'يرجى إدخال رقم هاتف ولي أمر كامل وصالح للبحث.'});
        }
        const r = await db.query<{
          id: number;
          full_name: string;
          phone: string;
          relation: string;
          must_change_password: boolean;
          is_active: boolean;
        }>(
          `SELECT id, full_name, phone, relation, must_change_password, is_active
           FROM guardians
           WHERE phone = $1
           LIMIT 1`,
          [phone],
        );
        res.json({guardian: r.rows[0] ?? null});
      } catch (err) {
        console.error(err);
        res.status(500).json({error: 'تعذر البحث عن ولي الأمر.'});
      }
    },
  );

  async function verifyGuardianForSensitiveAuthAction(params: {
    actorId: number;
    guardianId: number;
    identityVerified: boolean;
    verificationNote: string;
    expectedPhone: string;
    verifiedStudentCode: string;
  }): Promise<
    | {ok: false; status: number; error: string}
    | {ok: true; guardian: {id: number; full_name: string; phone: string}; linkedCodeMatched: string | null}
  > {
    const lockStatus = await peekRateLimit(db, guardianVerifyFailKey(params.actorId), GUARDIAN_VERIFY_FAIL_RULE);
    if (lockStatus.blocked) {
      return {ok: false, status: 429, error: rateLimitMessage(lockStatus.retryAfterSeconds)};
    }
    if (!params.identityVerified || params.verificationNote.length < 3) {
      return {
        ok: false,
        status: 400,
        error: 'لا يكفي الإقرار الشكلي؛ يجب تأكيد التحقق من هوية ولي الأمر وتدوين الملاحظة.',
      };
    }

    const gRes = await db.query<{id: number; full_name: string; phone: string; is_active: boolean}>(
      'SELECT id, full_name, phone, is_active FROM guardians WHERE id = $1',
      [params.guardianId],
    );
    if (gRes.rows.length === 0) {
      return {ok: false, status: 404, error: 'ولي الأمر غير موجود.'};
    }
    const guardian = gRes.rows[0];
    if (!guardian.is_active) {
      return {ok: false, status: 403, error: 'حساب ولي الأمر معطل حالياً.'};
    }
    if (!params.expectedPhone || params.expectedPhone !== guardian.phone) {
      await recordVerifyFailure(params.actorId);
      return {ok: false, status: 403, error: 'رقم الهاتف المؤكد لا يطابق السجل المطلوب.'};
    }

    const linkedRes = await db.query<{student_code: string | null}>(
      `SELECT s.student_code
       FROM student_guardians sg
       JOIN students s ON s.id = sg.student_id
       WHERE sg.guardian_id = $1`,
      [params.guardianId],
    );
    const linkedCodes = linkedRes.rows
      .map((r) => String(r.student_code ?? '').trim().toUpperCase())
      .filter(Boolean);

    if (linkedCodes.length > 0) {
      if (!params.verifiedStudentCode || !linkedCodes.includes(params.verifiedStudentCode)) {
        await recordVerifyFailure(params.actorId);
        return {
          ok: false,
          status: 403,
          error: 'تعذر التحقق: رمز الطالب المرتبط غير مطابق لسجلات ولي الأمر.',
        };
      }
      return {ok: true, guardian, linkedCodeMatched: params.verifiedStudentCode};
    }

    return {ok: true, guardian, linkedCodeMatched: null};
  }

  router.post(
    '/guardians/:id/reset-password',
    auth,
    requirePermission('guardians.reset_auth'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const guardianId = parsePositiveInt(req.params.id);
        if (!guardianId) {
          return res.status(400).json({error: 'معرف ولي الأمر غير صالح.'});
        }
        const identityVerified = Boolean(req.body?.identityVerified);
        const verificationNote = String(req.body?.verificationNote ?? '').trim();
        const expectedPhone = String(req.body?.expectedPhone ?? '').replace(/\s+/g, '');
        const verifiedStudentCode = String(req.body?.verifiedStudentCode ?? '').trim().toUpperCase();

        const verified = await verifyGuardianForSensitiveAuthAction({
          actorId: req.actor!.id,
          guardianId,
          identityVerified,
          verificationNote,
          expectedPhone,
          verifiedStudentCode,
        });
        if (!verified.ok) {
          return res.status(verified.status).json({error: verified.error});
        }

        const tempPassword = generateTemporaryPassword(10);
        const upd = await db.query<{id: number; full_name: string; phone: string}>(
          `UPDATE guardians
           SET password_hash = $1, must_change_password = TRUE, failed_attempts = 0, locked_until = NULL, updated_at = NOW()
           WHERE id = $2 RETURNING id, full_name, phone`,
          [hashPassword(tempPassword), guardianId],
        );
        if (upd.rows.length === 0) return res.status(404).json({error: 'ولي الأمر غير موجود.'});

        // Revoke existing guardian sessions
        await db.query("DELETE FROM sessions WHERE account_kind = 'guardian' AND account_id = $1", [guardianId]);

        await writeAuditLog(db, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'admin_reset_guardian_password',
          entityType: 'guardians',
          entityId: guardianId,
          after: {
            verificationNote,
            verifiedStudentCode: verified.linkedCodeMatched,
            mustChangePassword: true,
          },
        });

        res.json({
          guardian: upd.rows[0],
          temporaryPassword: tempPassword, // Shown once!
        });
      } catch (err) {
        console.error(err);
        res.status(500).json({error: 'تعذر إعادة تعيين كلمة المرور.'});
      }
    },
  );

  router.post(
    '/guardians/:id/change-phone',
    auth,
    requirePermission('guardians.reset_auth'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const guardianId = parsePositiveInt(req.params.id);
        if (!guardianId) {
          return res.status(400).json({error: 'معرف ولي الأمر غير صالح.'});
        }
        const newPhone = String(req.body?.newPhone ?? '').replace(/\s+/g, '');
        const identityVerified = Boolean(req.body?.identityVerified);
        const verificationNote = String(req.body?.verificationNote ?? '').trim();
        const expectedPhone = String(req.body?.expectedPhone ?? '').replace(/\s+/g, '');
        const verifiedStudentCode = String(req.body?.verifiedStudentCode ?? '').trim().toUpperCase();

        if (!/^\+?\d{8,15}$/.test(newPhone)) {
          return res.status(400).json({error: 'رقم الهاتف الجديد غير صالح.'});
        }

        const verified = await verifyGuardianForSensitiveAuthAction({
          actorId: req.actor!.id,
          guardianId,
          identityVerified,
          verificationNote,
          expectedPhone,
          verifiedStudentCode,
        });
        if (!verified.ok) {
          return res.status(verified.status).json({error: verified.error});
        }

        if (newPhone === verified.guardian.phone) {
          return res.status(400).json({error: 'رقم الهاتف الجديد يطابق الرقم الحالي.'});
        }

        const dup = await db.query<{id: number}>('SELECT id FROM guardians WHERE phone = $1 AND id <> $2', [
          newPhone,
          guardianId,
        ]);
        if (dup.rows.length > 0) {
          return res.status(409).json({error: 'رقم الهاتف الجديد مرتبط بحساب ولي أمر آخر بالفعل.'});
        }

        await db.query('UPDATE guardians SET phone = $1, updated_at = NOW() WHERE id = $2', [newPhone, guardianId]);
        await db.query("DELETE FROM sessions WHERE account_kind = 'guardian' AND account_id = $1", [guardianId]);

        await writeAuditLog(db, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'admin_change_guardian_phone',
          entityType: 'guardians',
          entityId: guardianId,
          before: {phone: verified.guardian.phone},
          after: {newPhone, verificationNote, verifiedStudentCode: verified.linkedCodeMatched},
        });

        res.json({ok: true});
      } catch {
        res.status(409).json({error: 'تعذر تغيير رقم الهاتف (قد يكون الرقم مرتبطاً بحساب آخر).'});
      }
    },
  );

  router.post(
    '/guardians/:id/link-student',
    auth,
    requirePermission('guardians.edit'),
    async (req: AuthenticatedRequest, res) => {
      try {
        const guardianId = parsePositiveInt(req.params.id);
        const studentId = parsePositiveInt(req.body?.studentId);
        const identityVerified = Boolean(req.body?.identityVerified);
        const expectedGuardianPhone = String(req.body?.expectedGuardianPhone ?? '').replace(/\s+/g, '');
        const expectedStudentCode = String(req.body?.expectedStudentCode ?? '').trim().toUpperCase();
        const expectedStudentName = String(req.body?.expectedStudentName ?? '').trim();

        if (!guardianId || !studentId || !identityVerified) {
          return res.status(400).json({error: 'يلزم تحديد الطالب وولي الأمر وتأكيد التحقق من صلة القرابة.'});
        }
        if (await blockIfVerifyLocked(req.actor!.id, res)) return;

        const [gRes, sRes] = await Promise.all([
          db.query<{id: number; phone: string; is_active: boolean}>(
            'SELECT id, phone, is_active FROM guardians WHERE id = $1',
            [guardianId],
          ),
          db.query<{id: number; student_code: string | null; full_name: string; status: string}>(
            'SELECT id, student_code, full_name, status FROM students WHERE id = $1',
            [studentId],
          ),
        ]);

        if (gRes.rows.length === 0) {
          return res.status(404).json({error: 'ولي الأمر غير موجود.'});
        }
        if (!gRes.rows[0].is_active) {
          return res.status(403).json({error: 'حساب ولي الأمر معطل حالياً.'});
        }
        if (sRes.rows.length === 0) {
          return res.status(404).json({error: 'الطالب غير موجود.'});
        }
        const student = sRes.rows[0];
        if (student.status === 'archived') {
          return res.status(409).json({error: 'لا يمكن ربط طالب مؤرشف.'});
        }

        if (!expectedGuardianPhone || expectedGuardianPhone !== gRes.rows[0].phone) {
          await recordVerifyFailure(req.actor!.id);
          return res.status(403).json({error: 'رقم هاتف ولي الأمر المؤكد لا يطابق السجل المطلوب.'});
        }

        if (student.student_code) {
          if (!expectedStudentCode || expectedStudentCode !== String(student.student_code).trim().toUpperCase()) {
            await recordVerifyFailure(req.actor!.id);
            return res.status(403).json({error: 'رمز الطالب المؤكد لا يطابق سجل الطالب المحدد.'});
          }
        } else {
          if (!req.actor!.permissions.includes('students.view')) {
            return res.status(403).json({error: 'لا يمكن ربط طالب بدون رمز طالب دون صلاحية عرض الطلاب.'});
          }
          if (!expectedStudentName || expectedStudentName !== student.full_name.trim()) {
            await recordVerifyFailure(req.actor!.id);
            return res.status(403).json({error: 'بيانات الطالب المحددة غير مطابقة.'});
          }
        }

        const existingLink = await db.query<{id: number}>(
          'SELECT id FROM student_guardians WHERE student_id = $1 AND guardian_id = $2',
          [studentId, guardianId],
        );
        if (existingLink.rows.length > 0) {
          return res.status(409).json({error: 'هذا الطالب مرتبط مسبقاً بحساب ولي الأمر المحدد.'});
        }

        await db.query(
          'INSERT INTO student_guardians (student_id, guardian_id, is_primary) VALUES ($1, $2, FALSE)',
          [studentId, guardianId],
        );
        await writeAuditLog(db, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'link_student_to_guardian',
          entityType: 'student_guardians',
          entityId: `${studentId}:${guardianId}`,
          after: {
            guardianId,
            guardianPhone: gRes.rows[0].phone,
            studentId,
            studentCode: student.student_code,
            studentName: student.full_name,
          },
        });
        res.json({ok: true});
      } catch {
        res.status(400).json({error: 'تعذر ربط الطالب بحساب ولي الأمر.'});
      }
    },
  );

  // CSV Export & Import Preview/Commit
  router.get('/export/csv', auth, requirePermission('students.import_export'), async (_req, res) => {
    try {
      const r = await db.query<{
        student_code: string | null;
        full_name: string;
        gender: string;
        registration_country_code: string;
        status: string;
        is_orphan: boolean;
        guardian_name: string | null;
        guardian_phone: string | null;
      }>(
        `SELECT s.student_code, s.full_name, s.gender, s.registration_country_code, s.status, s.is_orphan,
                COALESCE(g.full_name, s.draft_guardian_name) AS guardian_name,
                COALESCE(g.phone, s.draft_guardian_phone) AS guardian_phone
         FROM students s
         LEFT JOIN student_guardians sg ON sg.student_id = s.id AND sg.is_primary = TRUE
         LEFT JOIN guardians g ON g.id = sg.guardian_id
         ORDER BY s.id ASC`,
      );

      const csv = toUtf8BomCsv(
        ['student_code', 'full_name', 'gender', 'country_code', 'status', 'is_orphan', 'guardian_name', 'guardian_phone'],
        r.rows.map((row) => [
          row.student_code ?? 'مسودة',
          row.full_name,
          row.gender,
          row.registration_country_code,
          row.status,
          row.is_orphan ? 'نعم' : 'لا',
          row.guardian_name ?? '',
          row.guardian_phone ?? '',
        ]),
      );

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="students-export.csv"');
      res.send(csv);
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تصدير ملف الطلاب.'});
    }
  });

  async function buildCsvValidationContext(academicYearId: number | null) {
    const [countriesRes, existingRes, gradesRes, feePlansRes, classesRes] = await Promise.all([
      db.query<{code: string}>('SELECT code FROM countries WHERE is_active = TRUE'),
      db.query<{full_name: string; phone: string | null}>(
        `SELECT s.full_name, COALESCE(g.phone, s.draft_guardian_phone) AS phone
         FROM students s
         LEFT JOIN student_guardians sg ON sg.student_id = s.id
         LEFT JOIN guardians g ON g.id = sg.guardian_id`,
      ),
      db.query<{id: number; stage_id: number; stage_code: string; grade_number: number}>(
        `SELECT g.id, g.stage_id, es.code AS stage_code, g.grade_number
         FROM grades g
         JOIN educational_stages es ON es.id = g.stage_id
         WHERE g.is_active = TRUE
           AND NULLIF(TRIM(COALESCE(g.curriculum_note, '')), '') IS NOT NULL`,
      ),
      academicYearId !== null
        ? db.query<{country_code: string}>(
            'SELECT DISTINCT country_code FROM fee_plans WHERE academic_year_id = $1 AND is_active = TRUE',
            [academicYearId],
          )
        : Promise.resolve({rows: [] as Array<{country_code: string}>}),
      academicYearId !== null
        ? db.query<{id: number; grade_id: number; name_ar: string}>(
            'SELECT id, grade_id, name_ar FROM classes WHERE academic_year_id = $1',
            [academicYearId],
          )
        : Promise.resolve({rows: [] as Array<{id: number; grade_id: number; name_ar: string}>}),
    ]);

    const validCountryCodes = new Set(countriesRes.rows.map((c) => c.code));
    const existingStudentNamesWithGuardianPhone = new Set(
      existingRes.rows.map((e) => `${e.full_name.toLowerCase()}::${(e.phone ?? '').replace(/\s+/g, '')}`),
    );
    const stageGradeToIds = new Map<string, {gradeId: number; stageId: number}>();
    for (const gr of gradesRes.rows) {
      stageGradeToIds.set(`${gr.stage_code}:${gr.grade_number}`, {gradeId: gr.id, stageId: gr.stage_id});
    }

    const validClassesById = new Map<number, {gradeId: number; nameAr: string}>();
    const validClassesByGradeAndName = new Map<string, number>();
    for (const cl of classesRes.rows) {
      validClassesById.set(cl.id, {gradeId: cl.grade_id, nameAr: cl.name_ar});
      validClassesByGradeAndName.set(`${cl.grade_id}::${cl.name_ar}`, cl.id);
    }

    return {
      validCountryCodes,
      validStageGrades: new Set(stageGradeToIds.keys()),
      stageGradeToIds,
      existingStudentNamesWithGuardianPhone,
      validFeePlanCountries: academicYearId !== null ? new Set(feePlansRes.rows.map((f) => f.country_code)) : undefined,
      validClassesById: academicYearId !== null ? validClassesById : undefined,
      validClassesByGradeAndName: academicYearId !== null ? validClassesByGradeAndName : undefined,
    };
  }

  router.post('/import/preview', auth, requirePermission('students.import_export'), async (req, res) => {
    try {
      const csvText = String(req.body?.csvText ?? '');
      let academicYearId: number | null = null;
      if (
        req.body?.academicYearId !== undefined &&
        req.body?.academicYearId !== null &&
        String(req.body.academicYearId).trim() !== ''
      ) {
        const parsedYearId = parsePositiveInt(req.body.academicYearId);
        if (!parsedYearId) {
          return res.status(400).json({error: 'معرف العام الدراسي للمعاينة غير صالح.'});
        }
        const yearCheck = await db.query<{id: number; is_closed: boolean}>(
          'SELECT id, is_closed FROM academic_years WHERE id = $1',
          [parsedYearId],
        );
        if (yearCheck.rows.length === 0) {
          return res.status(404).json({error: 'العام الدراسي المحدد غير موجود.'});
        }
        if (yearCheck.rows[0].is_closed) {
          return res.status(409).json({error: 'لا يمكن استيراد طلاب إلى عام دراسي مغلق.'});
        }
        academicYearId = parsedYearId;
      }

      const ctx = await buildCsvValidationContext(academicYearId);
      const preview = validateStudentImportRows({
        csvText,
        ...ctx,
      });

      res.json(preview);
    } catch (err) {
      console.error(err);
      res.status(400).json({error: 'تعذر تحليل ملف CSV.'});
    }
  });

  router.post('/import/commit', auth, requirePermission('students.import_export'), async (req: AuthenticatedRequest, res) => {
    try {
      const csvText = String(req.body?.csvText ?? '');
      const academicYearId = parsePositiveInt(req.body?.academicYearId);
      if (!academicYearId) {
        return res.status(400).json({error: 'يجب تحديد العام الدراسي للاستيراد.'});
      }

      const yearCheck = await db.query<{id: number; is_closed: boolean}>(
        'SELECT id, is_closed FROM academic_years WHERE id = $1',
        [academicYearId],
      );
      if (yearCheck.rows.length === 0) {
        return res.status(404).json({error: 'العام الدراسي المحدد غير موجود.'});
      }
      if (yearCheck.rows[0].is_closed) {
        return res.status(409).json({error: 'لا يمكن استيراد طلاب إلى عام دراسي مغلق.'});
      }

      const ctx = await buildCsvValidationContext(academicYearId);
      const preview = validateStudentImportRows({
        csvText,
        ...ctx,
      });

      if (preview.headerErrors.length > 0 || preview.validCount === 0) {
        return res.status(400).json({error: 'لا توجد صفوف صالحة للاستيراد.', preview});
      }

      let importedCount = 0;
      await db.transaction(async (tx) => {
        for (const row of preview.rows) {
          if (!row.valid) continue;
          const gr = ctx.stageGradeToIds.get(`${row.stageCode}:${row.gradeNumber}`);
          if (!gr) {
            throw new RouteError('الصف الدراسي المحدد غير مفعل أو لا يملك منهجاً معتمداً.', 400);
          }
          if (!ctx.validFeePlanCountries?.has(row.countryCode)) {
            throw new RouteError(
              `لا توجد خطة رسوم مفعلة لدولة التسجيل (${row.countryCode}) في العام الدراسي المحدد.`,
              400,
            );
          }
          await tx.query(
            `INSERT INTO students (
              full_name, gender, registration_country_code, is_orphan, status,
              draft_academic_year_id, draft_stage_id, draft_grade_id, draft_class_id,
              draft_guardian_name, draft_guardian_phone, draft_guardian_relation, created_by
            ) VALUES ($1,$2,$3,$4,'draft',$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
              row.fullName,
              row.gender,
              row.countryCode,
              row.isOrphan,
              academicYearId,
              gr.stageId,
              gr.gradeId,
              row.classId,
              row.guardianName,
              row.guardianPhone,
              row.relation,
              req.actor!.id,
            ],
          );
          importedCount += 1;
        }

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'import_students_csv_as_drafts',
          entityType: 'students',
          after: {academicYearId, importedCount, skippedErrors: preview.errorCount},
        });
      });

      res.status(201).json({importedCount, skippedErrors: preview.errorCount});
    } catch (err) {
      if (err instanceof RouteError) {
        return res.status(err.status).json({error: err.message});
      }
      console.error(err);
      res.status(500).json({error: 'تعذر حفظ البيانات المستوردة.'});
    }
  });

  return router;
}
