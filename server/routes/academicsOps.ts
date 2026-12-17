import {Router} from 'express';
import type {DbClient} from '../db/client.ts';
import {getSchoolLocalDateIso} from '../lib/finance.ts';
import {
  type AuthenticatedRequest,
  requireAuth,
  requirePasswordChanged,
  requirePermission,
  requireStaff,
  type UsageMetrics,
  writeAuditLog,
} from '../middleware/auth.ts';

interface GradingRule {
  label: string;
  minPercentage: number;
}

export function evaluateGradeLabel(percentage: number, rules: GradingRule[]): string {
  const sorted = [...rules].sort((a, b) => b.minPercentage - a.minPercentage);
  for (const r of sorted) {
    if (percentage >= r.minPercentage) return r.label;
  }
  return 'راسب';
}

export function createAcademicsOpsRouter(db: DbClient, metrics: UsageMetrics): Router {
  const router = Router();
  const auth = requireAuth(db, metrics);

  // Main Admin Dashboard Real Summary
  router.get('/dashboard-summary', auth, requireStaff, async (_req: AuthenticatedRequest, res) => {
    try {
      const today = getSchoolLocalDateIso();
      const [
        totalStudentsRes,
        totalGuardiansRes,
        byStageRes,
        byGradeRes,
        todayAttRes,
        announcementsRes,
        auditRes,
        pendingPaymentsRes,
      ] = await Promise.all([
        db.query<{status: string; cnt: string}>(
          'SELECT status, COUNT(*)::text AS cnt FROM students GROUP BY status',
        ),
        db.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM guardians WHERE is_active = TRUE'),
        db.query<{stage_name: string; cnt: string}>(
          `SELECT st.name_ar AS stage_name, COUNT(DISTINCT e.student_id)::text AS cnt
           FROM enrollments e
           JOIN educational_stages st ON st.id = e.stage_id
           WHERE e.status = 'active'
           GROUP BY st.id, st.name_ar ORDER BY st.sort_order ASC`,
        ),
        db.query<{grade_name: string; stage_name: string; cnt: string}>(
          `SELECT g.name_ar AS grade_name, st.name_ar AS stage_name, COUNT(DISTINCT e.student_id)::text AS cnt
           FROM enrollments e
           JOIN grades g ON g.id = e.grade_id
           JOIN educational_stages st ON st.id = g.stage_id
           WHERE e.status = 'active'
           GROUP BY g.id, g.name_ar, st.name_ar, st.sort_order, g.grade_number
           ORDER BY st.sort_order ASC, g.grade_number ASC`,
        ),
        db.query<{status: string; cnt: string}>(
          `SELECT ar.status, COUNT(*)::text AS cnt
           FROM attendance_records ar
           JOIN attendance_sessions ats ON ats.id = ar.session_id
           WHERE ats.session_date = $1
           GROUP BY ar.status`,
          [today],
        ),
        db.query('SELECT * FROM announcements WHERE is_active = TRUE ORDER BY published_at DESC LIMIT 5'),
        db.query('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 10'),
        db.query<{cnt: string}>("SELECT COUNT(*)::text AS cnt FROM payments WHERE status = 'pending'"),
      ]);

      res.json({
        studentsByStatus: totalStudentsRes.rows,
        totalGuardians: Number(totalGuardiansRes.rows[0]?.cnt ?? 0),
        studentsByStage: byStageRes.rows,
        studentsByGrade: byGradeRes.rows,
        todayAttendance: todayAttRes.rows,
        recentAnnouncements: announcementsRes.rows,
        recentAuditLogs: auditRes.rows,
        pendingPaymentsCount: Number(pendingPaymentsRes.rows[0]?.cnt ?? 0),
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل ملخص لوحة التحكم.'});
    }
  });

  // Attendance
  router.get('/attendance/session', auth, requirePermission('attendance.view'), async (req, res) => {
    try {
      const classId = Number(req.query.classId);
      const sessionDate = String(req.query.sessionDate ?? getSchoolLocalDateIso()).slice(0, 10);
      if (!classId) return res.status(400).json({error: 'يجب اختيار الفصل الدراسي.'});

      const classStudents = await db.query(
        `SELECT s.id AS student_id, s.student_code, s.full_name, e.academic_year_id
         FROM enrollments e
         JOIN students s ON s.id = e.student_id
         WHERE e.class_id = $1 AND e.status = 'active' AND s.status = 'active'
         ORDER BY s.full_name ASC`,
        [classId],
      );

      const sessionRes = await db.query<{id: number}>(
        'SELECT id FROM attendance_sessions WHERE class_id = $1 AND session_date = $2',
        [classId, sessionDate],
      );
      let existingRecords: Array<{student_id: number; status: string; notes: string | null}> = [];
      if (sessionRes.rows.length > 0) {
        const rec = await db.query<{student_id: number; status: string; notes: string | null}>(
          'SELECT student_id, status, notes FROM attendance_records WHERE session_id = $1',
          [sessionRes.rows[0].id],
        );
        existingRecords = rec.rows;
      }

      res.json({
        sessionId: sessionRes.rows[0]?.id ?? null,
        sessionDate,
        students: classStudents.rows,
        records: existingRecords,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل سجل الحضور.'});
    }
  });

  router.post('/attendance/session', auth, requirePermission('attendance.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const academicYearId = Number(req.body?.academicYearId);
      const classId = Number(req.body?.classId);
      const sessionDate = String(req.body?.sessionDate ?? getSchoolLocalDateIso()).slice(0, 10);
      const records = Array.isArray(req.body?.records)
        ? (req.body.records as Array<{studentId: number; status: string; notes?: string}>)
        : [];
      const allowUpdate = Boolean(req.body?.allowUpdate);

      if (!academicYearId || !classId || records.length === 0) {
        return res.status(400).json({error: 'بيانات جلسة الحضور غير مكتملة.'});
      }

      // Check duplicate student IDs inside payload
      const seenStudents = new Set<number>();
      for (const r of records) {
        if (seenStudents.has(r.studentId)) {
          return res.status(400).json({error: 'يوجد تكرار لطالب في نفس كشف الحضور.'});
        }
        seenStudents.add(r.studentId);
      }

      const sessionId = await db.transaction(async (tx) => {
        const existingSession = await tx.query<{id: number}>(
          'SELECT id FROM attendance_sessions WHERE class_id = $1 AND session_date = $2 FOR UPDATE',
          [classId, sessionDate],
        );

        let sid: number;
        if (existingSession.rows.length > 0) {
          if (!allowUpdate) {
            throw new Error('تم رصد حضور هذا الفصل في هذا التاريخ مسبقاً (يمنع التكرار). استخدم خيار التعديل الموثق.');
          }
          sid = existingSession.rows[0].id;
        } else {
          const ins = await tx.query<{id: number}>(
            `INSERT INTO attendance_sessions (academic_year_id, class_id, session_date, recorded_by)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [academicYearId, classId, sessionDate, req.actor!.id],
          );
          sid = ins.rows[0].id;
        }

        for (const r of records) {
          if (!['present', 'absent', 'late', 'excused'].includes(r.status)) {
            throw new Error('حالة حضور غير صالحة.');
          }
          await tx.query(
            `INSERT INTO attendance_records (session_id, student_id, status, notes)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (session_id, student_id)
             DO UPDATE SET status = EXCLUDED.status, notes = EXCLUDED.notes`,
            [sid, r.studentId, r.status, r.notes ?? null],
          );

          if (r.status === 'absent') {
            const gRes = await tx.query<{guardian_id: number; full_name: string}>(
              `SELECT sg.guardian_id, s.full_name
               FROM student_guardians sg JOIN students s ON s.id = sg.student_id
               WHERE sg.student_id = $1`,
              [r.studentId],
            );
            for (const g of gRes.rows) {
              await tx.query(
                `INSERT INTO notifications (recipient_kind, recipient_id, event_type, title, message)
                 VALUES ('guardian', $1, 'student_absent', $2, $3)`,
                [g.guardian_id, 'تنبيه غياب طالب', `تم تسجيل غياب الطالب ${g.full_name} بتاريخ ${sessionDate}.`],
              );
            }
          }
        }

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: existingSession.rows.length > 0 ? 'update_attendance_session' : 'record_attendance_session',
          entityType: 'attendance_sessions',
          entityId: sid,
          after: {classId, sessionDate, count: records.length},
        });
        return sid;
      });

      res.status(201).json({ok: true, sessionId});
    } catch (err) {
      res.status(400).json({error: err instanceof Error ? err.message : 'تعذر حفظ الحضور.'});
    }
  });

  router.get('/attendance/reports', auth, requirePermission('attendance.view'), async (req, res) => {
    try {
      const classId = req.query.classId ? Number(req.query.classId) : null;
      const fromDate = req.query.fromDate ? String(req.query.fromDate) : null;
      const toDate = req.query.toDate ? String(req.query.toDate) : null;
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (classId) {
        params.push(classId);
        clauses.push(`ats.class_id = $${params.length}`);
      }
      if (fromDate) {
        params.push(fromDate);
        clauses.push(`ats.session_date >= $${params.length}`);
      }
      if (toDate) {
        params.push(toDate);
        clauses.push(`ats.session_date <= $${params.length}`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const r = await db.query(
        `SELECT ar.*, ats.session_date, cl.name_ar AS class_name, g.name_ar AS grade_name,
                s.full_name AS student_name, s.student_code
         FROM attendance_records ar
         JOIN attendance_sessions ats ON ats.id = ar.session_id
         JOIN classes cl ON cl.id = ats.class_id
         JOIN grades g ON g.id = cl.grade_id
         JOIN students s ON s.id = ar.student_id
         ${where}
         ORDER BY ats.session_date DESC, s.full_name ASC LIMIT 300`,
        params,
      );
      res.json({records: r.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل تقارير الحضور.'});
    }
  });

  // Grading Scales & Examinations
  router.get('/grading-scales', auth, requirePermission('exams.view'), async (_req, res) => {
    try {
      const r = await db.query('SELECT * FROM grading_scales ORDER BY id ASC');
      res.json({scales: r.rows});
    } catch {
      res.status(500).json({error: 'تعذر جلب سلالم الدرجات.'});
    }
  });

  router.post('/grading-scales', auth, requirePermission('exams.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const nameAr = String(req.body?.nameAr ?? '').trim();
      const passPercentage = Number(req.body?.passPercentage ?? 50);
      const rules = Array.isArray(req.body?.rules) ? req.body.rules : [];
      if (!nameAr || rules.length === 0 || passPercentage < 0 || passPercentage > 100) {
        return res.status(400).json({error: 'بيانات سلم الدرجات غير مكتملة.'});
      }
      const inserted = await db.query<{id: number}>(
        `INSERT INTO grading_scales (name_ar, pass_percentage, rules_json, is_default)
         VALUES ($1, $2, $3::jsonb, TRUE) RETURNING *`,
        [nameAr, passPercentage, JSON.stringify(rules)],
      );
      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'create_grading_scale',
        entityType: 'grading_scales',
        entityId: inserted.rows[0].id,
      });
      res.status(201).json({scale: inserted.rows[0]});
    } catch {
      res.status(400).json({error: 'تعذر حفظ سلم الدرجات (ربما الاسم مكرر).'});
    }
  });

  router.get('/exams', auth, requirePermission('exams.view'), async (_req, res) => {
    try {
      const [exams, examSubjects] = await Promise.all([
        db.query(
          `SELECT ex.*, ay.name AS academic_year_name, g.name_ar AS grade_name,
                  gs.name_ar AS scale_name, gs.pass_percentage, gs.rules_json
           FROM examinations ex
           JOIN academic_years ay ON ay.id = ex.academic_year_id
           JOIN grades g ON g.id = ex.grade_id
           JOIN grading_scales gs ON gs.id = ex.grading_scale_id
           ORDER BY ex.exam_date DESC, ex.id DESC`,
        ),
        db.query(
          `SELECT es.*, sub.name_ar AS subject_name
           FROM examination_subjects es
           JOIN subjects sub ON sub.id = es.subject_id
           ORDER BY es.id ASC`,
        ),
      ]);
      res.json({exams: exams.rows, examSubjects: examSubjects.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر جلب الامتحانات.'});
    }
  });

  router.post('/exams', auth, requirePermission('exams.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const academicYearId = Number(req.body?.academicYearId);
      const gradeId = Number(req.body?.gradeId);
      const gradingScaleId = Number(req.body?.gradingScaleId);
      const title = String(req.body?.title ?? '').trim();
      const termName = String(req.body?.termName ?? '').trim();
      const examDate = String(req.body?.examDate ?? getSchoolLocalDateIso());
      const subjects = Array.isArray(req.body?.subjects)
        ? (req.body.subjects as Array<{subjectId: number; maxMark: number; passMark: number}>)
        : [];

      if (!academicYearId || !gradeId || !gradingScaleId || !title || !termName || subjects.length === 0) {
        return res.status(400).json({error: 'يرجى تحديد بيانات الامتحان وسلّم الدرجات والمواد.'});
      }

      const exam = await db.transaction(async (tx) => {
        const ins = await tx.query<{id: number}>(
          `INSERT INTO examinations (academic_year_id, grade_id, grading_scale_id, title, term_name, exam_date, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [academicYearId, gradeId, gradingScaleId, title, termName, examDate, req.actor!.id],
        );
        const examId = ins.rows[0].id;
        for (const sub of subjects) {
          await tx.query(
            `INSERT INTO examination_subjects (examination_id, subject_id, max_mark, pass_mark)
             VALUES ($1, $2, $3, $4)`,
            [examId, sub.subjectId, sub.maxMark, sub.passMark],
          );
        }
        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'create_examination',
          entityType: 'examinations',
          entityId: examId,
          after: {title, gradeId, subjectsCount: subjects.length},
        });
        return ins.rows[0];
      });

      res.status(201).json({exam});
    } catch (err) {
      console.error(err);
      res.status(400).json({error: 'تعذر إنشاء الامتحان.'});
    }
  });

  router.get('/exams/:id/results', auth, requirePermission('exams.view'), async (req, res) => {
    try {
      const examId = Number(req.params.id);
      const exRes = await db.query<{
        id: number;
        academic_year_id: number;
        grade_id: number;
        title: string;
        term_name: string;
        exam_date: string;
        grade_name: string;
        academic_year_name: string;
        pass_percentage: string;
        rules_json: GradingRule[];
      }>(
        `SELECT ex.*, g.name_ar AS grade_name, ay.name AS academic_year_name,
                gs.pass_percentage::text, gs.rules_json
         FROM examinations ex
         JOIN grades g ON g.id = ex.grade_id
         JOIN academic_years ay ON ay.id = ex.academic_year_id
         JOIN grading_scales gs ON gs.id = ex.grading_scale_id
         WHERE ex.id = $1`,
        [examId],
      );
      if (exRes.rows.length === 0) return res.status(404).json({error: 'الامتحان غير موجود.'});
      const exam = exRes.rows[0];

      const [subjects, students, marks] = await Promise.all([
        db.query<{subject_id: number; subject_name: string; max_mark: string; pass_mark: string}>(
          `SELECT es.subject_id, sub.name_ar AS subject_name, es.max_mark::text, es.pass_mark::text
           FROM examination_subjects es JOIN subjects sub ON sub.id = es.subject_id
           WHERE es.examination_id = $1 ORDER BY es.id ASC`,
          [examId],
        ),
        db.query<{id: number; student_code: string; full_name: string}>(
          `SELECT s.id, s.student_code, s.full_name
           FROM enrollments e JOIN students s ON s.id = e.student_id
           WHERE e.academic_year_id = $1 AND e.grade_id = $2 AND e.status = 'active'
           ORDER BY s.full_name ASC`,
          [exam.academic_year_id, exam.grade_id],
        ),
        db.query<{student_id: number; subject_id: number; score: string}>(
          'SELECT student_id, subject_id, score::text FROM student_results WHERE examination_id = $1',
          [examId],
        ),
      ]);

      const markMap = new Map<string, number>();
      for (const m of marks.rows) {
        markMap.set(`${m.student_id}:${m.subject_id}`, Number(m.score));
      }

      const maxTotal = subjects.rows.reduce((acc, s) => acc + Number(s.max_mark), 0);
      const sheet = students.rows.map((stu) => {
        let total = 0;
        let hasAny = false;
        const subjectScores = subjects.rows.map((sub) => {
          const val = markMap.get(`${stu.id}:${sub.subject_id}`);
          if (val !== undefined) {
            total += val;
            hasAny = true;
          }
          return {
            subjectId: sub.subject_id,
            subjectName: sub.subject_name,
            maxMark: Number(sub.max_mark),
            passMark: Number(sub.pass_mark),
            score: val ?? null,
          };
        });
        const percentage = maxTotal > 0 && hasAny ? Math.round((total / maxTotal) * 10000) / 100 : 0;
        const gradeLabel = hasAny ? evaluateGradeLabel(percentage, exam.rules_json) : 'لم تُرصد';
        const passed = hasAny ? percentage >= Number(exam.pass_percentage) : false;

        return {
          studentId: stu.id,
          studentCode: stu.student_code,
          fullName: stu.full_name,
          subjectScores,
          totalScore: total,
          maxTotal,
          percentage,
          gradeLabel,
          passed,
        };
      });

      res.json({exam, subjects: subjects.rows, sheet});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل كشف النتائج.'});
    }
  });

  router.post('/exams/:id/marks', auth, requirePermission('exams.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const examId = Number(req.params.id);
      const requestedClassId = req.body?.classId ? Number(req.body.classId) : null;
      const entries = Array.isArray(req.body?.entries)
        ? (req.body.entries as Array<{studentId: number; subjectId: number; score: number}>)
        : [];
      if (!Number.isInteger(examId) || examId <= 0) {
        return res.status(400).json({error: 'معرف الامتحان غير صالح.'});
      }
      if (entries.length === 0) return res.status(400).json({error: 'لا توجد درجات للحفظ.'});
      if (requestedClassId !== null && (!Number.isInteger(requestedClassId) || requestedClassId <= 0)) {
        return res.status(400).json({error: 'معرف الفصل غير صالح.'});
      }

      const examInfo = await db.query<{id: number; title: string; academic_year_id: number; grade_id: number}>(
        'SELECT id, title, academic_year_id, grade_id FROM examinations WHERE id = $1',
        [examId],
      );
      if (examInfo.rows.length === 0) return res.status(404).json({error: 'الامتحان غير موجود.'});
      const exam = examInfo.rows[0];

      if (requestedClassId !== null) {
        const clsRes = await db.query<{id: number}>(
          'SELECT id FROM classes WHERE id = $1 AND academic_year_id = $2 AND grade_id = $3',
          [requestedClassId, exam.academic_year_id, exam.grade_id],
        );
        if (clsRes.rows.length === 0) {
          return res.status(400).json({error: 'الفصل المحدد غير مرتبط بالعام الدراسي والصف الخاص بهذا الامتحان.'});
        }
      }

      const limits = await db.query<{subject_id: number; max_mark: string}>(
        `SELECT es.subject_id, es.max_mark::text
         FROM examination_subjects es
         JOIN subjects sub ON sub.id = es.subject_id
         WHERE es.examination_id = $1 AND sub.grade_id = $2`,
        [examId, exam.grade_id],
      );
      const maxBySubject = new Map(limits.rows.map((l) => [l.subject_id, Number(l.max_mark)]));

      await db.transaction(async (tx) => {
        const verifiedStudents = new Set<number>();
        const notifiedStudents = new Set<number>();
        for (const e of entries) {
          const studentId = Number(e?.studentId);
          const subjectId = Number(e?.subjectId);
          const score = Number(e?.score);

          if (!Number.isInteger(studentId) || studentId <= 0 || !Number.isInteger(subjectId) || subjectId <= 0) {
            throw new Error('بيانات الطالب أو المادة غير صالحة.');
          }
          const max = maxBySubject.get(subjectId);
          if (max === undefined) throw new Error('المادة غير مرتبطة بهذا الامتحان أو صفه الدراسي.');
          if (!Number.isFinite(score) || score < 0 || score > max) {
            throw new Error(`الدرجة يجب أن تكون بين 0 والدرجة العظمى (${max}).`);
          }

          if (!verifiedStudents.has(studentId)) {
            const enrRes = await tx.query<{id: number; class_id: number | null}>(
              `SELECT e.id, e.class_id
               FROM enrollments e
               JOIN students s ON s.id = e.student_id
               LEFT JOIN classes cl ON cl.id = e.class_id
               WHERE e.student_id = $1
                 AND e.academic_year_id = $2
                 AND e.grade_id = $3
                 AND e.status = 'active'
                 AND s.status = 'active'
                 AND (e.class_id IS NULL OR (cl.academic_year_id = $2 AND cl.grade_id = $3))`,
              [studentId, exam.academic_year_id, exam.grade_id],
            );
            if (enrRes.rows.length === 0) {
              throw new Error(
                `الطالب رقم ${studentId} غير مسجل بصفة نشطة في العام الدراسي والصف المرتبطين بهذا الامتحان.`,
              );
            }
            if (requestedClassId !== null && enrRes.rows[0].class_id !== requestedClassId) {
              throw new Error(
                `الطالب رقم ${studentId} غير مسجل في الفصل المحدد للامتحان.`,
              );
            }
            verifiedStudents.add(studentId);
          }

          await tx.query(
            `INSERT INTO student_results (examination_id, student_id, subject_id, score, entered_by)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (examination_id, student_id, subject_id)
             DO UPDATE SET score = EXCLUDED.score, entered_by = EXCLUDED.entered_by, updated_at = NOW()`,
            [examId, studentId, subjectId, score, req.actor!.id],
          );
          notifiedStudents.add(studentId);
        }

        for (const stuId of notifiedStudents) {
          const gRes = await tx.query<{guardian_id: number}>(
            'SELECT guardian_id FROM student_guardians WHERE student_id = $1',
            [stuId],
          );
          for (const g of gRes.rows) {
            await tx.query(
              `INSERT INTO notifications (recipient_kind, recipient_id, event_type, title, message)
               VALUES ('guardian', $1, 'exam_result_published', $2, $3)`,
              [g.guardian_id, 'صدور نتيجة امتحان', `تم رصد/تحديث درجات ${exam.title}.`],
            );
          }
        }

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'enter_exam_marks',
          entityType: 'examinations',
          entityId: examId,
          after: {entriesCount: entries.length},
        });
      });

      res.json({ok: true});
    } catch (err) {
      res.status(400).json({error: err instanceof Error ? err.message : 'تعذر حفظ الدرجات.'});
    }
  });

  // Announcements
  router.get('/announcements', auth, requireStaff, async (req: AuthenticatedRequest, res) => {
    try {
      const canManage = req.actor!.permissions.includes('announcements.manage');
      const where = canManage ? '' : 'WHERE a.is_active = TRUE';
      const r = await db.query(
        `SELECT a.*, u.full_name AS published_by_name
         FROM announcements a LEFT JOIN users u ON u.id = a.published_by
         ${where}
         ORDER BY a.published_at DESC LIMIT 100`,
      );
      res.json({announcements: r.rows});
    } catch {
      res.status(500).json({error: 'تعذر جلب الإعلانات.'});
    }
  });

  router.post('/announcements', auth, requirePermission('announcements.manage'), async (req: AuthenticatedRequest, res) => {
    try {
      const title = String(req.body?.title ?? '').trim();
      const body = String(req.body?.body ?? '').trim();
      const targetScope = String(req.body?.targetScope ?? 'all');
      const targetId = req.body?.targetId ? Number(req.body.targetId) : null;

      if (title.length < 3 || body.length < 5) {
        return res.status(400).json({error: 'عنوان ومحتوى الإعلان مطلوبان.'});
      }
      if (!['all', 'stage', 'grade', 'class', 'guardian'].includes(targetScope)) {
        return res.status(400).json({error: 'نطاق الإعلان غير صالح.'});
      }

      const ann = await db.transaction(async (tx) => {
        const ins = await tx.query<{id: number}>(
          `INSERT INTO announcements (title, body, target_scope, target_id, is_active, published_by)
           VALUES ($1, $2, $3, $4, TRUE, $5) RETURNING *`,
          [title, body, targetScope, targetId, req.actor!.id],
        );

        let guardianIds: number[] = [];
        if (targetScope === 'all') {
          const g = await tx.query<{id: number}>('SELECT id FROM guardians WHERE is_active = TRUE');
          guardianIds = g.rows.map((x) => x.id);
        } else if (targetScope === 'guardian' && targetId) {
          guardianIds = [targetId];
        } else if (targetScope === 'stage' && targetId) {
          const g = await tx.query<{guardian_id: number}>(
            `SELECT DISTINCT sg.guardian_id FROM enrollments e
             JOIN student_guardians sg ON sg.student_id = e.student_id
             WHERE e.stage_id = $1 AND e.status = 'active'`,
            [targetId],
          );
          guardianIds = g.rows.map((x) => x.guardian_id);
        } else if (targetScope === 'grade' && targetId) {
          const g = await tx.query<{guardian_id: number}>(
            `SELECT DISTINCT sg.guardian_id FROM enrollments e
             JOIN student_guardians sg ON sg.student_id = e.student_id
             WHERE e.grade_id = $1 AND e.status = 'active'`,
            [targetId],
          );
          guardianIds = g.rows.map((x) => x.guardian_id);
        } else if (targetScope === 'class' && targetId) {
          const g = await tx.query<{guardian_id: number}>(
            `SELECT DISTINCT sg.guardian_id FROM enrollments e
             JOIN student_guardians sg ON sg.student_id = e.student_id
             WHERE e.class_id = $1 AND e.status = 'active'`,
            [targetId],
          );
          guardianIds = g.rows.map((x) => x.guardian_id);
        }

        for (const gid of guardianIds) {
          await tx.query(
            `INSERT INTO notifications (recipient_kind, recipient_id, event_type, title, message)
             VALUES ('guardian', $1, 'new_announcement', $2, $3)`,
            [gid, `إعلان: ${title}`, body.slice(0, 160)],
          );
        }

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'publish_announcement',
          entityType: 'announcements',
          entityId: ins.rows[0].id,
          after: {title, targetScope, targetId, notifiedCount: guardianIds.length},
        });
        return ins.rows[0];
      });

      res.status(201).json({announcement: ann});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر نشر الإعلان.'});
    }
  });

  router.get('/notifications', auth, requirePasswordChanged, async (req: AuthenticatedRequest, res) => {
    try {
      const r = await db.query(
        `SELECT * FROM notifications
         WHERE recipient_kind = $1 AND recipient_id = $2
         ORDER BY id DESC LIMIT 50`,
        [req.actor!.kind, req.actor!.id],
      );
      res.json({notifications: r.rows});
    } catch {
      res.status(500).json({error: 'تعذر جلب الإشعارات.'});
    }
  });

  router.post('/notifications/:id/read', auth, requirePasswordChanged, async (req: AuthenticatedRequest, res) => {
    try {
      await db.query(
        `UPDATE notifications SET is_read = TRUE
         WHERE id = $1 AND recipient_kind = $2 AND recipient_id = $3`,
        [Number(req.params.id), req.actor!.kind, req.actor!.id],
      );
      res.json({ok: true});
    } catch {
      res.status(400).json({error: 'تعذر تحديث الإشعار.'});
    }
  });

  return router;
}
