import {Router} from 'express';
import type {DbClient} from '../db/client.ts';
import {reconcileAccountSummary, toIsoDate} from '../lib/finance.ts';
import {
  assertGuardianOwnsStudent,
  type AuthenticatedRequest,
  requireAuth,
  requireGuardian,
  type UsageMetrics,
} from '../middleware/auth.ts';
import {evaluateGradeLabel} from './academicsOps.ts';

export function createParentRouter(db: DbClient, metrics: UsageMetrics): Router {
  const router = Router();
  const auth = requireAuth(db, metrics);

  router.get('/overview', auth, requireGuardian, async (req: AuthenticatedRequest, res) => {
    try {
      const guardianId = req.actor!.id;

      const childrenRes = await db.query<{
        id: number;
        student_code: string | null;
        full_name: string;
        gender: string;
        status: string;
        registration_country_code: string;
        country_name: string;
        academic_year_id: number | null;
        academic_year_name: string | null;
        stage_id: number | null;
        stage_name: string | null;
        grade_id: number | null;
        grade_name: string | null;
        class_id: number | null;
        class_name: string | null;
      }>(
        `SELECT DISTINCT ON (s.id)
           s.id, s.student_code, s.full_name, s.gender, s.status, s.registration_country_code,
           c.name_ar AS country_name,
           e.academic_year_id, ay.name AS academic_year_name,
           e.stage_id, st.name_ar AS stage_name,
           e.grade_id, gr.name_ar AS grade_name,
           e.class_id, cl.name_ar AS class_name
         FROM student_guardians sg
         JOIN students s ON s.id = sg.student_id
         JOIN countries c ON c.code = s.registration_country_code
         LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
         LEFT JOIN academic_years ay ON ay.id = e.academic_year_id
         LEFT JOIN educational_stages st ON st.id = e.stage_id
         LEFT JOIN grades gr ON gr.id = e.grade_id
         LEFT JOIN classes cl ON cl.id = e.class_id
         WHERE sg.guardian_id = $1
         ORDER BY s.id ASC, e.academic_year_id DESC NULLS LAST`,
        [guardianId],
      );

      const children = childrenRes.rows;
      const stageIds = [...new Set(children.map((c) => c.stage_id).filter(Boolean))];
      const gradeIds = [...new Set(children.map((c) => c.grade_id).filter(Boolean))];
      const classIds = [...new Set(children.map((c) => c.class_id).filter(Boolean))];

      const [announcements, notifications] = await Promise.all([
        db.query<{
          id: number;
          title: string;
          body: string;
          target_scope: string;
          target_id: number | null;
          published_at: string;
          is_read: boolean;
        }>(
          `SELECT a.id, a.title, a.body, a.target_scope, a.target_id, a.published_at::text,
                  (ar.guardian_id IS NOT NULL) AS is_read
           FROM announcements a
           LEFT JOIN announcement_reads ar ON ar.announcement_id = a.id AND ar.guardian_id = $1
           WHERE a.is_active = TRUE
             AND (
               a.target_scope = 'all'
               OR (a.target_scope = 'guardian' AND a.target_id = $1)
               OR (a.target_scope = 'stage' AND a.target_id = ANY($2::int[]))
               OR (a.target_scope = 'grade' AND a.target_id = ANY($3::int[]))
               OR (a.target_scope = 'class' AND a.target_id = ANY($4::int[]))
             )
           ORDER BY a.published_at DESC LIMIT 30`,
          [guardianId, stageIds, gradeIds, classIds],
        ),
        db.query(
          `SELECT * FROM notifications
           WHERE recipient_kind = 'guardian' AND recipient_id = $1
           ORDER BY id DESC LIMIT 40`,
          [guardianId],
        ),
      ]);

      res.json({
        guardian: req.actor,
        children,
        announcements: announcements.rows,
        notifications: notifications.rows,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل بيانات بوابة ولي الأمر.'});
    }
  });

  // Strictly isolated child detail endpoint (verifies guardian-student link in DB!)
  router.get('/child/:studentId', auth, requireGuardian, async (req: AuthenticatedRequest, res) => {
    try {
      const guardianId = req.actor!.id;
      const studentId = Number(req.params.studentId);
      if (!Number.isInteger(studentId)) {
        return res.status(400).json({error: 'معرف الطالب غير صالح.'});
      }

      const owns = await assertGuardianOwnsStudent(db, guardianId, studentId);
      if (!owns) {
        return res.status(403).json({error: 'غير مصرح بالاطلاع على بيانات طالب غير مرتبط بحسابك.'});
      }

      const [studentRes, enrollmentsRes, accountsRes, attendanceRes, resultsRes] = await Promise.all([
        db.query(
          `SELECT s.id, s.student_code, s.full_name, s.gender, s.date_of_birth, s.status,
                  s.registration_country_code, c.name_ar AS country_name
           FROM students s JOIN countries c ON c.code = s.registration_country_code
           WHERE s.id = $1`,
          [studentId],
        ),
        db.query(
          `SELECT e.*, ay.name AS academic_year_name, st.name_ar AS stage_name,
                  gr.name_ar AS grade_name, cl.name_ar AS class_name
           FROM enrollments e
           JOIN academic_years ay ON ay.id = e.academic_year_id
           JOIN educational_stages st ON st.id = e.stage_id
           JOIN grades gr ON gr.id = e.grade_id
           LEFT JOIN classes cl ON cl.id = e.class_id
           WHERE e.student_id = $1 ORDER BY ay.start_date DESC`,
          [studentId],
        ),
        db.query(
          `SELECT sfa.*, ay.name AS academic_year_name, c.name_ar AS country_name
           FROM student_fee_accounts sfa
           JOIN academic_years ay ON ay.id = sfa.academic_year_id
           JOIN countries c ON c.code = sfa.country_code
           WHERE sfa.student_id = $1 ORDER BY ay.start_date DESC`,
          [studentId],
        ),
        db.query(
          `SELECT ar.status, ar.notes, ats.session_date::text, cl.name_ar AS class_name
           FROM attendance_records ar
           JOIN attendance_sessions ats ON ats.id = ar.session_id
           JOIN classes cl ON cl.id = ats.class_id
           WHERE ar.student_id = $1 ORDER BY ats.session_date DESC LIMIT 120`,
          [studentId],
        ),
        db.query<{
          examination_id: number;
          exam_title: string;
          term_name: string;
          exam_date: string;
          subject_name: string;
          score: string;
          max_mark: string;
          pass_mark: string;
          pass_percentage: string;
          rules_json: Array<{label: string; minPercentage: number}>;
        }>(
          `SELECT sr.examination_id, ex.title AS exam_title, ex.term_name, ex.exam_date::text,
                  sub.name_ar AS subject_name, sr.score::text, es.max_mark::text, es.pass_mark::text,
                  gs.pass_percentage::text, gs.rules_json
           FROM student_results sr
           JOIN examinations ex ON ex.id = sr.examination_id
           JOIN grading_scales gs ON gs.id = ex.grading_scale_id
           JOIN subjects sub ON sub.id = sr.subject_id
           JOIN examination_subjects es ON es.examination_id = sr.examination_id AND es.subject_id = sr.subject_id
           WHERE sr.student_id = $1
           ORDER BY ex.exam_date DESC, sub.name_ar ASC`,
          [studentId],
        ),
      ]);

      // Financials with installments and confirmed receipts
      const financialStatements = [];
      for (const acc of accountsRes.rows) {
        const [insts, pays] = await Promise.all([
          db.query<{id: number; installment_number: number; title: string; amount_due: string; due_date: string}>(
            'SELECT id, installment_number, title, amount_due::text, due_date::text FROM installments WHERE fee_account_id = $1',
            [acc.id],
          ),
          db.query(
            `SELECT id, received_amount, received_currency, exchange_rate_applied, account_amount,
                    account_currency, payment_method, payment_date::text, receipt_number, status, notes
             FROM payments WHERE fee_account_id = $1 AND status IN ('confirmed', 'pending', 'reversed', 'rejected')
             ORDER BY id DESC`,
            [acc.id],
          ),
        ]);
        const summary = reconcileAccountSummary({
          netTotalDue: Number(acc.net_total_due),
          installments: insts.rows.map((i) => ({
            id: i.id,
            installmentNumber: i.installment_number,
            title: i.title,
            amountDue: Number(i.amount_due),
            dueDate: toIsoDate(i.due_date),
          })),
          payments: pays.rows.map((p) => ({
            amountAccountCurrency: Number(p.account_amount),
            status: p.status as 'pending' | 'confirmed' | 'reversed' | 'rejected',
          })),
        });
        financialStatements.push({account: acc, summary, payments: pays.rows});
      }

      // Active class schedule
      const activeEnrollment = enrollmentsRes.rows.find((e) => e.status === 'active');
      let schedules: unknown[] = [];
      if (activeEnrollment?.class_id) {
        const schRes = await db.query(
          `SELECT cs.*, sub.name_ar AS subject_name
           FROM class_schedules cs JOIN subjects sub ON sub.id = cs.subject_id
           WHERE cs.academic_year_id = $1 AND cs.class_id = $2
           ORDER BY cs.day_of_week ASC, cs.start_time ASC`,
          [activeEnrollment.academic_year_id, activeEnrollment.class_id],
        );
        schedules = schRes.rows;
      }

      // Group exam results by examination
      const examGroups = new Map<
        number,
        {
          examinationId: number;
          title: string;
          termName: string;
          examDate: string;
          passPercentage: number;
          rules: Array<{label: string; minPercentage: number}>;
          subjects: Array<{subjectName: string; score: number; maxMark: number; passMark: number}>;
        }
      >();
      for (const r of resultsRes.rows) {
        if (!examGroups.has(r.examination_id)) {
          examGroups.set(r.examination_id, {
            examinationId: r.examination_id,
            title: r.exam_title,
            termName: r.term_name,
            examDate: r.exam_date,
            passPercentage: Number(r.pass_percentage),
            rules: r.rules_json,
            subjects: [],
          });
        }
        examGroups.get(r.examination_id)!.subjects.push({
          subjectName: r.subject_name,
          score: Number(r.score),
          maxMark: Number(r.max_mark),
          passMark: Number(r.pass_mark),
        });
      }
      const exams = Array.from(examGroups.values()).map((ex) => {
        const total = ex.subjects.reduce((a, b) => a + b.score, 0);
        const maxTotal = ex.subjects.reduce((a, b) => a + b.maxMark, 0);
        const percentage = maxTotal > 0 ? Math.round((total / maxTotal) * 10000) / 100 : 0;
        return {
          ...ex,
          total,
          maxTotal,
          percentage,
          gradeLabel: evaluateGradeLabel(percentage, ex.rules),
          passed: percentage >= ex.passPercentage,
        };
      });

      const unlinkedRenewalRes = await db.query(
        `SELECT p.id, p.academic_year_id, ay.name AS academic_year_name,
                COALESCE(p.target_country_code, s.registration_country_code) AS country_code,
                c.name_ar AS country_name,
                p.received_amount, p.received_currency, p.exchange_rate_applied,
                p.account_amount, p.account_currency, p.payment_method,
                p.payment_date::text, p.receipt_number, p.status, p.notes
         FROM payments p
         JOIN students s ON s.id = p.student_id
         JOIN academic_years ay ON ay.id = p.academic_year_id
         LEFT JOIN countries c ON c.code = COALESCE(p.target_country_code, s.registration_country_code)
         WHERE p.student_id = $1 AND p.fee_account_id IS NULL AND p.status IN ('pending', 'rejected')
         ORDER BY p.id DESC`,
        [studentId],
      );

      res.json({
        student: studentRes.rows[0],
        enrollments: enrollmentsRes.rows,
        financialStatements,
        unlinkedRenewalPayments: unlinkedRenewalRes.rows,
        attendance: attendanceRes.rows,
        exams,
        schedules,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل بيانات الطالب.'});
    }
  });

  router.post('/announcements/:id/read', auth, requireGuardian, async (req: AuthenticatedRequest, res) => {
    try {
      const announcementId = Number(req.params.id);
      if (!Number.isInteger(announcementId) || announcementId <= 0) {
        return res.status(400).json({error: 'معرف الإعلان غير صالح.'});
      }

      const guardianId = req.actor!.id;
      const annRes = await db.query<{
        id: number;
        is_active: boolean;
        target_scope: 'all' | 'stage' | 'grade' | 'class' | 'guardian';
        target_id: number | null;
      }>('SELECT id, is_active, target_scope, target_id FROM announcements WHERE id = $1', [announcementId]);

      if (annRes.rows.length === 0) {
        return res.status(404).json({error: 'الإعلان غير موجود.'});
      }

      const ann = annRes.rows[0];
      if (!ann.is_active) {
        return res.status(403).json({error: 'هذا الإعلان معطل أو غير متاح حالياً.'});
      }

      let authorized = false;
      if (ann.target_scope === 'all') {
        authorized = true;
      } else if (ann.target_scope === 'guardian') {
        authorized = ann.target_id === guardianId;
      } else if (ann.target_id !== null) {
        const scopesRes = await db.query<{
          stage_id: number | null;
          grade_id: number | null;
          class_id: number | null;
        }>(
          `SELECT e.stage_id, e.grade_id, e.class_id
           FROM student_guardians sg
           JOIN students s ON s.id = sg.student_id
           JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
           WHERE sg.guardian_id = $1 AND s.status <> 'archived'`,
          [guardianId],
        );

        if (ann.target_scope === 'stage') {
          authorized = scopesRes.rows.some((r) => r.stage_id === ann.target_id);
        } else if (ann.target_scope === 'grade') {
          authorized = scopesRes.rows.some((r) => r.grade_id === ann.target_id);
        } else if (ann.target_scope === 'class') {
          authorized = scopesRes.rows.some((r) => r.class_id === ann.target_id);
        }
      }

      if (!authorized) {
        return res.status(403).json({error: 'غير مصرح بالوصول إلى هذا الإعلان أو تسجيل قراءته.'});
      }

      await db.query(
        `INSERT INTO announcement_reads (announcement_id, guardian_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [announcementId, guardianId],
      );
      res.json({ok: true});
    } catch {
      res.status(400).json({error: 'تعذر تحديث حالة قراءة الإعلان.'});
    }
  });

  return router;
}
