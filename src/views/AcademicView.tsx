import {BookOpen, Calendar, ExternalLink, Lock, Plus, Printer, Trash2} from 'lucide-react';
import {type FormEvent, useCallback, useEffect, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {AlertBanner} from '../components/ui/AlertBanner';
import {ConfirmDialog} from '../components/ui/ConfirmDialog';
import {Field} from '../components/ui/Field';
import {apiRequest} from '../lib/api';
import {formatDateAr} from '../lib/format';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

interface AcademicViewProps {
  actor: SessionActor;
}

const WEEK_DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

type ConfirmAction =
  | {type: 'activateYear'; year: any}
  | {type: 'closeYear'; year: any}
  | {type: 'deleteSchedule'; schedule: any};

export function AcademicView({actor}: AcademicViewProps) {
  const canViewAcademic = actor.permissions.includes('academic.view');
  const canManageAcademic = actor.permissions.includes('academic.manage');
  const canManageSchedules = actor.permissions.includes('schedules.manage');
  const canSeeStructure = canViewAcademic || canManageAcademic;
  const canReadSchedules = canViewAcademic || canManageSchedules;

  const [data, setData] = useState<any | null>(null);
  const [schedules, setSchedules] = useState<any[]>([]);
  const [tab, setTab] = useState<'structure' | 'schedules'>(canSeeStructure ? 'structure' : 'schedules');
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<{type: 'ok' | 'err'; text: string} | null>(null);
  const [busyAction, setBusyAction] = useState<'year' | 'grade' | 'class' | 'subject' | 'schedule' | 'confirm' | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmAction | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // Forms
  const [yearForm, setYearForm] = useState({name: '', startDate: '', endDate: '', isActive: true});
  const [gradeForm, setGradeForm] = useState({stageId: '', gradeNumber: '3', nameAr: '', curriculumNote: 'المنهج القديم'});
  const [classForm, setClassForm] = useState({academicYearId: '', gradeId: '', nameAr: '', capacity: '40'});
  const [subjectForm, setSubjectForm] = useState({
    gradeId: '',
    nameAr: '',
    curriculumTag: 'المنهج السوداني الجديد',
    maxMark: '100',
    passMark: '50',
  });
  const [scheduleForm, setScheduleForm] = useState({
    academicYearId: '',
    gradeId: '',
    classId: '',
    subjectId: '',
    dayOfWeek: 'الأحد',
    startTime: '08:00',
    endTime: '08:45',
    liveLink: '',
    notes: '',
  });
  const [filterClassId, setFilterClassId] = useState('');

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [ov, sch] = await Promise.all([
        apiRequest('/api/academic/overview'),
        canReadSchedules
          ? apiRequest<{schedules: any[]}>(
              filterClassId ? `/api/academic/schedules?classId=${filterClassId}` : '/api/academic/schedules',
            )
          : Promise.resolve({schedules: []}),
      ]);
      setData(ov);
      setSchedules(sch.schedules);
      const activeYear = ov.academicYears.find((y: any) => y.is_active) ?? ov.academicYears[0];
      const firstGrade = ov.grades[0];
      const firstClass = ov.classes[0];
      setGradeForm((p) => ({...p, stageId: p.stageId || String(ov.stages[2]?.id ?? ov.stages[0]?.id ?? '')}));
      setClassForm((p) => ({
        ...p,
        academicYearId: p.academicYearId || String(activeYear?.id ?? ''),
        gradeId: p.gradeId || String(firstGrade?.id ?? ''),
      }));
      setSubjectForm((p) => ({...p, gradeId: p.gradeId || String(firstGrade?.id ?? '')}));
      setScheduleForm((p) => ({
        ...p,
        academicYearId: p.academicYearId || String(activeYear?.id ?? ''),
        gradeId: p.gradeId || String(firstGrade?.id ?? ''),
        classId: p.classId || String(firstClass?.id ?? ''),
      }));
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل الهيكل الأكاديمي.')});
    } finally {
      setLoading(false);
    }
  }, [filterClassId, canReadSchedules]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const submitYear = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('year');
    setMessage(null);
    try {
      await apiRequest('/api/academic/years', {method: 'POST', body: yearForm});
      setYearForm({name: '', startDate: '', endDate: '', isActive: true});
      setMessage({type: 'ok', text: 'تمت إضافة العام الدراسي بنجاح.'});
      await loadData();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر إضافة العام الدراسي.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmDialog) return;
    setBusyAction('confirm');
    setConfirmError(null);
    try {
      if (confirmDialog.type === 'activateYear') {
        await apiRequest(`/api/academic/years/${confirmDialog.year.id}/activate`, {method: 'POST'});
        setMessage({type: 'ok', text: `تم تفعيل العام الدراسي (${confirmDialog.year.name}).`});
      } else if (confirmDialog.type === 'closeYear') {
        const res = await apiRequest<{yearName: string; completedEnrollments: number}>(
          `/api/academic/years/${confirmDialog.year.id}/close`,
          {method: 'POST'},
        );
        setMessage({
          type: 'ok',
          text: `تم إغلاق العام الدراسي (${res.yearName}) وإكمال ${res.completedEnrollments} قيد دراسي.`,
        });
      } else {
        await apiRequest(`/api/academic/schedules/${confirmDialog.schedule.id}`, {method: 'DELETE'});
        setMessage({type: 'ok', text: 'تم حذف الحصة من الجدول الدراسي.'});
      }
      setConfirmDialog(null);
      await loadData();
    } catch (err) {
      setConfirmError(toUserFriendlyErrorMessage(err, 'تعذر تنفيذ الإجراء المطلوب.'));
    } finally {
      setBusyAction(null);
    }
  };

  const submitGrade = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('grade');
    setMessage(null);
    try {
      await apiRequest('/api/academic/grades', {
        method: 'POST',
        body: {
          stageId: Number(gradeForm.stageId),
          gradeNumber: Number(gradeForm.gradeNumber),
          nameAr: gradeForm.nameAr,
          curriculumNote: gradeForm.curriculumNote,
        },
      });
      setGradeForm((p) => ({...p, nameAr: ''}));
      setMessage({type: 'ok', text: 'تمت إضافة الصف الدراسي بنجاح.'});
      await loadData();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر إضافة الصف الدراسي.')});
    } finally {
      setBusyAction(null);
    }
  };

  const submitClass = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('class');
    setMessage(null);
    try {
      await apiRequest('/api/academic/classes', {
        method: 'POST',
        body: {
          academicYearId: Number(classForm.academicYearId),
          gradeId: Number(classForm.gradeId),
          nameAr: classForm.nameAr,
          capacity: Number(classForm.capacity),
        },
      });
      setClassForm((p) => ({...p, nameAr: ''}));
      setMessage({type: 'ok', text: 'تمت إضافة الفصل الدراسي بنجاح.'});
      await loadData();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر إضافة الفصل.')});
    } finally {
      setBusyAction(null);
    }
  };

  const submitSubject = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('subject');
    setMessage(null);
    try {
      await apiRequest('/api/academic/subjects', {
        method: 'POST',
        body: {
          gradeId: Number(subjectForm.gradeId),
          nameAr: subjectForm.nameAr,
          curriculumTag: subjectForm.curriculumTag,
          maxMark: Number(subjectForm.maxMark),
          passMark: Number(subjectForm.passMark),
        },
      });
      setSubjectForm((p) => ({...p, nameAr: ''}));
      setMessage({type: 'ok', text: 'تمت إضافة المادة الدراسية بنجاح.'});
      await loadData();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر إضافة المادة.')});
    } finally {
      setBusyAction(null);
    }
  };

  const submitSchedule = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('schedule');
    setMessage(null);
    try {
      await apiRequest('/api/academic/schedules', {
        method: 'POST',
        body: {
          academicYearId: Number(scheduleForm.academicYearId),
          gradeId: Number(scheduleForm.gradeId),
          classId: Number(scheduleForm.classId),
          subjectId: Number(scheduleForm.subjectId),
          dayOfWeek: scheduleForm.dayOfWeek,
          startTime: scheduleForm.startTime,
          endTime: scheduleForm.endTime,
          liveLink: scheduleForm.liveLink || null,
          notes: scheduleForm.notes || null,
        },
      });
      setScheduleForm((p) => ({...p, liveLink: '', notes: ''}));
      setMessage({type: 'ok', text: 'تمت إضافة الحصة للجدول وإشعار أولياء أمور الفصل.'});
      await loadData();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر حفظ الحصة.')});
    } finally {
      setBusyAction(null);
    }
  };

  if (loading && !data) {
    return <div className="py-10 text-center text-sm text-slate-500">جارٍ تحميل الهيكل الأكاديمي...</div>;
  }

  return (
    <div className="space-y-5">
      {message && <AlertBanner type={message.type} message={message.text} onClose={() => setMessage(null)} />}

      <div className="no-print flex max-w-full flex-nowrap items-center gap-2 overflow-x-auto rounded-2xl border border-slate-200 bg-white p-2 sm:flex-wrap">
        {canSeeStructure && (
          <button
            type="button"
            onClick={() => setTab('structure')}
            className={buttonClasses(tab === 'structure' ? 'primary' : 'ghost', 'sm', 'shrink-0 whitespace-nowrap')}
          >
            <BookOpen className="h-4 w-4" />
            <span>السنوات والمراحل والصفوف والمواد</span>
          </button>
        )}
        {canReadSchedules && (
          <button
            type="button"
            onClick={() => setTab('schedules')}
            className={buttonClasses(tab === 'schedules' ? 'primary' : 'ghost', 'sm', 'shrink-0 whitespace-nowrap')}
          >
            <Calendar className="h-4 w-4" />
            <span>الجداول الدراسية والروابط المباشرة</span>
          </button>
        )}
      </div>

      {tab === 'structure' ? (
        <div className="space-y-6">
          {/* Academic Years */}
          <section className="rounded-2xl border border-slate-200 bg-white p-5">
            <h3 className="font-display mb-3 text-base font-bold text-slate-900">السنوات الدراسية</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {(data?.academicYears ?? []).map((y: any) => (
                <div
                  key={y.id}
                  className={`rounded-xl border p-4 ${
                    y.is_active ? 'border-teal-700 bg-teal-50/50' : 'border-slate-200 bg-slate-50/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-num text-base font-bold text-slate-900">{y.name}</span>
                    <div className="flex items-center gap-2">
                      {y.is_closed ? (
                        <span className="inline-flex items-center gap-1 rounded-md bg-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-700">
                          <Lock className="h-3 w-3" /> عام مغلق
                        </span>
                      ) : y.is_active ? (
                        <span className="text-xs font-bold text-teal-900">العام النشط</span>
                      ) : (
                        canManageAcademic && (
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmError(null);
                              setConfirmDialog({type: 'activateYear', year: y});
                            }}
                            className={buttonClasses('outlinePrimary', 'sm', 'min-h-[44px] sm:min-h-[40px] border-teal-200')}
                          >
                            تفعيل
                          </button>
                        )
                      )}
                    </div>
                  </div>
                  <div className="font-mono-num mt-1 text-xs text-slate-600">
                    البداية: {formatDateAr(y.start_date)} {y.end_date ? `— النهاية: ${formatDateAr(y.end_date)}` : ''}
                  </div>
                  {canManageAcademic && !y.is_closed && (
                    <div className="mt-3 border-t border-slate-200/70 pt-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmError(null);
                          setConfirmDialog({type: 'closeYear', year: y});
                        }}
                        className={buttonClasses('outlineDanger', 'sm', 'min-h-[44px] sm:min-h-[40px]')}
                      >
                        <Lock className="h-3.5 w-3.5" />
                        <span>إغلاق العام الدراسي</span>
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
            {canManageAcademic && (
              <form onSubmit={submitYear} className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-100 pt-4 sm:grid-cols-4 sm:items-end">
                <Field label="اسم العام الدراسي" htmlFor="acad-year-name" required>
                  <input
                    id="acad-year-name"
                    type="text"
                    placeholder="2027-2028"
                    value={yearForm.name}
                    onChange={(e) => setYearForm({...yearForm, name: e.target.value})}
                    className={inputClasses(false, 'font-mono-num')}
                    required
                  />
                </Field>
                <Field label="تاريخ البداية" htmlFor="acad-year-start" required>
                  <input
                    id="acad-year-start"
                    type="date"
                    value={yearForm.startDate}
                    onChange={(e) => setYearForm({...yearForm, startDate: e.target.value})}
                    className={inputClasses(false, 'font-mono-num')}
                    required
                  />
                </Field>
                <Field label="تاريخ النهاية" htmlFor="acad-year-end">
                  <input
                    id="acad-year-end"
                    type="date"
                    value={yearForm.endDate}
                    onChange={(e) => setYearForm({...yearForm, endDate: e.target.value})}
                    className={inputClasses(false, 'font-mono-num')}
                  />
                </Field>
                <button
                  type="submit"
                  disabled={busyAction === 'year'}
                  className={buttonClasses('primary', 'md', 'w-full')}
                >
                  <Plus className="h-4 w-4" />
                  <span>{busyAction === 'year' ? 'جارٍ الإضافة...' : 'إضافة عام دراسي'}</span>
                </button>
              </form>
            )}

            <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700">
              يتم نقل وترقية الطلاب للعام الدراسي الجديد <strong>بصورة فردية لكل طالب عبر مسار «تجديد القيد»</strong> في سجل الطلاب بعد استلام واعتماد القسط الأول مالياً لضمان فتح الحساب المالي الجديد بالرسوم المعتمدة للعام الجديد.
            </div>
          </section>

          {/* Grades & Stages */}
          <section className="rounded-2xl border border-slate-200 bg-white p-5">
            <h3 className="font-display mb-3 text-base font-bold text-slate-900">
              المراحل والصفوف الدراسية (مرنة لإضافة الصف الثالث الثانوي مستقبلاً)
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    <th className="px-3 py-2">المرحلة</th>
                    <th className="px-3 py-2">الصف</th>
                    <th className="px-3 py-2">ملاحظة المنهج / البرنامج</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(data?.grades ?? []).map((g: any) => (
                    <tr key={g.id}>
                      <td className="px-3 py-2 text-slate-600">{g.stage_name}</td>
                      <td className="px-3 py-2 font-semibold text-slate-900">{g.name_ar}</td>
                      <td className="px-3 py-2 text-xs text-teal-900">{g.curriculum_note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {canManageAcademic && (
              <form onSubmit={submitGrade} className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-100 pt-4 sm:grid-cols-5 sm:items-end">
                <Field label="المرحلة التعليمية" htmlFor="grade-stage-id" required>
                  <select
                    id="grade-stage-id"
                    value={gradeForm.stageId}
                    onChange={(e) => setGradeForm({...gradeForm, stageId: e.target.value})}
                    className={inputClasses(false)}
                  >
                    {(data?.stages ?? []).map((s: any) => (
                      <option key={s.id} value={s.id}>
                        {s.name_ar}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="رقم الصف" htmlFor="grade-number" required>
                  <input
                    id="grade-number"
                    type="number"
                    min={1}
                    max={12}
                    value={gradeForm.gradeNumber}
                    onChange={(e) => setGradeForm({...gradeForm, gradeNumber: e.target.value})}
                    className={inputClasses(false, 'font-mono-num')}
                    required
                  />
                </Field>
                <Field label="اسم الصف" htmlFor="grade-name-ar" required>
                  <input
                    id="grade-name-ar"
                    type="text"
                    value={gradeForm.nameAr}
                    onChange={(e) => setGradeForm({...gradeForm, nameAr: e.target.value})}
                    placeholder="مثال: الصف الثالث الثانوي"
                    className={inputClasses(false)}
                    required
                  />
                </Field>
                <Field label="ملاحظة المنهج" htmlFor="grade-curriculum-note">
                  <input
                    id="grade-curriculum-note"
                    type="text"
                    value={gradeForm.curriculumNote}
                    onChange={(e) => setGradeForm({...gradeForm, curriculumNote: e.target.value})}
                    placeholder="المنهج المعتمد"
                    className={inputClasses(false)}
                  />
                </Field>
                <button
                  type="submit"
                  disabled={busyAction === 'grade'}
                  className={buttonClasses('primary', 'md', 'w-full')}
                >
                  {busyAction === 'grade' ? 'جارٍ الإضافة...' : 'إضافة صف'}
                </button>
              </form>
            )}
          </section>

          {/* Classes & Subjects */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <section className="rounded-2xl border border-slate-200 bg-white p-5">
              <h3 className="font-display mb-3 text-base font-bold text-slate-900">الفصول والشعب الدراسية</h3>
              <div className="max-h-60 space-y-1.5 overflow-y-auto text-xs">
                {(data?.classes ?? []).map((c: any) => (
                  <div key={c.id} className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2">
                    <span className="font-semibold text-slate-900">
                      {c.grade_name} — {c.name_ar}
                    </span>
                    <span className="font-mono-num text-slate-500">
                      {c.academic_year_name} (سعة {c.capacity})
                    </span>
                  </div>
                ))}
              </div>
              {canManageAcademic && (
                <form onSubmit={submitClass} className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-100 pt-3 sm:grid-cols-2">
                  <Field label="الصف الدراسي" htmlFor="class-grade-id" required>
                    <select
                      id="class-grade-id"
                      value={classForm.gradeId}
                      onChange={(e) => setClassForm({...classForm, gradeId: e.target.value})}
                      className={inputClasses(false, 'text-xs sm:text-sm')}
                    >
                      {(data?.grades ?? []).map((g: any) => (
                        <option key={g.id} value={g.id}>
                          {g.stage_name} — {g.name_ar}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="اسم الشعبة / الفصل" htmlFor="class-name-ar" required>
                    <input
                      id="class-name-ar"
                      type="text"
                      placeholder="مثال: أ"
                      value={classForm.nameAr}
                      onChange={(e) => setClassForm({...classForm, nameAr: e.target.value})}
                      className={inputClasses(false, 'text-xs sm:text-sm')}
                      required
                    />
                  </Field>
                  <button
                    type="submit"
                    disabled={busyAction === 'class'}
                    className={buttonClasses('primary', 'md', 'sm:col-span-2')}
                  >
                    {busyAction === 'class' ? 'جارٍ الإضافة...' : 'إضافة فصل للعام النشط'}
                  </button>
                </form>
              )}
            </section>

            <section className="rounded-2xl border border-slate-200 bg-white p-5">
              <h3 className="font-display mb-3 text-base font-bold text-slate-900">المواد الدراسية</h3>
              <div className="max-h-60 space-y-1.5 overflow-y-auto text-xs">
                {(data?.subjects ?? []).map((s: any) => (
                  <div key={s.id} className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2">
                    <span className="font-semibold text-slate-900">
                      {s.name_ar} ({s.grade_name})
                    </span>
                    <span className="font-mono-num text-slate-500">
                      العظمى {s.max_mark} / النجاح {s.pass_mark}
                    </span>
                  </div>
                ))}
              </div>
              {canManageAcademic && (
                <form onSubmit={submitSubject} className="mt-4 grid grid-cols-1 gap-3 border-t border-slate-100 pt-3 sm:grid-cols-2">
                  <Field label="الصف الدراسي" htmlFor="subject-grade-id" required>
                    <select
                      id="subject-grade-id"
                      value={subjectForm.gradeId}
                      onChange={(e) => setSubjectForm({...subjectForm, gradeId: e.target.value})}
                      className={inputClasses(false, 'text-xs sm:text-sm')}
                    >
                      {(data?.grades ?? []).map((g: any) => (
                        <option key={g.id} value={g.id}>
                          {g.stage_name} — {g.name_ar}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="اسم المادة" htmlFor="subject-name-ar" required>
                    <input
                      id="subject-name-ar"
                      type="text"
                      placeholder="مثال: الجولي فونيكس"
                      value={subjectForm.nameAr}
                      onChange={(e) => setSubjectForm({...subjectForm, nameAr: e.target.value})}
                      className={inputClasses(false, 'text-xs sm:text-sm')}
                      required
                    />
                  </Field>
                  <Field label="الدرجة العظمى" htmlFor="subject-max-mark">
                    <input
                      id="subject-max-mark"
                      type="number"
                      value={subjectForm.maxMark}
                      onChange={(e) => setSubjectForm({...subjectForm, maxMark: e.target.value})}
                      className={inputClasses(false, 'font-mono-num text-xs sm:text-sm')}
                    />
                  </Field>
                  <Field label="درجة النجاح" htmlFor="subject-pass-mark">
                    <input
                      id="subject-pass-mark"
                      type="number"
                      value={subjectForm.passMark}
                      onChange={(e) => setSubjectForm({...subjectForm, passMark: e.target.value})}
                      className={inputClasses(false, 'font-mono-num text-xs sm:text-sm')}
                    />
                  </Field>
                  <button
                    type="submit"
                    disabled={busyAction === 'subject'}
                    className={buttonClasses('primary', 'md', 'sm:col-span-2')}
                  >
                    {busyAction === 'subject' ? 'جارٍ الإضافة...' : 'إضافة مادة دراسية'}
                  </button>
                </form>
              )}
            </section>
          </div>
        </div>
      ) : (
        <div className="space-y-5">
          {canManageSchedules && (
            <form onSubmit={submitSchedule} className="no-print rounded-2xl border border-slate-200 bg-white p-5">
              <h3 className="font-display mb-3 text-base font-bold text-slate-900">إضافة حصة للجدول الدراسي</h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:grid-cols-4 sm:items-end">
                <Field label="الصف والفصل" htmlFor="sched-class-id" required>
                  <select
                    id="sched-class-id"
                    value={scheduleForm.classId}
                    onChange={(e) => {
                      const cls = (data?.classes ?? []).find((c: any) => String(c.id) === e.target.value);
                      setScheduleForm({
                        ...scheduleForm,
                        classId: e.target.value,
                        gradeId: cls ? String(cls.grade_id) : scheduleForm.gradeId,
                        academicYearId: cls ? String(cls.academic_year_id) : scheduleForm.academicYearId,
                      });
                    }}
                    className={inputClasses(false)}
                  >
                    {(data?.classes ?? []).map((c: any) => (
                      <option key={c.id} value={c.id}>
                        {c.grade_name} — {c.name_ar}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="المادة الدراسية" htmlFor="sched-subject-id" required>
                  <select
                    id="sched-subject-id"
                    value={scheduleForm.subjectId}
                    onChange={(e) => setScheduleForm({...scheduleForm, subjectId: e.target.value})}
                    className={inputClasses(false)}
                    required
                  >
                    <option value="">اختر المادة...</option>
                    {(data?.subjects ?? [])
                      .filter((s: any) => String(s.grade_id) === String(scheduleForm.gradeId))
                      .map((s: any) => (
                        <option key={s.id} value={s.id}>
                          {s.name_ar}
                        </option>
                      ))}
                  </select>
                </Field>
                <Field label="اليوم" htmlFor="sched-day" required>
                  <select
                    id="sched-day"
                    value={scheduleForm.dayOfWeek}
                    onChange={(e) => setScheduleForm({...scheduleForm, dayOfWeek: e.target.value})}
                    className={inputClasses(false)}
                  >
                    {WEEK_DAYS.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="من الساعة" htmlFor="sched-start-time" required>
                    <input
                      id="sched-start-time"
                      type="time"
                      value={scheduleForm.startTime}
                      onChange={(e) => setScheduleForm({...scheduleForm, startTime: e.target.value})}
                      className={inputClasses(false, 'font-mono-num px-2 text-xs')}
                    />
                  </Field>
                  <Field label="إلى الساعة" htmlFor="sched-end-time" required>
                    <input
                      id="sched-end-time"
                      type="time"
                      value={scheduleForm.endTime}
                      onChange={(e) => setScheduleForm({...scheduleForm, endTime: e.target.value})}
                      className={inputClasses(false, 'font-mono-num px-2 text-xs')}
                    />
                  </Field>
                </div>
                <Field label="رابط البث المباشر (اختياري)" htmlFor="sched-live-link" className="sm:col-span-2">
                  <input
                    id="sched-live-link"
                    type="url"
                    dir="ltr"
                    placeholder="https://meet.example.com/..."
                    value={scheduleForm.liveLink}
                    onChange={(e) => setScheduleForm({...scheduleForm, liveLink: e.target.value})}
                    className={inputClasses(false, 'font-mono-num text-left text-xs')}
                  />
                </Field>
                <Field label="ملاحظات الحصة" htmlFor="sched-notes">
                  <input
                    id="sched-notes"
                    type="text"
                    placeholder="ملاحظات اختيارية"
                    value={scheduleForm.notes}
                    onChange={(e) => setScheduleForm({...scheduleForm, notes: e.target.value})}
                    className={inputClasses(false)}
                  />
                </Field>
                <button
                  type="submit"
                  disabled={busyAction === 'schedule'}
                  className={buttonClasses('primary', 'md', 'w-full')}
                >
                  {busyAction === 'schedule' ? 'جارٍ الحفظ...' : 'حفظ الحصة في الجدول'}
                </button>
              </div>
            </form>
          )}

          <div className="rounded-2xl border border-slate-200 bg-white p-5">
            <div className="no-print mb-4 flex flex-wrap items-end justify-between gap-3">
              <div className="flex flex-wrap items-end gap-3">
                <h3 className="font-display self-center text-base font-bold text-slate-900">الجدول الدراسي</h3>
                <Field label="تصفية حسب الفصل" htmlFor="sched-filter-class" className="min-w-[200px]">
                  <select
                    id="sched-filter-class"
                    value={filterClassId}
                    onChange={(e) => setFilterClassId(e.target.value)}
                    className={inputClasses(false, 'text-xs')}
                  >
                    <option value="">كل الفصول</option>
                    {(data?.classes ?? []).map((c: any) => (
                      <option key={c.id} value={c.id}>
                        {c.grade_name} — {c.name_ar}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <button
                type="button"
                onClick={() => window.print()}
                className={buttonClasses('secondary', 'sm')}
              >
                <Printer className="h-4 w-4" />
                <span>طباعة الجدول</span>
              </button>
            </div>

            {schedules.length === 0 ? (
              <p className="py-8 text-center text-sm text-slate-500">لا توجد حصص مضافة في الجدول بعد.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-right text-sm">
                  <thead className="bg-slate-50 text-xs text-slate-600">
                    <tr>
                      <th className="px-3 py-2">اليوم</th>
                      <th className="px-3 py-2">الوقت</th>
                      <th className="px-3 py-2">الصف والفصل</th>
                      <th className="px-3 py-2">المادة</th>
                      <th className="px-3 py-2">الرابط المباشر</th>
                      {canManageSchedules && <th className="no-print px-3 py-2 text-left">حذف</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {schedules.map((sch) => (
                      <tr key={sch.id}>
                        <td className="px-3 py-2 font-semibold">{sch.day_of_week}</td>
                        <td className="font-mono-num px-3 py-2 text-xs">
                          {sch.start_time} – {sch.end_time}
                        </td>
                        <td className="px-3 py-2 text-xs">
                          {sch.grade_name} ({sch.class_name})
                        </td>
                        <td className="px-3 py-2 font-medium text-teal-900">{sch.subject_name}</td>
                        <td className="px-3 py-2 text-xs">
                          {sch.live_link ? (
                            <a
                              href={sch.live_link}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 font-semibold text-teal-800 underline"
                            >
                              <span>دخول الحصة</span>
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          ) : (
                            '—'
                          )}
                        </td>
                        {canManageSchedules && (
                          <td className="no-print px-3 py-2 text-left">
                            <button
                              type="button"
                              aria-label={`حذف حصة ${sch.subject_name}`}
                              onClick={() => {
                                setConfirmError(null);
                                setConfirmDialog({type: 'deleteSchedule', schedule: sch});
                              }}
                              className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-rose-200 bg-rose-50 text-rose-700 transition hover:bg-rose-100 hover:text-rose-900"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(confirmDialog)}
        title={
          confirmDialog?.type === 'activateYear'
            ? 'تفعيل العام الدراسي'
            : confirmDialog?.type === 'closeYear'
              ? 'إغلاق العام الدراسي نهائياً'
              : 'حذف حصة من الجدول الدراسي'
        }
        targetLabel={
          confirmDialog?.type === 'activateYear' || confirmDialog?.type === 'closeYear'
            ? `العام الدراسي: ${confirmDialog.year.name}`
            : confirmDialog?.type === 'deleteSchedule'
              ? `${confirmDialog.schedule.subject_name} — ${confirmDialog.schedule.day_of_week} (${confirmDialog.schedule.start_time} – ${confirmDialog.schedule.end_time})`
              : undefined
        }
        description={
          confirmDialog?.type === 'activateYear'
            ? 'سيُعتمد هذا العام كعام دراسي نشط افتراضياً للتسجيلات والفصول الجديدة، دون تعديل السجلات أو الأعوام المغلقة السابقة.'
            : confirmDialog?.type === 'closeYear'
              ? 'إغلاق العام الدراسي إجراء نهائي ينهي القيد النشط لطلاب هذا العام ويحول حالتهم الدراسية إلى مكتملة، مع بقاء جميع السجلات والقيود المالية محفوظة دون حذف.'
              : 'سيتم حذف هذه الحصة من الجدول الدراسي للفصل المحدد ولن تظهر بعد الآن لأولياء الأمور أو الطلبة.'
        }
        confirmLabel={
          confirmDialog?.type === 'activateYear'
            ? 'نعم، تفعيل العام'
            : confirmDialog?.type === 'closeYear'
              ? 'نعم، إغلاق العام نهائياً'
              : 'نعم، حذف الحصة'
        }
        loadingLabel={
          confirmDialog?.type === 'activateYear'
            ? 'جارٍ التفعيل...'
            : confirmDialog?.type === 'closeYear'
              ? 'جارٍ الإغلاق...'
              : 'جارٍ الحذف...'
        }
        tone={confirmDialog?.type === 'activateYear' ? 'primary' : 'danger'}
        loading={busyAction === 'confirm'}
        error={confirmError}
        onClearError={() => setConfirmError(null)}
        onConfirm={handleConfirmAction}
        onCancel={() => {
          setConfirmError(null);
          setConfirmDialog(null);
        }}
      />
    </div>
  );
}

