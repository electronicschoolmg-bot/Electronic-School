import {CalendarCheck, Check, Save} from 'lucide-react';
import {useCallback, useEffect, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {AlertBanner} from '../components/ui/AlertBanner';
import {Field} from '../components/ui/Field';
import {apiRequest} from '../lib/api';
import {ATTENDANCE_STATUS_AR, formatDateAr, getLocalDateIso} from '../lib/format';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

interface AttendanceViewProps {
  actor: SessionActor;
}

export function AttendanceView({actor}: AttendanceViewProps) {
  const [academic, setAcademic] = useState<any | null>(null);
  const [classId, setClassId] = useState('');
  const [sessionDate, setSessionDate] = useState(getLocalDateIso());
  const [sessionData, setSessionData] = useState<any | null>(null);
  const [marks, setMarks] = useState<Record<number, {status: string; notes: string}>>({});
  const [allowUpdate, setAllowUpdate] = useState(false);
  const [reports, setReports] = useState<any[]>([]);
  const [message, setMessage] = useState<{type: 'ok' | 'err'; text: string} | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<{type: 'ok' | 'err'; text: string} | null>(null);
  const [saving, setSaving] = useState(false);

  const canManage = actor.permissions.includes('attendance.manage');

  useEffect(() => {
    apiRequest('/api/academic/overview')
      .then((ov) => {
        setAcademic(ov);
        if (ov.classes.length > 0) {
          setClassId(String(ov.classes[0].id));
        }
      })
      .catch((err) => {
        setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل الفصول والأعوام الدراسية.')});
      });
  }, []);

  const loadSession = useCallback(async () => {
    if (!classId) return;
    try {
      const [sesRes, repRes] = await Promise.all([
        apiRequest(`/api/ops/attendance/session?classId=${classId}&sessionDate=${sessionDate}`),
        apiRequest<{records: any[]}>(`/api/ops/attendance/reports?classId=${classId}`),
      ]);
      setSessionData(sesRes);
      setReports(repRes.records);
      const nextMarks: Record<number, {status: string; notes: string}> = {};
      for (const stu of sesRes.students) {
        const existing = sesRes.records.find((r: any) => r.student_id === stu.student_id);
        nextMarks[stu.student_id] = {
          status: existing?.status ?? 'present',
          notes: existing?.notes ?? '',
        };
      }
      setMarks(nextMarks);
      setAllowUpdate(false);
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل كشف الحضور.')});
    }
  }, [classId, sessionDate]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  const handleSave = async () => {
    if (!sessionData || sessionData.students.length === 0) return;
    const selectedClass = academic?.classes?.find((c: any) => String(c.id) === String(classId));
    setSaving(true);
    setMessage(null);
    setSaveFeedback(null);
    try {
      await apiRequest('/api/ops/attendance/session', {
        method: 'POST',
        body: {
          academicYearId: selectedClass?.academic_year_id ?? sessionData.students[0].academic_year_id,
          classId: Number(classId),
          sessionDate,
          allowUpdate,
          records: sessionData.students.map((s: any) => ({
            studentId: s.student_id,
            status: marks[s.student_id]?.status ?? 'present',
            notes: marks[s.student_id]?.notes ?? '',
          })),
        },
      });
      const okMsg = 'تم حفظ كشف الحضور وإرسال تنبيهات الغياب لأولياء الأمور.';
      setMessage({type: 'ok', text: okMsg});
      setSaveFeedback({type: 'ok', text: okMsg});
      await loadSession();
    } catch (err) {
      const errMsg = toUserFriendlyErrorMessage(err, 'تعذر حفظ الحضور.');
      setMessage({type: 'err', text: errMsg});
      setSaveFeedback({type: 'err', text: errMsg});
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      {message && <AlertBanner type={message.type} message={message.text} onClose={() => setMessage(null)} />}

      <div className="rounded-2xl border border-slate-200 bg-white p-5">
        <div className="mb-4 flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
          <div className="flex items-center gap-2 self-start sm:self-center">
            <CalendarCheck className="h-5 w-5 text-teal-800" />
            <h2 className="font-display text-base font-bold text-slate-900">رصد الحضور والغياب اليومي</h2>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="الفصل الدراسي" htmlFor="attendance-class-select">
              <select
                id="attendance-class-select"
                value={classId}
                onChange={(e) => {
                  setSaveFeedback(null);
                  setClassId(e.target.value);
                }}
                className={inputClasses(false)}
              >
                {(academic?.classes ?? []).map((c: any) => (
                  <option key={c.id} value={c.id}>
                    {c.grade_name} — {c.name_ar}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="تاريخ الحصة" htmlFor="attendance-session-date">
              <input
                id="attendance-session-date"
                type="date"
                value={sessionDate}
                onChange={(e) => {
                  setSaveFeedback(null);
                  setSessionDate(e.target.value);
                }}
                className={inputClasses(false, 'font-mono-num')}
              />
            </Field>
          </div>
        </div>

        {sessionData?.sessionId && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <span>تم رصد حضور هذا الفصل في هذا التاريخ مسبقاً (يمنع التكرار تلقائياً).</span>
            {canManage && (
              <label className="flex cursor-pointer items-center gap-1.5 font-bold">
                <input
                  type="checkbox"
                  checked={allowUpdate}
                  onChange={(e) => setAllowUpdate(e.target.checked)}
                  className="h-4 w-4 accent-amber-800"
                />
                <span>تفعيل التعديل الموثق للسجل</span>
              </label>
            )}
          </div>
        )}

        {!sessionData || sessionData.students.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-500">لا يوجد طلاب نشطون مسجلون في هذا الفصل.</p>
        ) : (
          <div className="space-y-4">
            <div className="overflow-x-auto rounded-xl border border-slate-200">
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
                  {sessionData.students.map((stu: any) => {
                    const current = marks[stu.student_id] ?? {status: 'present', notes: ''};
                    return (
                      <tr key={stu.student_id}>
                        <td className="font-mono-num px-3 py-2 text-xs text-teal-900">{stu.student_code}</td>
                        <td className="px-3 py-2 font-semibold text-slate-900">{stu.full_name}</td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap gap-1.5">
                            {(['present', 'absent', 'late', 'excused'] as const).map((st) => (
                              <button
                                key={st}
                                type="button"
                                disabled={!canManage}
                                onClick={() =>
                                  setMarks((p) => ({
                                    ...p,
                                    [stu.student_id]: {...current, status: st},
                                  }))
                                }
                                className={`min-h-[40px] rounded-lg border px-3 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-60 ${
                                  current.status === st
                                    ? st === 'absent'
                                      ? 'border-rose-700 bg-rose-700 text-white'
                                      : st === 'present'
                                        ? 'border-emerald-700 bg-emerald-700 text-white'
                                        : 'border-amber-700 bg-amber-700 text-white'
                                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                                }`}
                              >
                                {ATTENDANCE_STATUS_AR[st]}
                              </button>
                            ))}
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          <input
                            type="text"
                            aria-label={`ملاحظة للطالب ${stu.full_name}`}
                            disabled={!canManage}
                            value={current.notes}
                            onChange={(e) =>
                              setMarks((p) => ({
                                ...p,
                                [stu.student_id]: {...current, notes: e.target.value},
                              }))
                            }
                            placeholder="ملاحظة اختيارية"
                            className="min-h-[40px] w-full rounded-lg border border-slate-200 px-2.5 text-xs focus:border-teal-800 focus:outline-none disabled:bg-slate-50"
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {saveFeedback && (
              <AlertBanner
                type={saveFeedback.type}
                message={saveFeedback.text}
                onClose={() => setSaveFeedback(null)}
              />
            )}

            {canManage && (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={saving || (Boolean(sessionData.sessionId) && !allowUpdate)}
                  className={buttonClasses('primary', 'lg')}
                >
                  {sessionData.sessionId ? <Check className="h-4 w-4" /> : <Save className="h-4 w-4" />}
                  <span>{saving ? 'جارٍ الحفظ...' : 'حفظ كشف الحضور'}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Attendance Report History */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5">
        <h3 className="font-display mb-3 text-base font-bold text-slate-900">سجل الحضور الأخير للفصل</h3>
        {reports.length === 0 ? (
          <p className="py-4 text-center text-xs text-slate-500">لا توجد سجلات سابقة لهذا الفصل.</p>
        ) : (
          <div className="overflow-x-auto">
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
                {reports.slice(0, 30).map((r) => (
                  <tr key={r.id}>
                    <td className="font-mono-num px-3 py-2">{formatDateAr(r.session_date)}</td>
                    <td className="px-3 py-2 font-medium">{r.student_name}</td>
                    <td className="px-3 py-2 font-semibold">{ATTENDANCE_STATUS_AR[r.status] ?? r.status}</td>
                    <td className="px-3 py-2 text-slate-500">{r.notes ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

