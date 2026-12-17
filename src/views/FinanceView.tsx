import {
  CheckCircle2,
  Globe2,
  Plus,
  Printer,
  RotateCcw,
  ShieldCheck,
  Wallet,
  X,
} from 'lucide-react';
import {type FormEvent, useCallback, useEffect, useRef, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {ReceiptModal} from '../components/ReceiptModal';
import {AlertBanner} from '../components/ui/AlertBanner';
import {ConfirmDialog} from '../components/ui/ConfirmDialog';
import {Field} from '../components/ui/Field';
import {Modal} from '../components/ui/Modal';
import {useOnlineStatus} from '../hooks/useOnlineStatus';
import {apiRequest} from '../lib/api';
import {formatDateAr, formatMoney, getLocalDateIso, makeIdempotencyKey, PAYMENT_STATUS_AR} from '../lib/format';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

interface FinanceViewProps {
  actor: SessionActor;
}

export function FinanceView({actor}: FinanceViewProps) {
  const isOnline = useOnlineStatus();
  const canFinanceView = actor.permissions.includes('finance.view');
  const canConfirm = actor.permissions.includes('finance.confirm_payment');
  const canReverse = actor.permissions.includes('finance.reverse_payment');
  const canManagePlans = actor.permissions.includes('finance.manage_plans');
  const canRecordPay = actor.permissions.includes('finance.record_payment');
  const canExpenses = actor.permissions.includes('finance.expenses');
  const canViewStudents = actor.permissions.includes('students.view');
  const canSeePlans = canFinanceView || canRecordPay || canConfirm || canManagePlans;
  const canSeeExchangeRates = canFinanceView || canConfirm || canManagePlans;

  const [subTab, setSubTab] = useState<'confirmations' | 'plans' | 'payments' | 'expenses' | 'reports'>(
    canConfirm || canFinanceView
      ? 'confirmations'
      : canRecordPay || canReverse
        ? 'payments'
        : canManagePlans
          ? 'plans'
          : canExpenses
            ? 'expenses'
            : 'reports',
  );
  const [dashboard, setDashboard] = useState<any | null>(null);
  const [pendingPayments, setPendingPayments] = useState<any[]>([]);
  const [academic, setAcademic] = useState<any | null>(null);
  const [payments, setPayments] = useState<any[]>([]);
  const [paymentsTotal, setPaymentsTotal] = useState(0);
  const [paymentsOffset, setPaymentsOffset] = useState(0);
  const [paymentsHasMore, setPaymentsHasMore] = useState(false);
  const [filterYearId, setFilterYearId] = useState('');
  const [lastRecordedPayment, setLastRecordedPayment] = useState<any | null>(null);
  const [students, setStudents] = useState<any[]>([]);
  const [expensesData, setExpensesData] = useState<{categories: any[]; expenses: any[]}>({
    categories: [],
    expenses: [],
  });
  const [targetCurrency, setTargetCurrency] = useState('');
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<{type: 'ok' | 'err'; text: string} | null>(null);

  // Confirmations, Rejection & One-Time Guardian Credentials Reveal
  const [confirmTarget, setConfirmTarget] = useState<any | null>(null);
  const [approvedDiscount, setApprovedDiscount] = useState('0');
  const [rejectTarget, setRejectTarget] = useState<any | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [exemptConfirmTarget, setExemptConfirmTarget] = useState<{stu: any; academicYearId: number} | null>(null);
  const [exemptError, setExemptError] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<
    'confirm' | 'reject' | 'reverse' | 'exempt' | 'recordPay' | 'addPlan' | 'addCountry' | 'addRate' | 'addExpense' | null
  >(null);
  const [guardianCredsReveal, setGuardianCredsReveal] = useState<{
    receiptNumber: string;
    studentCode: string;
    guardian: {fullName: string; phone: string; temporaryPassword: string} | null;
  } | null>(null);

  // Reversal & Receipt
  const [reverseTarget, setReverseTarget] = useState<any | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [receiptToView, setReceiptToView] = useState<string | null>(null);

  // Subsequent Payment Form
  const [payForm, setPayForm] = useState({
    studentId: '',
    academicYearId: '',
    receivedAmount: '',
    receivedCurrency: 'SDG',
    exchangeRate: '',
    paymentMethod: 'تحويل بنكي',
    referenceNumber: '',
    paymentDate: getLocalDateIso(),
  });

  // Country & Fee Plan Forms
  const [countryForm, setCountryForm] = useState({code: '', nameAr: '', currencyCode: '', currencyNameAr: ''});
  const [planForm, setPlanForm] = useState({
    academicYearId: '',
    countryCode: 'SD',
    title: '',
    totalAmount: '',
    registrationFee: '0',
    isRegistrationIncluded: true,
    installmentsCount: '4',
  });
  const [rateForm, setRateForm] = useState({fromCurrency: 'SAR', toCurrency: 'SDG', rate: '', notes: ''});

  // Expense Form
  const [expForm, setExpForm] = useState({
    academicYearId: '',
    categoryId: '',
    description: '',
    amount: '',
    currencyCode: 'SDG',
    paymentMethod: 'نقداً',
    responsibleName: actor.fullName,
  });

  const hasInitYearRef = useRef(false);
  const payIdempotencyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    payIdempotencyKeyRef.current = null;
  }, [
    payForm.studentId,
    payForm.academicYearId,
    payForm.receivedAmount,
    payForm.receivedCurrency,
    payForm.exchangeRate,
    payForm.paymentMethod,
    payForm.referenceNumber,
    payForm.paymentDate,
  ]);

  const PAYMENTS_LIMIT = 50;

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const dashParams = new URLSearchParams();
      if (targetCurrency) dashParams.set('targetCurrency', targetCurrency);
      if (filterYearId && filterYearId !== 'all') dashParams.set('academicYearId', filterYearId);
      const dashQs = dashParams.toString() ? `?${dashParams.toString()}` : '';

      const payParams = new URLSearchParams();
      payParams.set('limit', String(PAYMENTS_LIMIT));
      payParams.set('offset', String(paymentsOffset));
      if (filterYearId && filterYearId !== 'all') payParams.set('academicYearId', filterYearId);
      if (!canFinanceView && canReverse) payParams.set('status', 'confirmed');

      const [dashRes, acadRes, countriesRes, feePlansRes, paysRes, pendingPaysRes, stuRes, expRes] =
        await Promise.all([
          canFinanceView ? apiRequest<any>(`/api/finance/dashboard${dashQs}`) : Promise.resolve(null),
          apiRequest<{academicYears: any[]}>('/api/academic/years'),
          canSeePlans
            ? apiRequest<{countries: any[]}>('/api/academic/countries')
            : Promise.resolve({countries: []}),
          canSeePlans
            ? apiRequest<{feePlans: any[]}>('/api/finance/fee-plans')
            : Promise.resolve({feePlans: []}),
          canFinanceView || canReverse
            ? apiRequest<{payments: any[]; total?: number; hasMore?: boolean}>(
                `/api/finance/payments?${payParams.toString()}`,
              )
            : Promise.resolve({payments: [], total: 0, hasMore: false}),
          !canFinanceView && canConfirm
            ? apiRequest<{payments: any[]}>('/api/finance/payments?status=pending&limit=200')
            : Promise.resolve(null),
          canRecordPay || canFinanceView || canConfirm || canViewStudents
            ? apiRequest<{students: any[]}>('/api/finance/payable-students')
            : Promise.resolve({students: []}),
          canExpenses
            ? apiRequest<{categories: any[]; expenses: any[]}>('/api/finance/expenses')
            : Promise.resolve({categories: [], expenses: []}),
        ]);
      setDashboard(dashRes);
      setPendingPayments(canFinanceView ? (dashRes?.pendingPayments ?? []) : (pendingPaysRes?.payments ?? []));
      setAcademic({...acadRes, countries: countriesRes.countries, feePlans: feePlansRes.feePlans});
      setPayments(paysRes.payments);
      setPaymentsTotal(Number(paysRes.total ?? paysRes.payments.length));
      setPaymentsHasMore(Boolean(paysRes.hasMore));
      setStudents(stuRes.students);
      setExpensesData(expRes);

      const openYears = acadRes.academicYears.filter((y: any) => !y.is_closed);
      const activeYear = openYears.find((y: any) => y.is_active) ?? openYears[0] ?? acadRes.academicYears[0];
      if (!hasInitYearRef.current) {
        hasInitYearRef.current = true;
        setFilterYearId(activeYear ? String(activeYear.id) : 'all');
      }
      setPlanForm((p) => ({...p, academicYearId: p.academicYearId || String(activeYear?.id ?? '')}));
      setPayForm((p) => ({...p, academicYearId: p.academicYearId || String(activeYear?.id ?? '')}));
      setExpForm((p) => ({
        ...p,
        academicYearId: p.academicYearId || String(activeYear?.id ?? ''),
        categoryId: p.categoryId || String(expRes.categories[0]?.id ?? ''),
      }));
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل الشؤون المالية.')});
    } finally {
      setLoading(false);
    }
  }, [
    targetCurrency,
    filterYearId,
    paymentsOffset,
    canExpenses,
    canSeePlans,
    canFinanceView,
    canConfirm,
    canReverse,
    canRecordPay,
    canViewStudents,
  ]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleConfirmPayment = async (e: FormEvent) => {
    e.preventDefault();
    if (!confirmTarget) return;
    if (!isOnline) {
      setModalError('لا يمكن تنفيذ الاعتماد المالي وإصدار الإيصال أثناء انقطاع الإنترنت.');
      return;
    }
    setModalError(null);
    setBusyAction('confirm');
    try {
      const res = await apiRequest<{
        receiptNumber: string;
        studentCode: string;
        guardianCredentials: {fullName: string; phone: string; temporaryPassword: string} | null;
      }>(`/api/finance/payments/${confirmTarget.id}/confirm`, {
        method: 'POST',
        body: {approvedDiscount: Number(approvedDiscount || 0)},
      });
      setConfirmTarget(null);
      setModalError(null);
      setApprovedDiscount('0');
      setGuardianCredsReveal({
        receiptNumber: res.receiptNumber,
        studentCode: res.studentCode,
        guardian: res.guardianCredentials,
      });
      await loadAll();
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر تأكيد الدفعة.'));
    } finally {
      setBusyAction(null);
    }
  };

  const executeExemptApprove = async () => {
    if (!exemptConfirmTarget) return;
    const {stu, academicYearId} = exemptConfirmTarget;
    if (!isOnline) {
      setExemptError('لا يمكن تنفيذ الاعتماد بدون تحصيل أثناء انقطاع الإنترنت.');
      return;
    }
    setExemptError(null);
    setBusyAction('exempt');
    try {
      const res = await apiRequest<{
        studentCode: string;
        approvalReason: string;
        guardianCredentials: {fullName: string; phone: string; temporaryPassword: string} | null;
      }>('/api/finance/exempt-approve', {
        method: 'POST',
        body: {
          studentId: stu.id,
          academicYearId,
          reason: stu.is_orphan ? 'اعتماد إعفاء يتيم (رسوم التسجيل = 0)' : 'خطة رسوم بقسط أول صفري معتمد',
        },
      });
      setExemptConfirmTarget(null);
      setExemptError(null);
      setMessage({
        type: 'ok',
        text: `تم اعتماد الطالب ${stu.full_name} (${res.studentCode}) بدون إنشاء دفعة أو إيصال صفري: ${res.approvalReason}`,
      });
      await loadAll();
    } catch (err) {
      setExemptError(toUserFriendlyErrorMessage(err, 'تعذر اعتماد الإعفاء بدون تحصيل.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRejectPayment = async (e: FormEvent) => {
    e.preventDefault();
    if (!rejectTarget) return;
    if (!isOnline) {
      setModalError('لا يمكن رفض الدفعة المعلقة أثناء انقطاع الإنترنت.');
      return;
    }
    setModalError(null);
    setBusyAction('reject');
    try {
      const res = await apiRequest<{revertedStudentStatus: string | null}>(
        `/api/finance/payments/${rejectTarget.id}/reject`,
        {
          method: 'POST',
          body: {reason: rejectReason.trim()},
        },
      );
      setRejectTarget(null);
      setModalError(null);
      setRejectReason('');
      setMessage({
        type: 'ok',
        text:
          res.revertedStudentStatus === 'draft'
            ? 'تم رفض الدفعة المعلقة وإعادة حالة الطالب إلى مسودة لإعادة الإدخال.'
            : 'تم رفض الدفعة المعلقة وتوثيق السبب في سجل التدقيق.',
      });
      await loadAll();
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر رفض الدفعة المعلقة.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleReversePayment = async (e: FormEvent) => {
    e.preventDefault();
    if (!reverseTarget) return;
    if (!isOnline) {
      setModalError('عكس القيد المالي يتطلب اتصالاً مباشراً بالخادم.');
      return;
    }
    setModalError(null);
    setBusyAction('reverse');
    try {
      await apiRequest(`/api/finance/payments/${reverseTarget.id}/reverse`, {
        method: 'POST',
        body: {reason: reverseReason},
      });
      setReverseTarget(null);
      setModalError(null);
      setReverseReason('');
      setMessage({type: 'ok', text: 'تم عكس القيد المالي بقيد مضاد موثق مع حفظ الإيصال الأصلي في السجل.'});
      await loadAll();
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر عكس القيد.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRecordPayment = async (e: FormEvent) => {
    e.preventDefault();
    if (!isOnline) {
      setMessage({type: 'err', text: 'تسجيل المدفوعات يتطلب اتصالاً مباشراً بالخادم.'});
      return;
    }
    setMessage(null);
    setBusyAction('recordPay');
    try {
      if (!payIdempotencyKeyRef.current) {
        payIdempotencyKeyRef.current = makeIdempotencyKey('pay');
      }
      const res = await apiRequest<{payment: any}>('/api/finance/payments', {
        method: 'POST',
        body: {
          studentId: Number(payForm.studentId),
          academicYearId: Number(payForm.academicYearId),
          receivedAmount: Number(payForm.receivedAmount),
          receivedCurrency: payForm.receivedCurrency,
          ...(payForm.exchangeRate.trim() ? {exchangeRate: Number(payForm.exchangeRate)} : {}),
          paymentMethod: payForm.paymentMethod,
          referenceNumber: payForm.referenceNumber || null,
          paymentDate: payForm.paymentDate,
          idempotencyKey: payIdempotencyKeyRef.current,
        },
      });
      payIdempotencyKeyRef.current = null;
      setLastRecordedPayment(res.payment);
      setPayForm((p) => ({...p, receivedAmount: '', exchangeRate: '', referenceNumber: ''}));
      setMessage({
        type: 'ok',
        text: `تم تسجيل الدفعة المبدئية (${res.payment.received_amount} ${res.payment.received_currency} بسعر صرف ${res.payment.exchange_rate_applied} = ${res.payment.account_amount} ${res.payment.account_currency}) بانتظار تأكيد المحاسب.`,
      });
      await loadAll();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تسجيل الدفعة.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddCountry = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    setBusyAction('addCountry');
    try {
      await apiRequest('/api/academic/countries', {method: 'POST', body: countryForm});
      setCountryForm({code: '', nameAr: '', currencyCode: '', currencyNameAr: ''});
      setMessage({type: 'ok', text: 'تمت إضافة الدولة وعملتها بنجاح.'});
      await loadAll();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر إضافة الدولة.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddFeePlan = async (e: FormEvent) => {
    e.preventDefault();
    const total = Number(planForm.totalAmount);
    const count = Math.max(1, Number(planForm.installmentsCount || 1));
    const per = Math.round((total / count) * 100) / 100;
    const rules = Array.from({length: count}, (_, i) => ({
      installmentNumber: i + 1,
      title: `القسط ${i + 1}`,
      amount: i === count - 1 ? Math.round((total - per * (count - 1)) * 100) / 100 : per,
      dueOffsetDays: i * 30,
    }));

    setMessage(null);
    setBusyAction('addPlan');
    try {
      await apiRequest('/api/academic/fee-plans', {
        method: 'POST',
        body: {
          academicYearId: Number(planForm.academicYearId),
          countryCode: planForm.countryCode,
          title: planForm.title,
          totalAmount: total,
          registrationFee: Number(planForm.registrationFee || 0),
          isRegistrationIncluded: planForm.isRegistrationIncluded,
          installmentRules: rules,
          deactivatePrevious: true,
        },
      });
      setPlanForm((p) => ({...p, title: '', totalAmount: ''}));
      setMessage({type: 'ok', text: 'تم اعتماد خطة الرسوم الجديدة (دون المساس بحسابات الطلاب المثبتة سابقاً).'});
      await loadAll();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر حفظ الخطة.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddRate = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    setBusyAction('addRate');
    try {
      await apiRequest('/api/academic/exchange-rates', {
        method: 'POST',
        body: {
          fromCurrency: rateForm.fromCurrency,
          toCurrency: rateForm.toCurrency,
          rate: Number(rateForm.rate),
          notes: rateForm.notes || null,
        },
      });
      setRateForm((p) => ({...p, rate: '', notes: ''}));
      setMessage({type: 'ok', text: 'تم توثيق سعر الصرف المرجعي بنجاح.'});
      await loadAll();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر حفظ سعر الصرف.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleAddExpense = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    setBusyAction('addExpense');
    try {
      await apiRequest('/api/finance/expenses', {
        method: 'POST',
        body: {
          academicYearId: Number(expForm.academicYearId),
          categoryId: Number(expForm.categoryId),
          description: expForm.description,
          amount: Number(expForm.amount),
          currencyCode: expForm.currencyCode,
          paymentMethod: expForm.paymentMethod,
          responsibleName: expForm.responsibleName,
        },
      });
      setExpForm((p) => ({...p, description: '', amount: ''}));
      setMessage({type: 'ok', text: 'تم تسجيل المصروف بنجاح.'});
      await loadAll();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تسجيل المصروف.')});
    } finally {
      setBusyAction(null);
    }
  };

  if (loading && !academic) {
    return <div className="py-10 text-center text-sm text-slate-500">جارٍ تحميل النظام المالي...</div>;
  }

  const pendingList = pendingPayments;

  return (
    <div className="space-y-5">
      {message && <AlertBanner type={message.type} message={message.text} onClose={() => setMessage(null)} />}

      {/* One-time Guardian Credentials + Receipt Reveal after 1st Installment Confirmation */}
      {guardianCredsReveal && (
        <div className="rounded-2xl border-2 border-emerald-700 bg-emerald-50 p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-center gap-2 font-display text-base font-bold text-emerald-950">
                <CheckCircle2 className="h-5 w-5 text-emerald-700" />
                <span>تم الاعتماد المحاسبي وإصدار الإيصال رقم {guardianCredsReveal.receiptNumber}</span>
              </div>
              <div className="text-sm text-emerald-900">
                الرقم التعريفي المعتمد للطالب:{' '}
                <strong className="font-mono-num">{guardianCredsReveal.studentCode}</strong>
              </div>
              {guardianCredsReveal.guardian ? (
                <div className="rounded-xl border border-emerald-300 bg-white p-3 text-xs text-slate-800">
                  <div className="font-bold text-teal-950">
                    تم إنشاء حساب ولي الأمر تلقائياً (كلمة المرور المؤقتة تظهر مرة واحدة فقط):
                  </div>
                  <div className="mt-2 flex flex-wrap gap-4 text-sm">
                    <span>ولي الأمر: {guardianCredsReveal.guardian.fullName}</span>
                    <span>
                      الهاتف: <strong className="font-mono-num" dir="ltr">{guardianCredsReveal.guardian.phone}</strong>
                    </span>
                    <span>
                      كلمة المرور المؤقتة:{' '}
                      <strong className="font-mono-num select-all rounded bg-teal-50 px-2 py-0.5 text-teal-950">
                        {guardianCredsReveal.guardian.temporaryPassword}
                      </strong>
                    </span>
                  </div>
                </div>
              ) : (
                <div className="text-xs text-emerald-800">تم ربط الطالب بحساب ولي الأمر المسجل مسبقاً بنفس رقم الهاتف.</div>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setReceiptToView(guardianCredsReveal.receiptNumber)}
                className={buttonClasses('primary', 'sm')}
              >
                <Printer className="h-4 w-4" />
                <span>عرض وطباعة الإيصال</span>
              </button>
              <button
                type="button"
                onClick={() => setGuardianCredsReveal(null)}
                className={buttonClasses('secondary', 'sm', 'border-emerald-300 text-emerald-900')}
              >
                إغلاق
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Sub-navigation */}
      <div className="no-print flex max-w-full flex-nowrap items-center gap-2 overflow-x-auto rounded-2xl border border-slate-200 bg-white p-2 sm:flex-wrap">
        {[
          ...(canConfirm || canFinanceView
            ? [{key: 'confirmations', label: `اعتماد المدفوعات (${pendingList.length})`}]
            : []),
          ...(canRecordPay || canFinanceView || canReverse ? [{key: 'payments', label: 'المدفوعات والإيصالات'}] : []),
          ...(canManagePlans || canFinanceView ? [{key: 'plans', label: 'خطط الدول والعملات والصرف'}] : []),
          ...(canExpenses ? [{key: 'expenses', label: 'المصروفات'}] : []),
          ...(canFinanceView ? [{key: 'reports', label: 'التقارير متعددة العملات'}] : []),
        ].map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => setSubTab(item.key as any)}
            className={`min-h-[42px] shrink-0 whitespace-nowrap rounded-xl px-4 text-xs font-semibold transition sm:text-sm ${
              subTab === item.key ? 'bg-teal-900 text-white' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* 1. Pending Accountant Confirmations */}
      {subTab === 'confirmations' && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5">
          <h3 className="font-display mb-3 text-base font-bold text-slate-900">
            قائمة المدفوعات المعلقة بانتظار تأكيد المحاسب
          </h3>
          {!isOnline && (
            <AlertBanner
              type="err"
              message="أنت غير متصل بالإنترنت: تأكيد المدفوعات وإصدار الإيصالات محظور مؤقتاً حتى عودة الاتصال."
              className="mb-3"
            />
          )}
          {pendingList.length === 0 ? (
            <p className="py-8 text-center text-sm text-slate-500">لا توجد دفعات معلقة حالياً.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    <th className="px-3 py-2.5">الطالب</th>
                    <th className="px-3 py-2.5">العام</th>
                    <th className="px-3 py-2.5">المبلغ المستلم</th>
                    <th className="px-3 py-2.5">المقيد بالحساب</th>
                    <th className="px-3 py-2.5">الطريقة والمرجع</th>
                    <th className="px-3 py-2.5">سجّله</th>
                    <th className="px-3 py-2.5 text-left">إجراء المحاسب</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pendingList.map((p: any) => (
                    <tr key={p.id}>
                      <td className="px-3 py-2.5 font-semibold text-slate-900">
                        <div>
                          {p.student_name}
                          {p.is_orphan && (
                            <span className="mr-1.5 rounded bg-teal-50 px-1.5 py-0.5 text-[10px] text-teal-900">يتيم</span>
                          )}
                        </div>
                        {p.target_country_name && (
                          <div className="text-[11px] font-normal text-slate-500">
                            الدولة: {p.target_country_name}
                          </div>
                        )}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-xs">{p.academic_year_name}</td>
                      <td className="font-mono-num px-3 py-2.5 text-xs">
                        {formatMoney(p.received_amount, p.received_currency)}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-xs font-bold text-teal-900">
                        {formatMoney(p.account_amount, p.account_currency)}
                      </td>
                      <td className="px-3 py-2.5 text-xs">
                        {p.payment_method} {p.reference_number ? `(${p.reference_number})` : ''}
                      </td>
                      <td className="px-3 py-2.5 text-xs text-slate-600">{p.received_by_name ?? '—'}</td>
                      <td className="px-3 py-2.5 text-left">
                        {canConfirm ? (
                          <div className="inline-flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              disabled={!isOnline}
                              onClick={() => {
                                setModalError(null);
                                setConfirmTarget(p);
                                setApprovedDiscount('0');
                              }}
                              className={buttonClasses('primary', 'sm')}
                            >
                              <ShieldCheck className="h-3.5 w-3.5" />
                              <span>تأكيد وإصدار إيصال</span>
                            </button>
                            <button
                              type="button"
                              disabled={!isOnline}
                              onClick={() => {
                                setModalError(null);
                                setRejectTarget(p);
                                setRejectReason('');
                              }}
                              className={buttonClasses('outlineDanger', 'sm')}
                            >
                              <X className="h-3.5 w-3.5" />
                              <span>رفض</span>
                            </button>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">للمحاسب فقط</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {canConfirm && (() => {
            const exemptDrafts = students.filter((s: any) => {
              if (s.status !== 'draft' || !s.draft_academic_year_id || !s.draft_stage_id || !s.draft_grade_id) {
                return false;
              }
              const plan = (academic?.feePlans ?? []).find(
                (fp: any) =>
                  fp.country_code === s.registration_country_code &&
                  String(fp.academic_year_id) === String(s.draft_academic_year_id) &&
                  fp.is_active,
              );
              if (!plan) return false;
              if (s.is_orphan) return Number(plan.registration_fee) === 0;
              const rules = Array.isArray(plan.installment_rules_json)
                ? [...plan.installment_rules_json].sort(
                    (a: any, b: any) => Number(a.installmentNumber) - Number(b.installmentNumber),
                  )
                : [];
              const firstAmount = Number(rules[0]?.amount ?? plan.total_amount);
              const regExtra = !plan.is_registration_included ? Number(plan.registration_fee) : 0;
              return firstAmount + regExtra === 0;
            });
            if (exemptDrafts.length === 0) return null;
            return (
              <div className="mt-6 border-t border-slate-200 pt-5">
                <h4 className="font-display mb-2 text-sm font-bold text-slate-900">
                  مسودات معفاة / قسط أول صفري بانتظار اعتماد المحاسب (دون إنشاء دفعة أو إيصال صفري)
                </h4>
                <div className="overflow-x-auto">
                  <table className="w-full text-right text-sm">
                    <thead className="bg-slate-50 text-xs text-slate-600">
                      <tr>
                        <th className="px-3 py-2">الطالب</th>
                        <th className="px-3 py-2">الدولة</th>
                        <th className="px-3 py-2">نوع الإعفاء</th>
                        <th className="px-3 py-2 text-left">إجراء المحاسب</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {exemptDrafts.map((stu: any) => (
                        <tr key={stu.id}>
                          <td className="px-3 py-2 font-semibold text-slate-900">{stu.full_name}</td>
                          <td className="px-3 py-2 text-xs text-slate-600">{stu.country_name}</td>
                          <td className="px-3 py-2 text-xs text-teal-900">
                            {stu.is_orphan ? 'إعفاء يتيم (رسوم التسجيل = 0)' : 'خطة بقسط أول صفري'}
                          </td>
                          <td className="px-3 py-2 text-left">
                            <button
                              type="button"
                              disabled={!isOnline}
                              onClick={() => {
                                setExemptError(null);
                                setExemptConfirmTarget({stu, academicYearId: Number(stu.draft_academic_year_id)});
                              }}
                              className={buttonClasses('primary', 'sm')}
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              <span>اعتماد بدون تحصيل</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })()}
        </section>
      )}

      {/* 2. Payments Ledger & Record Subsequent Payment */}
      {subTab === 'payments' && (
        <div className="space-y-5">
          {canRecordPay && (
            <form onSubmit={handleRecordPayment} className="rounded-2xl border border-slate-200 bg-white p-5">
              <h3 className="font-display mb-3 text-base font-bold text-slate-900">
                تسجيل دفعة / قسط لطالب (يشمل المسودات وسداد المتأخرات وتعدد العملات)
              </h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="الطالب" htmlFor="pay-student" required>
                  <select
                    id="pay-student"
                    value={payForm.studentId}
                    onChange={(e) => {
                      const stu = students.find((s) => String(s.id) === e.target.value);
                      const nextYearId =
                        stu?.status === 'draft' && stu?.draft_academic_year_id
                          ? String(stu.draft_academic_year_id)
                          : payForm.academicYearId;
                      let suggestedAmount = payForm.receivedAmount;
                      if (stu?.status === 'draft') {
                        const plan = (academic?.feePlans ?? []).find(
                          (fp: any) =>
                            fp.country_code === stu.registration_country_code &&
                            String(fp.academic_year_id) === String(nextYearId) &&
                            fp.is_active,
                        );
                        if (plan) {
                          if (stu.is_orphan) {
                            suggestedAmount = String(Number(plan.registration_fee));
                          } else {
                            const rules = Array.isArray(plan.installment_rules_json)
                              ? [...plan.installment_rules_json].sort(
                                  (a: any, b: any) => Number(a.installmentNumber) - Number(b.installmentNumber),
                                )
                              : [];
                            const firstBase = Number(rules[0]?.amount ?? plan.total_amount);
                            const regExtra =
                              !plan.is_registration_included && Number(plan.registration_fee) > 0
                                ? Number(plan.registration_fee)
                                : 0;
                            suggestedAmount = String(Math.round((firstBase + regExtra) * 100) / 100);
                          }
                        }
                      }
                      setPayForm({
                        ...payForm,
                        studentId: e.target.value,
                        academicYearId: nextYearId,
                        receivedAmount: suggestedAmount,
                        receivedCurrency: stu?.country_currency ?? payForm.receivedCurrency,
                        exchangeRate: '',
                      });
                    }}
                    className={inputClasses()}
                    required
                  >
                    <option value="">اختر الطالب...</option>
                    {students
                      .filter((s) =>
                        ['active', 'draft', 'suspended', 'withdrawn', 'graduated'].includes(s.status),
                      )
                      .map((s) => {
                        const tag =
                          s.status === 'draft'
                            ? 'مسودة — قسط أول'
                            : s.status === 'suspended'
                              ? 'موقوف — سداد متأخرات'
                              : s.status === 'withdrawn'
                                ? 'منسحب — سداد متأخرات'
                                : s.status === 'graduated'
                                  ? 'متخرج — سداد متأخرات'
                                  : s.student_code ?? 'نشط';
                        return (
                          <option key={s.id} value={s.id}>
                            {s.full_name} ({tag}) — {s.country_currency}
                          </option>
                        );
                      })}
                  </select>
                </Field>
                <Field label="العام الدراسي" htmlFor="pay-year" required>
                  <select
                    id="pay-year"
                    value={payForm.academicYearId}
                    onChange={(e) => setPayForm({...payForm, academicYearId: e.target.value})}
                    className={inputClasses()}
                    required
                  >
                    {(academic?.academicYears ?? []).map((y: any) => (
                      <option key={y.id} value={y.id}>
                        {y.name} {y.is_closed ? '(مغلق — سداد متأخرات)' : y.is_active ? '(النشط)' : ''}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="المبلغ المدفوع" htmlFor="pay-amount" required>
                  <input
                    id="pay-amount"
                    type="number"
                    step="0.01"
                    placeholder="0.00"
                    value={payForm.receivedAmount}
                    onChange={(e) => setPayForm({...payForm, receivedAmount: e.target.value})}
                    className={inputClasses(false, 'font-mono-num')}
                    required
                  />
                </Field>
                <Field label="العملة المستلمة" htmlFor="pay-currency" required>
                  <input
                    id="pay-currency"
                    type="text"
                    dir="ltr"
                    placeholder="SDG / SAR / USD"
                    value={payForm.receivedCurrency}
                    onChange={(e) => setPayForm({...payForm, receivedCurrency: e.target.value.toUpperCase()})}
                    className={inputClasses(false, 'font-mono-num text-left')}
                    required
                  />
                </Field>
                <Field label="سعر الصرف" htmlFor="pay-rate">
                  {canSeeExchangeRates ? (
                    <input
                      id="pay-rate"
                      type="number"
                      step="0.0001"
                      placeholder="تلقائي حسب الموثق"
                      value={payForm.exchangeRate}
                      onChange={(e) => setPayForm({...payForm, exchangeRate: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                    />
                  ) : (
                    <div className="flex min-h-[42px] items-center rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs text-slate-600">
                      يُطبَّق السعر الموثق تلقائياً
                    </div>
                  )}
                </Field>
                <Field label="وسيلة الدفع" htmlFor="pay-method">
                  <select
                    id="pay-method"
                    value={payForm.paymentMethod}
                    onChange={(e) => setPayForm({...payForm, paymentMethod: e.target.value})}
                    className={inputClasses()}
                  >
                    <option value="تحويل بنكي">تحويل بنكي / بنكك</option>
                    <option value="نقداً">نقداً</option>
                    <option value="حوالة خارجية">حوالة خارجية</option>
                  </select>
                </Field>
                <Field label="رقم الإشعار البنكي" htmlFor="pay-ref">
                  <input
                    id="pay-ref"
                    type="text"
                    dir="ltr"
                    placeholder="اختياري"
                    value={payForm.referenceNumber}
                    onChange={(e) => setPayForm({...payForm, referenceNumber: e.target.value})}
                    className={inputClasses(false, 'font-mono-num text-left')}
                  />
                </Field>
                <Field label="تاريخ الدفع" htmlFor="pay-date" required>
                  <input
                    id="pay-date"
                    type="date"
                    value={payForm.paymentDate}
                    onChange={(e) => setPayForm({...payForm, paymentDate: e.target.value})}
                    className={inputClasses(false, 'font-mono-num')}
                    required
                  />
                </Field>
              </div>
              <div className="mt-4 flex justify-end">
                <button
                  type="submit"
                  disabled={!isOnline || busyAction === 'recordPay'}
                  className={buttonClasses('primary', 'lg', 'w-full sm:w-auto')}
                >
                  {busyAction === 'recordPay' ? 'جارٍ تسجيل الدفعة...' : 'تسجيل دفعة بانتظار الاعتماد'}
                </button>
              </div>
            </form>
          )}

          {lastRecordedPayment && (
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-950">
              <div className="font-bold">آخر دفعة مسجلة (بانتظار تأكيد المحاسب):</div>
              <div className="mt-1 flex flex-wrap gap-4 font-mono-num">
                <span>المستلم: {formatMoney(lastRecordedPayment.received_amount, lastRecordedPayment.received_currency)}</span>
                <span>سعر الصرف المطبق: {lastRecordedPayment.exchange_rate_applied}</span>
                <span>المقيد بالحساب: {formatMoney(lastRecordedPayment.account_amount, lastRecordedPayment.account_currency)}</span>
              </div>
            </div>
          )}

          {(canFinanceView || canReverse) && (
          <div className="rounded-2xl border border-slate-200 bg-white p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display text-base font-bold text-slate-900">سجل المدفوعات والقيود المالية</h3>
              <div className="flex items-center gap-2">
                <label htmlFor="ledger-filter-year" className="text-xs font-semibold text-slate-600">
                  العام الدراسي:
                </label>
                <select
                  id="ledger-filter-year"
                  value={filterYearId || 'all'}
                  onChange={(e) => {
                    setPaymentsOffset(0);
                    setFilterYearId(e.target.value);
                  }}
                  className={inputClasses(false, 'w-auto min-w-[180px] text-xs')}
                >
                  <option value="all">كل الأعوام (شامل الأرشيف)</option>
                  {(academic?.academicYears ?? []).map((y: any) => (
                    <option key={y.id} value={y.id}>
                      {y.name} {y.is_closed ? '(مغلق)' : y.is_active ? '(النشط)' : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    <th className="px-3 py-2">رقم الإيصال</th>
                    <th className="px-3 py-2">الطالب</th>
                    <th className="px-3 py-2">العام الدراسي</th>
                    <th className="px-3 py-2">المستلم</th>
                    <th className="px-3 py-2">المقيد بالحساب</th>
                    <th className="px-3 py-2">التاريخ</th>
                    <th className="px-3 py-2">الحالة</th>
                    <th className="px-3 py-2 text-left">إجراءات</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {payments.map((p) => (
                    <tr key={p.id}>
                      <td className="font-mono-num px-3 py-2 text-xs font-bold text-teal-900">
                        {p.receipt_number ?? 'قيد الانتظار'}
                      </td>
                      <td className="px-3 py-2 font-medium text-slate-900">
                        <div>{p.student_name}</div>
                        {p.country_name && (
                          <div className="text-[11px] font-normal text-slate-500">{p.country_name}</div>
                        )}
                      </td>
                      <td className="font-mono-num px-3 py-2 text-xs text-slate-600">{p.academic_year_name}</td>
                      <td className="font-mono-num px-3 py-2 text-xs">
                        {formatMoney(p.received_amount, p.received_currency)}
                      </td>
                      <td className="font-mono-num px-3 py-2 text-xs font-bold">
                        {formatMoney(p.account_amount, p.account_currency)}
                      </td>
                      <td className="font-mono-num px-3 py-2 text-xs">{formatDateAr(p.payment_date)}</td>
                      <td className="px-3 py-2 text-xs font-semibold">
                        <span
                          className={
                            p.status === 'confirmed'
                              ? 'text-emerald-800'
                              : p.status === 'reversed'
                                ? 'text-rose-700'
                                : p.status === 'rejected'
                                  ? 'inline-block rounded-md bg-rose-50 px-2 py-0.5 text-rose-800'
                                  : 'text-amber-800'
                          }
                        >
                          {PAYMENT_STATUS_AR[p.status] ?? p.status}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-left">
                        <div className="inline-flex gap-1.5">
                          {p.receipt_number && (
                            <button
                              type="button"
                              onClick={() => setReceiptToView(p.receipt_number)}
                              className={buttonClasses('secondary', 'sm', 'px-2.5')}
                            >
                              <Printer className="h-3.5 w-3.5" />
                              <span>إيصال</span>
                            </button>
                          )}
                          {canReverse && p.status === 'confirmed' && (
                            <button
                              type="button"
                              onClick={() => {
                                setModalError(null);
                                setReverseTarget(p);
                                setReverseReason('');
                              }}
                              className={buttonClasses('outlineDanger', 'sm', 'px-2.5')}
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              <span>عكس قيد</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {paymentsTotal > PAYMENTS_LIMIT && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs text-slate-600">
                <span>
                  عرض {paymentsOffset + 1} – {Math.min(paymentsOffset + payments.length, paymentsTotal)} من إجمالي{' '}
                  <strong className="font-mono-num">{paymentsTotal}</strong>
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={paymentsOffset === 0}
                    onClick={() => setPaymentsOffset((prev) => Math.max(0, prev - PAYMENTS_LIMIT))}
                    className={buttonClasses('secondary', 'sm')}
                  >
                    السابق
                  </button>
                  <button
                    type="button"
                    disabled={!paymentsHasMore}
                    onClick={() => setPaymentsOffset((prev) => prev + PAYMENTS_LIMIT)}
                    className={buttonClasses('secondary', 'sm')}
                  >
                    التالي
                  </button>
                </div>
              </div>
            )}
          </div>
          )}
        </div>
      )}

      {/* 3. Multi-Country Fee Plans & Exchange Rates */}
      {subTab === 'plans' && (
        <div className="space-y-6">
          {/* Active Fee Plans Table */}
          <section className="rounded-2xl border border-slate-200 bg-white p-5">
            <div className="mb-3 flex items-center gap-2">
              <Globe2 className="h-5 w-5 text-teal-800" />
              <h3 className="font-display text-base font-bold text-slate-900">
                خطط الرسوم المعتمدة حسب دولة التسجيل والعام الدراسي
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    <th className="px-3 py-2">الدولة</th>
                    <th className="px-3 py-2">العام</th>
                    <th className="px-3 py-2">اسم الخطة</th>
                    <th className="px-3 py-2">الرسوم الإجمالية</th>
                    <th className="px-3 py-2">رسوم التسجيل</th>
                    <th className="px-3 py-2">الأقساط</th>
                    <th className="px-3 py-2">الحالة</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(academic?.feePlans ?? []).map((fp: any) => (
                    <tr key={fp.id}>
                      <td className="px-3 py-2 font-semibold">{fp.country_name}</td>
                      <td className="font-mono-num px-3 py-2 text-xs">{fp.academic_year_name}</td>
                      <td className="px-3 py-2 text-xs">{fp.title}</td>
                      <td className="font-mono-num px-3 py-2 font-bold text-teal-900">
                        <div>{formatMoney(fp.total_amount, fp.currency_code)}</div>
                        {!fp.is_registration_included && Number(fp.registration_fee) > 0 && (
                          <div className="text-[11px] font-normal text-slate-500">
                            + {formatMoney(fp.registration_fee, fp.currency_code)} رسوم تسجيل
                          </div>
                        )}
                      </td>
                      <td className="font-mono-num px-3 py-2 text-xs">
                        {formatMoney(fp.registration_fee, fp.currency_code)}{' '}
                        <span className="text-slate-500">({fp.is_registration_included ? 'مشمولة' : 'مضافة'})</span>
                      </td>
                      <td className="font-mono-num px-3 py-2 text-xs">{fp.installments_count} أقساط</td>
                      <td className="px-3 py-2 text-xs font-semibold">
                        {fp.is_active ? <span className="text-emerald-800">نشطة</span> : <span className="text-slate-400">موقوفة</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {canManagePlans && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <form onSubmit={handleAddFeePlan} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
                <h4 className="font-display text-sm font-bold text-slate-900">إنشاء / تحديث خطة رسوم لدولة</h4>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="العام الدراسي" htmlFor="plan-year" required>
                    <select
                      id="plan-year"
                      value={planForm.academicYearId}
                      onChange={(e) => setPlanForm({...planForm, academicYearId: e.target.value})}
                      className={inputClasses()}
                    >
                      {(academic?.academicYears ?? [])
                        .filter((y: any) => !y.is_closed)
                        .map((y: any) => (
                          <option key={y.id} value={y.id}>
                            {y.name} {y.is_active ? '(النشط)' : ''}
                          </option>
                        ))}
                    </select>
                  </Field>
                  <Field label="الدولة" htmlFor="plan-country" required>
                    <select
                      id="plan-country"
                      value={planForm.countryCode}
                      onChange={(e) => setPlanForm({...planForm, countryCode: e.target.value})}
                      className={inputClasses()}
                    >
                      {(academic?.countries ?? []).map((c: any) => (
                        <option key={c.code} value={c.code}>
                          {c.name_ar} ({c.currency_code})
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
                <Field label="عنوان الخطة" htmlFor="plan-title" required>
                  <input
                    id="plan-title"
                    type="text"
                    placeholder="مثال: خطة الإمارات المعتمدة"
                    value={planForm.title}
                    onChange={(e) => setPlanForm({...planForm, title: e.target.value})}
                    className={inputClasses()}
                    required
                  />
                </Field>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field label="الرسوم الإجمالية" htmlFor="plan-total" required>
                    <input
                      id="plan-total"
                      type="number"
                      placeholder="0"
                      value={planForm.totalAmount}
                      onChange={(e) => setPlanForm({...planForm, totalAmount: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                      required
                    />
                  </Field>
                  <Field label="رسوم التسجيل" htmlFor="plan-reg-fee">
                    <input
                      id="plan-reg-fee"
                      type="number"
                      placeholder="0"
                      value={planForm.registrationFee}
                      onChange={(e) => setPlanForm({...planForm, registrationFee: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                    />
                  </Field>
                  <Field label="عدد الأقساط" htmlFor="plan-installments">
                    <input
                      id="plan-installments"
                      type="number"
                      min={1}
                      max={12}
                      value={planForm.installmentsCount}
                      onChange={(e) => setPlanForm({...planForm, installmentsCount: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                    />
                  </Field>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={planForm.isRegistrationIncluded}
                    onChange={(e) => setPlanForm({...planForm, isRegistrationIncluded: e.target.checked})}
                    className="h-4 w-4 accent-teal-800"
                  />
                  <span>رسوم التسجيل مشمولة ضمن الإجمالي (لا تُحسب مرتين)</span>
                </label>
                <button
                  type="submit"
                  disabled={busyAction === 'addPlan'}
                  className={buttonClasses('primary', 'lg', 'w-full')}
                >
                  {busyAction === 'addPlan' ? 'جارٍ حفظ الخطة...' : 'حفظ واعتماد الخطة الجديدة'}
                </button>
              </form>

              <div className="space-y-5">
                <form onSubmit={handleAddCountry} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
                  <h4 className="font-display text-sm font-bold text-slate-900">إضافة دولة وعملة جديدة</h4>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label="رمز الدولة" htmlFor="country-code" required>
                      <input
                        id="country-code"
                        type="text"
                        dir="ltr"
                        placeholder="QA"
                        value={countryForm.code}
                        onChange={(e) => setCountryForm({...countryForm, code: e.target.value.toUpperCase()})}
                        className={inputClasses(false, 'font-mono-num text-left')}
                        required
                      />
                    </Field>
                    <Field label="اسم الدولة" htmlFor="country-name" required>
                      <input
                        id="country-name"
                        type="text"
                        placeholder="مثل قطر"
                        value={countryForm.nameAr}
                        onChange={(e) => setCountryForm({...countryForm, nameAr: e.target.value})}
                        className={inputClasses()}
                        required
                      />
                    </Field>
                    <Field label="رمز العملة" htmlFor="country-currency-code" required>
                      <input
                        id="country-currency-code"
                        type="text"
                        dir="ltr"
                        placeholder="QAR"
                        value={countryForm.currencyCode}
                        onChange={(e) => setCountryForm({...countryForm, currencyCode: e.target.value.toUpperCase()})}
                        className={inputClasses(false, 'font-mono-num text-left')}
                        required
                      />
                    </Field>
                    <Field label="اسم العملة" htmlFor="country-currency-name" required>
                      <input
                        id="country-currency-name"
                        type="text"
                        placeholder="ريال قطري"
                        value={countryForm.currencyNameAr}
                        onChange={(e) => setCountryForm({...countryForm, currencyNameAr: e.target.value})}
                        className={inputClasses()}
                        required
                      />
                    </Field>
                  </div>
                  <button
                    type="submit"
                    disabled={busyAction === 'addCountry'}
                    className={buttonClasses('outlinePrimary', 'md', 'w-full')}
                  >
                    <Plus className="h-4 w-4" />
                    <span>{busyAction === 'addCountry' ? 'جارٍ الحفظ...' : 'حفظ الدولة والعملة'}</span>
                  </button>
                </form>

                <form onSubmit={handleAddRate} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
                  <h4 className="font-display text-sm font-bold text-slate-900">توثيق سعر صرف مرجعي للتقارير</h4>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Field label="من عملة" htmlFor="rate-from" required>
                      <input
                        id="rate-from"
                        type="text"
                        dir="ltr"
                        value={rateForm.fromCurrency}
                        onChange={(e) => setRateForm({...rateForm, fromCurrency: e.target.value.toUpperCase()})}
                        placeholder="SAR"
                        className={inputClasses(false, 'font-mono-num text-left')}
                        required
                      />
                    </Field>
                    <Field label="إلى عملة" htmlFor="rate-to" required>
                      <input
                        id="rate-to"
                        type="text"
                        dir="ltr"
                        value={rateForm.toCurrency}
                        onChange={(e) => setRateForm({...rateForm, toCurrency: e.target.value.toUpperCase()})}
                        placeholder="SDG"
                        className={inputClasses(false, 'font-mono-num text-left')}
                        required
                      />
                    </Field>
                    <Field label="سعر الصرف" htmlFor="rate-value" required>
                      <input
                        id="rate-value"
                        type="number"
                        step="0.0001"
                        value={rateForm.rate}
                        onChange={(e) => setRateForm({...rateForm, rate: e.target.value})}
                        placeholder="0.0000"
                        className={inputClasses(false, 'font-mono-num')}
                        required
                      />
                    </Field>
                  </div>
                  <button
                    type="submit"
                    disabled={busyAction === 'addRate'}
                    className={buttonClasses('primary', 'md', 'w-full bg-slate-900 hover:bg-slate-800')}
                  >
                    {busyAction === 'addRate' ? 'جارٍ الحفظ...' : 'حفظ سعر الصرف'}
                  </button>
                </form>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 4. Expenses */}
      {subTab === 'expenses' && canExpenses && (
        <div className="space-y-5">
          <form onSubmit={handleAddExpense} className="rounded-2xl border border-slate-200 bg-white p-5">
            <h3 className="font-display mb-3 text-base font-bold text-slate-900">تسجيل مصروف تشغيلي</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              <Field label="التصنيف" htmlFor="exp-category" required>
                <select
                  id="exp-category"
                  value={expForm.categoryId}
                  onChange={(e) => setExpForm({...expForm, categoryId: e.target.value})}
                  className={inputClasses()}
                >
                  {expensesData.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name_ar}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="بيان المصروف" htmlFor="exp-description" required className="sm:col-span-2">
                <input
                  id="exp-description"
                  type="text"
                  placeholder="وصف المصروف"
                  value={expForm.description}
                  onChange={(e) => setExpForm({...expForm, description: e.target.value})}
                  className={inputClasses()}
                  required
                />
              </Field>
              <Field label="المبلغ" htmlFor="exp-amount" required>
                <input
                  id="exp-amount"
                  type="number"
                  step="0.01"
                  placeholder="0.00"
                  value={expForm.amount}
                  onChange={(e) => setExpForm({...expForm, amount: e.target.value})}
                  className={inputClasses(false, 'font-mono-num')}
                  required
                />
              </Field>
              <Field label="العملة" htmlFor="exp-currency" required>
                <select
                  id="exp-currency"
                  value={expForm.currencyCode}
                  onChange={(e) => setExpForm({...expForm, currencyCode: e.target.value})}
                  className={inputClasses(false, 'font-mono-num')}
                >
                  <option value="SDG">SDG</option>
                  <option value="SAR">SAR</option>
                  <option value="EGP">EGP</option>
                  <option value="USD">USD</option>
                </select>
              </Field>
            </div>
            <div className="mt-4 flex justify-end">
              <button
                type="submit"
                disabled={busyAction === 'addExpense'}
                className={buttonClasses('primary', 'md', 'w-full sm:w-auto')}
              >
                {busyAction === 'addExpense' ? 'جارٍ الحفظ...' : 'حفظ المصروف'}
              </button>
            </div>
          </form>

          <div className="rounded-2xl border border-slate-200 bg-white p-5">
            <h3 className="font-display mb-3 text-base font-bold text-slate-900">سجل المصروفات</h3>
            {expensesData.expenses.length === 0 ? (
              <p className="py-6 text-center text-sm text-slate-500">لا توجد مصروفات مسجلة.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-right text-sm">
                  <thead className="bg-slate-50 text-xs text-slate-600">
                    <tr>
                      <th className="px-3 py-2">التصنيف</th>
                      <th className="px-3 py-2">البيان</th>
                      <th className="px-3 py-2">المبلغ</th>
                      <th className="px-3 py-2">التاريخ</th>
                      <th className="px-3 py-2">المسؤول</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {expensesData.expenses.map((ex) => (
                      <tr key={ex.id}>
                        <td className="px-3 py-2 text-xs font-semibold">{ex.category_name}</td>
                        <td className="px-3 py-2">{ex.description}</td>
                        <td className="font-mono-num px-3 py-2 font-bold">
                          {formatMoney(ex.amount, ex.currency_code)}
                        </td>
                        <td className="font-mono-num px-3 py-2 text-xs">{formatDateAr(ex.expense_date)}</td>
                        <td className="px-3 py-2 text-xs text-slate-600">{ex.responsible_name}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 5. Multi-Currency & Unified Exchange-Rate Reports */}
      {subTab === 'reports' && (
        <div className="space-y-5">
          <div className="rounded-2xl border border-slate-200 bg-white p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Wallet className="h-5 w-5 text-teal-800" />
                <h3 className="font-display text-base font-bold text-slate-900">التقرير المالي حسب الدولة والعملة</h3>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor="reports-filter-year" className="text-xs font-semibold text-slate-600">
                  العام:
                </label>
                <select
                  id="reports-filter-year"
                  value={filterYearId || 'all'}
                  onChange={(e) => {
                    setPaymentsOffset(0);
                    setFilterYearId(e.target.value);
                  }}
                  className={inputClasses(false, 'w-auto min-w-[160px] text-xs')}
                >
                  <option value="all">كل الأعوام (شامل الأرشيف)</option>
                  {(academic?.academicYears ?? []).map((y: any) => (
                    <option key={y.id} value={y.id}>
                      {y.name} {y.is_closed ? '(مغلق)' : y.is_active ? '(النشط)' : ''}
                    </option>
                  ))}
                </select>
                <label htmlFor="reports-target-currency" className="text-xs font-semibold text-slate-600">
                  توحيد العملة:
                </label>
                <select
                  id="reports-target-currency"
                  value={targetCurrency}
                  onChange={(e) => setTargetCurrency(e.target.value)}
                  className={inputClasses(false, 'font-mono-num w-auto min-w-[170px] text-xs')}
                >
                  <option value="">عرض مستقل لكل عملة (افتراضي)</option>
                  <option value="SDG">SDG</option>
                  <option value="SAR">SAR</option>
                  <option value="EGP">EGP</option>
                  <option value="USD">USD</option>
                </select>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className={buttonClasses('secondary', 'sm', 'no-print')}
                >
                  <Printer className="h-4 w-4" />
                  <span>طباعة</span>
                </button>
              </div>
            </div>

            {dashboard?.unifiedError && (
              <AlertBanner
                type="warn"
                message={`${dashboard.unifiedError} — وثّق سعر الصرف في تبويب «خطط الدول والعملات والصرف» لتفعيل التحويل الموحد.`}
                className="mb-4"
              />
            )}

            {dashboard?.unifiedReport && (
              <div className="mb-5 rounded-xl border border-teal-300 bg-teal-50/70 p-4">
                <div className="text-xs font-bold text-teal-950">
                  الإجمالي الموحد المقوّم بعملة {dashboard.unifiedReport.baseCurrency}:
                </div>
                <div className="mt-2 grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
                  <div>
                    <span className="text-xs text-slate-600">المستحق الكلي: </span>
                    <strong className="font-mono-num">
                      {formatMoney(dashboard.unifiedReport.expectedTotal, dashboard.unifiedReport.baseCurrency)}
                    </strong>
                  </div>
                  <div>
                    <span className="text-xs text-slate-600">المحصل: </span>
                    <strong className="font-mono-num text-emerald-800">
                      {formatMoney(dashboard.unifiedReport.collectedTotal, dashboard.unifiedReport.baseCurrency)}
                    </strong>
                  </div>
                  <div>
                    <span className="text-xs text-slate-600">المتبقي: </span>
                    <strong className="font-mono-num text-amber-800">
                      {formatMoney(dashboard.unifiedReport.remainingTotal, dashboard.unifiedReport.baseCurrency)}
                    </strong>
                  </div>
                  {Number(dashboard.unifiedReport.creditTotal) > 0 && (
                    <div>
                      <span className="text-xs text-slate-600">الفائض / الدائن: </span>
                      <strong className="font-mono-num text-teal-900">
                        {formatMoney(dashboard.unifiedReport.creditTotal, dashboard.unifiedReport.baseCurrency)}
                      </strong>
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    <th className="px-3 py-2">الدولة</th>
                    <th className="px-3 py-2">العملة</th>
                    <th className="px-3 py-2">عدد الحسابات</th>
                    <th className="px-3 py-2">المتوقع</th>
                    <th className="px-3 py-2">المحصل</th>
                    <th className="px-3 py-2">المتبقي</th>
                    <th className="px-3 py-2">الفائض / الدائن</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(dashboard?.byCountry ?? []).map((row: any) => (
                    <tr key={row.countryCode}>
                      <td className="px-3 py-2 font-semibold">{row.countryName}</td>
                      <td className="font-mono-num px-3 py-2 text-xs">{row.currencyCode}</td>
                      <td className="font-mono-num px-3 py-2">{row.studentsCount}</td>
                      <td className="font-mono-num px-3 py-2">{formatMoney(row.expected, row.currencyCode)}</td>
                      <td className="font-mono-num px-3 py-2 font-semibold text-emerald-800">
                        {formatMoney(row.collected, row.currencyCode)}
                      </td>
                      <td className="font-mono-num px-3 py-2 font-bold text-amber-800">
                        {formatMoney(row.remaining, row.currencyCode)}
                      </td>
                      <td className="font-mono-num px-3 py-2 font-semibold text-teal-900">
                        {formatMoney(row.creditBalance ?? 0, row.currencyCode)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {Object.keys(dashboard?.statusBreakdownByCurrency ?? {}).length > 0 && (
              <div className="mt-5 border-t border-slate-100 pt-4">
                <h4 className="mb-3 text-xs font-bold text-slate-700">
                  تفصيل حركة المدفوعات حسب الحالة والعملة (دون دمج العملات)
                </h4>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {Object.values(dashboard.statusBreakdownByCurrency).map((sb: any) => (
                    <div key={sb.currencyCode} className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs space-y-1.5">
                      <div className="font-mono-num font-bold text-slate-900">{sb.currencyCode}</div>
                      <div className="flex justify-between text-emerald-800">
                        <span>مؤكد ({sb.confirmed?.count ?? 0}):</span>
                        <strong className="font-mono-num">{formatMoney(sb.confirmed?.amount ?? 0, sb.currencyCode)}</strong>
                      </div>
                      <div className="flex justify-between text-amber-800">
                        <span>معلق ({sb.pending?.count ?? 0}):</span>
                        <strong className="font-mono-num">{formatMoney(sb.pending?.amount ?? 0, sb.currencyCode)}</strong>
                      </div>
                      <div className="flex justify-between text-rose-700">
                        <span>معكوس ({sb.reversed?.count ?? 0}):</span>
                        <strong className="font-mono-num">{formatMoney(sb.reversed?.amount ?? 0, sb.currencyCode)}</strong>
                      </div>
                      <div className="flex justify-between text-rose-900">
                        <span>مرفوض ({sb.rejected?.count ?? 0}):</span>
                        <strong className="font-mono-num">{formatMoney(sb.rejected?.amount ?? 0, sb.currencyCode)}</strong>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Confirm Payment Modal */}
      <Modal
        open={Boolean(confirmTarget)}
        title="تأكيد الدفعة وإصدار الإيصال"
        subtitle="مراجعة بيانات الدفعة واعتمادها نهائياً في السجل المالي."
        maxWidthClass="max-w-md"
        busy={busyAction === 'confirm'}
        error={modalError}
        onClearError={() => setModalError(null)}
        onClose={() => {
          if (busyAction !== 'confirm') {
            setConfirmTarget(null);
            setModalError(null);
          }
        }}
      >
        {confirmTarget && (
          <form onSubmit={handleConfirmPayment} className="space-y-4">
            <div className="space-y-1 rounded-xl bg-slate-50 p-3 text-xs">
              <div>
                الطالب: <strong>{confirmTarget.student_name}</strong>
              </div>
              <div>
                العام / الدولة:{' '}
                <strong className="font-mono-num">
                  {confirmTarget.academic_year_name}
                  {confirmTarget.target_country_name ? ` — ${confirmTarget.target_country_name}` : ''}
                </strong>
              </div>
              <div>
                المبلغ المقيد:{' '}
                <strong className="font-mono-num">
                  {formatMoney(confirmTarget.account_amount, confirmTarget.account_currency)}
                </strong>
              </div>
            </div>
            {confirmTarget.is_first_installment && !confirmTarget.is_orphan && (
              <Field
                label={`خصم معتمد (اختياري — بعملة الحساب ${confirmTarget.account_currency})`}
                htmlFor="confirm-discount"
              >
                <input
                  id="confirm-discount"
                  type="number"
                  min={0}
                  step="0.01"
                  value={approvedDiscount}
                  onChange={(e) => setApprovedDiscount(e.target.value)}
                  className={inputClasses(false, 'font-mono-num')}
                />
              </Field>
            )}
            <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
              <button
                type="button"
                disabled={busyAction === 'confirm'}
                onClick={() => {
                  setConfirmTarget(null);
                  setModalError(null);
                }}
                className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={busyAction === 'confirm'}
                className={buttonClasses('primary', 'lg', 'w-full sm:w-auto')}
              >
                {busyAction === 'confirm' ? 'جارٍ الاعتماد...' : 'اعتماد نهائي وتوليد الإيصال'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Reverse Payment Modal */}
      <Modal
        open={Boolean(reverseTarget)}
        title={reverseTarget ? `عكس قيد الإيصال ${reverseTarget.receipt_number}` : ''}
        titleTone="danger"
        maxWidthClass="max-w-md"
        busy={busyAction === 'reverse'}
        error={modalError}
        onClearError={() => setModalError(null)}
        onClose={() => {
          if (busyAction !== 'reverse') {
            setReverseTarget(null);
            setModalError(null);
          }
        }}
      >
        {reverseTarget && (
          <form onSubmit={handleReversePayment} className="space-y-4">
            <p className="text-xs leading-relaxed text-slate-600">
              لا تُحذف المدفوعات المؤكدة مطلقاً؛ سيُنشأ قيد عكسي موثق في سجل التدقيق وتُخصم القيمة من رصيد الطالب مع
              الاحتفاظ بالإيصال الأصلي.
            </p>
            <Field label="سبب عكس القيد المالي" htmlFor="reverse-reason" required>
              <textarea
                id="reverse-reason"
                rows={3}
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                placeholder="اذكر سبب عكس القيد بوضوح..."
                className={inputClasses(false, 'py-2.5')}
                required
              />
            </Field>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                disabled={busyAction === 'reverse'}
                onClick={() => {
                  setReverseTarget(null);
                  setModalError(null);
                }}
                className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={busyAction === 'reverse'}
                className={buttonClasses('danger', 'lg', 'w-full sm:w-auto')}
              >
                {busyAction === 'reverse' ? 'جارٍ عكس القيد...' : 'تأكيد عكس القيد المالي'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Reject Pending Payment Modal */}
      <Modal
        open={Boolean(rejectTarget)}
        title="رفض دفعة معلقة"
        titleTone="danger"
        maxWidthClass="max-w-md"
        busy={busyAction === 'reject'}
        error={modalError}
        onClearError={() => setModalError(null)}
        onClose={() => {
          if (busyAction !== 'reject') {
            setRejectTarget(null);
            setModalError(null);
          }
        }}
      >
        {rejectTarget && (
          <form onSubmit={handleRejectPayment} className="space-y-4">
            <div className="space-y-1 rounded-xl bg-slate-50 p-3 text-xs">
              <div>
                الطالب: <strong>{rejectTarget.student_name}</strong>
              </div>
              <div>
                المبلغ المقيد:{' '}
                <strong className="font-mono-num">
                  {formatMoney(rejectTarget.account_amount, rejectTarget.account_currency)}
                </strong>
              </div>
            </div>
            <p className="text-xs leading-relaxed text-slate-600">
              يُحفظ السجل كدفعة مرفوضة مع السبب في سجل التدقيق دون حذف، ويُسمح بعدها بإعادة إدخال دفعة أو طلب جديد.
            </p>
            <Field
              label="سبب رفض الدفعة المعلقة"
              htmlFor="reject-reason"
              required
              hint="يجب إدخال 3 أحرف على الأقل لتوثيق السبب."
            >
              <textarea
                id="reject-reason"
                rows={3}
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder="اذكر سبب رفض الدفعة المعلقة..."
                className={inputClasses(false, 'py-2.5')}
                required
              />
            </Field>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                disabled={busyAction === 'reject'}
                onClick={() => {
                  setRejectTarget(null);
                  setModalError(null);
                }}
                className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={busyAction === 'reject'}
                className={buttonClasses('danger', 'lg', 'w-full sm:w-auto')}
              >
                {busyAction === 'reject' ? 'جارٍ رفض الدفعة...' : 'تأكيد رفض الدفعة'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Confirmation Dialog for Zero-Fee / Orphan Exempt Approval */}
      <ConfirmDialog
        open={Boolean(exemptConfirmTarget)}
        title="تأكيد الاعتماد بدون تحصيل"
        targetLabel={exemptConfirmTarget?.stu.full_name}
        description={
          exemptConfirmTarget?.stu.is_orphan
            ? 'سيتم تفعيل قيد الطالب وإصدار رقمه التعريفي الرسمي بناءً على إعفاء اليتيم (رسوم التسجيل = 0)، مع إنشاء الحساب المالي والتسجيل الأكاديمي دون إصدار دفعة أو إيصال بقيمة صفر.'
            : 'سيتم تفعيل قيد الطالب وإصدار رقمه التعريفي الرسمي وفق خطة الرسوم ذات القسط الأول الصفري المعتمدة، دون إنشاء دفعة أو إيصال بقيمة صفر.'
        }
        confirmLabel="تأكيد الاعتماد بدون تحصيل"
        loadingLabel="جارٍ الاعتماد..."
        tone="warning"
        loading={busyAction === 'exempt'}
        error={exemptError}
        onClearError={() => setExemptError(null)}
        onConfirm={executeExemptApprove}
        onCancel={() => {
          if (busyAction !== 'exempt') {
            setExemptConfirmTarget(null);
            setExemptError(null);
          }
        }}
      />

      <ReceiptModal receiptNumber={receiptToView} onClose={() => setReceiptToView(null)} />
    </div>
  );
}
