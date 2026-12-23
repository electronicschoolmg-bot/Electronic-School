import {
  Award,
  Bell,
  BookOpen,
  CalendarCheck,
  Check,
  CreditCard,
  ExternalLink,
  LogOut,
  Megaphone,
  Printer,
  User,
} from 'lucide-react';
import {useCallback, useEffect, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {PWAInstallButton} from '../components/PWAInstallButton';
import {ReceiptModal} from '../components/ReceiptModal';
import {apiRequest} from '../lib/api';
import {FEATURES} from '../lib/features';
import {ATTENDANCE_STATUS_AR, formatDateAr, formatMoney, STUDENT_STATUS_AR} from '../lib/format';

interface ParentPortalViewProps {
  actor: SessionActor;
  onLogout: () => void;
}

export function ParentPortalView({actor, onLogout}: ParentPortalViewProps) {
  const [overview, setOverview] = useState<any | null>(null);
  const [selectedChildId, setSelectedChildId] = useState<number | null>(null);
  const [childDetail, setChildDetail] = useState<any | null>(null);
  const [childTab, setChildTab] = useState<'finance' | 'attendance' | 'exams' | 'schedule'>('finance');
  const [receiptNumber, setReceiptNumber] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest('/api/parent/overview');
      setOverview(res);
      if (!selectedChildId && res.children.length > 0) {
        setSelectedChildId(res.children[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحميل بوابة ولي الأمر.');
    } finally {
      setLoading(false);
    }
  }, [selectedChildId]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (!FEATURES.exams && childTab === 'exams') {
      setChildTab('finance');
    }
  }, [childTab]);

  useEffect(() => {
    if (!selectedChildId) {
      setChildDetail(null);
      return;
    }
    apiRequest(`/api/parent/child/${selectedChildId}`)
      .then((res) => setChildDetail(res))
      .catch((err) => setError(err instanceof Error ? err.message : 'تعذر عرض بيانات الطالب.'));
  }, [selectedChildId]);

  const markAnnouncementRead = async (id: number) => {
    try {
      await apiRequest(`/api/parent/announcements/${id}/read`, {method: 'POST'});
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحديث حالة قراءة الإعلان.');
    }
  };

  const markNotificationRead = async (id: number) => {
    try {
      await apiRequest(`/api/ops/notifications/${id}/read`, {method: 'POST'});
      await loadOverview();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحديث حالة قراءة التنبيه.');
    }
  };

  if (loading && !overview) {
    return <div className="py-14 text-center text-sm text-slate-500">جارٍ تحميل بوابة ولي الأمر...</div>;
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="no-print sticky top-0 z-20 border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <img src="/icon.svg" alt="شعار المدرسة" className="h-9 w-9 rounded-lg border border-slate-200" />
            <div>
              <div className="font-display text-sm font-bold text-slate-900">بوابة ولي الأمر</div>
              <div className="text-[11px] text-slate-500">مرحباً {actor.fullName}</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <PWAInstallButton />
            <button
              type="button"
              onClick={onLogout}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-slate-200 px-3 text-xs font-semibold text-rose-700 hover:bg-rose-50"
            >
              <LogOut className="h-4 w-4" />
              <span>خروج</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-6 px-4 py-5">
        {error && <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">{error}</div>}

        {/* Linked Children Selector */}
        <section>
          <h2 className="font-display mb-3 text-sm font-bold text-slate-700">الأبناء المسجلون المرتبطون بحسابك</h2>
          {(overview?.children ?? []).length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
              لا يوجد أبناء مرتبطون بهذا الحساب حالياً.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {overview.children.map((child: any) => {
                const active = selectedChildId === child.id;
                return (
                  <button
                    key={child.id}
                    type="button"
                    onClick={() => setSelectedChildId(child.id)}
                    className={`flex items-center justify-between rounded-2xl border p-4 text-right transition ${
                      active
                        ? 'border-teal-800 bg-teal-900 text-white shadow-sm'
                        : 'border-slate-200 bg-white text-slate-900 hover:border-teal-300'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <div
                        className={`flex h-11 w-11 items-center justify-center rounded-xl ${
                          active ? 'bg-white/15 text-white' : 'bg-teal-50 text-teal-900'
                        }`}
                      >
                        <User className="h-5 w-5" />
                      </div>
                      <div>
                        <div className="font-display text-sm font-bold">{child.full_name}</div>
                        <div className={`text-xs ${active ? 'text-teal-100' : 'text-slate-500'}`}>
                          {child.grade_name ?? '—'} {child.class_name ? `(${child.class_name})` : ''}
                        </div>
                      </div>
                    </div>
                    <div className="text-left">
                      <div className={`font-mono-num text-xs font-bold ${active ? 'text-white' : 'text-teal-900'}`}>
                        {child.student_code ?? '—'}
                      </div>
                      <div className={`text-[11px] ${active ? 'text-teal-100' : 'text-slate-500'}`}>
                        {STUDENT_STATUS_AR[child.status] ?? child.status}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Selected Child Details */}
        {childDetail && (
          <section className="rounded-2xl border border-slate-200 bg-white p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h3 className="font-display text-base font-bold text-slate-900">{childDetail.student.full_name}</h3>
                <p className="text-xs text-slate-500">
                  <span className="font-mono-num" dir="ltr">{childDetail.student.student_code}</span> • دولة التسجيل:{' '}
                  {childDetail.student.country_name}
                </p>
              </div>
              <div className="no-print flex flex-wrap gap-1.5">
                {[
                  {key: 'finance', label: 'الرسوم والإيصالات', icon: CreditCard},
                  {key: 'attendance', label: 'الحضور والغياب', icon: CalendarCheck},
                  {key: 'exams', label: 'النتائج', icon: Award},
                  {key: 'schedule', label: 'الجدول والروابط', icon: BookOpen},
                ]
                  .filter((t) => FEATURES.exams || t.key !== 'exams')
                  .map((t) => {
                  const Icon = t.icon;
                  return (
                    <button
                      key={t.key}
                      type="button"
                      onClick={() => setChildTab(t.key as any)}
                      className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-3 text-xs font-semibold ${
                        childTab === t.key ? 'bg-teal-900 text-white' : 'bg-slate-100 text-slate-700'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{t.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {childTab === 'finance' && (
              <div className="space-y-4">
                {childDetail.financialStatements.map((fs: any) => (
                  <div key={fs.account.id} className="rounded-xl border border-slate-200 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                      <span className="font-bold text-teal-950">
                        العام الدراسي {fs.account.academic_year_name} ({fs.account.country_name})
                      </span>
                      <div className="flex flex-wrap gap-4 text-xs">
                        <span>
                          الصافي:{' '}
                          <strong className="font-mono-num">
                            {formatMoney(fs.summary.netTotalDue, fs.account.currency_code)}
                          </strong>
                        </span>
                        <span className="text-emerald-800">
                          المدفوع:{' '}
                          <strong className="font-mono-num">
                            {formatMoney(fs.summary.confirmedPaid, fs.account.currency_code)}
                          </strong>
                        </span>
                        {Number(fs.summary.pendingAmount) > 0 && (
                          <span className="text-sky-800">
                            قيد المراجعة:{' '}
                            <strong className="font-mono-num">
                              {formatMoney(fs.summary.pendingAmount, fs.account.currency_code)}
                            </strong>
                          </span>
                        )}
                        <span className="text-amber-800">
                          المتبقي:{' '}
                          <strong className="font-mono-num">
                            {formatMoney(fs.summary.remainingBalance, fs.account.currency_code)}
                          </strong>
                        </span>
                        {Number(fs.summary.creditBalance) > 0 && (
                          <span className="text-teal-900">
                            فائض / رصيد دائن:{' '}
                            <strong className="font-mono-num">
                              {formatMoney(fs.summary.creditBalance, fs.account.currency_code)}
                            </strong>
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {fs.summary.installments.map((inst: any) => (
                        <div key={inst.id} className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2 text-xs">
                          <div>
                            <div className="font-semibold text-slate-900">{inst.title}</div>
                            <div className="text-[11px] text-slate-500">
                              الاستحقاق:{' '}
                              <span className="font-mono-num inline-block" dir="ltr">
                                {inst.dueDate}
                              </span>
                            </div>
                          </div>
                          <div className="text-left">
                            <div className="font-mono-num font-bold">
                              {formatMoney(inst.amountDue, fs.account.currency_code)}
                            </div>
                            <div
                              className={`text-[11px] font-semibold ${
                                inst.status === 'paid'
                                  ? 'text-emerald-700'
                                  : inst.status === 'overdue'
                                    ? 'text-rose-700'
                                    : 'text-amber-700'
                              }`}
                            >
                              {inst.status === 'paid'
                                ? 'مسدد بالكامل'
                                : inst.status === 'partial'
                                  ? `مدفوع جزئياً (${formatMoney(inst.amountPaid)})`
                                  : inst.status === 'overdue'
                                    ? 'متأخر'
                                    : 'مستحق'}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>

                    {(() => {
                      const confirmedPayments = fs.payments.filter((p: any) => p.status === 'confirmed' && p.receipt_number);
                      const pendingPayments = fs.payments.filter((p: any) => p.status === 'pending');
                      const reversedPayments = fs.payments.filter((p: any) => p.status === 'reversed');
                      const rejectedPayments = fs.payments.filter((p: any) => p.status === 'rejected');
                      if (
                        confirmedPayments.length +
                          pendingPayments.length +
                          reversedPayments.length +
                          rejectedPayments.length ===
                        0
                      ) {
                        return null;
                      }
                      return (
                        <div className="mt-4 space-y-3">
                          {confirmedPayments.length > 0 && (
                            <div>
                              <div className="mb-1.5 text-xs font-bold text-slate-700">الإيصالات المعتمدة:</div>
                              <div className="flex flex-wrap gap-2">
                                {confirmedPayments.map((p: any) => (
                                  <button
                                    key={p.id}
                                    type="button"
                                    onClick={() => setReceiptNumber(p.receipt_number)}
                                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-teal-200 bg-teal-50 px-3 text-xs font-semibold text-teal-900 hover:bg-teal-100"
                                  >
                                    <Printer className="h-3.5 w-3.5" />
                                    <span className="font-mono-num">
                                      {p.receipt_number} — {formatMoney(p.account_amount, p.account_currency)}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                          {pendingPayments.length > 0 && (
                            <div>
                              <div className="mb-1.5 text-xs font-bold text-amber-900">دفعات بانتظار اعتماد المحاسب:</div>
                              <div className="flex flex-wrap gap-2">
                                {pendingPayments.map((p: any) => (
                                  <div
                                    key={p.id}
                                    className="inline-flex min-h-[36px] items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 text-xs font-semibold text-amber-900"
                                  >
                                    <span>دفعة قيد المراجعة</span>
                                    <span className="font-mono-num">
                                      {formatMoney(p.account_amount, p.account_currency)}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                          {reversedPayments.length > 0 && (
                            <div>
                              <div className="mb-1.5 text-xs font-bold text-rose-900">إيصالات معكوسة بقيد محاسبي:</div>
                              <div className="flex flex-wrap gap-2">
                                {reversedPayments.map((p: any) => (
                                  <button
                                    key={p.id}
                                    type="button"
                                    disabled={!p.receipt_number}
                                    onClick={() => p.receipt_number && setReceiptNumber(p.receipt_number)}
                                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 text-xs font-semibold text-rose-800 hover:bg-rose-100 disabled:opacity-60"
                                  >
                                    <Printer className="h-3.5 w-3.5" />
                                    <span className="font-mono-num">
                                      {p.receipt_number ?? '—'} (إيصال معكوس بقيد) —{' '}
                                      {formatMoney(p.account_amount, p.account_currency)}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                          {rejectedPayments.length > 0 && (
                            <div>
                              <div className="mb-1.5 text-xs font-bold text-rose-900">دفعات مرفوضة:</div>
                              <div className="space-y-1.5">
                                {rejectedPayments.map((p: any) => (
                                  <div
                                    key={p.id}
                                    className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
                                  >
                                    <span className="font-semibold">دفعة مرفوضة:</span>{' '}
                                    <span className="font-mono-num font-bold">
                                      {formatMoney(p.account_amount, p.account_currency)}
                                    </span>
                                    {p.notes ? <span className="mr-2 text-rose-700">— {p.notes}</span> : null}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                ))}

                {(childDetail.unlinkedRenewalPayments ?? []).length > 0 && (
                  <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-2">
                    <div className="text-xs font-bold text-slate-900">
                      طلبات تجديد القيد والدفعات الأولى غير المعتمدة بعد
                    </div>
                    <div className="space-y-2">
                      {childDetail.unlinkedRenewalPayments.map((up: any) => (
                        <div
                          key={up.id}
                          className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                            up.status === 'rejected'
                              ? 'border-rose-200 bg-rose-50 text-rose-900'
                              : 'border-amber-200 bg-amber-50 text-amber-900'
                          }`}
                        >
                          <div>
                            <span className="font-bold">
                              {up.status === 'rejected' ? 'طلب مرفوض' : 'طلب قيد المراجعة'}
                            </span>
                            {up.academic_year_name ? ` — العام ${up.academic_year_name}` : ''}
                            {up.target_country_name ? ` (${up.target_country_name})` : ''}
                            {up.notes ? <div className="mt-0.5 text-[11px] opacity-90">{up.notes}</div> : null}
                          </div>
                          <div className="font-mono-num font-bold">
                            {formatMoney(up.account_amount, up.account_currency)} • {formatDateAr(up.payment_date)}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {childTab === 'attendance' && (
              <div>
                {childDetail.attendance.length === 0 ? (
                  <p className="py-6 text-center text-sm text-slate-500">لا توجد سجلات حضور مسجلة بعد.</p>
                ) : (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {childDetail.attendance.map((a: any, idx: number) => (
                      <div key={idx} className="flex items-center justify-between rounded-xl border border-slate-200 px-3 py-2 text-xs">
                        <span className="font-mono-num">{formatDateAr(a.session_date)}</span>
                        <span className={a.status === 'absent' ? 'font-bold text-rose-700' : 'font-semibold text-emerald-800'}>
                          {ATTENDANCE_STATUS_AR[a.status] ?? a.status}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {FEATURES.exams && childTab === 'exams' && (
              <div className="space-y-4">
                {childDetail.exams.length === 0 ? (
                  <p className="py-6 text-center text-sm text-slate-500">لا توجد نتائج امتحانات منشورة بعد.</p>
                ) : (
                  childDetail.exams.map((ex: any) => (
                    <div key={ex.examinationId} className="rounded-xl border border-slate-200 p-4">
                      <div className="mb-2 flex items-center justify-between">
                        <div>
                          <div className="font-bold text-slate-900">{ex.title}</div>
                          <div className="text-xs text-slate-500">{ex.termName}</div>
                        </div>
                        <div className="text-left">
                          <div className="font-mono-num text-sm font-bold text-teal-900">
                            {ex.total} / {ex.maxTotal} ({ex.percentage}%)
                          </div>
                          <div className={`text-xs font-bold ${ex.passed ? 'text-emerald-800' : 'text-rose-700'}`}>
                            {ex.gradeLabel}
                          </div>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                        {ex.subjects.map((sub: any, idx: number) => (
                          <div key={idx} className="rounded-lg bg-slate-50 px-3 py-2 text-xs">
                            <div className="text-slate-600">{sub.subjectName}</div>
                            <div className="font-mono-num font-bold text-slate-900">
                              {sub.score} / {sub.maxMark}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {childTab === 'schedule' && (
              <div>
                {childDetail.schedules.length === 0 ? (
                  <p className="py-6 text-center text-sm text-slate-500">لم يُنشر جدول دراسي للفصل بعد.</p>
                ) : (
                  <div className="space-y-2">
                    {childDetail.schedules.map((sch: any) => (
                      <div key={sch.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 p-3 text-xs">
                        <div>
                          <span className="font-bold text-slate-900">{sch.day_of_week}</span> —{' '}
                          <span className="font-semibold text-teal-900">{sch.subject_name}</span>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="font-mono-num text-slate-600">
                            {sch.start_time} – {sch.end_time}
                          </span>
                          {sch.live_link && (
                            <a
                              href={sch.live_link}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-teal-900 px-3 font-semibold text-white"
                            >
                              <span>دخول الحصة</span>
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* Announcements & Notifications */}
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <section className="rounded-2xl border border-slate-200 bg-white p-5">
            <div className="mb-3 flex items-center gap-2">
              <Megaphone className="h-4 w-4 text-teal-800" />
              <h3 className="font-display text-sm font-bold text-slate-900">إعلانات المدرسة الموجهة لك</h3>
            </div>
            {(overview?.announcements ?? []).length === 0 ? (
              <p className="text-xs text-slate-500">لا توجد إعلانات جديدة.</p>
            ) : (
              <div className="space-y-2.5">
                {overview.announcements.map((a: any) => (
                  <div key={a.id} className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <strong className="text-slate-900">{a.title}</strong>
                      {!a.is_read && (
                        <button
                          type="button"
                          onClick={() => void markAnnouncementRead(a.id)}
                          className="text-[11px] font-semibold text-teal-800 underline"
                        >
                          تحديد كمقروء
                        </button>
                      )}
                    </div>
                    <p className="mt-1 leading-relaxed text-slate-600">{a.body}</p>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5">
            <div className="mb-3 flex items-center gap-2">
              <Bell className="h-4 w-4 text-teal-800" />
              <h3 className="font-display text-sm font-bold text-slate-900">التنبيهات المالية والأكاديمية</h3>
            </div>
            {(overview?.notifications ?? []).length === 0 ? (
              <p className="text-xs text-slate-500">لا توجد تنبيهات حالياً.</p>
            ) : (
              <div className="space-y-2">
                {overview.notifications.map((n: any) => (
                  <div
                    key={n.id}
                    className={`flex items-start justify-between gap-2 rounded-xl border p-3 text-xs ${
                      n.is_read ? 'border-slate-200 bg-white' : 'border-teal-300 bg-teal-50/50'
                    }`}
                  >
                    <div>
                      <strong className="text-slate-900">{n.title}</strong>
                      <p className="mt-0.5 text-slate-600">{n.message}</p>
                    </div>
                    {!n.is_read && (
                      <button
                        type="button"
                        onClick={() => void markNotificationRead(n.id)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-teal-700 px-2 py-1 text-[11px] font-semibold text-teal-900"
                      >
                        <Check className="h-3 w-3" />
                        <span>تم</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </main>

      <ReceiptModal receiptNumber={receiptNumber} onClose={() => setReceiptNumber(null)} />
    </div>
  );
}
