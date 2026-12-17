import {
  Archive,
  Download,
  Eye,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import {type FormEvent, useCallback, useEffect, useRef, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {AlertBanner} from '../components/ui/AlertBanner';
import {ConfirmDialog} from '../components/ui/ConfirmDialog';
import {Field} from '../components/ui/Field';
import {Modal} from '../components/ui/Modal';
import {useOnlineStatus} from '../hooks/useOnlineStatus';
import {apiRequest} from '../lib/api';
import {
  ATTENDANCE_STATUS_AR,
  formatDateAr,
  formatMoney,
  getLocalDateIso,
  makeIdempotencyKey,
  PAYMENT_STATUS_AR,
  STUDENT_STATUS_AR,
} from '../lib/format';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

const OFFLINE_DRAFT_STORAGE_KEY = 'es_offline_student_draft_v1';

interface StudentsViewProps {
  actor: SessionActor;
}

export function StudentsView({actor}: StudentsViewProps) {
  const isOnline = useOnlineStatus();
  const [students, setStudents] = useState<any[]>([]);
  const [academic, setAcademic] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<{type: 'ok' | 'err'; text: string} | null>(null);

  // Filters
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [countryFilter, setCountryFilter] = useState('');
  const [gradeFilter, setGradeFilter] = useState('');
  const [yearFilter, setYearFilter] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);

  // Modals & Confirmations
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [selectedProfile, setSelectedProfile] = useState<any | null>(null);
  const [renewTarget, setRenewTarget] = useState<any | null>(null);
  const [retryPayTarget, setRetryPayTarget] = useState<any | null>(null);
  const [showImportModal, setShowImportModal] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{type: 'archive' | 'delete_draft'; student: any} | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // Registration Form State
  const [regForm, setRegForm] = useState({
    fullName: '',
    gender: 'male',
    dateOfBirth: '',
    phone: '',
    countryCode: 'SD',
    isOrphan: false,
    academicYearId: '',
    stageId: '',
    gradeId: '',
    classId: '',
    guardianName: '',
    guardianPhone: '',
    guardianAltPhone: '',
    guardianRelation: 'ولي أمر',
    notes: '',
    includeFirstPayment: actor.permissions.includes('finance.record_payment'),
    receivedAmount: '',
    receivedCurrency: 'SDG',
    exchangeRate: '',
    paymentMethod: 'تحويل بنكي',
    referenceNumber: '',
    paymentDate: getLocalDateIso(),
  });
  const [submitting, setSubmitting] = useState(false);
  const [hasSavedOfflineDraft, setHasSavedOfflineDraft] = useState(false);

  // CSV Import State
  const [csvText, setCsvText] = useState('');
  const [importPreview, setImportPreview] = useState<any | null>(null);
  const [csvBusy, setCsvBusy] = useState<'preview' | 'commit' | null>(null);

  // Renewal Form State
  const [renewForm, setRenewForm] = useState({
    academicYearId: '',
    stageId: '',
    gradeId: '',
    classId: '',
    countryCode: 'SD',
    receivedAmount: '',
    receivedCurrency: 'SDG',
    exchangeRate: '',
    paymentMethod: 'تحويل بنكي',
    referenceNumber: '',
    paymentDate: getLocalDateIso(),
  });

  // Draft First Payment Retry Form State
  const [retryPayForm, setRetryPayForm] = useState({
    receivedAmount: '',
    receivedCurrency: 'SDG',
    exchangeRate: '',
    paymentMethod: 'تحويل بنكي',
    referenceNumber: '',
    paymentDate: getLocalDateIso(),
  });

  const hasInitYearRef = useRef(false);
  const regIdempotencyKeyRef = useRef<string | null>(null);
  const renewIdempotencyKeyRef = useRef<string | null>(null);
  const retryIdempotencyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    regIdempotencyKeyRef.current = null;
  }, [
    regForm.fullName,
    regForm.guardianPhone,
    regForm.countryCode,
    regForm.academicYearId,
    regForm.isOrphan,
    regForm.includeFirstPayment,
    regForm.receivedAmount,
    regForm.receivedCurrency,
    regForm.exchangeRate,
    regForm.paymentMethod,
    regForm.referenceNumber,
    regForm.paymentDate,
  ]);

  useEffect(() => {
    renewIdempotencyKeyRef.current = null;
  }, [
    renewTarget?.id,
    renewForm.academicYearId,
    renewForm.stageId,
    renewForm.gradeId,
    renewForm.countryCode,
    renewForm.receivedAmount,
    renewForm.receivedCurrency,
    renewForm.exchangeRate,
    renewForm.paymentMethod,
    renewForm.referenceNumber,
    renewForm.paymentDate,
  ]);

  useEffect(() => {
    retryIdempotencyKeyRef.current = null;
  }, [
    retryPayTarget?.id,
    retryPayForm.receivedAmount,
    retryPayForm.receivedCurrency,
    retryPayForm.exchangeRate,
    retryPayForm.paymentMethod,
    retryPayForm.referenceNumber,
    retryPayForm.paymentDate,
  ]);

  useEffect(() => {
    setHasSavedOfflineDraft(Boolean(localStorage.getItem(OFFLINE_DRAFT_STORAGE_KEY)));
  }, []);

  const canRecordPay = actor.permissions.includes('finance.record_payment');
  const canSeeFeePlans =
    actor.permissions.includes('finance.view') ||
    canRecordPay ||
    actor.permissions.includes('finance.confirm_payment') ||
    actor.permissions.includes('finance.manage_plans');
  const canSeeExchangeRates =
    actor.permissions.includes('finance.view') ||
    actor.permissions.includes('finance.confirm_payment') ||
    actor.permissions.includes('finance.manage_plans');

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set('q', q.trim());
      if (statusFilter) params.set('status', statusFilter);
      if (countryFilter) params.set('countryCode', countryFilter);
      if (gradeFilter) params.set('gradeId', gradeFilter);
      if (yearFilter && yearFilter !== 'all') params.set('academicYearId', yearFilter);
      if (includeArchived) params.set('includeArchived', 'true');

      const [stuRes, acadRes, countriesRes, feePlansRes] = await Promise.all([
        apiRequest<{students: any[]}>(`/api/students?${params.toString()}`),
        apiRequest<any>('/api/academic/overview'),
        apiRequest<{countries: any[]}>('/api/academic/countries'),
        canSeeFeePlans
          ? apiRequest<{feePlans: any[]}>('/api/finance/fee-plans')
          : Promise.resolve({feePlans: []}),
      ]);
      setStudents(stuRes.students);
      setAcademic({...acadRes, countries: countriesRes.countries, feePlans: feePlansRes.feePlans});

      const activeYear =
        acadRes.academicYears.find((y: any) => y.is_active && !y.is_closed) ??
        acadRes.academicYears.find((y: any) => !y.is_closed) ??
        acadRes.academicYears[0];
      if (!hasInitYearRef.current) {
        hasInitYearRef.current = true;
        setYearFilter(activeYear ? String(activeYear.id) : 'all');
      }
      const firstStage = acadRes.stages[0];
      const firstGrade = acadRes.grades.find(
        (g: any) => g.stage_id === firstStage?.id && g.is_active !== false,
      );
      setRegForm((prev) => ({
        ...prev,
        academicYearId: prev.academicYearId || String(activeYear?.id ?? ''),
        stageId: prev.stageId || String(firstStage?.id ?? ''),
        gradeId: prev.gradeId || String(firstGrade?.id ?? ''),
      }));
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل قائمة الطلاب.')});
    } finally {
      setLoading(false);
    }
  }, [q, statusFilter, countryFilter, gradeFilter, yearFilter, includeArchived, canSeeFeePlans]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Auto-fill currency & suggested 1st installment from active country fee plan
  useEffect(() => {
    if (!academic || !regForm.countryCode || !regForm.academicYearId) return;
    const country = academic.countries.find((c: any) => c.code === regForm.countryCode);
    const plan = academic.feePlans.find(
      (fp: any) =>
        fp.country_code === regForm.countryCode &&
        String(fp.academic_year_id) === String(regForm.academicYearId) &&
        fp.is_active,
    );
    if (country) {
      let suggested = '';
      if (plan) {
        if (regForm.isOrphan) {
          suggested = String(Number(plan.registration_fee));
        } else {
          const rules = Array.isArray(plan.installment_rules_json)
            ? [...plan.installment_rules_json].sort(
                (a: any, b: any) => Number(a.installmentNumber) - Number(b.installmentNumber),
              )
            : [];
          const firstBase = Number(rules[0]?.amount ?? plan.total_amount);
          const regExtra =
            !plan.is_registration_included && Number(plan.registration_fee) > 0 ? Number(plan.registration_fee) : 0;
          suggested = String(Math.round((firstBase + regExtra) * 100) / 100);
        }
      }
      setRegForm((prev) => ({
        ...prev,
        receivedCurrency: country.currency_code,
        receivedAmount: suggested || prev.receivedAmount,
      }));
    }
  }, [academic, regForm.countryCode, regForm.academicYearId, regForm.isOrphan]);

  // Auto-fill renewal currency & 1st installment from the NEW academic year's active country fee plan (no old-fee lock)
  useEffect(() => {
    if (!academic || !renewTarget || !renewForm.countryCode || !renewForm.academicYearId) return;
    const country = academic.countries.find((c: any) => c.code === renewForm.countryCode);
    const plan = academic.feePlans.find(
      (fp: any) =>
        fp.country_code === renewForm.countryCode &&
        String(fp.academic_year_id) === String(renewForm.academicYearId) &&
        fp.is_active,
    );
    if (country) {
      let suggested = '';
      if (plan) {
        if (renewTarget.is_orphan) {
          suggested = String(Number(plan.registration_fee));
        } else {
          const rules = Array.isArray(plan.installment_rules_json)
            ? [...plan.installment_rules_json].sort(
                (a: any, b: any) => Number(a.installmentNumber) - Number(b.installmentNumber),
              )
            : [];
          const firstBase = Number(rules[0]?.amount ?? plan.total_amount);
          const regExtra =
            !plan.is_registration_included && Number(plan.registration_fee) > 0 ? Number(plan.registration_fee) : 0;
          suggested = String(Math.round((firstBase + regExtra) * 100) / 100);
        }
      }
      setRenewForm((prev) => ({
        ...prev,
        receivedCurrency: country.currency_code,
        exchangeRate: '',
        receivedAmount: suggested,
      }));
    }
  }, [academic, renewTarget, renewForm.countryCode, renewForm.academicYearId]);

  const handleSaveOfflineDraft = () => {
    const draftPayload = {
      ...regForm,
      includeFirstPayment: false,
      savedAt: new Date().toISOString(),
    };
    localStorage.setItem(OFFLINE_DRAFT_STORAGE_KEY, JSON.stringify(draftPayload));
    setHasSavedOfflineDraft(true);
    setMessage({
      type: 'ok',
      text: 'تم حفظ بيانات الطالب محلياً كمسودة غير مالية. عند عودة الإنترنت يمكنك استعادتها وإرسالها.',
    });
  };

  const handleRestoreOfflineDraft = () => {
    const raw = localStorage.getItem(OFFLINE_DRAFT_STORAGE_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      setRegForm((prev) => ({...prev, ...parsed}));
      setModalError(null);
      setShowCreateModal(true);
    } catch {
      localStorage.removeItem(OFFLINE_DRAFT_STORAGE_KEY);
    }
  };

  const handleRegisterStudent = async (e: FormEvent) => {
    e.preventDefault();
    setModalError(null);
    setMessage(null);
    if (!isOnline) {
      handleSaveOfflineDraft();
      setShowCreateModal(false);
      return;
    }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        fullName: regForm.fullName.trim(),
        gender: regForm.gender,
        dateOfBirth: regForm.dateOfBirth || null,
        phone: regForm.phone || null,
        countryCode: regForm.countryCode,
        isOrphan: regForm.isOrphan,
        academicYearId: Number(regForm.academicYearId),
        stageId: Number(regForm.stageId),
        gradeId: Number(regForm.gradeId),
        classId: regForm.classId ? Number(regForm.classId) : null,
        guardianName: regForm.guardianName.trim(),
        guardianPhone: regForm.guardianPhone.trim(),
        guardianAltPhone: regForm.guardianAltPhone.trim() || null,
        guardianRelation: regForm.guardianRelation.trim(),
        notes: regForm.notes.trim() || null,
      };
      if (canRecordPay && regForm.includeFirstPayment) {
        if (!regIdempotencyKeyRef.current) {
          regIdempotencyKeyRef.current = makeIdempotencyKey('reg');
        }
        payload.firstPayment = {
          receivedAmount: Number(regForm.receivedAmount),
          receivedCurrency: regForm.receivedCurrency,
          ...(regForm.exchangeRate.trim() ? {exchangeRate: Number(regForm.exchangeRate)} : {}),
          paymentMethod: regForm.paymentMethod,
          referenceNumber: regForm.referenceNumber || null,
          paymentDate: regForm.paymentDate,
          idempotencyKey: regIdempotencyKeyRef.current,
        };
      }
      const createdRes = await apiRequest<{student: any; pendingPayment: any}>('/api/students', {method: 'POST', body: payload});
      regIdempotencyKeyRef.current = null;
      localStorage.removeItem(OFFLINE_DRAFT_STORAGE_KEY);
      setHasSavedOfflineDraft(false);
      setShowCreateModal(false);
      setModalError(null);
      setRegForm((prev) => ({
        ...prev,
        fullName: '',
        dateOfBirth: '',
        phone: '',
        exchangeRate: '',
        guardianName: '',
        guardianPhone: '',
        guardianAltPhone: '',
        referenceNumber: '',
        notes: '',
      }));
      const pp = createdRes.pendingPayment;
      setMessage({
        type: 'ok',
        text: pp
          ? `تم تسجيل الطالب والدفعة الأولى (${pp.received_amount} ${pp.received_currency} بسعر صرف ${pp.exchange_rate_applied} = ${pp.account_amount} ${pp.account_currency}) بانتظار تأكيد المحاسب.`
          : 'تم حفظ الطالب كمسودة غير مدفوعة.',
      });
      await loadData();
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر تسجيل الطالب. يرجى التحقق من البيانات المدخلة.'));
    } finally {
      setSubmitting(false);
    }
  };

  const openProfile = async (studentId: number) => {
    setModalError(null);
    setConfirmError(null);
    try {
      const profile = await apiRequest(`/api/students/${studentId}`);
      setSelectedProfile(profile);
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر فتح ملف الطالب.')});
    }
  };

  const executeConfirmAction = async () => {
    if (!confirmAction) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      if (confirmAction.type === 'archive') {
        await apiRequest(`/api/students/${confirmAction.student.id}/archive`, {method: 'POST'});
        setConfirmAction(null);
        setSelectedProfile(null);
        setMessage({type: 'ok', text: 'تمت أرشفة الطالب مع الحفاظ الكامل على سجلاته المالية والأكاديمية.'});
      } else {
        await apiRequest(`/api/students/${confirmAction.student.id}`, {method: 'DELETE'});
        setConfirmAction(null);
        setSelectedProfile(null);
        setMessage({type: 'ok', text: 'تم حذف المسودة غير المرتبطة بسجلات.'});
      }
      await loadData();
    } catch (err) {
      setConfirmError(
        toUserFriendlyErrorMessage(
          err,
          confirmAction.type === 'archive' ? 'تعذر أرشفة ملف الطالب.' : 'لا يمكن حذف هذا السجل.',
        ),
      );
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleRenewSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!renewTarget || !canRecordPay) return;
    setModalError(null);
    setSubmitting(true);
    try {
      if (!renewIdempotencyKeyRef.current) {
        renewIdempotencyKeyRef.current = makeIdempotencyKey('renew');
      }
      await apiRequest(`/api/students/${renewTarget.id}/renew`, {
        method: 'POST',
        body: {
          academicYearId: Number(renewForm.academicYearId),
          stageId: Number(renewForm.stageId),
          gradeId: Number(renewForm.gradeId),
          classId: renewForm.classId ? Number(renewForm.classId) : null,
          countryCode: renewForm.countryCode,
          firstPayment: {
            receivedAmount: Number(renewForm.receivedAmount),
            receivedCurrency: renewForm.receivedCurrency,
            ...(renewForm.exchangeRate.trim() ? {exchangeRate: Number(renewForm.exchangeRate)} : {}),
            paymentMethod: renewForm.paymentMethod,
            referenceNumber: renewForm.referenceNumber || null,
            paymentDate: renewForm.paymentDate,
            idempotencyKey: renewIdempotencyKeyRef.current,
          },
        },
      });
      renewIdempotencyKeyRef.current = null;
      setRenewTarget(null);
      setModalError(null);
      setMessage({type: 'ok', text: 'تم تسجيل طلب التجديد للعام الجديد وبانتظار تأكيد المحاسب.'});
      await loadData();
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر تجديد قيد الطالب.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryFirstPaymentSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!retryPayTarget || !canRecordPay) return;
    const targetYearId =
      Number(retryPayTarget.draft_academic_year_id ?? retryPayTarget.current_year_id ?? 0) ||
      Number(regForm.academicYearId);
    setModalError(null);
    setSubmitting(true);
    try {
      if (!retryIdempotencyKeyRef.current) {
        retryIdempotencyKeyRef.current = makeIdempotencyKey('retry-first');
      }
      const res = await apiRequest<{payment: any}>('/api/finance/payments', {
        method: 'POST',
        body: {
          studentId: retryPayTarget.id,
          academicYearId: targetYearId,
          receivedAmount: Number(retryPayForm.receivedAmount),
          receivedCurrency: retryPayForm.receivedCurrency,
          ...(retryPayForm.exchangeRate.trim() ? {exchangeRate: Number(retryPayForm.exchangeRate)} : {}),
          paymentMethod: retryPayForm.paymentMethod,
          referenceNumber: retryPayForm.referenceNumber || null,
          paymentDate: retryPayForm.paymentDate,
          idempotencyKey: retryIdempotencyKeyRef.current,
        },
      });
      retryIdempotencyKeyRef.current = null;
      setRetryPayTarget(null);
      setModalError(null);
      setMessage({
        type: 'ok',
        text: `تم تسجيل القسط الأول (${res.payment.received_amount} ${res.payment.received_currency}) وإرساله لتأكيد المحاسب.`,
      });
      await loadData();
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر تسجيل القسط الأول.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleExportCsv = async () => {
    try {
      const csv = await apiRequest<string>('/api/students/export/csv', {isCsv: true});
      const blob = new Blob([csv], {type: 'text/csv;charset=utf-8;'});
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `students-${getLocalDateIso()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تصدير ملف CSV.')});
    }
  };

  const handlePreviewCsv = async () => {
    const activeYear =
      (regForm.academicYearId
        ? academic?.academicYears?.find((y: any) => String(y.id) === String(regForm.academicYearId))
        : null) ??
      academic?.academicYears?.find((y: any) => y.is_active) ??
      academic?.academicYears?.[0];
    setModalError(null);
    setCsvBusy('preview');
    try {
      const prev = await apiRequest('/api/students/import/preview', {
        method: 'POST',
        body: {csvText, ...(activeYear ? {academicYearId: activeYear.id} : {})},
      });
      setImportPreview(prev);
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر معاينة الملف.'));
    } finally {
      setCsvBusy(null);
    }
  };

  const handleCommitCsv = async () => {
    const activeYear = academic?.academicYears?.find((y: any) => y.is_active) ?? academic?.academicYears?.[0];
    if (!activeYear) return;
    setModalError(null);
    setCsvBusy('commit');
    try {
      const res = await apiRequest<{importedCount: number; skippedErrors: number}>('/api/students/import/commit', {
        method: 'POST',
        body: {csvText, academicYearId: activeYear.id},
      });
      setShowImportModal(false);
      setModalError(null);
      setCsvText('');
      setImportPreview(null);
      setMessage({
        type: 'ok',
        text: `تم استيراد ${res.importedCount} طالب كمسودات (وتم تخطي ${res.skippedErrors} صف به أخطاء).`,
      });
      await loadData();
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر اعتماد الاستيراد.'));
    } finally {
      setCsvBusy(null);
    }
  };

  const activeGrades = (academic?.grades ?? []).filter((g: any) => g.is_active !== false);
  const activeCountries = (academic?.countries ?? []).filter((c: any) => c.is_active !== false);
  const filteredGradesForReg = activeGrades.filter(
    (g: any) => String(g.stage_id) === String(regForm.stageId),
  );
  const filteredClassesForReg = (academic?.classes ?? []).filter(
    (c: any) =>
      String(c.grade_id) === String(regForm.gradeId) &&
      String(c.academic_year_id) === String(regForm.academicYearId),
  );

  const canCreate = actor.permissions.includes('students.create');
  const canImportExport = actor.permissions.includes('students.import_export');

  return (
    <div className="space-y-5">
      {message && <AlertBanner type={message.type} message={message.text} onClose={() => setMessage(null)} />}

      {/* Action Bar */}
      <div className="flex flex-col justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center">
        <div>
          <h2 className="font-display text-base font-bold text-slate-900">سجل الطلاب والتسجيل المباشر</h2>
          <p className="text-xs text-slate-500">
            يبدأ القيد بعد إدخال الموظف وتسليم القسط الأول، ثم يُعتمد رسمياً وتلقائياً عند تأكيد المحاسب.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {hasSavedOfflineDraft && (
            <button
              type="button"
              onClick={handleRestoreOfflineDraft}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 text-xs font-semibold text-amber-900 hover:bg-amber-100"
            >
              استعادة المسودة المحلية
            </button>
          )}
          {canImportExport && (
            <>
              <button type="button" onClick={handleExportCsv} className={buttonClasses('secondary', 'sm')}>
                <Download className="h-4 w-4" />
                <span>تصدير CSV</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setModalError(null);
                  setShowImportModal(true);
                }}
                className={buttonClasses('secondary', 'sm')}
              >
                <Upload className="h-4 w-4" />
                <span>استيراد CSV</span>
              </button>
            </>
          )}
          {canCreate && (
            <button
              type="button"
              onClick={() => {
                setModalError(null);
                setShowCreateModal(true);
              }}
              className={buttonClasses('primary', 'lg')}
            >
              <Plus className="h-4 w-4" />
              <span>تسجيل طالب جديد</span>
            </button>
          )}
        </div>
      </div>

      {/* Filters */}
      <div className="grid grid-cols-1 gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-12">
        <Field label="بحث في السجل" htmlFor="students-filter-search" className="sm:col-span-2 lg:col-span-4">
          <div className="relative">
            <Search className="pointer-events-none absolute right-3 top-3 h-4 w-4 text-slate-400" />
            <input
              id="students-filter-search"
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="الاسم، الرقم التعريفي، اسم أو هاتف ولي الأمر..."
              className={inputClasses(false, 'min-w-0 pr-9')}
            />
          </div>
        </Field>
        <Field label="العام الدراسي" htmlFor="students-filter-year" className="lg:col-span-2">
          <select
            id="students-filter-year"
            value={yearFilter || 'all'}
            onChange={(e) => setYearFilter(e.target.value)}
            className={inputClasses(false, 'min-w-0')}
          >
            <option value="all">كل الأعوام (بما فيها السابقة للتجديد)</option>
            {(academic?.academicYears ?? []).map((y: any) => (
              <option key={y.id} value={y.id}>
                {y.name} {y.is_closed ? '(مؤرشف)' : y.is_active ? '(النشط)' : ''}
              </option>
            ))}
          </select>
        </Field>
        <Field label="حالة الطالب" htmlFor="students-filter-status" className="lg:col-span-2">
          <select
            id="students-filter-status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className={inputClasses(false, 'min-w-0')}
          >
            <option value="">كل الحالات النشطة والمعلقة</option>
            {Object.entries(STUDENT_STATUS_AR).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="دولة التسجيل" htmlFor="students-filter-country" className="lg:col-span-2">
          <select
            id="students-filter-country"
            value={countryFilter}
            onChange={(e) => setCountryFilter(e.target.value)}
            className={inputClasses(false, 'min-w-0')}
          >
            <option value="">كل دول التسجيل</option>
            {(academic?.countries ?? []).map((c: any) => (
              <option key={c.code} value={c.code}>
                {c.name_ar} ({c.currency_code})
              </option>
            ))}
          </select>
        </Field>
        <Field label="الصف الدراسي" htmlFor="students-filter-grade" className="lg:col-span-2">
          <select
            id="students-filter-grade"
            value={gradeFilter}
            onChange={(e) => setGradeFilter(e.target.value)}
            className={inputClasses(false, 'min-w-0')}
          >
            <option value="">كل الصفوف</option>
            {(academic?.grades ?? []).map((g: any) => (
              <option key={g.id} value={g.id}>
                {g.stage_name} — {g.name_ar}
              </option>
            ))}
          </select>
        </Field>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2 sm:col-span-2 lg:col-span-12">
          <span className="text-xs text-slate-500">
            يعرض الجدول افتراضياً طلاب العام الدراسي الحالي؛ اختر «كل الأعوام» لاستعراض السنوات السابقة أو تنفيذ التجديد.
          </span>
          <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
              className="h-4 w-4 accent-teal-800"
            />
            <span className="whitespace-nowrap">عرض المؤرشفين</span>
          </label>
        </div>
      </div>

      {/* Students Table */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        {loading ? (
          <div className="py-10 text-center text-sm text-slate-500">جارٍ تحميل السجل...</div>
        ) : students.length === 0 ? (
          <div className="py-12 text-center text-sm text-slate-500">
            لا يوجد طلاب مطابقون للبحث. ابدأ بالضغط على «تسجيل طالب جديد».
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-sm">
              <thead className="bg-slate-50 text-xs text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">الرقم التعريفي</th>
                  <th className="px-4 py-3 font-semibold">اسم الطالب</th>
                  <th className="px-4 py-3 font-semibold">الصف والفصل</th>
                  <th className="px-4 py-3 font-semibold">دولة التسجيل</th>
                  <th className="px-4 py-3 font-semibold">ولي الأمر والهاتف</th>
                  <th className="px-4 py-3 font-semibold">الحالة</th>
                  <th className="px-4 py-3 text-left font-semibold">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {students.map((stu) => (
                  <tr key={stu.id} className="hover:bg-slate-50/70">
                    <td className="font-mono-num px-4 py-3 text-xs font-bold text-teal-900">
                      {stu.student_code ?? 'قيد المراجعة'}
                    </td>
                    <td className="px-4 py-3 font-semibold text-slate-900">
                      {stu.full_name}
                      {stu.is_orphan && (
                        <span className="mr-2 rounded bg-teal-50 px-1.5 py-0.5 text-[11px] font-medium text-teal-900">
                          إعفاء يتيم
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-700">
                      {stu.grade_name ?? '—'} {stu.class_name ? `(${stu.class_name})` : ''}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-700">
                      {stu.country_name} ({stu.country_currency})
                    </td>
                    <td className="px-4 py-3 text-xs">
                      <div className="font-medium text-slate-900">{stu.guardian_name ?? '—'}</div>
                      <div className="font-mono-num text-slate-500" dir="ltr">
                        {stu.guardian_phone ?? ''}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-xs">
                      <span
                        className={`inline-block rounded-lg px-2 py-1 font-semibold ${
                          stu.status === 'active'
                            ? 'bg-emerald-50 text-emerald-800'
                            : stu.status === 'pending_payment'
                              ? 'bg-amber-50 text-amber-800'
                              : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {STUDENT_STATUS_AR[stu.status] ?? stu.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-left">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void openProfile(stu.id)}
                          className={buttonClasses('secondary', 'sm', 'px-2.5')}
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>الملف</span>
                        </button>
                        {stu.status === 'draft' && canRecordPay && (
                          <button
                            type="button"
                            onClick={() => {
                              const targetYearId =
                                stu.draft_academic_year_id ??
                                stu.current_year_id ??
                                academic?.academicYears?.find((y: any) => y.is_active)?.id ??
                                '';
                              const plan = (academic?.feePlans ?? []).find(
                                (fp: any) =>
                                  fp.country_code === stu.registration_country_code &&
                                  String(fp.academic_year_id) === String(targetYearId) &&
                                  fp.is_active,
                              );
                              let suggested = '';
                              if (plan) {
                                if (stu.is_orphan) {
                                  suggested = String(Number(plan.registration_fee));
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
                                  suggested = String(Math.round((firstBase + regExtra) * 100) / 100);
                                }
                              }
                              setModalError(null);
                              setRetryPayTarget(stu);
                              setRetryPayForm({
                                receivedAmount: suggested,
                                receivedCurrency: stu.country_currency,
                                exchangeRate: '',
                                paymentMethod: 'تحويل بنكي',
                                referenceNumber: '',
                                paymentDate: getLocalDateIso(),
                              });
                            }}
                            className="inline-flex min-h-[40px] items-center gap-1 rounded-xl border border-amber-300 bg-amber-50 px-3 text-xs font-semibold text-amber-900 hover:bg-amber-100"
                          >
                            <span>تسجيل القسط الأول</span>
                          </button>
                        )}
                        {canCreate && (stu.status === 'active' || stu.status === 'withdrawn') && (
                          <button
                            type="button"
                            disabled={!canRecordPay}
                            title={
                              canRecordPay
                                ? 'تجديد القيد للعام الجديد'
                                : 'تجديد القيد يتطلب صلاحية تسجيل الدفعات المالية (finance.record_payment)'
                            }
                            onClick={() => {
                              if (!canRecordPay) return;
                              const openYears = (academic?.academicYears ?? []).filter((y: any) => !y.is_closed);
                              const defaultYear =
                                openYears.find((y: any) => String(y.id) !== String(stu.current_year_id ?? '')) ??
                                openYears.find((y: any) => y.is_active) ??
                                openYears[0];
                              const defaultStageId = String(stu.draft_stage_id ?? academic?.stages?.[0]?.id ?? '');
                              const fallbackGrade =
                                activeGrades.find((g: any) => String(g.id) === String(stu.draft_grade_id ?? '')) ??
                                activeGrades.find((g: any) => String(g.stage_id) === defaultStageId) ??
                                activeGrades[0];
                              setModalError(null);
                              setRenewTarget(stu);
                              setRenewForm((prev) => ({
                                ...prev,
                                countryCode: stu.registration_country_code,
                                academicYearId: String(defaultYear?.id ?? ''),
                                stageId: String(fallbackGrade?.stage_id ?? defaultStageId),
                                gradeId: String(fallbackGrade?.id ?? ''),
                                classId: '',
                                receivedCurrency: stu.country_currency,
                                exchangeRate: '',
                                referenceNumber: '',
                                paymentDate: getLocalDateIso(),
                              }));
                            }}
                            className={buttonClasses('outlinePrimary', 'sm', 'bg-teal-50/70 px-2.5')}
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            <span>تجديد</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Direct Student Registration Modal */}
      <Modal
        open={showCreateModal}
        title="تسجيل طالب جديد في المدرسة"
        subtitle="تحدد خطة الرسوم والعملة تلقائياً حسب دولة تسجيل الطالب."
        maxWidthClass="max-w-3xl"
        busy={submitting}
        error={modalError}
        onClearError={() => setModalError(null)}
        onClose={() => {
          if (!submitting) {
            setShowCreateModal(false);
            setModalError(null);
          }
        }}
      >
        <form onSubmit={handleRegisterStudent} className="space-y-5">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="اسم الطالب الرباعي" htmlFor="reg-full-name" required>
              <input
                id="reg-full-name"
                type="text"
                value={regForm.fullName}
                onChange={(e) => setRegForm({...regForm, fullName: e.target.value})}
                className={inputClasses()}
                required
              />
            </Field>
            <Field label="النوع" htmlFor="reg-gender" required>
              <select
                id="reg-gender"
                value={regForm.gender}
                onChange={(e) => setRegForm({...regForm, gender: e.target.value})}
                className={inputClasses()}
              >
                <option value="male">ذكر</option>
                <option value="female">أنثى</option>
              </select>
            </Field>
            <Field label="دولة التسجيل (تحدد خطة الرسوم)" htmlFor="reg-country" required>
              <select
                id="reg-country"
                value={regForm.countryCode}
                onChange={(e) => setRegForm({...regForm, countryCode: e.target.value})}
                className={inputClasses()}
              >
                {activeCountries.map((c: any) => (
                  <option key={c.code} value={c.code}>
                    {c.name_ar} ({c.currency_code} — {c.currency_name_ar})
                  </option>
                ))}
              </select>
            </Field>
            <Field label="العام الدراسي" htmlFor="reg-year" required>
              <select
                id="reg-year"
                value={regForm.academicYearId}
                onChange={(e) => setRegForm({...regForm, academicYearId: e.target.value})}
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
            <Field label="المرحلة التعليمية" htmlFor="reg-stage" required>
              <select
                id="reg-stage"
                value={regForm.stageId}
                onChange={(e) => {
                  const nextStage = e.target.value;
                  const firstG = activeGrades.find((g: any) => String(g.stage_id) === nextStage);
                  setRegForm({...regForm, stageId: nextStage, gradeId: String(firstG?.id ?? ''), classId: ''});
                }}
                className={inputClasses()}
              >
                {(academic?.stages ?? []).map((s: any) => (
                  <option key={s.id} value={s.id}>
                    {s.name_ar}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="الصف الدراسي" htmlFor="reg-grade" required>
              <select
                id="reg-grade"
                value={regForm.gradeId}
                onChange={(e) => setRegForm({...regForm, gradeId: e.target.value, classId: ''})}
                className={inputClasses()}
              >
                {filteredGradesForReg.map((g: any) => (
                  <option key={g.id} value={g.id}>
                    {g.name_ar}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="الشعبة / الفصل" htmlFor="reg-class">
              <select
                id="reg-class"
                value={regForm.classId}
                onChange={(e) => setRegForm({...regForm, classId: e.target.value})}
                className={inputClasses()}
              >
                <option value="">تعيين لاحقاً</option>
                {filteredClassesForReg.map((c: any) => (
                  <option key={c.id} value={c.id}>
                    {c.name_ar}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="تاريخ الميلاد" htmlFor="reg-dob">
              <input
                id="reg-dob"
                type="date"
                value={regForm.dateOfBirth}
                onChange={(e) => setRegForm({...regForm, dateOfBirth: e.target.value})}
                className={inputClasses(false, 'font-mono-num')}
              />
            </Field>
          </div>

          <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-teal-200 bg-teal-50/70 px-3.5 py-2.5 text-xs font-medium text-teal-950">
            <input
              type="checkbox"
              checked={regForm.isOrphan}
              onChange={(e) => setRegForm({...regForm, isOrphan: e.target.checked})}
              className="h-4 w-4 accent-teal-800"
            />
            <span>
              طالب يتيم (يُعفى تلقائياً من الأقساط الدراسية وتُحتسب رسوم التسجيل فقط عند اعتماد المحاسب)
            </span>
          </label>

          {/* Guardian Details */}
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
            <h4 className="mb-3 text-sm font-bold text-slate-900">بيانات ولي الأمر (يُنشأ أو يُربط تلقائياً بالهاتف)</h4>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="اسم ولي الأمر الكامل" htmlFor="reg-guardian-name" required>
                <input
                  id="reg-guardian-name"
                  type="text"
                  value={regForm.guardianName}
                  onChange={(e) => setRegForm({...regForm, guardianName: e.target.value})}
                  className={inputClasses()}
                  required
                />
              </Field>
              <Field label="رقم الهاتف الأساسي (للدخول)" htmlFor="reg-guardian-phone" required>
                <input
                  id="reg-guardian-phone"
                  type="tel"
                  dir="ltr"
                  placeholder="+249912345678"
                  value={regForm.guardianPhone}
                  onChange={(e) => setRegForm({...regForm, guardianPhone: e.target.value})}
                  className={inputClasses(false, 'font-mono-num text-left')}
                  required
                />
              </Field>
              <Field label="رقم هاتف بديل" htmlFor="reg-guardian-alt-phone">
                <input
                  id="reg-guardian-alt-phone"
                  type="tel"
                  dir="ltr"
                  value={regForm.guardianAltPhone}
                  onChange={(e) => setRegForm({...regForm, guardianAltPhone: e.target.value})}
                  className={inputClasses(false, 'font-mono-num text-left')}
                />
              </Field>
              <Field label="صلة القرابة" htmlFor="reg-guardian-relation">
                <input
                  id="reg-guardian-relation"
                  type="text"
                  value={regForm.guardianRelation}
                  onChange={(e) => setRegForm({...regForm, guardianRelation: e.target.value})}
                  className={inputClasses()}
                />
              </Field>
            </div>
          </div>

          {/* First Installment Payment */}
          <div className="rounded-xl border border-slate-200 p-4">
            <label className="flex cursor-pointer items-center gap-2 text-sm font-bold text-slate-900">
              <input
                type="checkbox"
                disabled={!canRecordPay}
                checked={canRecordPay && regForm.includeFirstPayment}
                onChange={(e) => setRegForm({...regForm, includeFirstPayment: e.target.checked})}
                className="h-4 w-4 accent-teal-800 disabled:cursor-not-allowed"
              />
              <span>تسجيل القسط الأول / رسوم التسجيل الآن (لإرسالها لتأكيد المحاسب)</span>
            </label>
            {!canRecordPay && (
              <p className="mt-1.5 text-xs text-amber-800">
                لا تملك صلاحية تسجيل الدفعات المالية؛ يمكنك حفظ الطالب كمسودة أكاديمية فقط.
              </p>
            )}
            {canRecordPay && regForm.isOrphan && Number(regForm.receivedAmount || 0) === 0 && (
              <p className="mt-1.5 text-xs text-teal-800">
                في حال كانت رسوم التسجيل لليتيم تساوي صفراً، لا يُنشأ إيصال بقيمة صفر؛ احفظ الطالب كمسودة ليتم اعتماده بدون تحصيل من شاشة المحاسب.
              </p>
            )}

            {canRecordPay && regForm.includeFirstPayment && (
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Field label="المبلغ المدفوع" htmlFor="reg-first-amount" required>
                  <input
                    id="reg-first-amount"
                    type="number"
                    step="0.01"
                    value={regForm.receivedAmount}
                    onChange={(e) => setRegForm({...regForm, receivedAmount: e.target.value})}
                    className={inputClasses(false, 'font-mono-num')}
                    required
                  />
                </Field>
                <Field label="عملة الدفع" htmlFor="reg-first-currency">
                  <input
                    id="reg-first-currency"
                    type="text"
                    dir="ltr"
                    value={regForm.receivedCurrency}
                    onChange={(e) => setRegForm({...regForm, receivedCurrency: e.target.value.toUpperCase()})}
                    className={inputClasses(false, 'font-mono-num text-left')}
                  />
                </Field>
                <Field label="سعر الصرف (إن اختلفت العملة)" htmlFor="reg-first-rate">
                  {canSeeExchangeRates ? (
                    <input
                      id="reg-first-rate"
                      type="number"
                      step="0.0001"
                      placeholder="تلقائي حسب السعر الموثق"
                      value={regForm.exchangeRate}
                      onChange={(e) => setRegForm({...regForm, exchangeRate: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                    />
                  ) : (
                    <div className="flex min-h-[42px] items-center rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs text-slate-600">
                      يُطبَّق السعر الموثق تلقائياً
                    </div>
                  )}
                </Field>
                <Field label="وسيلة الدفع" htmlFor="reg-first-method">
                  <select
                    id="reg-first-method"
                    value={regForm.paymentMethod}
                    onChange={(e) => setRegForm({...regForm, paymentMethod: e.target.value})}
                    className={inputClasses()}
                  >
                    <option value="تحويل بنكي">تحويل بنكي / بنكك</option>
                    <option value="نقداً">نقداً</option>
                    <option value="حوالة خارجية">حوالة خارجية</option>
                  </select>
                </Field>
                <Field label="رقم المرجع / الإشعار" htmlFor="reg-first-ref">
                  <input
                    id="reg-first-ref"
                    type="text"
                    dir="ltr"
                    value={regForm.referenceNumber}
                    onChange={(e) => setRegForm({...regForm, referenceNumber: e.target.value})}
                    className={inputClasses(false, 'font-mono-num text-left')}
                  />
                </Field>
                <Field label="تاريخ الدفع" htmlFor="reg-first-date">
                  <input
                    id="reg-first-date"
                    type="date"
                    value={regForm.paymentDate}
                    onChange={(e) => setRegForm({...regForm, paymentDate: e.target.value})}
                    className={inputClasses(false, 'font-mono-num')}
                  />
                </Field>
              </div>
            )}
          </div>

          <div className="flex flex-col-reverse gap-2 border-t border-slate-100 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <button
              type="button"
              disabled={submitting}
              onClick={handleSaveOfflineDraft}
              className={buttonClasses('secondary', 'md', 'w-full sm:w-auto')}
            >
              حفظ مسودة محلية على الجهاز
            </button>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setShowCreateModal(false);
                  setModalError(null);
                }}
                className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={submitting || (!isOnline && canRecordPay && regForm.includeFirstPayment)}
                className={buttonClasses('primary', 'lg', 'w-full sm:w-auto')}
              >
                {submitting
                  ? 'جارٍ الحفظ...'
                  : canRecordPay && regForm.includeFirstPayment
                    ? 'حفظ وإرسال لتأكيد المحاسب'
                    : 'حفظ الطالب كمسودة'}
              </button>
            </div>
          </div>
        </form>
      </Modal>

      {/* Full Student Profile Modal */}
      <Modal
        open={Boolean(selectedProfile)}
        title={selectedProfile?.student.full_name ?? ''}
        subtitle={
          selectedProfile
            ? `${selectedProfile.student.student_code ?? 'مسودة / قيد الانتظار'} • ${selectedProfile.student.country_name}`
            : undefined
        }
        maxWidthClass="max-w-4xl"
        busy={Boolean(confirmAction)}
        onClose={() => setSelectedProfile(null)}
      >
        {selectedProfile && (
          <div className="space-y-5">
            <div className="no-print flex flex-wrap items-center justify-end gap-2 border-b border-slate-100 pb-3">
              <button
                type="button"
                onClick={() => window.print()}
                className={buttonClasses('secondary', 'sm')}
              >
                <Printer className="h-4 w-4" />
                <span>طباعة</span>
              </button>
              {actor.permissions.includes('students.archive') && selectedProfile.student.status !== 'archived' && (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmError(null);
                    setConfirmAction({type: 'archive', student: selectedProfile.student});
                  }}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 text-xs font-semibold text-amber-900 hover:bg-amber-100"
                >
                  <Archive className="h-4 w-4" />
                  <span>أرشفة</span>
                </button>
              )}
              {actor.permissions.includes('students.delete_draft') && selectedProfile.student.status === 'draft' && (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmError(null);
                    setConfirmAction({type: 'delete_draft', student: selectedProfile.student});
                  }}
                  className={buttonClasses('outlineDanger', 'sm')}
                >
                  <Trash2 className="h-4 w-4" />
                  <span>حذف المسودة</span>
                </button>
              )}
            </div>

            {/* Enrollments */}
            <div>
              <h4 className="mb-2 text-sm font-bold text-slate-900">التسجيلات السنوية والأكاديمية</h4>
              {selectedProfile.enrollments.length === 0 ? (
                <p className="text-xs text-slate-500">لا يوجد قيد سنوي معتمد بعد.</p>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {selectedProfile.enrollments.map((enr: any) => (
                    <div key={enr.id} className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
                      <div className="font-bold text-slate-900">
                        {enr.academic_year_name} — {enr.grade_name}
                      </div>
                      <div className="mt-1 text-slate-600">
                        {enr.stage_name} • الفصل: {enr.class_name ?? 'غير معين'} • الدولة: {enr.country_name}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Fee Accounts */}
            <div>
              <h4 className="mb-2 text-sm font-bold text-slate-900">الحسابات المالية المثبتة حسب كل عام دراسي</h4>
              {selectedProfile.feeAccounts.length === 0 ? (
                <p className="text-xs text-slate-500">لا يوجد حساب مالي مفتوح بعد.</p>
              ) : (
                <div className="space-y-2">
                  {selectedProfile.feeAccounts.map((acc: any) => (
                    <div key={acc.id} className="rounded-xl border border-slate-200 p-3 text-xs">
                      <div className="flex flex-wrap justify-between gap-2">
                        <span className="font-bold text-teal-900">
                          {acc.academic_year_name} ({acc.country_name})
                        </span>
                        <span className="font-mono-num font-bold text-slate-900">
                          الصافي المستحق: {formatMoney(acc.net_total_due, acc.currency_code)}
                        </span>
                      </div>
                      <div className="mt-1 text-slate-600">
                        إجمالي الخطة المثبت: {formatMoney(acc.locked_total_amount, acc.currency_code)} • الخصم/الإعفاء:{' '}
                        {formatMoney(acc.approved_discount, acc.currency_code)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Payments */}
            <div>
              <h4 className="mb-2 text-sm font-bold text-slate-900">المدفوعات والإيصالات</h4>
              {selectedProfile.payments.length === 0 ? (
                <p className="text-xs text-slate-500">لا توجد مدفوعات مسجلة.</p>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="w-full text-right text-xs">
                    <thead className="bg-slate-50">
                      <tr>
                        <th className="px-3 py-2">الإيصال</th>
                        <th className="px-3 py-2">العام / الدولة</th>
                        <th className="px-3 py-2">التاريخ</th>
                        <th className="px-3 py-2">المبلغ المقيد</th>
                        <th className="px-3 py-2">الطريقة</th>
                        <th className="px-3 py-2">الحالة</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {selectedProfile.payments.map((p: any) => (
                        <tr key={p.id}>
                          <td className="font-mono-num px-3 py-2 font-semibold">{p.receipt_number ?? '—'}</td>
                          <td className="px-3 py-2 text-slate-600">
                            <span className="font-mono-num">{p.academic_year_name ?? '—'}</span>
                            {p.country_name ? ` • ${p.country_name}` : ''}
                          </td>
                          <td className="font-mono-num px-3 py-2">{formatDateAr(p.payment_date)}</td>
                          <td className="font-mono-num px-3 py-2 font-bold">
                            {formatMoney(p.account_amount, p.account_currency)}
                          </td>
                          <td className="px-3 py-2">{p.payment_method}</td>
                          <td className="px-3 py-2">{PAYMENT_STATUS_AR[p.status] ?? p.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Recent Attendance */}
            <div>
              <h4 className="mb-2 text-sm font-bold text-slate-900">سجل الحضور الأخير</h4>
              {selectedProfile.attendance.length === 0 ? (
                <p className="text-xs text-slate-500">لم تُسجل جلسات حضور بعد.</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {selectedProfile.attendance.slice(0, 12).map((a: any) => (
                    <div key={a.id} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
                      <span className="font-mono-num">{formatDateAr(a.session_date)}</span>:{' '}
                      <strong>{ATTENDANCE_STATUS_AR[a.status] ?? a.status}</strong>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* Annual Renewal Modal */}
      {(() => {
        const openYears = (academic?.academicYears ?? []).filter((y: any) => !y.is_closed);
        const activeRenewPlan = renewTarget
          ? (academic?.feePlans ?? []).find(
              (fp: any) =>
                fp.country_code === renewForm.countryCode &&
                String(fp.academic_year_id) === String(renewForm.academicYearId) &&
                fp.is_active,
            )
          : null;
        const renewClasses = renewTarget
          ? (academic?.classes ?? []).filter(
              (c: any) =>
                String(c.grade_id) === String(renewForm.gradeId) &&
                String(c.academic_year_id) === String(renewForm.academicYearId),
            )
          : [];
        return (
          <Modal
            open={Boolean(renewTarget)}
            title={renewTarget ? `تجديد قيد: ${renewTarget.full_name}` : ''}
            subtitle="تُطبق رسوم العام الجديد المعتمدة على حساب مستقل دون دمج متأخرات الأعوام السابقة."
            maxWidthClass="max-w-lg"
            busy={submitting}
            error={modalError}
            onClearError={() => setModalError(null)}
            onClose={() => {
              if (!submitting) {
                setRenewTarget(null);
                setModalError(null);
              }
            }}
          >
            {renewTarget && (
              <form onSubmit={handleRenewSubmit} className="space-y-3">
                <Field label="العام الدراسي الجديد" htmlFor="renew-year" required>
                  <select
                    id="renew-year"
                    value={renewForm.academicYearId}
                    onChange={(e) => setRenewForm({...renewForm, academicYearId: e.target.value, classId: ''})}
                    className={inputClasses()}
                    required
                  >
                    {openYears.map((y: any) => (
                      <option key={y.id} value={y.id}>
                        {y.name} {y.is_active ? '(النشط)' : ''}
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="المرحلة" htmlFor="renew-stage" required>
                    <select
                      id="renew-stage"
                      value={renewForm.stageId}
                      onChange={(e) => {
                        const nextStage = e.target.value;
                        const firstG = activeGrades.find((g: any) => String(g.stage_id) === nextStage);
                        setRenewForm({...renewForm, stageId: nextStage, gradeId: String(firstG?.id ?? ''), classId: ''});
                      }}
                      className={inputClasses()}
                    >
                      {(academic?.stages ?? []).map((s: any) => (
                        <option key={s.id} value={s.id}>
                          {s.name_ar}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="الصف" htmlFor="renew-grade" required>
                    <select
                      id="renew-grade"
                      value={renewForm.gradeId}
                      onChange={(e) => setRenewForm({...renewForm, gradeId: e.target.value, classId: ''})}
                      className={inputClasses()}
                    >
                      {activeGrades
                        .filter((g: any) => String(g.stage_id) === String(renewForm.stageId))
                        .map((g: any) => (
                          <option key={g.id} value={g.id}>
                            {g.name_ar}
                          </option>
                        ))}
                    </select>
                  </Field>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="الشعبة / الفصل (اختياري)" htmlFor="renew-class">
                    <select
                      id="renew-class"
                      value={renewForm.classId}
                      onChange={(e) => setRenewForm({...renewForm, classId: e.target.value})}
                      className={inputClasses()}
                    >
                      <option value="">تعيين لاحقاً</option>
                      {renewClasses.map((c: any) => (
                        <option key={c.id} value={c.id}>
                          {c.name_ar}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="دولة التجديد" htmlFor="renew-country" required>
                    <select
                      id="renew-country"
                      value={renewForm.countryCode}
                      onChange={(e) => setRenewForm({...renewForm, countryCode: e.target.value})}
                      className={inputClasses()}
                    >
                      {activeCountries.map((c: any) => (
                        <option key={c.code} value={c.code}>
                          {c.name_ar} ({c.currency_code})
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>

                {activeRenewPlan ? (
                  <div className="space-y-1 rounded-xl border border-teal-200 bg-teal-50/70 p-3 text-xs text-teal-950">
                    <div className="font-bold">خطة رسوم العام الجديد المعتمدة: {activeRenewPlan.title}</div>
                    <div>
                      الإجمالي:{' '}
                      <strong className="font-mono-num">
                        {formatMoney(activeRenewPlan.total_amount, activeRenewPlan.currency_code)}
                      </strong>{' '}
                      • رسوم التسجيل:{' '}
                      <strong className="font-mono-num">
                        {formatMoney(activeRenewPlan.registration_fee, activeRenewPlan.currency_code)}
                      </strong>{' '}
                      <span className="text-teal-800">
                        ({activeRenewPlan.is_registration_included ? 'مشمولة' : 'مضافة فوق الإجمالي'})
                      </span>
                    </div>
                  </div>
                ) : (
                  <AlertBanner
                    type="warn"
                    message="لا توجد خطة رسوم نشطة لهذه الدولة في العام الدراسي المختار — يرجى اعتماد خطة العام الجديد أولاً."
                  />
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field label="مبلغ الدفعة الأولى" htmlFor="renew-amount" required>
                    <input
                      id="renew-amount"
                      type="number"
                      step="0.01"
                      value={renewForm.receivedAmount}
                      onChange={(e) => setRenewForm({...renewForm, receivedAmount: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                      required
                    />
                  </Field>
                  <Field label="عملة الدفع" htmlFor="renew-currency" required>
                    <input
                      id="renew-currency"
                      type="text"
                      dir="ltr"
                      value={renewForm.receivedCurrency}
                      onChange={(e) => setRenewForm({...renewForm, receivedCurrency: e.target.value.toUpperCase()})}
                      className={inputClasses(false, 'font-mono-num text-left')}
                      required
                    />
                  </Field>
                  <Field label="سعر الصرف" htmlFor="renew-rate">
                    {canSeeExchangeRates ? (
                      <input
                        id="renew-rate"
                        type="number"
                        step="0.0001"
                        placeholder="تلقائي حسب السعر الموثق"
                        value={renewForm.exchangeRate}
                        onChange={(e) => setRenewForm({...renewForm, exchangeRate: e.target.value})}
                        className={inputClasses(false, 'font-mono-num')}
                      />
                    ) : (
                      <div className="flex min-h-[42px] items-center rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs text-slate-600">
                        يُطبَّق السعر الموثق تلقائياً
                      </div>
                    )}
                  </Field>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field label="وسيلة الدفع" htmlFor="renew-method">
                    <select
                      id="renew-method"
                      value={renewForm.paymentMethod}
                      onChange={(e) => setRenewForm({...renewForm, paymentMethod: e.target.value})}
                      className={inputClasses()}
                    >
                      <option value="تحويل بنكي">تحويل بنكي / بنكك</option>
                      <option value="نقداً">نقداً</option>
                      <option value="حوالة خارجية">حوالة خارجية</option>
                    </select>
                  </Field>
                  <Field label="رقم الإشعار / المرجع" htmlFor="renew-ref">
                    <input
                      id="renew-ref"
                      type="text"
                      dir="ltr"
                      value={renewForm.referenceNumber}
                      onChange={(e) => setRenewForm({...renewForm, referenceNumber: e.target.value})}
                      className={inputClasses(false, 'font-mono-num text-left')}
                    />
                  </Field>
                  <Field label="تاريخ الدفع" htmlFor="renew-date" required>
                    <input
                      id="renew-date"
                      type="date"
                      value={renewForm.paymentDate}
                      onChange={(e) => setRenewForm({...renewForm, paymentDate: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                      required
                    />
                  </Field>
                </div>
                <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setRenewTarget(null);
                      setModalError(null);
                    }}
                    className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    disabled={submitting || !isOnline || !activeRenewPlan || !canRecordPay}
                    className={buttonClasses('primary', 'lg', 'w-full sm:w-auto')}
                  >
                    {submitting ? 'جارٍ الإرسال...' : 'إرسال طلب التجديد للمحاسب'}
                  </button>
                </div>
              </form>
            )}
          </Modal>
        );
      })()}

      {/* CSV Import Preview & Commit Modal */}
      <Modal
        open={showImportModal}
        title="استيراد الطلاب من ملف CSV"
        subtitle="فحص ومعاينة البيانات قبل اعتمادها كمسودات طلاب."
        maxWidthClass="max-w-2xl"
        busy={Boolean(csvBusy)}
        error={modalError}
        onClearError={() => setModalError(null)}
        onClose={() => {
          if (!csvBusy) {
            setShowImportModal(false);
            setModalError(null);
          }
        }}
      >
        <div className="space-y-4">
          <Field
            label="محتوى ملف CSV"
            htmlFor="students-csv-input"
            required
            hint="الأعمدة المطلوبة: full_name,gender,country_code,stage_code,grade_number,guardian_name,guardian_phone"
          >
            <textarea
              id="students-csv-input"
              rows={6}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              dir="ltr"
              placeholder="full_name,gender,country_code,stage_code,grade_number,guardian_name,guardian_phone"
              className={inputClasses(false, 'font-mono-num py-2.5 text-left text-xs')}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={Boolean(csvBusy) || !csvText.trim()}
              onClick={handlePreviewCsv}
              className={buttonClasses('outlinePrimary', 'md')}
            >
              {csvBusy === 'preview' ? 'جارٍ الفحص والمعاينة...' : 'فحص ومعاينة الصفوف'}
            </button>
            {importPreview?.validCount > 0 && (
              <button
                type="button"
                disabled={Boolean(csvBusy)}
                onClick={handleCommitCsv}
                className={buttonClasses('primary', 'md')}
              >
                {csvBusy === 'commit'
                  ? 'جارٍ اعتماد الاستيراد...'
                  : `اعتماد استيراد (${importPreview.validCount} صف صالح كمسودات)`}
              </button>
            )}
          </div>
          {importPreview && (
            <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
              <div>
                صالحة: <strong className="text-emerald-800">{importPreview.validCount}</strong> • أخطاء/مكررة:{' '}
                <strong className="text-rose-700">{importPreview.errorCount}</strong>
              </div>
              {importPreview.rows?.slice(0, 12).map((r: any) => (
                <div key={r.rowNumber} className="flex justify-between gap-2 border-t border-slate-200 pt-1">
                  <span>
                    صف {r.rowNumber}: {r.fullName || 'بدون اسم'}
                  </span>
                  <span className={r.valid ? 'text-emerald-700' : 'text-rose-700'}>
                    {r.valid ? 'صالح' : r.errors.join('، ')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      {/* Retry First Installment Modal for Draft Students */}
      {(() => {
        const targetYearId = retryPayTarget
          ? retryPayTarget.draft_academic_year_id ?? retryPayTarget.current_year_id
          : null;
        const activeDraftPlan = retryPayTarget
          ? (academic?.feePlans ?? []).find(
              (fp: any) =>
                fp.country_code === retryPayTarget.registration_country_code &&
                String(fp.academic_year_id) === String(targetYearId) &&
                fp.is_active,
            )
          : null;
        return (
          <Modal
            open={Boolean(retryPayTarget)}
            title={retryPayTarget ? `تسجيل القسط الأول للطالب: ${retryPayTarget.full_name}` : ''}
            subtitle={
              retryPayTarget
                ? `دولة التسجيل: ${retryPayTarget.country_name} (${retryPayTarget.country_currency})`
                : undefined
            }
            maxWidthClass="max-w-lg"
            busy={submitting}
            error={modalError}
            onClearError={() => setModalError(null)}
            onClose={() => {
              if (!submitting) {
                setRetryPayTarget(null);
                setModalError(null);
              }
            }}
          >
            {retryPayTarget && (
              <form onSubmit={handleRetryFirstPaymentSubmit} className="space-y-3">
                {activeDraftPlan && (
                  <div className="rounded-xl border border-teal-200 bg-teal-50/70 p-3 text-xs text-teal-950">
                    الخطة المعتمدة: <strong>{activeDraftPlan.title}</strong> — إجمالي{' '}
                    <span className="font-mono-num font-bold">
                      {formatMoney(activeDraftPlan.total_amount, activeDraftPlan.currency_code)}
                    </span>
                  </div>
                )}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field label="المبلغ المدفوع" htmlFor="retry-amount" required>
                    <input
                      id="retry-amount"
                      type="number"
                      step="0.01"
                      value={retryPayForm.receivedAmount}
                      onChange={(e) => setRetryPayForm({...retryPayForm, receivedAmount: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                      required
                    />
                  </Field>
                  <Field label="العملة" htmlFor="retry-currency" required>
                    <input
                      id="retry-currency"
                      type="text"
                      dir="ltr"
                      value={retryPayForm.receivedCurrency}
                      onChange={(e) =>
                        setRetryPayForm({...retryPayForm, receivedCurrency: e.target.value.toUpperCase()})
                      }
                      className={inputClasses(false, 'font-mono-num text-left')}
                      required
                    />
                  </Field>
                  <Field label="سعر الصرف" htmlFor="retry-rate">
                    {canSeeExchangeRates ? (
                      <input
                        id="retry-rate"
                        type="number"
                        step="0.0001"
                        placeholder="تلقائي"
                        value={retryPayForm.exchangeRate}
                        onChange={(e) => setRetryPayForm({...retryPayForm, exchangeRate: e.target.value})}
                        className={inputClasses(false, 'font-mono-num')}
                      />
                    ) : (
                      <div className="flex min-h-[42px] items-center rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs text-slate-600">
                        تلقائي حسب السعر الموثق
                      </div>
                    )}
                  </Field>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Field label="وسيلة الدفع" htmlFor="retry-method">
                    <select
                      id="retry-method"
                      value={retryPayForm.paymentMethod}
                      onChange={(e) => setRetryPayForm({...retryPayForm, paymentMethod: e.target.value})}
                      className={inputClasses()}
                    >
                      <option value="تحويل بنكي">تحويل بنكي / بنكك</option>
                      <option value="نقداً">نقداً</option>
                      <option value="حوالة خارجية">حوالة خارجية</option>
                    </select>
                  </Field>
                  <Field label="رقم الإشعار" htmlFor="retry-ref">
                    <input
                      id="retry-ref"
                      type="text"
                      dir="ltr"
                      value={retryPayForm.referenceNumber}
                      onChange={(e) => setRetryPayForm({...retryPayForm, referenceNumber: e.target.value})}
                      className={inputClasses(false, 'font-mono-num text-left')}
                    />
                  </Field>
                  <Field label="تاريخ الدفع" htmlFor="retry-date" required>
                    <input
                      id="retry-date"
                      type="date"
                      value={retryPayForm.paymentDate}
                      onChange={(e) => setRetryPayForm({...retryPayForm, paymentDate: e.target.value})}
                      className={inputClasses(false, 'font-mono-num')}
                      required
                    />
                  </Field>
                </div>
                <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setRetryPayTarget(null);
                      setModalError(null);
                    }}
                    className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    disabled={submitting || !isOnline}
                    className={buttonClasses('primary', 'lg', 'w-full sm:w-auto')}
                  >
                    {submitting ? 'جارٍ الإرسال...' : 'إرسال القسط الأول لتأكيد المحاسب'}
                  </button>
                </div>
              </form>
            )}
          </Modal>
        );
      })()}

      {/* Confirmation Dialog for Archive & Draft Deletion */}
      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={confirmAction?.type === 'archive' ? 'تأكيد أرشفة ملف الطالب' : 'تأكيد حذف مسودة الطالب'}
        targetLabel={
          confirmAction
            ? `${confirmAction.student.full_name}${confirmAction.student.student_code ? ` (${confirmAction.student.student_code})` : ''}`
            : undefined
        }
        description={
          confirmAction?.type === 'archive'
            ? 'سيتم نقل الطالب إلى الأرشيف وإخفاؤه من القوائم النشطة، مع الحفاظ الكامل على جميع سجلاته المالية والإيصالات والتسجيلات الأكاديمية التاريخية.'
            : 'سيتم حذف سجل هذه المسودة غير المرتبطة بأي مدفوعات أو تسجيلات نهائياً، ولا يمكن التراجع عن الحذف بعد تنفيذه.'
        }
        confirmLabel={confirmAction?.type === 'archive' ? 'تأكيد الأرشفة' : 'تأكيد حذف المسودة'}
        loadingLabel={confirmAction?.type === 'archive' ? 'جارٍ الأرشفة...' : 'جارٍ الحذف...'}
        tone={confirmAction?.type === 'archive' ? 'warning' : 'danger'}
        loading={confirmBusy}
        error={confirmError}
        onClearError={() => setConfirmError(null)}
        onConfirm={executeConfirmAction}
        onCancel={() => {
          if (!confirmBusy) {
            setConfirmAction(null);
            setConfirmError(null);
          }
        }}
      />
    </div>
  );
}
