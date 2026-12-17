import {AlertCircle, ArrowUpLeft, CalendarCheck, CreditCard, Users, UserCheck} from 'lucide-react';
import {useEffect, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import type {AdminTabKey} from '../components/Layout';
import {apiRequest} from '../lib/api';
import {formatDateAr, formatMoney, STUDENT_STATUS_AR} from '../lib/format';

interface DashboardViewProps {
  actor: SessionActor;
  onNavigate: (tab: AdminTabKey) => void;
}

export function DashboardView({actor, onNavigate}: DashboardViewProps) {
  const [summary, setSummary] = useState<any | null>(null);
  const [finance, setFinance] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const canFinance = Array.isArray(actor.permissions) && actor.permissions.includes('finance.view');

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([
      apiRequest('/api/ops/dashboard-summary'),
      canFinance ? apiRequest('/api/finance/dashboard') : Promise.resolve(null),
    ])
      .then(([sumRes, finRes]) => {
        if (!active) return;
        setSummary(sumRes);
        setFinance(finRes);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'تعذر تحميل ملخص لوحة التحكم.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [canFinance]);

  if (loading) {
    return <div className="py-12 text-center text-sm text-slate-500">جارٍ تحميل بيانات المدرسة من قاعدة البيانات...</div>;
  }

  if (error) {
    return <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">{error}</div>;
  }

  const statusCounts: Record<string, number> = {};
  for (const row of summary?.studentsByStatus ?? []) {
    statusCounts[row.status] = Number(row.cnt);
  }
  const activeStudents = statusCounts.active ?? 0;
  const pendingStudents = statusCounts.pending_payment ?? 0;
  const draftStudents = statusCounts.draft ?? 0;

  const attendanceMap: Record<string, number> = {};
  for (const row of summary?.todayAttendance ?? []) {
    attendanceMap[row.status] = Number(row.cnt);
  }

  const currencies = Object.values((finance?.byCurrency ?? {}) as Record<string, any>);

  return (
    <div className="space-y-6">
      {/* Institutional Banner */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div>
            <h1 className="font-display text-lg font-bold text-slate-900 sm:text-xl">
              المدرسة الإلكترونية التعليمية
            </h1>
            <p className="mt-1 text-xs text-slate-600 sm:text-sm">
              مدارس ورياض كامبردج سيتي العالمية – القسم العربي (أونلاين) • معتمدة من وزارة التربية والتعليم – الولاية الشمالية – دنقلا
            </p>
          </div>
          {actor.permissions.includes('students.create') && (
            <button
              type="button"
              onClick={() => onNavigate('students')}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-teal-900 px-4 text-sm font-semibold text-white transition hover:bg-teal-800"
            >
              <span>تسجيل طالب جديد</span>
              <ArrowUpLeft className="h-4 w-4" />
            </button>
          )}
        </div>
      </section>

      {/* Pending Accountant Confirmations Alert */}
      {(summary?.pendingPaymentsCount ?? 0) > 0 && canFinance && (
        <div className="flex flex-col justify-between gap-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 sm:flex-row sm:items-center">
          <div className="flex items-start gap-3">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-amber-800" />
            <div>
              <div className="text-sm font-bold text-amber-950">
                توجد {summary.pendingPaymentsCount} دفعة مالية بانتظار تأكيد المحاسب
              </div>
              <p className="text-xs text-amber-900">
                لا يُعتمد تسجيل الطالب ولا يُنشأ حساب ولي الأمر تلقائياً إلا بعد تأكيد استلام القسط الأول وإصدار الإيصال.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('finance')}
            className="min-h-[40px] shrink-0 rounded-xl bg-amber-800 px-4 text-xs font-semibold text-white hover:bg-amber-900"
          >
            مراجعة وتأكيد المدفوعات
          </button>
        </div>
      )}

      {/* Primary KPI Grid */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between text-slate-500">
            <span className="text-xs font-medium">الطلاب النشطون</span>
            <Users className="h-4 w-4 text-teal-800" />
          </div>
          <div className="font-mono-num mt-2 text-2xl font-bold text-slate-900">{activeStudents}</div>
          <div className="mt-1 text-xs text-slate-500">
            بانتظار التأكيد: {pendingStudents} • مسودات: {draftStudents}
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between text-slate-500">
            <span className="text-xs font-medium">أولياء الأمور النشطون</span>
            <UserCheck className="h-4 w-4 text-teal-800" />
          </div>
          <div className="font-mono-num mt-2 text-2xl font-bold text-slate-900">{summary?.totalGuardians ?? 0}</div>
          <div className="mt-1 text-xs text-slate-500">حسابات مرتبطة بالطلاب والأشقاء</div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between text-slate-500">
            <span className="text-xs font-medium">حضور اليوم</span>
            <CalendarCheck className="h-4 w-4 text-teal-800" />
          </div>
          <div className="font-mono-num mt-2 text-2xl font-bold text-slate-900">
            {attendanceMap.present ?? 0}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            غياب: {attendanceMap.absent ?? 0} • تأخير: {attendanceMap.late ?? 0}
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between text-slate-500">
            <span className="text-xs font-medium">دفعات قيد المراجعة</span>
            <CreditCard className="h-4 w-4 text-amber-700" />
          </div>
          <div className="font-mono-num mt-2 text-2xl font-bold text-slate-900">
            {summary?.pendingPaymentsCount ?? 0}
          </div>
          <div className="mt-1 text-xs text-slate-500">تتطلب اعتماد المحاسب لإصدار الإيصال</div>
        </div>
      </section>

      {/* Multi-Currency Financial Summary (Never mixed without explicit rate!) */}
      {canFinance && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="font-display text-base font-bold text-slate-900">الموقف المالي مفصلاً حسب العملة</h2>
              <p className="text-xs text-slate-500">
                تُعرض كل عملة بشكل مستقل دون خلط؛ وللحصول على إجمالي موحد بسعر صرف موثق انتقل إلى قسم المالية.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('finance')}
              className="text-xs font-semibold text-teal-800 hover:underline"
            >
              التقارير المالية التفصيلية
            </button>
          </div>
          {currencies.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-sm text-slate-500">
              لا توجد حسابات مالية مفتوحة بعد. تبدأ الحسابات تلقائياً عند تسجيل واعتماد أول طالب.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {currencies.map((c) => (
                <div key={c.currencyCode} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                  <div className="flex items-center justify-between">
                    <span className="font-mono-num text-sm font-bold text-teal-900">{c.currencyCode}</span>
                    <span className="text-xs text-slate-500">حسابات هذه العملة</span>
                  </div>
                  <dl className="mt-3 space-y-1.5 text-xs">
                    <div className="flex justify-between">
                      <dt className="text-slate-600">إجمالي المستحق</dt>
                      <dd className="font-mono-num font-semibold text-slate-900">
                        {formatMoney(c.expectedAmount, c.currencyCode)}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-600">المحصل المؤكد</dt>
                      <dd className="font-mono-num font-semibold text-emerald-800">
                        {formatMoney(c.collectedAmount, c.currencyCode)}
                      </dd>
                    </div>
                    <div className="flex justify-between border-t border-slate-200 pt-1.5">
                      <dt className="text-slate-700 font-medium">المتبقي للتحصيل</dt>
                      <dd className="font-mono-num font-bold text-amber-800">
                        {formatMoney(c.remainingAmount, c.currencyCode)}
                      </dd>
                    </div>
                    {Number(c.creditBalance ?? 0) > 0 && (
                      <div className="flex justify-between">
                        <dt className="font-medium text-teal-900">الفائض / الدائن</dt>
                        <dd className="font-mono-num font-bold text-teal-900">
                          {formatMoney(c.creditBalance, c.currencyCode)}
                        </dd>
                      </div>
                    )}
                  </dl>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Stage & Grade Distribution + Recent Activity */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-2xl border border-slate-200 bg-white p-5">
          <h2 className="font-display mb-3 text-base font-bold text-slate-900">توزيع الطلاب حسب المراحل والصفوف</h2>
          {(summary?.studentsByGrade ?? []).length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">لا يوجد طلاب معتمدون حالياً.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs text-slate-500">
                    <th className="py-2 font-medium">المرحلة</th>
                    <th className="py-2 font-medium">الصف الدراسي</th>
                    <th className="py-2 text-left font-medium">عدد الطلاب</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {summary.studentsByGrade.map((g: any, idx: number) => (
                    <tr key={idx}>
                      <td className="py-2 text-slate-600">{g.stage_name}</td>
                      <td className="py-2 font-medium text-slate-900">{g.grade_name}</td>
                      <td className="font-mono-num py-2 text-left font-bold text-teal-900">{g.cnt}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-slate-200 bg-white p-5">
          <h2 className="font-display mb-3 text-base font-bold text-slate-900">أحدث الإعلانات وسجل العمليات</h2>
          <div className="space-y-3">
            {(summary?.recentAnnouncements ?? []).slice(0, 3).map((a: any) => (
              <div key={a.id} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-bold text-slate-900">{a.title}</span>
                  <span className="font-mono-num text-[11px] text-slate-500">{formatDateAr(a.published_at)}</span>
                </div>
                <p className="mt-1 line-clamp-2 text-xs text-slate-600">{a.body}</p>
              </div>
            ))}
            {(summary?.recentAuditLogs ?? []).slice(0, 4).map((l: any) => (
              <div key={l.id} className="flex items-center justify-between border-b border-slate-100 pb-2 text-xs">
                <span className="text-slate-700">
                  <strong className="text-slate-900">{l.actor_name}</strong> — {l.action}
                </span>
                <span className="font-mono-num text-slate-400">{formatDateAr(l.created_at)}</span>
              </div>
            ))}
            {(summary?.recentAnnouncements ?? []).length === 0 && (summary?.recentAuditLogs ?? []).length === 0 && (
              <p className="py-6 text-center text-sm text-slate-500">لا توجد أنشطة مسجلة بعد.</p>
            )}
          </div>
          {Object.keys(statusCounts).length > 0 && (
            <div className="mt-4 flex flex-wrap gap-3 border-t border-slate-100 pt-3 text-xs text-slate-600">
              {Object.entries(statusCounts).map(([st, cnt]) => (
                <span key={st}>
                  {STUDENT_STATUS_AR[st] ?? st}: <strong className="font-mono-num text-slate-900">{cnt}</strong>
                </span>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
