import type {DbClient} from '../db/client.ts';

export class RouteError extends Error {
  status: number;
  statusCode: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
    this.statusCode = status;
  }
}

export function parseOptionalPositiveId(raw: unknown): {ok: true; value: number | null} | {ok: false} {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return {ok: true, value: null};
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    return {ok: false};
  }
  return {ok: true, value: num};
}

export function parsePositiveInt(raw: unknown): number | null {
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export async function validateAcademicPlacement(
  tx: DbClient,
  params: {
    academicYearId: number;
    countryCode: string;
    stageId: number;
    gradeId: number;
    classId: number | null;
  },
): Promise<void> {
  if (
    !Number.isInteger(params.academicYearId) ||
    params.academicYearId <= 0 ||
    !Number.isInteger(params.stageId) ||
    params.stageId <= 0 ||
    !Number.isInteger(params.gradeId) ||
    params.gradeId <= 0 ||
    (params.classId !== null && (!Number.isInteger(params.classId) || params.classId <= 0))
  ) {
    throw new RouteError('معرفات العام الدراسي أو المرحلة أو الصف أو الشعبة غير صالحة.', 400);
  }

  const countryRes = await tx.query<{code: string; is_active: boolean}>(
    'SELECT code, is_active FROM countries WHERE code = $1',
    [params.countryCode],
  );
  if (countryRes.rows.length === 0) {
    throw new RouteError('الدولة المحددة غير موجودة.', 404);
  }
  if (!countryRes.rows[0].is_active) {
    throw new RouteError('الدولة المحددة غير مفعلة للتسجيل حالياً.', 400);
  }

  const stageRes = await tx.query<{id: number}>('SELECT id FROM educational_stages WHERE id = $1', [params.stageId]);
  if (stageRes.rows.length === 0) {
    throw new RouteError('المرحلة التعليمية المحددة غير موجودة.', 404);
  }

  const gradeRes = await tx.query<{
    id: number;
    stage_id: number;
    is_active: boolean;
    curriculum_note: string | null;
  }>('SELECT id, stage_id, is_active, curriculum_note FROM grades WHERE id = $1', [params.gradeId]);
  if (gradeRes.rows.length === 0) {
    throw new RouteError('الصف الدراسي المحدد غير موجود.', 404);
  }
  const grade = gradeRes.rows[0];
  if (grade.stage_id !== params.stageId) {
    throw new RouteError('الصف الدراسي المحدد لا ينتمي إلى المرحلة التعليمية المختارة.', 400);
  }
  if (!grade.is_active) {
    throw new RouteError('الصف الدراسي المحدد غير مفعل ولا يمكن التسجيل أو التجديد فيه.', 400);
  }
  if (!grade.curriculum_note || grade.curriculum_note.trim().length === 0) {
    throw new RouteError('الصف الدراسي المحدد لا يملك منهجاً معتمداً.', 400);
  }

  if (params.classId !== null) {
    const classRes = await tx.query<{id: number; academic_year_id: number; grade_id: number}>(
      'SELECT id, academic_year_id, grade_id FROM classes WHERE id = $1',
      [params.classId],
    );
    if (classRes.rows.length === 0) {
      throw new RouteError('الشعبة/الفصل المحدد غير موجود.', 404);
    }
    const cls = classRes.rows[0];
    if (cls.academic_year_id !== params.academicYearId || cls.grade_id !== params.gradeId) {
      throw new RouteError('الشعبة/الفصل المحدد لا يتبع للعام الدراسي أو الصف الدراسي المختار.', 400);
    }
  }
}
