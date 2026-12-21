import {
  CalendarCheck,
  Check,
  ChevronDown,
  ChevronUp,
  Loader2,
  Lock,
  Save,
  Search,
  X,
} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {AlertBanner} from '../components/ui/AlertBanner';
import {ConfirmDialog} from '../components/ui/ConfirmDialog';
import {Field} from '../components/ui/Field';
import {apiRequest} from '../lib/api';
import {ATTENDANCE_STATUS_AR, formatDateAr, getLocalDateIso} from '../lib/format';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

interface AttendanceViewProps {
  actor: SessionActor;
}

type AttendanceStatus = 'present' | 'absent' | 'late' | 'excused';
type MarkEntry = {status: AttendanceStatus; notes: string};

const STATUS_ORDER: readonly AttendanceStatus[] = ['present', 'absent', 'late', 'excused'];

const STATUS_ACTIVE_CLASSES: Record<AttendanceStatus, string> = {
  present: 'border-emerald-700 bg-emerald-700 text-white',
  absent: 'border-rose-700 bg-rose-700 text-white',
  late: 'border-amber-700 bg-amber-700 text-white',
  excused: 'border-sky-700 bg-sky-700 text-white',
};

const STATUS_BADGE_CLASSES: Record<AttendanceStatus, string> = {
  present: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  absent: 'border-rose-200 bg-rose-50 text-rose-800',
  late: 'border-amber-200 bg-amber-50 text-amber-800',
  excused: 'border-sky-200 bg-sky-50 text-sky-800',
};

type PendingChange =
  | {type: 'year'; value: string}
  | {type: 'class'; value: string}
  | {type: 'date'; value: string};

interface DailyReportGroup {
  date: string;
  records: any[];
  counts: Record<AttendanceStatus, number>;
}

function normalizeStatus(value: string | undefined): AttendanceStatus {
  if (value === 'absent' || value === 'late' || value === 'excused') return value;
  return 'present';
}

function pickDefaultAcademicYear(years: any[]): any | null {
  if (!Array.isArray(years) || years.length === 0) return null;
  return years.find((y) => y.is_active) ?? years.find((y) => !y.is_closed) ?? years[0];
}

function countStatuses(values: Iterable<AttendanceStatus>): Record<AttendanceStatus, number> {
  const counts: Record<AttendanceStatus, number> = {present: 0, absent: 0, late: 0, excused: 0};
  for (const st of values) {
    counts[st] += 1;
  }
  return counts;
}

export function AttendanceView({actor}: AttendanceViewProps) {
  const [academic, setAcademic] = useState<any | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [academicYearId, setAcademicYearId] = useState('');
  const [classId, setClassId] = useState('');
  const [sessionDate, setSessionDate] = useState(getLocalDateIso());
  const [sessionData, setSessionData] = useState<any | null>(null);
  const [loadingSession, setLoadingSession] = useState(false);
  const [marks, setMarks] = useState<Record<number, MarkEntry>>({});
  const [initialMarks, setInitialMarks] = useState<Record<number, MarkEntry>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [allowUpdate, setAllowUpdate] = useState(false);
  const [reports, setReports] = useState<any[]>([]);
  const [expandedDay, setExpandedDay] = useState<string | null>(null);
  const [message, setMessage] = useState<{type: 'ok' | 'err' | 'warn' | 'info'; text: string} | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmSaveOpen, setConfirmSaveOpen] = useState(false);
  const [confirmSaveError, setConfirmSaveError] = useState<string | null>(null);
  const [pendingChange, setPendingChange] = useState<PendingChange | null>(null);

  const sessionReqIdRef = useRef(0);
  const canManage = actor.permissions.includes('attendance.manage');

  const academicYears: any[] = useMemo(() => academic?.academicYears ?? [], [academic]);
  const allClasses: any[] = useMemo(() => academic?.classes ?? [], [academic]);

  const selectedYear = useMemo(
    () => academicYears.find((y) => String(y.id) === String(academicYearId)) ?? null,
    [academicYears, academicYearId],
  );

  const isYearClosed = Boolean(selectedYear?.is_closed);

  const yearClasses = useMemo(() => {
    if (!academicYearId) return [];
    return allClasses.filter((c) => String(c.academic_year_id) === String(academicYearId));
  }, [allClasses, academicYearId]);

  const selectedClass = useMemo(
    () => allClasses.find((c) => String(c.id) === String(classId)) ?? null,
    [allClasses, classId],
  );

  const selectedYearName = selectedYear?.name ?? selectedClass?.academic_year_name ?? '';
  const selectedClassLabel = selectedClass ? `${selectedClass.grade_name} — ${selectedClass.name_ar}` : '';

  useEffect(() => {
    let active = true;
    setLoadingMeta(true);
    apiRequest('/api/academic/overview')
      .then((ov) => {
        if (!active) return;
        setAcademic(ov);
        const defaultYear = pickDefaultAcademicYear(ov.academicYears ?? []);
        if (defaultYear) {
          const yearIdStr = String(defaultYear.id);
          setAcademicYearId(yearIdStr);
          const classesForYear = (ov.classes ?? []).filter(
            (c: any) => String(c.academic_year_id) === yearIdStr,
          );
          if (classesForYear.length > 0) {
            setClassId(String(classesForYear[0].id));
          } else {
            setClassId('');
          }
        } else {
          setAcademicYearId('');
          setClassId('');
        }
      })
      .catch((err) => {
        if (!active) return;
        setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل الفصول والأعوام الدراسية.')});
      })
      .finally(() => {
        if (active) setLoadingMeta(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const loadSession = useCallback(async () => {
    const reqId = ++sessionReqIdRef.current;
    if (!classId) {
      setSessionData(null);
      setReports([]);
      setMarks({});
      setInitialMarks({});
      setAllowUpdate(false);
      setLoadingSession(false);
      return;
    }
    setLoadingSession(true);
    try {
      const [sesRes, repRes] = await Promise.all([
        apiRequest(`/api/ops/attendance/session?classId=${classId}&sessionDate=${sessionDate}`),
        apiRequest<{records: any[]}>(`/api/ops/attendance/reports?classId=${classId}`),
      ]);
      if (reqId !== sessionReqIdRef.current) return;
      setSessionData(sesRes);
      const nextReports = Array.isArray(repRes.records) ? repRes.records : [];
      setReports(nextReports);
      const nextMarks: Record<number, MarkEntry> = {};
      const nextInitial: Record<number, MarkEntry> = {};
      for (const stu of sesRes.students ?? []) {
        const existing = (sesRes.records ?? []).find((r: any) => r.student_id === stu.student_id);
        const entry: MarkEntry = {
          status: normalizeStatus(existing?.status),
          notes: existing?.notes ?? '',
        };
        nextMarks[stu.student_id] = entry;
        nextInitial[stu.student_id] = {status: entry.status, notes: entry.notes};
      }
      setMarks(nextMarks);
      setInitialMarks(nextInitial);
      setAllowUpdate(false);
    } catch (err) {
      if (reqId !== sessionReqIdRef.current) return;
      setSessionData(null);
      setReports([]);
      setMarks({});
      setInitialMarks({});
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل كشف الحضور.')});
    } finally {
      if (reqId === sessionReqIdRef.current) {
        setLoadingSession(false);
      }
    }
  }, [classId, sessionDate]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  const students: any[] = useMemo(() => sessionData?.students ?? [], [sessionData]);

  const isDirty = useMemo(() => {
    if (loadingSession || !sessionData || students.length === 0) return false;
    return students.some((stu) => {
      const cur = marks[stu.student_id] ?? {status: 'present', notes: ''};
      const init = initialMarks[stu.student_id] ?? {status: 'present', notes: ''};
      return cur.status !== init.status || cur.notes !== init.notes;
    });
  }, [loadingSession, sessionData, students, marks, initialMarks]);

  const summaryCounts = useMemo(
    () => countStatuses(students.map((s) => marks[s.student_id]?.status ?? 'present')),
    [students, marks],
  );

  const filteredStudents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return students;
    return students.filter((s) => {
      const name = String(s.full_name ?? '').toLowerCase();
      const code = String(s.student_code ?? '').toLowerCase();
      return name.includes(q) || code.includes(q);
    });
  }, [students, searchQuery]);

  const dailyHistory = useMemo<DailyReportGroup[]>(() => {
    const map = new Map<string, any[]>();
    for (const r of reports) {
      const dateKey = formatDateAr(r.session_date);
      if (!map.has(dateKey)) {
        map.set(dateKey, []);
      }
      map.get(dateKey)!.push(r);
    }
    const sortedDates = Array.from(map.keys()).sort((a, b) => b.localeCompare(a)).slice(0, 14);
    return sortedDates.map((date) => {
      const recs = map.get(date) ?? [];
      return {
        date,
        records: recs,
        counts: countStatuses(recs.map((r) => normalizeStatus(r.status))),
      };
    });
  }, [reports]);

  const historyTableRows = useMemo(() => {
    const out: any[] = [];
    for (const day of dailyHistory) {
      for (const r of day.records) out.push(r);
    }
    return out;
  }, [dailyHistory]);

  const applyChange = useCallback(
    (change: PendingChange) => {
      setMessage(null);
      setConfirmSaveError(null);
      setExpandedDay(null);
      if (change.type === 'year') {
        setAcademicYearId(change.value);
        setSearchQuery('');
        const classesForYear = allClasses.filter((c) => String(c.academic_year_id) === change.value);
        setClassId(classesForYear.length > 0 ? String(classesForYear[0].id) : '');
      } else if (change.type === 'class') {
        setClassId(change.value);
        setSearchQuery('');
      } else if (change.type === 'date') {
        setSessionDate(change.value);
      }
    },
    [allClasses],
  );

  const requestChange = (change: PendingChange) => {
    if (change.type === 'year' && change.value === academicYearId) return;
    if (change.type === 'class' && change.value === classId) return;
    if (change.type === 'date' && change.value === sessionDate) return;
    if (isDirty) {
      setPendingChange(change);
      return;
    }
    applyChange(change);
  };

  const canEditMarks = canManage && !isYearClosed && !loadingSession && !saving;
  const canOpenSave =
    canManage &&
    !isYearClosed &&
    !loadingSession &&
    !loadingMeta &&
    !saving &&
    Boolean(sessionData) &&
    students.length > 0 &&
    (!sessionData?.sessionId || allowUpdate);

  const isUpdateMode = Boolean(sessionData?.sessionId);

  const handleConfirmSave = async () => {
    if (!sessionData || students.length === 0 || isYearClosed) return;
    setSaving(true);
    setConfirmSaveError(null);
    setMessage(null);
    try {
      await apiRequest('/api/ops/attendance/session', {
        method: 'POST',
        body: {
          academicYearId: selectedClass?.academic_year_id ?? students[0].academic_year_id,
          classId: Number(classId),
          sessionDate,
          allowUpdate,
          records: students.map((s) => ({
            studentId: s.student_id,
            status: marks[s.student_id]?.status ?? 'present',
            notes: marks[s.student_id]?.notes ?? '',
          })),
        },
      });
      setConfirmSaveOpen(false);
      const okMsg = isUpdateMode
        ? summaryCounts.absent > 0
          ? 'تم تحديث كشف الحضور وإعادة إرسال تنبيهات الغياب لأولياء الأمور المسجلين.'
          : 'تم تحديث كشف الحضور بنجاح.'
        : summaryCounts.absent > 0
          ? 'تم حفظ كشف الحضور وإرسال تنبيهات الغياب لأولياء الأمور المسجلين.'
          : 'تم حفظ كشف الحضور بنجاح.';
      setMessage({type: 'ok', text: okMsg});
      await loadSession();
    } catch (err) {
      setConfirmSaveError(toUserFriendlyErrorMessage(err, 'تعذر حفظ الحضور.'));
    } finally {
      setSaving(false);
    }
  };

  const updateStudentMark = (studentId: number, patch: Partial<MarkEntry>) => {
    setMarks((prev) => {
      const current = prev[studentId] ?? {status: 'present', notes: ''};
      return {...prev, [studentId]: {...current, ...patch}};
    });
  };

  const confirmDescription = useMemo(() => {
    const countsLine = `الملخص: حاضر ${summaryCounts.present} • غائب ${summaryCounts.absent} • متأخر ${summaryCounts.late} • غائب بعذر ${summaryCounts.excused}.`;
    const defaultPresentNote = 'أي طالب لم تُغيّر حالته سيُحفظ بحالة «حاضر».';
    const absenceLine =
      summaryCounts.absent > 0
        ? isUpdateMode
          ? `عدد الطلاب الغائبين: ${summaryCounts.absent}. تنبيه: حفظ التعديل على كشف محفوظ مسبقاً يُعيد إرسال تنبيهات الغياب إلى أولياء الأمور المسجلين للطلاب الغائبين.`
          : `عدد الطلاب الغائبين: ${summaryCounts.absent}. سيصل تنبيه غياب إلى أولياء أمورهم المسجلين.`
        : isUpdateMode
          ? 'لا يوجد طلاب غائبون في هذا الكشف حالياً. عند تعديل كشف محفوظ مسبقاً مع تسجيل غياب يُعيد النظام إرسال تنبيهات الغياب لأولياء الأمور المسجلين.'
          : 'لا يوجد طلاب غائبون في هذا الكشف، لذا لن تُرسل تنبيهات غياب.';
    return `${countsLine} ${defaultPresentNote} ${absenceLine}`;
  }, [summaryCounts, isUpdateMode]);

  const contextSummaryText = selectedClassLabel
    ? `${selectedClassLabel}${selectedYearName ? ` • ${selectedYearName}` : ''} • ${formatDateAr(sessionDate)}`
    : `${formatDateAr(sessionDate)}`;

  return (
    <div className="space-y-5">
      {message && <AlertBanner type={message.type} message={message.text} onClose={() => setMessage(null)} />}

      <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
        <div className="mb-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CalendarCheck className="h-5 w-5 shrink-0 text-teal-800" />
              <h2 className="font-display text-base font-bold text-slate-900">رصد الحضور والغياب اليومي</h2>
            </div>
            {isDirty && !isYearClosed && (
              <span className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-900">
                توجد تعديلات غير محفوظة
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="السنة الدراسية" htmlFor="attendance-year-select">
              <select
                id="attendance-year-select"
                value={academicYearId}
                disabled={loadingMeta || saving}
                onChange={(e) => requestChange({type: 'year', value: e.target.value})}
                className={inputClasses(false)}
              >
                {loadingMeta ? (
                  <option value="">جارٍ تحميل السنوات...</option>
                ) : academicYears.length === 0 ? (
                  <option value="">لا توجد سنوات دراسية</option>
                ) : (
                  academicYears.map((y) => (
                    <option key={y.id} value={y.id}>
                      {y.name}
                      {y.is_closed ? ' (مغلقة)' : y.is_active ? ' (نشطة)' : ''}
                    </option>
                  ))
                )}
              </select>
            </Field>

            <Field label="الفصل الدراسي" htmlFor="attendance-class-select">
              <select
                id="attendance-class-select"
                value={classId}
                disabled={loadingMeta || saving || yearClasses.length === 0}
                onChange={(e) => requestChange({type: 'class', value: e.target.value})}
                className={inputClasses(false)}
              >
                {loadingMeta ? (
                  <option value="">جارٍ تحميل الفصول...</option>
                ) : yearClasses.length === 0 ? (
                  <option value="">لا توجد فصول في هذه السنة</option>
                ) : (
                  yearClasses.map((c) => {
                    const yrName = c.academic_year_name ?? selectedYearName;
                    return (
                      <option key={c.id} value={c.id}>
                        {c.grade_name} — {c.name_ar}
                        {yrName ? ` (${yrName}${isYearClosed ? ' • مغلقة' : ''})` : ''}
                      </option>
                    );
                  })
                )}
              </select>
            </Field>

            <Field label="تاريخ الحصة" htmlFor="attendance-session-date">
              <input
                id="attendance-session-date"
                type="date"
                value={sessionDate}
                disabled={loadingMeta || saving || !classId}
                onChange={(e) => requestChange({type: 'date', value: e.target.value})}
                className={inputClasses(false, 'font-mono-num')}
              />
            </Field>
          </div>
        </div>

        {isYearClosed && (
          <AlertBanner
            type="warn"
            className="mb-4"
            message={`السنة الدراسية «${selectedYearName}» مغلقة؛ تم تعطيل التسجيل وتعديل الحضور في الواجهة لحماية سجلاتها، ويمكنك الاطلاع على البيانات السابقة فقط.`}
          />
        )}

        {!loadingSession && sessionData?.sessionId && (
          <div className="mb-4 flex flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex items-start gap-2">
              {isYearClosed && <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-800" />}
              <span>
                تم رصد حضور هذا الفصل في هذا التاريخ مسبقاً (يُمنع التكرار تلقائياً).
                {isYearClosed ? ' التعديل متوقف لأن السنة الدراسية مغلقة.' : ''}
              </span>
            </div>
            {canManage && (
              <label
                className={`flex items-center gap-2 font-bold ${
                  isYearClosed || loadingSession || saving ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                }`}
              >
                <input
                  type="checkbox"
                  checked={allowUpdate}
                  disabled={isYearClosed || loadingSession || saving}
                  onChange={(e) => setAllowUpdate(e.target.checked)}
                  className="h-4 w-4 accent-amber-800 disabled:cursor-not-allowed"
                />
                <span>تفعيل التعديل الموثق للسجل</span>
              </label>
            )}
          </div>
        )}

        {loadingMeta || loadingSession ? (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-col items-center justify-center gap-2 py-12 text-sm text-slate-600"
          >
            <Loader2 className="h-6 w-6 animate-spin text-teal-800" />
            <span>{loadingMeta ? 'جارٍ تحميل السنوات والفصول الدراسية...' : 'جارٍ تحميل كشف الحضور والطلاب...'}</span>
          </div>
        ) : !classId ? (
          <p className="py-8 text-center text-sm text-slate-500">
            {selectedYear
              ? `لا توجد فصول دراسية مسجلة في السنة الدراسية «${selectedYearName}».`
              : 'اختر السنة الدراسية والفصل لعرض كشف الحضور.'}
          </p>
        ) : !sessionData || students.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-500">لا يوجد طلاب نشطون مسجلون في هذا الفصل.</p>
        ) : (
          <div className="space-y-4">
            {/* Summary Bar */}
            <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="text-xs text-slate-700">
                  <span className="font-bold text-slate-900">كشف الحضور: </span>
                  <span>{contextSummaryText}</span>
                </div>
                <span className="font-mono-num text-[11px] font-semibold text-slate-600">
                  إجمالي الطلاب: {students.length}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {STATUS_ORDER.map((st) => (
                  <div
                    key={st}
                    className={`flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${STATUS_BADGE_CLASSES[st]}`}
                  >
                    <span>{ATTENDANCE_STATUS_AR[st]}</span>
                    <span className="font-mono-num text-sm font-bold">{summaryCounts[st]}</span>
                  </div>
                ))}
              </div>

              <p className="text-[11px] leading-relaxed text-slate-600">
                تذكير: أي طالب لم تُغيّر حالته يُحفظ تلقائياً بحالة <strong className="text-slate-900">«حاضر»</strong>.
                {isUpdateMode && ' عند تعديل كشف محفوظ مسبقاً، يُعيد الحفظ إرسال تنبيهات الغياب لأولياء الأمور المسجلين.'}
              </p>
            </div>

            {/* Instant Search */}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <Field
                label="بحث عن طالب (بالاسم أو الرقم التعريفي)"
                htmlFor="attendance-student-search"
                className="w-full sm:max-w-sm"
              >
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 right-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    id="attendance-student-search"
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
              {searchQuery.trim() && (
                <p className="text-xs font-medium text-slate-600">
                  عرض <span className="font-mono-num font-bold text-slate-900">{filteredStudents.length}</span> من{' '}
                  <span className="font-mono-num font-bold text-slate-900">{students.length}</span> طالب
                </p>
              )}
            </div>

            {filteredStudents.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-6 text-center text-sm text-slate-600">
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
                {/* Mobile Cards (< md) */}
                <div className="space-y-3 md:hidden">
                  {filteredStudents.map((stu) => {
                    const current = marks[stu.student_id] ?? {status: 'present', notes: ''};
                    return (
                      <div
                        key={stu.student_id}
                        className="space-y-3 rounded-xl border border-slate-200 bg-white p-3.5 shadow-2xs"
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-bold leading-snug text-slate-900 break-words">
                            {stu.full_name}
                          </div>
                          <div className="font-mono-num mt-0.5 text-xs text-teal-900">{stu.student_code}</div>
                        </div>

                        <div className="grid grid-cols-2 gap-2" role="group" aria-label={`حالة الحضور للطالب ${stu.full_name}`}>
                          {STATUS_ORDER.map((st) => {
                            const active = current.status === st;
                            return (
                              <button
                                key={st}
                                type="button"
                                aria-pressed={active}
                                disabled={!canEditMarks}
                                onClick={() => updateStudentMark(stu.student_id, {status: st})}
                                className={`min-h-[42px] rounded-xl border px-2 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-60 ${
                                  active
                                    ? STATUS_ACTIVE_CLASSES[st]
                                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                                }`}
                              >
                                {ATTENDANCE_STATUS_AR[st]}
                              </button>
                            );
                          })}
                        </div>

                        <input
                          type="text"
                          aria-label={`ملاحظة للطالب ${stu.full_name}`}
                          disabled={!canEditMarks}
                          value={current.notes}
                          onChange={(e) => updateStudentMark(stu.student_id, {notes: e.target.value})}
                          placeholder="ملاحظة اختيارية"
                          className={inputClasses(false, 'text-xs disabled:bg-slate-50 disabled:text-slate-500')}
                        />
                      </div>
                    );
                  })}
                </div>

                {/* Desktop Table (>= md) */}
                <div className="hidden overflow-x-auto rounded-xl border border-slate-200 md:block">
                  <table className="w-full text-right text-sm">
                    <thead className="bg-slate-50 text-xs text-slate-600">
                      <tr>
                        <th className="px-3 py-2.5">الرقم التعريفي</th>
                        <th className="px-3 py-2.5">اسم الطالب</th>
                        <th className="px-3 py-2.5">الحالة</th>
                        <th className="px-3 py-2.5">ملاحظة</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredStudents.map((stu) => {
                        const current = marks[stu.student_id] ?? {status: 'present', notes: ''};
                        return (
                          <tr key={stu.student_id}>
                            <td className="font-mono-num whitespace-nowrap px-3 py-2 text-xs text-teal-900">
                              {stu.student_code}
                            </td>
                            <td className="px-3 py-2 font-semibold text-slate-900">{stu.full_name}</td>
                            <td className="px-3 py-2">
                              <div className="flex flex-wrap gap-1.5" role="group" aria-label={`حالة الحضور للطالب ${stu.full_name}`}>
                                {STATUS_ORDER.map((st) => {
                                  const active = current.status === st;
                                  return (
                                    <button
                                      key={st}
                                      type="button"
                                      aria-pressed={active}
                                      disabled={!canEditMarks}
                                      onClick={() => updateStudentMark(stu.student_id, {status: st})}
                                      className={`min-h-[40px] rounded-lg border px-3 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-60 ${
                                        active
                                          ? STATUS_ACTIVE_CLASSES[st]
                                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                                      }`}
                                    >
                                      {ATTENDANCE_STATUS_AR[st]}
                                    </button>
                                  );
                                })}
                              </div>
                            </td>
                            <td className="px-3 py-2">
                              <input
                                type="text"
                                aria-label={`ملاحظة للطالب ${stu.full_name}`}
                                disabled={!canEditMarks}
                                value={current.notes}
                                onChange={(e) => updateStudentMark(stu.student_id, {notes: e.target.value})}
                                placeholder="ملاحظة اختيارية"
                                className="min-h-[40px] w-full rounded-lg border border-slate-200 px-2.5 text-xs focus:border-teal-800 focus:outline-none disabled:bg-slate-50 disabled:text-slate-500"
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {/* Save Bar with Session Context */}
            {canManage && (
              <div className="sticky bottom-[59px] z-10 -mx-4 border-t border-slate-200 bg-white/95 px-3 py-2 shadow-[0_-4px_12px_rgba(15,23,42,0.06)] backdrop-blur sm:mx-0 sm:rounded-xl sm:border sm:bg-slate-50/95 sm:px-4 sm:py-3 sm:shadow-none lg:static lg:bg-slate-50 lg:backdrop-blur-none">
                <div className="flex flex-row items-center justify-between gap-2 sm:gap-2.5">
                  <div className="min-w-0 flex-1 space-y-0.5 text-xs text-slate-700">
                    <div className="hidden truncate font-semibold text-slate-900 sm:block">{contextSummaryText}</div>
                    <div className="hidden flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] sm:flex">
                      <span className="text-emerald-800">حاضر: <strong className="font-mono-num">{summaryCounts.present}</strong></span>
                      <span className="text-rose-800">غائب: <strong className="font-mono-num">{summaryCounts.absent}</strong></span>
                      <span className="text-amber-800">متأخر: <strong className="font-mono-num">{summaryCounts.late}</strong></span>
                      <span className="text-sky-800">بعذر: <strong className="font-mono-num">{summaryCounts.excused}</strong></span>
                    </div>
                    <div className="truncate text-[11px] font-medium leading-tight text-slate-800 sm:hidden">
                      غائب <strong className="font-mono-num text-rose-800">{summaryCounts.absent}</strong> • متأخر{' '}
                      <strong className="font-mono-num text-amber-800">{summaryCounts.late}</strong> • من{' '}
                      <strong className="font-mono-num">{students.length}</strong> طالب
                    </div>
                    {searchQuery.trim() && (
                      <div className="truncate text-[10px] leading-tight text-slate-500 sm:text-[11px]">
                        <span className="sm:hidden">الحفظ للكل ({students.length})</span>
                        <span className="hidden sm:inline">
                          الحفظ يشمل جميع طلاب الفصل ({students.length}) وليس نتائج البحث فقط.
                        </span>
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmSaveError(null);
                      setConfirmSaveOpen(true);
                    }}
                    disabled={!canOpenSave}
                    className={buttonClasses(
                      'primary',
                      'lg',
                      'shrink-0 whitespace-nowrap max-sm:min-h-[42px] max-sm:px-3 max-sm:text-xs sm:w-auto',
                    )}
                  >
                    {isUpdateMode ? <Check className="h-4 w-4" /> : <Save className="h-4 w-4" />}
                    <span>
                      {saving
                        ? 'جارٍ الحفظ...'
                        : isYearClosed
                          ? 'الحفظ متوقف (سنة مغلقة)'
                          : isUpdateMode
                            ? 'حفظ تعديل الكشف'
                            : 'حفظ كشف الحضور'}
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Attendance Report History */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-display text-base font-bold text-slate-900">سجل الحضور الأخير للفصل</h3>
          {dailyHistory.length > 0 && (
            <span className="text-xs text-slate-500">
              أحدث {dailyHistory.length} {dailyHistory.length === 1 ? 'يوم' : dailyHistory.length === 2 ? 'يومين' : dailyHistory.length <= 10 ? 'أيام' : 'يوماً'} (بحد أقصى 14 يوماً)
            </span>
          )}
        </div>

        {loadingSession ? (
          <div className="flex items-center justify-center gap-2 py-6 text-xs text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin text-teal-800" />
            <span>جارٍ تحميل السجل التاريخي...</span>
          </div>
        ) : dailyHistory.length === 0 ? (
          <p className="py-4 text-center text-xs text-slate-500">لا توجد سجلات سابقة لهذا الفصل.</p>
        ) : (
          <div className="space-y-4">
            {/* Grouped Daily Summary Cards (Mobile primary + quick overview on desktop) */}
            <div className="grid grid-cols-1 gap-2.5 md:hidden">
              {dailyHistory.map((day) => {
                const isExpanded = expandedDay === day.date;
                return (
                  <div key={day.date} className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedDay(isExpanded ? null : day.date)}
                      className="flex w-full items-center justify-between gap-2 bg-slate-50 px-3.5 py-3 text-right transition hover:bg-slate-100"
                    >
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex items-center gap-2">
                          <span className="font-mono-num text-sm font-bold text-slate-900">{day.date}</span>
                          <span className="font-mono-num text-[11px] text-slate-500">({day.records.length} طالب)</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {STATUS_ORDER.map((st) => (
                            <span
                              key={st}
                              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${STATUS_BADGE_CLASSES[st]}`}
                            >
                              <span>{ATTENDANCE_STATUS_AR[st]}</span>
                              <span className="font-mono-num font-bold">{day.counts[st]}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                      {isExpanded ? (
                        <ChevronUp className="h-4 w-4 shrink-0 text-slate-500" />
                      ) : (
                        <ChevronDown className="h-4 w-4 shrink-0 text-slate-500" />
                      )}
                    </button>
                    {isExpanded && (
                      <div className="divide-y divide-slate-100 border-t border-slate-200">
                        {day.records.map((r) => {
                          const st = normalizeStatus(r.status);
                          return (
                            <div key={r.id} className="flex items-start justify-between gap-2 px-3.5 py-2.5 text-xs">
                              <div className="min-w-0">
                                <div className="font-semibold text-slate-900 break-words">{r.student_name}</div>
                                {r.student_code && (
                                  <div className="font-mono-num text-[11px] text-slate-500">{r.student_code}</div>
                                )}
                                {r.notes && <div className="mt-0.5 text-[11px] text-slate-600">{r.notes}</div>}
                              </div>
                              <span
                                className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${STATUS_BADGE_CLASSES[st]}`}
                              >
                                {ATTENDANCE_STATUS_AR[st]}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Desktop Grouped Daily Summary + Full Table (>= md) */}
            <div className="hidden space-y-4 md:block">
              <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3">
                {dailyHistory.map((day) => (
                  <div key={day.date} className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="font-mono-num text-xs font-bold text-slate-900">{day.date}</span>
                      <span className="font-mono-num text-[11px] text-slate-500">{day.records.length} طالب</span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {STATUS_ORDER.map((st) => (
                        <span
                          key={st}
                          className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${STATUS_BADGE_CLASSES[st]}`}
                        >
                          <span>{ATTENDANCE_STATUS_AR[st]}</span>
                          <span className="font-mono-num font-bold">{day.counts[st]}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              <div className="overflow-x-auto rounded-xl border border-slate-200">
                <table className="w-full text-right text-xs">
                  <thead className="bg-slate-50 text-slate-600">
                    <tr>
                      <th className="px-3 py-2">التاريخ</th>
                      <th className="px-3 py-2">الطالب</th>
                      <th className="px-3 py-2">الحالة</th>
                      <th className="px-3 py-2">ملاحظة</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {historyTableRows.map((r) => {
                      const st = normalizeStatus(r.status);
                      return (
                        <tr key={r.id}>
                          <td className="font-mono-num whitespace-nowrap px-3 py-2">{formatDateAr(r.session_date)}</td>
                          <td className="px-3 py-2 font-medium">{r.student_name}</td>
                          <td className="px-3 py-2">
                            <span
                              className={`inline-flex rounded-md border px-2 py-0.5 text-[11px] font-semibold ${STATUS_BADGE_CLASSES[st]}`}
                            >
                              {ATTENDANCE_STATUS_AR[st]}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-slate-500">{r.notes || '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {reports.length >= 300 && (
                <p className="text-[11px] text-slate-500">
                  تنبيه: يعرض السجل أحدث 300 قيد أعادها الخادم مجمعةً حتى آخر 14 يوماً.
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Confirm Save Attendance Dialog */}
      <ConfirmDialog
        open={confirmSaveOpen}
        title={isUpdateMode ? 'تأكيد تعديل كشف الحضور' : 'تأكيد حفظ كشف الحضور'}
        targetLabel={contextSummaryText}
        description={confirmDescription}
        confirmLabel={isUpdateMode ? 'تأكيد حفظ التعديل' : 'تأكيد وحفظ الكشف'}
        loadingLabel="جارٍ الحفظ..."
        cancelLabel="إلغاء"
        tone={isUpdateMode || summaryCounts.absent > 0 ? 'warning' : 'primary'}
        loading={saving}
        error={confirmSaveError}
        onClearError={() => setConfirmSaveError(null)}
        onConfirm={handleConfirmSave}
        onCancel={() => {
          if (!saving) {
            setConfirmSaveOpen(false);
            setConfirmSaveError(null);
          }
        }}
      />

      {/* Unsaved Changes Confirmation Dialog */}
      <ConfirmDialog
        open={Boolean(pendingChange)}
        title="توجد تعديلات غير محفوظة"
        targetLabel={contextSummaryText}
        description="أجريت تعديلات على كشف الحضور الحالي لم تُحفظ بعد. إذا تابعت تغيير الفصل أو السنة أو التاريخ فستُفقد هذه التعديلات."
        confirmLabel="متابعة وتجاهل التعديلات"
        cancelLabel="إلغاء والعودة إلى البيانات"
        tone="warning"
        onConfirm={() => {
          if (!pendingChange) return;
          const next = pendingChange;
          setPendingChange(null);
          applyChange(next);
        }}
        onCancel={() => setPendingChange(null)}
      />
    </div>
  );
}
