import {Award, Plus, Printer, Save} from 'lucide-react';
import {type FormEvent, useCallback, useEffect, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {AlertBanner} from '../components/ui/AlertBanner';
import {Field} from '../components/ui/Field';
import {apiRequest} from '../lib/api';
import {formatDateAr} from '../lib/format';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

interface ExamsViewProps {
  actor: SessionActor;
}

export function ExamsView({actor}: ExamsViewProps) {
  const [academic, setAcademic] = useState<any | null>(null);
  const [scales, setScales] = useState<any[]>([]);
  const [exams, setExams] = useState<any[]>([]);
  const [selectedExamId, setSelectedExamId] = useState<number | null>(null);
  const [resultsData, setResultsData] = useState<any | null>(null);
  const [scoreInputs, setScoreInputs] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{type: 'ok' | 'err'; text: string} | null>(null);
  const [marksFeedback, setMarksFeedback] = useState<{type: 'ok' | 'err'; text: string} | null>(null);
  const [busyAction, setBusyAction] = useState<'scale' | 'exam' | 'marks' | null>(null);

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
    examDate: new Date().toISOString().slice(0, 10),
  });
  const [selectedSubjectIds, setSelectedSubjectIds] = useState<number[]>([]);

  const canManage = actor.permissions.includes('exams.manage');

  const loadBase = useCallback(async () => {
    try {
      const [ov, scRes, exRes] = await Promise.all([
        apiRequest('/api/academic/overview'),
        apiRequest<{scales: any[]}>('/api/ops/grading-scales'),
        apiRequest<{exams: any[]}>('/api/ops/exams'),
      ]);
      setAcademic(ov);
      setScales(scRes.scales);
      setExams(exRes.exams);
      const activeYear = ov.academicYears.find((y: any) => y.is_active) ?? ov.academicYears[0];
      setExamForm((p) => ({
        ...p,
        academicYearId: p.academicYearId || String(activeYear?.id ?? ''),
        gradeId: p.gradeId || String(ov.grades[0]?.id ?? ''),
        gradingScaleId: p.gradingScaleId || String(scRes.scales[0]?.id ?? ''),
      }));
      if (!selectedExamId && exRes.exams.length > 0) {
        setSelectedExamId(exRes.exams[0].id);
      }
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل بيانات الامتحانات.')});
    }
  }, [selectedExamId]);

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  const loadResults = useCallback(async () => {
    if (!selectedExamId) {
      setResultsData(null);
      return;
    }
    try {
      const res = await apiRequest(`/api/ops/exams/${selectedExamId}/results`);
      setResultsData(res);
      const map: Record<string, string> = {};
      for (const row of res.sheet) {
        for (const sub of row.subjectScores) {
          if (sub.score !== null && sub.score !== undefined) {
            map[`${row.studentId}:${sub.subjectId}`] = String(sub.score);
          }
        }
      }
      setScoreInputs(map);
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل كشف النتائج.')});
    }
  }, [selectedExamId]);

  useEffect(() => {
    void loadResults();
  }, [loadResults]);

  const handleCreateScale = async (e: FormEvent) => {
    e.preventDefault();
    const rules = scaleForm.rulesText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [label, pct] = line.split(':');
        return {label: label?.trim() || '', minPercentage: Number(pct)};
      })
      .filter((r) => r.label && Number.isFinite(r.minPercentage));

    setBusyAction('scale');
    setMessage(null);
    try {
      await apiRequest('/api/ops/grading-scales', {
        method: 'POST',
        body: {
          nameAr: scaleForm.nameAr,
          passPercentage: Number(scaleForm.passPercentage),
          rules,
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
      setSelectedExamId(res.exam.id);
      setMessage({type: 'ok', text: 'تم إنشاء الامتحان وربطه بسلم الدرجات.'});
      await loadBase();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر إنشاء الامتحان.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveMarks = async () => {
    if (!resultsData || !selectedExamId) return;
    const entries: Array<{studentId: number; subjectId: number; score: number}> = [];
    for (const row of resultsData.sheet) {
      for (const sub of row.subjectScores) {
        const val = scoreInputs[`${row.studentId}:${sub.subjectId}`];
        if (val !== undefined && val !== '') {
          entries.push({studentId: row.studentId, subjectId: sub.subjectId, score: Number(val)});
        }
      }
    }
    if (entries.length === 0) {
      const errMsg = 'يرجى إدخال درجة واحدة على الأقل قبل الحفظ.';
      setMessage({type: 'err', text: errMsg});
      setMarksFeedback({type: 'err', text: errMsg});
      return;
    }
    setBusyAction('marks');
    setMessage(null);
    setMarksFeedback(null);
    try {
      await apiRequest(`/api/ops/exams/${selectedExamId}/marks`, {
        method: 'POST',
        body: {entries},
      });
      const okMsg = 'تم حفظ الدرجات وإشعار أولياء الأمور.';
      setMessage({type: 'ok', text: okMsg});
      setMarksFeedback({type: 'ok', text: okMsg});
      await loadResults();
    } catch (err) {
      const errMsg = toUserFriendlyErrorMessage(err, 'تعذر حفظ الدرجات.');
      setMessage({type: 'err', text: errMsg});
      setMarksFeedback({type: 'err', text: errMsg});
    } finally {
      setBusyAction(null);
    }
  };

  const gradeSubjectsForNewExam = (academic?.subjects ?? []).filter(
    (s: any) => String(s.grade_id) === String(examForm.gradeId),
  );

  return (
    <div className="space-y-6">
      {message && <AlertBanner type={message.type} message={message.text} onClose={() => setMessage(null)} />}

      {canManage && (
        <div className="no-print grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Create Grading Scale */}
          <form onSubmit={handleCreateScale} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
            <h3 className="font-display text-sm font-bold text-slate-900">1. تعريف سلم التقديرات ونسبة النجاح</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="اسم سلم التقديرات" htmlFor="scale-name-ar" required>
                <input
                  id="scale-name-ar"
                  type="text"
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
            >
              <textarea
                id="scale-rules-text"
                rows={4}
                value={scaleForm.rulesText}
                onChange={(e) => setScaleForm({...scaleForm, rulesText: e.target.value})}
                className="w-full rounded-xl border border-slate-300 bg-white p-2.5 text-xs focus:border-teal-800 focus:outline-none focus:ring-2 focus:ring-teal-800/15"
              />
            </Field>
            <button
              type="submit"
              disabled={busyAction === 'scale'}
              className={buttonClasses('outlinePrimary', 'md', 'w-full')}
            >
              {busyAction === 'scale' ? 'جارٍ الحفظ...' : 'حفظ سلم الدرجات'}
            </button>
          </form>

          {/* Create Examination */}
          <form onSubmit={handleCreateExam} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
            <h3 className="font-display text-sm font-bold text-slate-900">2. إنشاء امتحان جديد</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="عنوان الامتحان" htmlFor="exam-title" required>
                <input
                  id="exam-title"
                  type="text"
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
                  value={examForm.termName}
                  onChange={(e) => setExamForm({...examForm, termName: e.target.value})}
                  className={inputClasses(false)}
                  required
                />
              </Field>
              <Field label="الصف الدراسي" htmlFor="exam-grade-id" required>
                <select
                  id="exam-grade-id"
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
                  <span className="text-xs text-amber-800">أضف مواد لهذا الصف من تبويب «الهيكل والجداول» أولاً.</span>
                ) : (
                  gradeSubjectsForNewExam.map((sub: any) => {
                    const checked = selectedSubjectIds.includes(sub.id);
                    return (
                      <label
                        key={sub.id}
                        className="flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs"
                      >
                        <input
                          type="checkbox"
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
              disabled={busyAction === 'exam'}
              className={buttonClasses('primary', 'md', 'w-full')}
            >
              <Plus className="h-4 w-4" />
              <span>{busyAction === 'exam' ? 'جارٍ الإنشاء...' : 'إنشاء الامتحان'}</span>
            </button>
          </form>
        </div>
      )}

      {/* Results Sheet & Marks Entry */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5">
        <div className="no-print mb-4 flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
          <div className="flex items-center gap-2 self-start sm:self-center">
            <Award className="h-5 w-5 text-teal-800" />
            <h3 className="font-display text-base font-bold text-slate-900">رصد الدرجات وكشف النتائج</h3>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Field label="الامتحان المختار" htmlFor="exam-results-select" className="min-w-[220px]">
              <select
                id="exam-results-select"
                value={selectedExamId ?? ''}
                onChange={(e) => {
                  setMarksFeedback(null);
                  setSelectedExamId(Number(e.target.value) || null);
                }}
                className={inputClasses(false)}
              >
                <option value="">اختر امتحاناً...</option>
                {exams.map((ex) => (
                  <option key={ex.id} value={ex.id}>
                    {ex.title} — {ex.grade_name} ({formatDateAr(ex.exam_date)})
                  </option>
                ))}
              </select>
            </Field>
            {resultsData && (
              <button
                type="button"
                onClick={() => window.print()}
                className={buttonClasses('secondary', 'md')}
              >
                <Printer className="h-4 w-4" />
                <span>طباعة كشف النتائج</span>
              </button>
            )}
          </div>
        </div>

        {!resultsData ? (
          <p className="py-8 text-center text-sm text-slate-500">
            اختر امتحاناً لعرض كشف الدرجات ورصد النتائج، أو أنشئ سلم درجات وامتحاناً جديداً أعلاه.
          </p>
        ) : resultsData.sheet.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-500">لا يوجد طلاب مسجلون في صف هذا الامتحان.</p>
        ) : (
          <div className="space-y-4">
            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full text-right text-xs">
                <thead className="bg-slate-50 text-slate-700">
                  <tr>
                    <th className="px-3 py-2.5">الرقم التعريفي</th>
                    <th className="px-3 py-2.5">الطالب</th>
                    {resultsData.subjects.map((sub: any) => (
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
                  {resultsData.sheet.map((row: any) => (
                    <tr key={row.studentId}>
                      <td className="font-mono-num px-3 py-2 text-teal-900">{row.studentCode}</td>
                      <td className="px-3 py-2 font-semibold text-slate-900">{row.fullName}</td>
                      {row.subjectScores.map((sub: any) => (
                        <td key={sub.subjectId} className="px-2 py-2">
                          <input
                            type="number"
                            aria-label={`درجة ${sub.subjectName} للطالب ${row.fullName}`}
                            min={0}
                            max={sub.maxMark}
                            step="0.5"
                            disabled={!canManage}
                            value={scoreInputs[`${row.studentId}:${sub.subjectId}`] ?? ''}
                            onChange={(e) =>
                              setScoreInputs((p) => ({
                                ...p,
                                [`${row.studentId}:${sub.subjectId}`]: e.target.value,
                              }))
                            }
                            className="font-mono-num min-h-[38px] w-20 rounded-lg border border-slate-300 px-2 text-center focus:border-teal-800 focus:outline-none disabled:bg-slate-50"
                          />
                        </td>
                      ))}
                      <td className="font-mono-num px-3 py-2 font-bold">
                        {row.totalScore} / {row.maxTotal}
                      </td>
                      <td className="font-mono-num px-3 py-2 font-bold">{row.percentage}%</td>
                      <td className="px-3 py-2 font-bold">
                        <span className={row.passed ? 'text-emerald-800' : 'text-rose-700'}>{row.gradeLabel}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {marksFeedback && (
              <AlertBanner
                type={marksFeedback.type}
                message={marksFeedback.text}
                onClose={() => setMarksFeedback(null)}
                className="no-print"
              />
            )}

            {canManage && (
              <div className="no-print flex justify-end">
                <button
                  type="button"
                  disabled={busyAction === 'marks'}
                  onClick={() => void handleSaveMarks()}
                  className={buttonClasses('primary', 'lg')}
                >
                  <Save className="h-4 w-4" />
                  <span>{busyAction === 'marks' ? 'جارٍ الحفظ...' : 'حفظ الدرجات وإشعار أولياء الأمور'}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

