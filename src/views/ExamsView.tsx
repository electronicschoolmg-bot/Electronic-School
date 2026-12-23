import {
  Award,
  ChevronDown,
  ChevronUp,
  Loader2,
  Lock,
  Plus,
  Printer,
  Save,
  Search,
  Settings2,
  X,
} from 'lucide-react';
import {type FormEvent, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {AlertBanner} from '../components/ui/AlertBanner';
import {ConfirmDialog} from '../components/ui/ConfirmDialog';
import {Field} from '../components/ui/Field';
import {apiRequest} from '../lib/api';
import {formatDateAr, getLocalDateIso} from '../lib/format';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

interface ExamsViewProps {
  actor: SessionActor;
}

interface ParsedScaleRules {
  validRules: Array<{label: string; minPercentage: number}>;
  invalidLines: Array<{lineNumber: number; text: string}>;
}

function parseScaleRulesText(text: string): ParsedScaleRules {
  const validRules: Array<{label: string; minPercentage: number}> = [];
  const invalidLines: Array<{lineNumber: number; text: string}> = [];

  const lines = text.split('\n');
  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line) return;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      invalidLines.push({lineNumber: idx + 1, text: line});
      return;
    }
    const label = line.slice(0, colonIdx).trim();
    const pctStr = line.slice(colonIdx + 1).trim();
    const pct = Number(pctStr);
    if (!label || !pctStr || !Number.isFinite(pct) || pct < 0 || pct > 100) {
      invalidLines.push({lineNumber: idx + 1, text: line});
      return;
    }
    validRules.push({label, minPercentage: pct});
  });

  return {validRules, invalidLines};
}

function scoreKey(studentId: number, subjectId: number): string {
  return `${studentId}:${subjectId}`;
}

function validateScoreValue(rawValue: string, maxMark: number, hasBadInput: boolean): string | null {
  if (hasBadInput) {
    return 'أدخل رقماً صحيحاً أو عشرياً صالحاً.';
  }
  const trimmed = rawValue.trim();
  if (trimmed === '') {
    return null; // Empty means "لم تُرصد"
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return 'قيمة الدرجة غير صالحة.';
  }
  if (num < 0) {
    return 'لا يمكن أن تكون الدرجة سالبة.';
  }
  if (num > maxMark) {
    return `الدرجة تتجاوز العظمى (${maxMark}).`;
  }
  return null;
}

function gradeBadgeClasses(gradeLabel: string, passed: boolean): string {
  if (gradeLabel === 'لم تُرصد') {
    return 'border-slate-200 bg-slate-100 text-slate-600';
  }
  if (passed) {
    return 'border-emerald-200 bg-emerald-50 text-emerald-800';
  }
  return 'border-rose-200 bg-rose-50 text-rose-700';
}

export function ExamsView({actor}: ExamsViewProps) {
  const [academic, setAcademic] = useState<any | null>(null);
  const [scales, setScales] = useState<any[]>([]);
  const [exams, setExams] = useState<any[]>([]);
  const [loadingBase, setLoadingBase] = useState(true);
  const [selectedExamId, setSelectedExamId] = useState<number | null>(null);
  const [resultsData, setResultsData] = useState<any | null>(null);
  const [loadingResults, setLoadingResults] = useState(false);
  const [scoreInputs, setScoreInputs] = useState<Record<string, string>>({});
  const [initialScoreInputs, setInitialScoreInputs] = useState<Record<string, string>>({});
  const [badInputKeys, setBadInputKeys] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [setupOpen, setSetupOpen] = useState(false);
  const [message, setMessage] = useState<{type: 'ok' | 'err' | 'warn' | 'info'; text: string} | null>(null);
  const [busyAction, setBusyAction] = useState<'scale' | 'exam' | 'marks' | null>(null);
  const [confirmSaveOpen, setConfirmSaveOpen] = useState(false);
  const [confirmSaveError, setConfirmSaveError] = useState<string | null>(null);
  const [pendingExamId, setPendingExamId] = useState<number | null | undefined>(undefined);

  const resultsReqIdRef = useRef(0);

  // Grading scale form (never hardcoded pass mark or grade labels!)
  const [scaleForm, setScaleForm] = useState({
    nameAr: '',
    passPercentage: '50',
    rulesText: 'ممتاز:90\nجيد جداً:80\nجيد:65\nمقبول:50',
  });

  // Create exam form
  const [examForm, setExamForm] = useState({
    academicYearId: '',
    gradeId: '',
    gradingScaleId: '',
    title: '',
    termName: 'الفصل الدراسي الأول',
    examDate: getLocalDateIso(),
  });
  const [selectedSubjectIds, setSelectedSubjectIds] = useState<number[]>([]);

  const canManage = actor.permissions.includes('exams.manage');
  const isBusy = busyAction !== null;

  const academicYears: any[] = useMemo(() => academic?.academicYears ?? [], [academic]);

  const parsedScaleRules = useMemo(() => parseScaleRulesText(scaleForm.rulesText), [scaleForm.rulesText]);

  const loadBase = useCallback(async (keepExamId?: number | null) => {
    setLoadingBase(true);
    try {
      const [ov, scRes, exRes] = await Promise.all([
        apiRequest('/api/academic/overview'),
        apiRequest<{scales: any[]}>('/api/ops/grading-scales'),
        apiRequest<{exams: any[]}>('/api/ops/exams'),
      ]);
      setAcademic(ov);
      setScales(scRes.scales ?? []);
      const loadedExams: any[] = exRes.exams ?? [];
      setExams(loadedExams);
      const years: any[] = ov.academicYears ?? [];
      const activeYear = years.find((y) => y.is_active) ?? years.find((y) => !y.is_closed) ?? years[0];
      setExamForm((p) => ({
        ...p,
        academicYearId: p.academicYearId || String(activeYear?.id ?? ''),
        gradeId: p.gradeId || String(ov.grades?.[0]?.id ?? ''),
        gradingScaleId: p.gradingScaleId || String(scRes.scales?.[0]?.id ?? ''),
      }));
      setSelectedExamId((prev) => {
        if (keepExamId !== undefined) return keepExamId;
        if (prev && loadedExams.some((ex) => ex.id === prev)) return prev;
        return loadedExams.length > 0 ? loadedExams[0].id : null;
      });
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل بيانات الامتحانات.')});
    } finally {
      setLoadingBase(false);
    }
  }, []);

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  const loadResults = useCallback(async (examId: number | null) => {
    const reqId = ++resultsReqIdRef.current;
    if (!examId) {
      setResultsData(null);
      setScoreInputs({});
      setInitialScoreInputs({});
      setBadInputKeys({});
      setLoadingResults(false);
      return;
    }
    setLoadingResults(true);
    try {
      const res = await apiRequest(`/api/ops/exams/${examId}/results`);
      if (reqId !== resultsReqIdRef.current) return;
      setResultsData(res);
      const map: Record<string, string> = {};
      for (const row of res.sheet ?? []) {
        for (const sub of row.subjectScores ?? []) {
          if (sub.score !== null && sub.score !== undefined) {
            map[scoreKey(row.studentId, sub.subjectId)] = String(sub.score);
          }
        }
      }
      setScoreInputs(map);
      setInitialScoreInputs({...map});
      setBadInputKeys({});
    } catch (err) {
      if (reqId !== resultsReqIdRef.current) return;
      setResultsData(null);
      setScoreInputs({});
      setInitialScoreInputs({});
      setBadInputKeys({});
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل كشف النتائج.')});
    } finally {
      if (reqId === resultsReqIdRef.current) {
        setLoadingResults(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadResults(selectedExamId);
  }, [selectedExamId, loadResults]);

  const selectedExam = useMemo(
    () => resultsData?.exam ?? exams.find((ex) => ex.id === selectedExamId) ?? null,
    [resultsData, exams, selectedExamId],
  );

  const selectedExamYear = useMemo(() => {
    if (!selectedExam) return null;
    return academicYears.find((y) => String(y.id) === String(selectedExam.academic_year_id)) ?? null;
  }, [academicYears, selectedExam]);

  const isYearClosed = Boolean(selectedExamYear?.is_closed);
  const selectedExamYearName = selectedExam?.academic_year_name ?? selectedExamYear?.name ?? '';

  const sheet: any[] = useMemo(() => resultsData?.sheet ?? [], [resultsData]);
  const subjects: any[] = useMemo(() => resultsData?.subjects ?? [], [resultsData]);

  const filteredSheet = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sheet;
    return sheet.filter((row) => {
      const name = String(row.fullName ?? '').toLowerCase();
      const code = String(row.studentCode ?? '').toLowerCase();
      return name.includes(q) || code.includes(q);
    });
  }, [sheet, searchQuery]);

  const validationErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    for (const row of sheet) {
      for (const sub of row.subjectScores ?? []) {
        const key = scoreKey(row.studentId, sub.subjectId);
        const err = validateScoreValue(scoreInputs[key] ?? '', Number(sub.maxMark), Boolean(badInputKeys[key]));
        if (err) errors[key] = err;
      }
    }
    return errors;
  }, [sheet, scoreInputs, badInputKeys]);

  const invalidCount = Object.keys(validationErrors).length;

  const isDirty = useMemo(() => {
    if (loadingResults || !resultsData || sheet.length === 0) return false;
    for (const row of sheet) {
      for (const sub of row.subjectScores ?? []) {
        const key = scoreKey(row.studentId, sub.subjectId);
        if (badInputKeys[key]) return true;
        const cur = (scoreInputs[key] ?? '').trim();
        const init = (initialScoreInputs[key] ?? '').trim();
        if (cur !== init) return true;
      }
    }
    return false;
  }, [loadingResults, resultsData, sheet, scoreInputs, initialScoreInputs, badInputKeys]);

  const marksStats = useMemo(() => {
    const entries: Array<{studentId: number; subjectId: number; score: number}> = [];
    const studentsWithScores = new Set<number>();
    for (const row of sheet) {
      for (const sub of row.subjectScores ?? []) {
        const key = scoreKey(row.studentId, sub.subjectId);
        const raw = (scoreInputs[key] ?? '').trim();
        if (raw !== '' && !validationErrors[key]) {
          const num = Number(raw);
          if (Number.isFinite(num)) {
            entries.push({studentId: row.studentId, subjectId: sub.subjectId, score: num});
            studentsWithScores.add(row.studentId);
          }
        }
      }
    }
    return {
      entries,
      studentsWithScoresCount: studentsWithScores.size,
      entriesCount: entries.length,
    };
  }, [sheet, scoreInputs, validationErrors]);

  const canEditScores = canManage && !isYearClosed && !loadingResults && !isBusy;
  const canOpenSave =
    canManage &&
    !isYearClosed &&
    !loadingBase &&
    !loadingResults &&
    !isBusy &&
    Boolean(resultsData) &&
    sheet.length > 0 &&
    invalidCount === 0 &&
    marksStats.entriesCount > 0;

  const applyExamSwitch = (nextExamId: number | null) => {
    setMessage(null);
    setConfirmSaveError(null);
    setSearchQuery('');
    setSelectedExamId(nextExamId);
  };

  const requestExamSwitch = (nextExamId: number | null) => {
    if (nextExamId === selectedExamId) return;
    if (isDirty) {
      setPendingExamId(nextExamId);
      return;
    }
    applyExamSwitch(nextExamId);
  };

  const handleScoreChange = (key: string, value: string, badInput: boolean) => {
    setScoreInputs((prev) => ({...prev, [key]: value}));
    setBadInputKeys((prev) => {
      if (badInput) return {...prev, [key]: true};
      if (!prev[key]) return prev;
      const next = {...prev};
      delete next[key];
      return next;
    });
  };

  const handleCreateScale = async (e: FormEvent) => {
    e.preventDefault();
    if (isBusy) return;
    if (parsedScaleRules.invalidLines.length > 0) {
      setMessage({
        type: 'err',
        text: `توجد أسطر غير صالحة في سلم التقديرات (السطر: ${parsedScaleRules.invalidLines.map((l) => l.lineNumber).join('، ')}). صحّحها بصيغة «التقدير:الحد الأدنى» بين 0 و100.`,
      });
      return;
    }
    if (parsedScaleRules.validRules.length === 0) {
      setMessage({type: 'err', text: 'أضف تقديراً واحداً على الأقل في سلم التقديرات.'});
      return;
    }

    setBusyAction('scale');
    setMessage(null);
    try {
      await apiRequest('/api/ops/grading-scales', {
        method: 'POST',
        body: {
          nameAr: scaleForm.nameAr,
          passPercentage: Number(scaleForm.passPercentage),
          rules: parsedScaleRules.validRules,
        },
      });
      setScaleForm((p) => ({...p, nameAr: ''}));
      setMessage({type: 'ok', text: 'تم حفظ سلم الدرجات المعتمد بنجاح.'});
      await loadBase();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر حفظ سلم الدرجات.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateExam = async (e: FormEvent) => {
    e.preventDefault();
    if (isBusy) return;
    if (!examForm.academicYearId) {
      setMessage({type: 'err', text: 'يرجى اختيار السنة الدراسية للامتحان.'});
      return;
    }
    const gradeSubjects = (academic?.subjects ?? []).filter(
      (s: any) => String(s.grade_id) === String(examForm.gradeId) && selectedSubjectIds.includes(s.id),
    );
    if (gradeSubjects.length === 0) {
      setMessage({type: 'err', text: 'اختر مادة واحدة على الأقل لهذا الامتحان.'});
      return;
    }
    setBusyAction('exam');
    setMessage(null);
    try {
      const res = await apiRequest<{exam: {id: number}}>('/api/ops/exams', {
        method: 'POST',
        body: {
          academicYearId: Number(examForm.academicYearId),
          gradeId: Number(examForm.gradeId),
          gradingScaleId: Number(examForm.gradingScaleId),
          title: examForm.title,
          termName: examForm.termName,
          examDate: examForm.examDate,
          subjects: gradeSubjects.map((s: any) => ({
            subjectId: s.id,
            maxMark: Number(s.max_mark),
            passMark: Number(s.pass_mark),
          })),
        },
      });
      setExamForm((p) => ({...p, title: ''}));
      setSelectedSubjectIds([]);
      setSearchQuery('');
      setSetupOpen(false);
      setMessage({type: 'ok', text: 'تم إنشاء الامتحان وربطه بسلم الدرجات.'});
      await loadBase(res.exam.id);
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر إنشاء الامتحان.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenSaveConfirm = () => {
    if (!resultsData || !selectedExamId || isYearClosed || isBusy) return;
    if (invalidCount > 0) {
      setMessage({
        type: 'err',
        text: `توجد ${invalidCount} درجة غير صالحة. صحّح الحقول المظللة بالأحمر قبل الحفظ.`,
      });
      return;
    }
    if (marksStats.entriesCount === 0) {
      setMessage({type: 'err', text: 'يرجى إدخال درجة واحدة على الأقل قبل الحفظ.'});
      return;
    }
    setConfirmSaveError(null);
    setConfirmSaveOpen(true);
  };

  const handleConfirmSaveMarks = async () => {
    if (!resultsData || !selectedExamId || isYearClosed || invalidCount > 0 || marksStats.entriesCount === 0) return;
    setBusyAction('marks');
    setConfirmSaveError(null);
    setMessage(null);
    try {
      await apiRequest(`/api/ops/exams/${selectedExamId}/marks`, {
        method: 'POST',
        body: {entries: marksStats.entries},
      });
      setConfirmSaveOpen(false);
      setMessage({
        type: 'ok',
        text: `تم حفظ الدرجات (${marksStats.studentsWithScoresCount} طالب) وإشعار أولياء الأمور المسجلين.`,
      });
      await loadResults(selectedExamId);
    } catch (err) {
      setConfirmSaveError(toUserFriendlyErrorMessage(err, 'تعذر حفظ الدرجات.'));
    } finally {
      setBusyAction(null);
    }
  };

  const gradeSubjectsForNewExam = (academic?.subjects ?? []).filter(
    (s: any) => String(s.grade_id) === String(examForm.gradeId),
  );

  const examContextLabel = selectedExam
    ? `${selectedExam.title} — ${selectedExam.grade_name}${selectedExamYearName ? ` • ${selectedExamYearName}` : ''} • ${formatDateAr(selectedExam.exam_date)}`
    : '';

  const confirmSaveDescription = useMemo(() => {
    if (!selectedExam) return '';
    return `الامتحان: ${selectedExam.title} • الصف: ${selectedExam.grade_name}${selectedExamYearName ? ` • السنة: ${selectedExamYearName}` : ''}. عدد الطلاب المشمولين بالحفظ: ${marksStats.studentsWithScoresCount} من أصل ${sheet.length} طالب • عدد المواد: ${subjects.length} • إجمالي الدرجات المرسلة: ${marksStats.entriesCount}. تنبيه: يُرسل الحفظ إشعاراً لولي أمر كل طالب له درجة في هذا الحفظ، حتى لو لم تتغيّر درجته.`;
  }, [selectedExam, selectedExamYearName, marksStats, sheet.length, subjects.length]);

  const scaleWarningText =
    parsedScaleRules.invalidLines.length > 0
      ? `تحذير: توجد أسطر غير صالحة سيتم منع حفظها (السطر: ${parsedScaleRules.invalidLines.map((l) => `${l.lineNumber} «${l.text}»`).join('، ')}). الصيغة المطلوبة: التقدير:الحد الأدنى (0–100).`
      : null;

  return (
    <div className="space-y-5">
      {message && (
        <AlertBanner
          type={message.type}
          message={message.text}
          onClose={() => setMessage(null)}
          className="no-print"
        />
      )}

      {/* Results Sheet & Marks Entry (Default Primary Section) */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
        {/* Print-only header */}
        {selectedExam && (
          <div className="hidden border-b border-slate-300 pb-3 mb-4 print:block">
            <h2 className="font-display text-lg font-bold text-slate-900">كشف درجات الامتحان</h2>
            <p className="mt-1 text-xs text-slate-700">
              {selectedExam.title} — {selectedExam.term_name} — {selectedExam.grade_name}
              {selectedExamYearName ? ` — السنة الدراسية: ${selectedExamYearName}` : ''} — التاريخ:{' '}
              {formatDateAr(selectedExam.exam_date)}
            </p>
          </div>
        )}

        <div className="no-print mb-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Award className="h-5 w-5 shrink-0 text-teal-800" />
              <h2 className="font-display text-base font-bold text-slate-900">رصد الدرجات وكشف النتائج</h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {isDirty && !isYearClosed && (
                <span className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-900">
                  توجد تعديلات غير محفوظة
                </span>
              )}
              {resultsData && (
                <button
                  type="button"
                  disabled={loadingResults}
                  onClick={() => window.print()}
                  className={buttonClasses('secondary', 'sm')}
                >
                  <Printer className="h-4 w-4" />
                  <span>طباعة كشف النتائج</span>
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="الامتحان المختار" htmlFor="exam-results-select">
              <select
                id="exam-results-select"
                value={selectedExamId ?? ''}
                disabled={loadingBase || isBusy}
                onChange={(e) => requestExamSwitch(Number(e.target.value) || null)}
                className={inputClasses(false)}
              >
                {loadingBase ? (
                  <option value="">جارٍ تحميل الامتحانات...</option>
                ) : exams.length === 0 ? (
                  <option value="">لا توجد امتحانات مسجلة</option>
                ) : (
                  <>
                    <option value="">اختر امتحاناً...</option>
                    {exams.map((ex) => {
                      const exYear = academicYears.find((y) => String(y.id) === String(ex.academic_year_id));
                      const closedTag = exYear?.is_closed ? ' • مغلقة' : '';
                      return (
                        <option key={ex.id} value={ex.id}>
                          {ex.title} — {ex.grade_name}
                          {ex.academic_year_name ? ` — ${ex.academic_year_name}${closedTag}` : ''} (
                          {formatDateAr(ex.exam_date)})
                        </option>
                      );
                    })}
                  </>
                )}
              </select>
            </Field>

            {resultsData && sheet.length > 0 && (
              <Field label="بحث عن طالب (بالاسم أو الرقم التعريفي)" htmlFor="exam-student-search">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    id="exam-student-search"
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="اكتب اسم الطالب أو رمزه..."
                    className={inputClasses(false, 'pr-9 pl-9')}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label="مسح البحث"
                      className="absolute top-1/2 left-2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </Field>
            )}
          </div>
        </div>

        {isYearClosed && selectedExam && (
          <AlertBanner
            type="warn"
            className="no-print mb-4"
            message={`السنة الدراسية «${selectedExamYearName}» مغلقة؛ تم تعطيل تعديل الدرجات والحفظ في الواجهة لحماية سجلاتها، مع بقاء العرض والطباعة متاحَين.`}
          />
        )}

        {loadingBase || loadingResults ? (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-col items-center justify-center gap-2 py-12 text-sm text-slate-600"
          >
            <Loader2 className="h-6 w-6 animate-spin text-teal-800" />
            <span>{loadingBase ? 'جارٍ تحميل بيانات الامتحانات...' : 'جارٍ تحميل كشف الدرجات والطلاب...'}</span>
          </div>
        ) : !resultsData ? (
          <div className="space-y-3 py-8 text-center text-sm text-slate-500">
            <p>
              {exams.length === 0
                ? 'لا توجد امتحانات مسجلة بعد.'
                : 'اختر امتحاناً لعرض كشف الدرجات ورصد النتائج.'}
            </p>
            {canManage && exams.length === 0 && (
              <button
                type="button"
                onClick={() => setSetupOpen(true)}
                className={buttonClasses('outlinePrimary', 'sm')}
              >
                <Settings2 className="h-4 w-4" />
                <span>فتح إعداد الامتحانات وسلم التقديرات</span>
              </button>
            )}
          </div>
        ) : sheet.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-500">لا يوجد طلاب مسجلون في صف هذا الامتحان.</p>
        ) : (
          <div className="space-y-4">
            {/* Exam Context Summary */}
            <div className="no-print space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-bold text-slate-900">
                  {isYearClosed && <Lock className="h-3.5 w-3.5 shrink-0 text-amber-800" />}
                  <span>{examContextLabel}</span>
                </div>
                {selectedExam?.term_name && (
                  <span className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700">
                    {selectedExam.term_name}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-600">
                <span>
                  الطلاب: <strong className="font-mono-num text-slate-900">{sheet.length}</strong>
                </span>
                <span>
                  المواد: <strong className="font-mono-num text-slate-900">{subjects.length}</strong>
                </span>
                <span>
                  طلاب بدرجات: <strong className="font-mono-num text-teal-900">{marksStats.studentsWithScoresCount}</strong>
                </span>
                <span>
                  نسبة النجاح: <strong className="font-mono-num text-slate-900">{selectedExam.pass_percentage}%</strong>
                </span>
                {invalidCount > 0 && (
                  <span className="font-bold text-rose-700">
                    درجات غير صالحة: <span className="font-mono-num">{invalidCount}</span>
                  </span>
                )}
              </div>
              <p className="text-[11px] leading-relaxed text-slate-600">
                الحقل الفارغ يعني <strong className="text-slate-800">«لم تُرصد»</strong>، بينما{' '}
                <strong className="text-slate-900">الصفر (0)</strong> درجة فعلية تُحسب وتُرسل.
                {searchQuery.trim() && (
                  <span className="font-semibold text-teal-900">
                    {' '}
                    • عرض {filteredSheet.length} من {sheet.length} طالب (الحفظ يشمل جميع الطلاب وليس نتائج البحث).
                  </span>
                )}
              </p>
            </div>

            {filteredSheet.length === 0 ? (
              <div className="no-print rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-6 text-center text-sm text-slate-600">
                <p>لا توجد نتائج مطابقة للبحث «{searchQuery.trim()}».</p>
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className={buttonClasses('secondary', 'sm', 'mt-3')}
                >
                  عرض جميع الطلاب
                </button>
              </div>
            ) : (
              <>
                {/* Mobile Score Cards (< md, hidden in print) */}
                <div className="space-y-3 md:hidden print:hidden">
                  {filteredSheet.map((row) => (
                    <div
                      key={row.studentId}
                      className="space-y-3 rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-sm font-bold leading-snug text-slate-900 break-words">
                            {row.fullName}
                          </div>
                          <div className="font-mono-num mt-0.5 text-xs text-teal-900">{row.studentCode}</div>
                        </div>
                        <span
                          className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-bold ${gradeBadgeClasses(row.gradeLabel, row.passed)}`}
                        >
                          {row.gradeLabel}
                        </span>
                      </div>

                      <div className="space-y-2.5 border-t border-slate-100 pt-2.5">
                        {(row.subjectScores ?? []).map((sub: any) => {
                          const key = scoreKey(row.studentId, sub.subjectId);
                          const val = scoreInputs[key] ?? '';
                          const err = validationErrors[key] ?? null;
                          return (
                            <div key={sub.subjectId} className="space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <label
                                  htmlFor={`m-score-${row.studentId}-${sub.subjectId}`}
                                  className="min-w-0 text-xs font-semibold text-slate-800 break-words"
                                >
                                  {sub.subjectName}{' '}
                                  <span className="font-mono-num font-normal text-slate-500">
                                    (من {sub.maxMark})
                                  </span>
                                </label>
                                <input
                                  id={`m-score-${row.studentId}-${sub.subjectId}`}
                                  type="number"
                                  inputMode="decimal"
                                  aria-label={`درجة ${sub.subjectName} للطالب ${row.fullName}`}
                                  aria-invalid={Boolean(err)}
                                  min={0}
                                  max={sub.maxMark}
                                  step="0.5"
                                  disabled={!canEditScores}
                                  value={val}
                                  placeholder="—"
                                  onChange={(e) => handleScoreChange(key, e.target.value, e.currentTarget.validity.badInput)}
                                  className={inputClasses(
                                    Boolean(err),
                                    'font-mono-num w-24 shrink-0 px-2 text-center disabled:bg-slate-50 disabled:text-slate-500',
                                  )}
                                />
                              </div>
                              {err && (
                                <p role="alert" className="text-[11px] font-medium text-rose-700">
                                  {err}
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      <div className="flex items-center justify-between border-t border-slate-100 pt-2 text-xs text-slate-600">
                        <span>
                          المجموع:{' '}
                          <strong className="font-mono-num text-slate-900">
                            {row.gradeLabel === 'لم تُرصد' ? '—' : `${row.totalScore} / ${row.maxTotal}`}
                          </strong>
                        </span>
                        <span>
                          النسبة:{' '}
                          <strong className="font-mono-num text-slate-900">
                            {row.gradeLabel === 'لم تُرصد' ? '—' : `${row.percentage}%`}
                          </strong>
                        </span>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Desktop & Print Table (>= md or print) */}
                <div className="hidden overflow-x-auto rounded-xl border border-slate-200 md:block print:block print:overflow-visible">
                  <table className="w-full text-right text-xs">
                    <thead className="bg-slate-50 text-slate-700">
                      <tr>
                        <th className="px-3 py-2.5">الرقم التعريفي</th>
                        <th className="px-3 py-2.5">الطالب</th>
                        {subjects.map((sub: any) => (
                          <th key={sub.subject_id} className="px-3 py-2.5">
                            {sub.subject_name} ({sub.max_mark})
                          </th>
                        ))}
                        <th className="px-3 py-2.5">المجموع</th>
                        <th className="px-3 py-2.5">النسبة</th>
                        <th className="px-3 py-2.5">التقدير</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredSheet.map((row) => (
                        <tr key={row.studentId}>
                          <td className="font-mono-num whitespace-nowrap px-3 py-2 text-teal-900">
                            {row.studentCode}
                          </td>
                          <td className="px-3 py-2 font-semibold text-slate-900">{row.fullName}</td>
                          {(row.subjectScores ?? []).map((sub: any) => {
                            const key = scoreKey(row.studentId, sub.subjectId);
                            const val = scoreInputs[key] ?? '';
                            const err = validationErrors[key] ?? null;
                            return (
                              <td key={sub.subjectId} className="px-2 py-2 align-top">
                                <div className="space-y-1">
                                  <input
                                    type="number"
                                    inputMode="decimal"
                                    aria-label={`درجة ${sub.subjectName} للطالب ${row.fullName}`}
                                    aria-invalid={Boolean(err)}
                                    min={0}
                                    max={sub.maxMark}
                                    step="0.5"
                                    disabled={!canEditScores}
                                    value={val}
                                    placeholder="—"
                                    onChange={(e) =>
                                      handleScoreChange(key, e.target.value, e.currentTarget.validity.badInput)
                                    }
                                    className={`font-mono-num min-h-[42px] w-20 rounded-lg border bg-white px-2 text-center focus:outline-none disabled:bg-slate-50 disabled:text-slate-500 print:border-0 print:bg-transparent print:min-h-0 print:p-0 ${
                                      err
                                        ? 'border-rose-500 focus:border-rose-700 focus:ring-2 focus:ring-rose-700/15'
                                        : 'border-slate-300 focus:border-teal-800 focus:ring-2 focus:ring-teal-800/15'
                                    }`}
                                  />
                                  {err && (
                                    <p role="alert" className="no-print max-w-[120px] text-[10px] font-medium leading-snug text-rose-700">
                                      {err}
                                    </p>
                                  )}
                                </div>
                              </td>
                            );
                          })}
                          <td className="font-mono-num whitespace-nowrap px-3 py-2 font-bold">
                            {row.gradeLabel === 'لم تُرصد' ? '—' : `${row.totalScore} / ${row.maxTotal}`}
                          </td>
                          <td className="font-mono-num whitespace-nowrap px-3 py-2 font-bold">
                            {row.gradeLabel === 'لم تُرصد' ? '—' : `${row.percentage}%`}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-bold">
                            <span
                              className={`inline-flex rounded-md border px-2 py-0.5 text-[11px] font-semibold print:border-0 print:bg-transparent print:p-0 ${gradeBadgeClasses(row.gradeLabel, row.passed)}`}
                            >
                              {row.gradeLabel}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {/* Compact Sticky Save Bar (matches AttendanceView pattern) */}
            {canManage && (
              <div className="no-print sticky bottom-[59px] z-10 -mx-4 border-t border-slate-200 bg-white/95 px-3 py-2 shadow-[0_-4px_12px_rgba(15,23,42,0.06)] backdrop-blur sm:mx-0 sm:rounded-xl sm:border sm:bg-slate-50/95 sm:px-4 sm:py-3 sm:shadow-none lg:static lg:bg-slate-50 lg:backdrop-blur-none">
                <div className="flex flex-row items-center justify-between gap-2 sm:gap-2.5">
                  <div className="min-w-0 flex-1 space-y-0.5 text-xs text-slate-700">
                    <div className="hidden truncate font-semibold text-slate-900 sm:block">{examContextLabel}</div>
                    <div className="hidden flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] sm:flex">
                      <span className="text-teal-900">
                        طلاب بدرجات: <strong className="font-mono-num">{marksStats.studentsWithScoresCount}</strong> من{' '}
                        <strong className="font-mono-num">{sheet.length}</strong>
                      </span>
                      <span className="text-slate-600">
                        المواد: <strong className="font-mono-num">{subjects.length}</strong>
                      </span>
                      {invalidCount > 0 && (
                        <span className="font-bold text-rose-700">
                          أخطاء: <span className="font-mono-num">{invalidCount}</span>
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[11px] font-medium leading-tight text-slate-800 sm:hidden">
                      {invalidCount > 0 ? (
                        <span className="font-bold text-rose-700">
                          <span className="font-mono-num">{invalidCount}</span> درجة غير صالحة
                        </span>
                      ) : (
                        <>
                          بدرجات <strong className="font-mono-num text-teal-900">{marksStats.studentsWithScoresCount}</strong>{' '}
                          من <strong className="font-mono-num">{sheet.length}</strong> طالب
                        </>
                      )}
                    </div>
                    {searchQuery.trim() && (
                      <div className="truncate text-[10px] leading-tight text-slate-500 sm:text-[11px]">
                        <span className="sm:hidden">الحفظ للكل ({sheet.length})</span>
                        <span className="hidden sm:inline">
                          الحفظ يشمل جميع طلاب الامتحان ({sheet.length}) وليس نتائج البحث فقط.
                        </span>
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={!canOpenSave}
                    onClick={handleOpenSaveConfirm}
                    className={buttonClasses(
                      'primary',
                      'lg',
                      'shrink-0 whitespace-nowrap max-sm:min-h-[42px] max-sm:px-3 max-sm:text-xs sm:w-auto',
                    )}
                  >
                    <Save className="h-4 w-4" />
                    <span>
                      {busyAction === 'marks'
                        ? 'جارٍ الحفظ...'
                        : isYearClosed
                          ? 'الحفظ متوقف (سنة مغلقة)'
                          : 'حفظ الدرجات'}
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Collapsible Setup Section (Only visible to users with exams.manage) */}
      {canManage && (
        <section className="no-print overflow-hidden rounded-2xl border border-slate-200 bg-white">
          <button
            type="button"
            aria-expanded={setupOpen}
            onClick={() => setSetupOpen((o) => !o)}
            className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-right transition hover:bg-slate-50 sm:px-5"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Settings2 className="h-5 w-5 shrink-0 text-teal-800" />
              <div className="min-w-0">
                <div className="font-display text-sm font-bold text-slate-900 sm:text-base">
                  إعداد الامتحانات وسلم التقديرات
                </div>
                <div className="truncate text-[11px] text-slate-500">
                  تعريف سلم التقديرات ونسبة النجاح وإنشاء امتحان جديد
                </div>
              </div>
            </div>
            {setupOpen ? (
              <ChevronUp className="h-5 w-5 shrink-0 text-slate-500" />
            ) : (
              <ChevronDown className="h-5 w-5 shrink-0 text-slate-500" />
            )}
          </button>

          {setupOpen && (
            <div className="grid grid-cols-1 gap-5 border-t border-slate-200 p-4 sm:p-5 lg:grid-cols-2">
              {/* Create Grading Scale */}
              <form onSubmit={handleCreateScale} className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/50 p-4">
                <h3 className="font-display text-sm font-bold text-slate-900">
                  1. تعريف سلم التقديرات ونسبة النجاح
                </h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="اسم سلم التقديرات" htmlFor="scale-name-ar" required>
                    <input
                      id="scale-name-ar"
                      type="text"
                      disabled={isBusy}
                      placeholder="مثال: سلم المرحلة الابتدائية"
                      value={scaleForm.nameAr}
                      onChange={(e) => setScaleForm({...scaleForm, nameAr: e.target.value})}
                      className={inputClasses(false)}
                      required
                    />
                  </Field>
                  <Field label="نسبة النجاح الصغرى (%)" htmlFor="scale-pass-pct" required>
                    <input
                      id="scale-pass-pct"
                      type="number"
                      inputMode="decimal"
                      disabled={isBusy}
                      min={0}
                      max={100}
                      value={scaleForm.passPercentage}
                      onChange={(e) => setScaleForm({...scaleForm, passPercentage: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                      required
                    />
                  </Field>
                </div>
                <Field
                  label="حدود التقديرات (التقدير:الحد الأدنى لكل سطر)"
                  htmlFor="scale-rules-text"
                  required
                  hint="اكتب كل تقدير في سطر بصيغة: ممتاز:90"
                  error={scaleWarningText}
                >
                  <textarea
                    id="scale-rules-text"
                    rows={4}
                    disabled={isBusy}
                    value={scaleForm.rulesText}
                    onChange={(e) => setScaleForm({...scaleForm, rulesText: e.target.value})}
                    className={inputClasses(Boolean(scaleWarningText), 'py-2.5 text-xs')}
                  />
                </Field>
                <button
                  type="submit"
                  disabled={isBusy || parsedScaleRules.invalidLines.length > 0}
                  className={buttonClasses('outlinePrimary', 'md', 'w-full')}
                >
                  {busyAction === 'scale' ? 'جارٍ الحفظ...' : 'حفظ سلم الدرجات'}
                </button>
              </form>

              {/* Create Examination */}
              <form onSubmit={handleCreateExam} className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/50 p-4">
                <h3 className="font-display text-sm font-bold text-slate-900">2. إنشاء امتحان جديد</h3>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="السنة الدراسية" htmlFor="exam-academic-year-id" required>
                    <select
                      id="exam-academic-year-id"
                      disabled={isBusy}
                      value={examForm.academicYearId}
                      onChange={(e) => setExamForm({...examForm, academicYearId: e.target.value})}
                      className={inputClasses(false)}
                      required
                    >
                      <option value="">اختر السنة الدراسية...</option>
                      {academicYears.map((y) => (
                        <option key={y.id} value={y.id}>
                          {y.name}
                          {y.is_closed ? ' (مغلقة)' : y.is_active ? ' (نشطة)' : ''}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="عنوان الامتحان" htmlFor="exam-title" required>
                    <input
                      id="exam-title"
                      type="text"
                      disabled={isBusy}
                      placeholder="مثال: امتحان الفترة الأولى"
                      value={examForm.title}
                      onChange={(e) => setExamForm({...examForm, title: e.target.value})}
                      className={inputClasses(false)}
                      required
                    />
                  </Field>
                  <Field label="الفصل الدراسي / الفترة" htmlFor="exam-term-name" required>
                    <input
                      id="exam-term-name"
                      type="text"
                      disabled={isBusy}
                      value={examForm.termName}
                      onChange={(e) => setExamForm({...examForm, termName: e.target.value})}
                      className={inputClasses(false)}
                      required
                    />
                  </Field>
                  <Field label="الصف الدراسي" htmlFor="exam-grade-id" required>
                    <select
                      id="exam-grade-id"
                      disabled={isBusy}
                      value={examForm.gradeId}
                      onChange={(e) => {
                        setExamForm({...examForm, gradeId: e.target.value});
                        setSelectedSubjectIds([]);
                      }}
                      className={inputClasses(false)}
                    >
                      {(academic?.grades ?? []).map((g: any) => (
                        <option key={g.id} value={g.id}>
                          {g.stage_name} — {g.name_ar}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="سلم التقديرات" htmlFor="exam-scale-id" required>
                    <select
                      id="exam-scale-id"
                      disabled={isBusy}
                      value={examForm.gradingScaleId}
                      onChange={(e) => setExamForm({...examForm, gradingScaleId: e.target.value})}
                      className={inputClasses(false)}
                      required
                    >
                      <option value="">اختر سلم التقديرات...</option>
                      {scales.map((sc) => (
                        <option key={sc.id} value={sc.id}>
                          {sc.name_ar} (النجاح {sc.pass_percentage}%)
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="تاريخ الامتحان" htmlFor="exam-date" required>
                    <input
                      id="exam-date"
                      type="date"
                      disabled={isBusy}
                      value={examForm.examDate}
                      onChange={(e) => setExamForm({...examForm, examDate: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                      required
                    />
                  </Field>
                </div>
                <div>
                  <div className="mb-1.5 text-xs font-semibold text-slate-700">المواد المشمولة في الامتحان:</div>
                  <div className="flex flex-wrap gap-2">
                    {gradeSubjectsForNewExam.length === 0 ? (
                      <span className="text-xs text-amber-800">
                        أضف مواد لهذا الصف من تبويب «الهيكل والجداول» أولاً.
                      </span>
                    ) : (
                      gradeSubjectsForNewExam.map((sub: any) => {
                        const checked = selectedSubjectIds.includes(sub.id);
                        return (
                          <label
                            key={sub.id}
                            className="flex min-h-[40px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs"
                          >
                            <input
                              type="checkbox"
                              disabled={isBusy}
                              checked={checked}
                              onChange={(e) =>
                                setSelectedSubjectIds((prev) =>
                                  e.target.checked ? [...prev, sub.id] : prev.filter((id) => id !== sub.id),
                                )
                              }
                              className="h-4 w-4 accent-teal-800"
                            />
                            <span>{sub.name_ar}</span>
                          </label>
                        );
                      })
                    )}
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={isBusy}
                  className={buttonClasses('primary', 'md', 'w-full')}
                >
                  <Plus className="h-4 w-4" />
                  <span>{busyAction === 'exam' ? 'جارٍ الإنشاء...' : 'إنشاء الامتحان'}</span>
                </button>
              </form>
            </div>
          )}
        </section>
      )}

      {/* Confirm Save Marks Dialog */}
      <ConfirmDialog
        open={confirmSaveOpen}
        title="تأكيد حفظ الدرجات وإشعار أولياء الأمور"
        targetLabel={examContextLabel}
        description={confirmSaveDescription}
        confirmLabel="تأكيد وحفظ الدرجات"
        loadingLabel="جارٍ الحفظ..."
        cancelLabel="إلغاء"
        tone="warning"
        loading={busyAction === 'marks'}
        error={confirmSaveError}
        onClearError={() => setConfirmSaveError(null)}
        onConfirm={handleConfirmSaveMarks}
        onCancel={() => {
          if (busyAction !== 'marks') {
            setConfirmSaveOpen(false);
            setConfirmSaveError(null);
          }
        }}
      />

      {/* Unsaved Changes Confirmation Dialog */}
      <ConfirmDialog
        open={pendingExamId !== undefined}
        title="توجد درجات غير محفوظة"
        targetLabel={examContextLabel}
        description="أجريت تعديلات على درجات الامتحان الحالي لم تُحفظ بعد. إذا تابعت تغيير الامتحان فستُفقد هذه التعديلات."
        confirmLabel="متابعة وتجاهل التعديلات"
        cancelLabel="إلغاء والعودة إلى البيانات"
        tone="warning"
        onConfirm={() => {
          const next = pendingExamId === undefined ? null : pendingExamId;
          setPendingExamId(undefined);
          applyExamSwitch(next);
        }}
        onCancel={() => setPendingExamId(undefined)}
      />
    </div>
  );
}
