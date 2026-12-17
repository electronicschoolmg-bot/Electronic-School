export function parseCsv(csvText: string): string[][] {
  const cleaned = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentField += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField.trim());
      currentField = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentField.trim());
      if (currentRow.some((c) => c.length > 0)) rows.push(currentRow);
      currentRow = [];
      currentField = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentField.trim());
      if (currentRow.some((c) => c.length > 0)) rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField.trim());
    if (currentRow.some((c) => c.length > 0)) rows.push(currentRow);
  }
  return rows;
}

export function toUtf8BomCsv(headers: string[], rows: Array<Array<string | number | boolean | null | undefined>>): string {
  const escape = (val: string | number | boolean | null | undefined): string => {
    const s = val === null || val === undefined ? '' : String(val);
    if (/[",\n\r]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const lines = [headers.map(escape).join(',')];
  for (const row of rows) {
    lines.push(row.map(escape).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

export interface StudentCsvPreviewRow {
  rowNumber: number;
  fullName: string;
  gender: 'male' | 'female';
  countryCode: string;
  stageCode: string;
  gradeNumber: number;
  classId: number | null;
  classLabel: string | null;
  guardianName: string;
  guardianPhone: string;
  relation: string;
  isOrphan: boolean;
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export function validateStudentImportRows(params: {
  csvText: string;
  validCountryCodes: Set<string>;
  validStageGrades?: Set<string>;
  stageGradeToIds?: Map<string, {stageId: number; gradeId: number}>;
  validClassesById?: Map<number, {gradeId: number; nameAr: string}>;
  validClassesByGradeAndName?: Map<string, number>;
  validFeePlanCountries?: Set<string>;
  existingStudentNamesWithGuardianPhone: Set<string>;
}): {
  rows: StudentCsvPreviewRow[];
  validCount: number;
  errorCount: number;
  headerErrors: string[];
} {
  const parsed = parseCsv(params.csvText);
  if (parsed.length < 2) {
    return {
      rows: [],
      validCount: 0,
      errorCount: 1,
      headerErrors: ['ملف CSV فارغ أو لا يحتوي على صفوف بيانات بعد الترويسة.'],
    };
  }

  const header = parsed[0].map((h) => h.trim().toLowerCase());
  const requiredCols = ['full_name', 'gender', 'country_code', 'stage_code', 'grade_number', 'guardian_name', 'guardian_phone'];
  const missingCols = requiredCols.filter((c) => !header.includes(c));
  if (missingCols.length > 0) {
    return {
      rows: [],
      validCount: 0,
      errorCount: missingCols.length,
      headerErrors: [`أعمدة مطلوبة مفقودة: ${missingCols.join(', ')}`],
    };
  }

  const idx = (col: string) => header.indexOf(col);
  const seenKeys = new Set<string>();
  const rows: StudentCsvPreviewRow[] = [];

  for (let i = 1; i < parsed.length; i++) {
    const r = parsed[i];
    const errors: string[] = [];
    const warnings: string[] = [];

    const fullName = (r[idx('full_name')] ?? '').trim();
    const genderRaw = (r[idx('gender')] ?? '').trim().toLowerCase();
    const countryCode = (r[idx('country_code')] ?? '').trim().toUpperCase();
    const stageCode = (r[idx('stage_code')] ?? '').trim().toLowerCase();
    const gradeNumber = Number(r[idx('grade_number')] ?? '');
    const guardianName = (r[idx('guardian_name')] ?? '').trim();
    const guardianPhone = (r[idx('guardian_phone')] ?? '').replace(/\s+/g, '');
    const relationIdx = idx('relation');
    const relation = relationIdx >= 0 ? (r[relationIdx] ?? 'ولي أمر').trim() || 'ولي أمر' : 'ولي أمر';
    const orphanIdx = idx('is_orphan');
    const isOrphanRaw = orphanIdx >= 0 ? (r[orphanIdx] ?? '').trim().toLowerCase() : 'false';
    const isOrphan = ['true', '1', 'yes', 'نعم'].includes(isOrphanRaw);
    const classIdIdx = idx('class_id');
    const classNameIdx = idx('class_name');
    const rawClassId = classIdIdx >= 0 ? (r[classIdIdx] ?? '').trim() : '';
    const rawClassName = classNameIdx >= 0 ? (r[classNameIdx] ?? '').trim() : '';

    if (fullName.length < 3) errors.push('اسم الطالب الكامل مطلوب (3 أحرف على الأقل).');
    const gender: 'male' | 'female' =
      genderRaw === 'male' || genderRaw === 'ذكر'
        ? 'male'
        : genderRaw === 'female' || genderRaw === 'أنثى'
          ? 'female'
          : (errors.push('الجنس يجب أن يكون male/female أو ذكر/أنثى.'), 'male');

    if (!params.validCountryCodes.has(countryCode)) {
      errors.push(`رمز دولة غير معتمد أو غير مفعل: ${countryCode || 'فارغ'}`);
    } else if (params.validFeePlanCountries && !params.validFeePlanCountries.has(countryCode)) {
      errors.push(`لا توجد خطة رسوم مفعلة لدولة التسجيل (${countryCode}) في العام الدراسي المحدد.`);
    }

    const validStage = ['primary', 'middle', 'secondary'].includes(stageCode);
    if (!validStage) {
      errors.push(`رمز المرحلة غير صالح (primary/middle/secondary): ${stageCode || 'فارغ'}`);
    }

    let resolvedGradeId: number | null = null;
    if (!Number.isInteger(gradeNumber) || gradeNumber < 1 || gradeNumber > 6) {
      errors.push(`رقم الصف غير صالح: ${r[idx('grade_number')] ?? ''}`);
    } else if (validStage) {
      const sgKey = `${stageCode}:${gradeNumber}`;
      if (params.validStageGrades && !params.validStageGrades.has(sgKey)) {
        errors.push('الصف الدراسي المحدد غير مفعل أو لا يملك منهجاً معتمداً أو لا يتبع المرحلة المحددة.');
      } else {
        resolvedGradeId = params.stageGradeToIds?.get(sgKey)?.gradeId ?? null;
      }
    }

    let resolvedClassId: number | null = null;
    let resolvedClassLabel: string | null = rawClassName || rawClassId || null;
    if (rawClassId !== '' || rawClassName !== '') {
      if (!resolvedGradeId || !params.validClassesById || !params.validClassesByGradeAndName) {
        if (rawClassId !== '' && (!/^\d+$/.test(rawClassId) || Number(rawClassId) <= 0)) {
          errors.push(`معرف الفصل غير صالح: ${rawClassId}`);
        } else if (params.validClassesById || params.validClassesByGradeAndName) {
          errors.push('تعذر مطابقة الفصل/الشعبة لعدم صلاحية الصف أو العام الدراسي.');
        }
      } else if (rawClassId !== '') {
        if (!/^\d+$/.test(rawClassId) || Number(rawClassId) <= 0) {
          errors.push(`معرف الفصل غير صالح: ${rawClassId}`);
        } else {
          const cid = Number(rawClassId);
          const cls = params.validClassesById.get(cid);
          if (!cls || cls.gradeId !== resolvedGradeId) {
            errors.push('الشعبة/الفصل المحدد غير موجود في العام الدراسي أو لا ينتمي للصف المحدد.');
          } else if (rawClassName !== '' && cls.nameAr !== rawClassName) {
            errors.push('اسم الفصل لا يطابق معرف الفصل المحدد.');
          } else {
            resolvedClassId = cid;
            resolvedClassLabel = cls.nameAr;
          }
        }
      } else if (rawClassName !== '') {
        const mappedId = params.validClassesByGradeAndName.get(`${resolvedGradeId}::${rawClassName}`);
        if (!mappedId) {
          errors.push(`الشعبة/الفصل (${rawClassName}) غير موجودة في العام الدراسي للصف المحدد.`);
        } else {
          resolvedClassId = mappedId;
          resolvedClassLabel = rawClassName;
        }
      }
    }

    if (guardianName.length < 3) errors.push('اسم ولي الأمر مطلوب.');
    if (!/^\+?\d{8,15}$/.test(guardianPhone)) {
      errors.push('رقم هاتف ولي الأمر غير صالح (8 إلى 15 رقماً).');
    }

    const dedupKey = `${fullName.toLowerCase()}::${guardianPhone}`;
    if (seenKeys.has(dedupKey)) {
      errors.push('صف مكرر داخل ملف الاستيراد نفسه.');
    }
    seenKeys.add(dedupKey);

    if (params.existingStudentNamesWithGuardianPhone.has(dedupKey)) {
      errors.push('الطالب مسجل مسبقاً مع ولي الأمر نفسه في قاعدة البيانات.');
    }

    rows.push({
      rowNumber: i + 1,
      fullName,
      gender,
      countryCode,
      stageCode,
      gradeNumber,
      classId: resolvedClassId,
      classLabel: resolvedClassLabel,
      guardianName,
      guardianPhone,
      relation,
      isOrphan,
      valid: errors.length === 0,
      errors,
      warnings,
    });
  }

  return {
    rows,
    validCount: rows.filter((r) => r.valid).length,
    errorCount: rows.filter((r) => !r.valid).length,
    headerErrors: [],
  };
}
