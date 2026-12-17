import {KeyRound, Link2, Phone, Search, ShieldAlert} from 'lucide-react';
import {type FormEvent, useCallback, useEffect, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {AlertBanner} from '../components/ui/AlertBanner';
import {Field} from '../components/ui/Field';
import {Modal} from '../components/ui/Modal';
import {apiRequest} from '../lib/api';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

interface GuardiansViewProps {
  actor: SessionActor;
}

export function GuardiansView({actor}: GuardiansViewProps) {
  const [guardians, setGuardians] = useState<any[]>([]);
  const [students, setStudents] = useState<any[]>([]);
  const [q, setQ] = useState('');
  const [phoneQuery, setPhoneQuery] = useState('');
  const [hasSearchedLookup, setHasSearchedLookup] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{type: 'ok' | 'err'; text: string} | null>(null);

  // Modals
  const [resetTarget, setResetTarget] = useState<any | null>(null);
  const [phoneTarget, setPhoneTarget] = useState<any | null>(null);
  const [linkTarget, setLinkTarget] = useState<any | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [identityVerified, setIdentityVerified] = useState(false);
  const [verificationNote, setVerificationNote] = useState('');
  const [verifiedStudentCode, setVerifiedStudentCode] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [linkStudentId, setLinkStudentId] = useState('');
  const [linkStudentCodeQuery, setLinkStudentCodeQuery] = useState('');
  const [lookedUpStudent, setLookedUpStudent] = useState<{
    id: number;
    student_code: string;
    full_name: string;
    status: string;
  } | null>(null);
  const [lookingUpStudent, setLookingUpStudent] = useState(false);
  const [revealedTempPassword, setRevealedTempPassword] = useState<{
    fullName: string;
    phone: string;
    password: string;
  } | null>(null);

  const canView = actor.permissions.includes('guardians.view');
  const canReset = actor.permissions.includes('guardians.reset_auth');
  const canEdit = actor.permissions.includes('guardians.edit');
  const canViewStudents = actor.permissions.includes('students.view');

  const loadDirectoryAndStudents = useCallback(async () => {
    if (!canView && !(canEdit && canViewStudents)) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const qs = q.trim() ? `?q=${encodeURIComponent(q.trim())}` : '';
      const [gRes, sRes] = await Promise.all([
        canView
          ? apiRequest<{guardians: any[]}>(`/api/students/guardians/all${qs}`)
          : Promise.resolve<{guardians: any[]}>({guardians: []}),
        canEdit && canViewStudents
          ? apiRequest<{students: any[]}>('/api/students')
          : Promise.resolve<{students: any[]}>({students: []}),
      ]);
      if (canView) {
        setGuardians(gRes.guardians);
      }
      setStudents(sRes.students);
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل أولياء الأمور.')});
    } finally {
      setLoading(false);
    }
  }, [q, canView, canEdit, canViewStudents]);

  useEffect(() => {
    void loadDirectoryAndStudents();
  }, [loadDirectoryAndStudents]);

  const runNarrowPhoneLookup = async (rawPhone: string, options?: {preserveMessage?: boolean}) => {
    const normalized = rawPhone.replace(/\s+/g, '');
    if (!normalized) {
      setMessage({type: 'err', text: 'يرجى إدخال رقم الهاتف الكامل للبحث.'});
      return;
    }
    if (!options?.preserveMessage) {
      setMessage(null);
    }
    setLoading(true);
    setHasSearchedLookup(true);
    try {
      const res = await apiRequest<{guardian: any | null}>(
        `/api/students/guardians/lookup?phone=${encodeURIComponent(normalized)}`,
      );
      setGuardians(res.guardian ? [res.guardian] : []);
    } catch (err) {
      setGuardians([]);
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر البحث عن ولي الأمر.')});
    } finally {
      setLoading(false);
    }
  };

  const handleNarrowSearchSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await runNarrowPhoneLookup(phoneQuery);
  };

  const refreshAfterAction = async (overridePhone?: string) => {
    if (canView) {
      await loadDirectoryAndStudents();
      return;
    }
    const targetPhone = (overridePhone ?? phoneQuery).replace(/\s+/g, '');
    if (targetPhone) {
      if (overridePhone) setPhoneQuery(overridePhone);
      await runNarrowPhoneLookup(targetPhone, {preserveMessage: true});
    }
  };

  const handleLookupStudentByCode = async () => {
    const code = linkStudentCodeQuery.trim();
    setModalError(null);
    setLookedUpStudent(null);
    if (code.length < 3) {
      setModalError('يرجى إدخال رمز الطالب الكامل للبحث.');
      return;
    }
    setLookingUpStudent(true);
    try {
      const res = await apiRequest<{
        student: {id: number; student_code: string; full_name: string; status: string} | null;
      }>(`/api/students/lookup-for-link?studentCode=${encodeURIComponent(code)}`);
      if (!res.student) {
        setModalError('لم يتم العثور على طالب بهذا الرمز.');
        return;
      }
      setLookedUpStudent(res.student);
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر البحث عن الطالب.'));
    } finally {
      setLookingUpStudent(false);
    }
  };

  const requiresStudentCodeChallenge = (target: any) => {
    if (!canView) return true;
    return Array.isArray(target?.children) && target.children.some((c: any) => Boolean(c.studentCode));
  };

  const handleResetPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setModalError(null);
    if (!identityVerified) {
      setModalError('يرجى تأكيد التحقق الإداري من هوية ولي الأمر أولاً.');
      return;
    }
    if (requiresStudentCodeChallenge(resetTarget) && !verifiedStudentCode.trim()) {
      setModalError('يرجى إدخال رمز أحد الأبناء المرتبطين للتحقق من الهوية.');
      return;
    }
    if (!verificationNote.trim()) {
      setModalError('يرجى توثيق وسيلة التحقق من الهوية.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiRequest<{guardian: any; temporaryPassword: string}>(
        `/api/students/guardians/${resetTarget.id}/reset-password`,
        {
          method: 'POST',
          body: {
            identityVerified,
            verificationNote: verificationNote.trim(),
            expectedPhone: resetTarget.phone,
            verifiedStudentCode: verifiedStudentCode.trim(),
          },
        },
      );
      setRevealedTempPassword({
        fullName: res.guardian.full_name,
        phone: res.guardian.phone,
        password: res.temporaryPassword,
      });
      setResetTarget(null);
      setIdentityVerified(false);
      setVerificationNote('');
      setVerifiedStudentCode('');
      await refreshAfterAction();
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر إعادة تعيين كلمة المرور.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleChangePhone = async (e: FormEvent) => {
    e.preventDefault();
    if (!phoneTarget) return;
    setModalError(null);
    if (!newPhone.trim()) {
      setModalError('يرجى إدخال رقم الهاتف الجديد.');
      return;
    }
    if (!identityVerified) {
      setModalError('يرجى تأكيد التحقق الإداري من هوية ولي الأمر أولاً.');
      return;
    }
    if (requiresStudentCodeChallenge(phoneTarget) && !verifiedStudentCode.trim()) {
      setModalError('يرجى إدخال رمز أحد الأبناء المرتبطين للتحقق من الهوية.');
      return;
    }
    if (!verificationNote.trim()) {
      setModalError('يرجى توثيق سبب التغيير وطريقة التحقق.');
      return;
    }
    const cleanNewPhone = newPhone.trim().replace(/\s+/g, '');
    setSubmitting(true);
    try {
      await apiRequest(`/api/students/guardians/${phoneTarget.id}/change-phone`, {
        method: 'POST',
        body: {
          newPhone: cleanNewPhone,
          identityVerified,
          verificationNote: verificationNote.trim(),
          expectedPhone: phoneTarget.phone,
          verifiedStudentCode: verifiedStudentCode.trim(),
        },
      });
      setPhoneTarget(null);
      setNewPhone('');
      setIdentityVerified(false);
      setVerificationNote('');
      setVerifiedStudentCode('');
      setMessage({type: 'ok', text: 'تم تحديث رقم هاتف ولي الأمر وإلغاء الجلسات السابقة بنجاح.'});
      await refreshAfterAction(cleanNewPhone);
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر تغيير رقم الهاتف.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleLinkStudent = async (e: FormEvent) => {
    e.preventDefault();
    if (!linkTarget) return;
    setModalError(null);

    const selectedStudent = canViewStudents
      ? students.find((s) => String(s.id) === String(linkStudentId))
      : lookedUpStudent;

    if (!selectedStudent) {
      setModalError(
        canViewStudents
          ? 'يرجى اختيار الطالب المراد ربطه بحساب ولي الأمر.'
          : 'يرجى البحث عن الطالب برمزه الكامل وتحديد النتيجة أولاً.',
      );
      return;
    }
    if (!identityVerified) {
      setModalError('يرجى تأكيد وجود صلة القرابة إدارياً قبل الربط.');
      return;
    }
    setSubmitting(true);
    try {
      await apiRequest(`/api/students/guardians/${linkTarget.id}/link-student`, {
        method: 'POST',
        body: {
          studentId: Number(selectedStudent.id),
          identityVerified,
          expectedGuardianPhone: linkTarget.phone,
          expectedStudentCode: selectedStudent.student_code ?? undefined,
          expectedStudentName: selectedStudent.full_name,
        },
      });
      setLinkTarget(null);
      setIdentityVerified(false);
      setLinkStudentId('');
      setLinkStudentCodeQuery('');
      setLookedUpStudent(null);
      setMessage({type: 'ok', text: 'تم ربط الطالب بحساب ولي الأمر بنجاح.'});
      await refreshAfterAction();
    } catch (err) {
      setModalError(toUserFriendlyErrorMessage(err, 'تعذر ربط الطالب.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      {message && (
        <AlertBanner type={message.type} message={message.text} onClose={() => setMessage(null)} />
      )}

      {revealedTempPassword && (
        <div className="rounded-2xl border-2 border-teal-700 bg-teal-50 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="font-display text-base font-bold text-teal-950">
                كلمة المرور المؤقتة الجديدة لولي الأمر (تُعرض لمرة واحدة فقط)
              </h3>
              <p className="mt-1 text-xs text-teal-900">
                سلّم هذه البيانات لولي الأمر: سيُطلب منه تغييرها فور تسجيل الدخول الأول.
              </p>
              <div className="mt-3 flex flex-wrap gap-4 text-sm">
                <div>
                  ولي الأمر: <strong>{revealedTempPassword.fullName}</strong>
                </div>
                <div>
                  رقم الدخول:{' '}
                  <strong className="font-mono-num" dir="ltr">
                    {revealedTempPassword.phone}
                  </strong>
                </div>
                <div>
                  كلمة المرور المؤقتة:{' '}
                  <strong className="font-mono-num select-all rounded bg-white px-2 py-0.5 text-teal-950" dir="ltr">
                    {revealedTempPassword.password}
                  </strong>
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setRevealedTempPassword(null)}
              className={buttonClasses('secondary', 'sm', 'border-teal-300 text-teal-900')}
            >
              تم الحفظ والإغلاق
            </button>
          </div>
        </div>
      )}

      {canView ? (
        <div className="flex flex-col justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900">سجل أولياء الأمور الموحد</h2>
            <p className="text-xs text-slate-500">
              يُنشأ حساب ولي الأمر تلقائياً عند اعتماد القسط الأول، ويُربط الأشقاء تلقائياً بنفس الحساب عبر رقم الهاتف.
            </p>
          </div>
          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute right-3 top-3 h-4 w-4 text-slate-400" />
            <input
              type="text"
              aria-label="بحث عن ولي الأمر بالاسم أو رقم الهاتف"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="بحث بالاسم أو الهاتف..."
              className={inputClasses(false, 'pr-9')}
            />
          </div>
        </div>
      ) : (
        <form
          onSubmit={handleNarrowSearchSubmit}
          className="flex flex-col justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-end"
        >
          <div className="flex-1">
            <h2 className="font-display text-base font-bold text-slate-900">البحث المحدد عن ولي أمر</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              أدخل رقم الهاتف الكامل لولي الأمر للوصول إلى الإجراء المطلوب دون استعراض الدليل العام.
            </p>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute right-3 top-3 h-4 w-4 text-slate-400" />
              <input
                type="tel"
                dir="ltr"
                aria-label="رقم الهاتف الكامل لولي الأمر"
                value={phoneQuery}
                onChange={(e) => setPhoneQuery(e.target.value)}
                placeholder="+249912345678"
                className={inputClasses(false, 'font-mono-num pr-9 text-left')}
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className={buttonClasses('primary', 'md', 'w-full sm:w-auto')}
            >
              {loading ? 'جارٍ البحث...' : 'بحث'}
            </button>
          </div>
        </form>
      )}

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        {loading ? (
          <div className="py-10 text-center text-sm text-slate-500">جارٍ التحميل...</div>
        ) : !canView && !hasSearchedLookup ? (
          <div className="py-12 text-center text-sm text-slate-500">
            أدخل رقم الهاتف الكامل لولي الأمر ثم اضغط «بحث» لعرض الحساب وتنفيذ الإجراء المسموح به.
          </div>
        ) : guardians.length === 0 ? (
          <div className="py-12 text-center text-sm text-slate-500">
            {canView
              ? 'لا توجد حسابات أولياء أمور بعد. تُنشأ تلقائياً فور تأكيد المحاسب لأول دفعة لأي طالب.'
              : 'لم يتم العثور على حساب ولي أمر مطابق لرقم الهاتف المدخل.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-right text-sm">
              <thead className="bg-slate-50 text-xs text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-semibold">ولي الأمر</th>
                  <th className="px-4 py-3 font-semibold">رقم الهاتف</th>
                  {canView && <th className="px-4 py-3 font-semibold">الأبناء المرتبطون</th>}
                  <th className="px-4 py-3 font-semibold">حالة كلمة المرور</th>
                  <th className="px-4 py-3 text-left font-semibold">إجراءات التحقق</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {guardians.map((g) => (
                  <tr key={g.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-900">{g.full_name}</div>
                      <div className="text-xs text-slate-500">{g.relation}</div>
                    </td>
                    <td className="font-mono-num px-4 py-3 text-xs font-semibold text-slate-800" dir="ltr">
                      {g.phone}
                    </td>
                    {canView && (
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1.5">
                          {(g.children ?? []).map((c: any) => (
                            <span
                              key={c.id}
                              className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs text-slate-800"
                            >
                              {c.fullName} ({c.studentCode ?? '—'})
                            </span>
                          ))}
                        </div>
                      </td>
                    )}
                    <td className="px-4 py-3 text-xs">
                      {g.must_change_password ? (
                        <span className="font-semibold text-amber-800">مؤقتة (بانتظار التغيير)</span>
                      ) : (
                        <span className="font-semibold text-emerald-800">مفعلة وخاصة</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-left">
                      <div className="inline-flex flex-wrap justify-end gap-1.5">
                        {canReset && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setModalError(null);
                                setResetTarget(g);
                                setIdentityVerified(false);
                                setVerificationNote('');
                                setVerifiedStudentCode('');
                              }}
                              className={buttonClasses('secondary', 'sm')}
                            >
                              <KeyRound className="h-3.5 w-3.5" />
                              <span>إعادة كلمة المرور</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setModalError(null);
                                setPhoneTarget(g);
                                setNewPhone(g.phone);
                                setIdentityVerified(false);
                                setVerificationNote('');
                                setVerifiedStudentCode('');
                              }}
                              className={buttonClasses('secondary', 'sm')}
                            >
                              <Phone className="h-3.5 w-3.5" />
                              <span>تغيير الهاتف</span>
                            </button>
                          </>
                        )}
                        {canEdit && (
                          <button
                            type="button"
                            onClick={() => {
                              setModalError(null);
                              setLinkTarget(g);
                              setIdentityVerified(false);
                              setLinkStudentId(String(students[0]?.id ?? ''));
                              setLinkStudentCodeQuery('');
                              setLookedUpStudent(null);
                            }}
                            className={buttonClasses('outlinePrimary', 'sm', 'border-teal-200 bg-teal-50')}
                          >
                            <Link2 className="h-3.5 w-3.5" />
                            <span>ربط شقيق</span>
                          </button>
                        )}
                        {!canReset && !canEdit && (
                          <span className="text-xs text-slate-400">عرض فقط</span>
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

      {/* Reset Password Modal */}
      <Modal
        open={Boolean(resetTarget)}
        title="إعادة تعيين كلمة مرور ولي الأمر"
        subtitle={resetTarget ? `ولي الأمر: ${resetTarget.full_name}` : undefined}
        maxWidthClass="max-w-md"
        busy={submitting}
        error={modalError}
        onClearError={() => setModalError(null)}
        onClose={() => {
          setModalError(null);
          setResetTarget(null);
        }}
      >
        {resetTarget && (
          <>
            <div className="mb-4 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>لا يكفي مجرد طلب الهاتف؛ يجب التحقق من هوية ولي الأمر ومطابقة رمز أحد الأبناء قبل توليد كلمة المرور المؤقتة.</span>
            </div>
            <form onSubmit={handleResetPassword} className="space-y-4">
              <Field
                label="رمز أحد الأبناء المرتبطين (للتحقق)"
                htmlFor="reset-student-code"
                required={requiresStudentCodeChallenge(resetTarget)}
              >
                <input
                  id="reset-student-code"
                  type="text"
                  dir="ltr"
                  value={verifiedStudentCode}
                  onChange={(e) => setVerifiedStudentCode(e.target.value)}
                  placeholder="مثال: STD-1001"
                  className={inputClasses(false, 'font-mono-num text-left')}
                  required={requiresStudentCodeChallenge(resetTarget)}
                />
              </Field>
              <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs font-semibold text-slate-800">
                <input
                  type="checkbox"
                  checked={identityVerified}
                  onChange={(e) => setIdentityVerified(e.target.checked)}
                  className="h-4 w-4 accent-teal-800"
                  required
                />
                <span>أؤكد إدارياً التحقق من هوية {resetTarget.full_name}</span>
              </label>
              <Field label="توثيق وسيلة التحقق" htmlFor="reset-verification-note" required>
                <input
                  id="reset-verification-note"
                  type="text"
                  value={verificationNote}
                  onChange={(e) => setVerificationNote(e.target.value)}
                  placeholder="مثال: مطابقة الرقم الوطني / مكالمة موثقة مع الطالب"
                  className={inputClasses(false)}
                  required
                />
              </Field>
              <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setModalError(null);
                    setResetTarget(null);
                  }}
                  className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className={buttonClasses('primary', 'lg', 'w-full sm:flex-1')}
                >
                  {submitting ? 'جارٍ التوليد...' : 'توليد كلمة مرور مؤقتة لمرة واحدة'}
                </button>
              </div>
            </form>
          </>
        )}
      </Modal>

      {/* Change Phone Modal */}
      <Modal
        open={Boolean(phoneTarget)}
        title="تغيير رقم هاتف ولي الأمر"
        subtitle={phoneTarget ? `ولي الأمر: ${phoneTarget.full_name}` : undefined}
        maxWidthClass="max-w-md"
        busy={submitting}
        error={modalError}
        onClearError={() => setModalError(null)}
        onClose={() => {
          setModalError(null);
          setPhoneTarget(null);
        }}
      >
        {phoneTarget && (
          <form onSubmit={handleChangePhone} className="space-y-4">
            <Field label="رقم الهاتف الجديد" htmlFor="guardian-new-phone" required>
              <input
                id="guardian-new-phone"
                type="tel"
                dir="ltr"
                value={newPhone}
                onChange={(e) => setNewPhone(e.target.value)}
                className={inputClasses(false, 'font-mono-num text-left')}
                required
              />
            </Field>
            <Field
              label="رمز أحد الأبناء المرتبطين (للتحقق)"
              htmlFor="phone-student-code"
              required={requiresStudentCodeChallenge(phoneTarget)}
            >
              <input
                id="phone-student-code"
                type="text"
                dir="ltr"
                value={verifiedStudentCode}
                onChange={(e) => setVerifiedStudentCode(e.target.value)}
                placeholder="مثال: STD-1001"
                className={inputClasses(false, 'font-mono-num text-left')}
                required={requiresStudentCodeChallenge(phoneTarget)}
              />
            </Field>
            <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs font-semibold text-slate-800">
              <input
                type="checkbox"
                checked={identityVerified}
                onChange={(e) => setIdentityVerified(e.target.checked)}
                className="h-4 w-4 accent-teal-800"
                required
              />
              <span>أؤكد التحقق الإداري من هوية ولي الأمر</span>
            </label>
            <Field label="سبب التغيير وطريقة التحقق" htmlFor="guardian-phone-note" required>
              <input
                id="guardian-phone-note"
                type="text"
                value={verificationNote}
                onChange={(e) => setVerificationNote(e.target.value)}
                className={inputClasses(false)}
                required
              />
            </Field>
            <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setModalError(null);
                  setPhoneTarget(null);
                }}
                className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={submitting}
                className={buttonClasses('primary', 'lg', 'w-full sm:flex-1')}
              >
                {submitting ? 'جارٍ الحفظ...' : 'حفظ الرقم الجديد'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Link Sibling Modal */}
      <Modal
        open={Boolean(linkTarget)}
        title="ربط طالب إضافي بحساب ولي الأمر"
        subtitle={linkTarget ? `الحساب المستهدف: ${linkTarget.full_name}` : undefined}
        maxWidthClass="max-w-md"
        busy={submitting}
        error={modalError}
        onClearError={() => setModalError(null)}
        onClose={() => {
          setModalError(null);
          setLinkTarget(null);
        }}
      >
        {linkTarget && (
          <form onSubmit={handleLinkStudent} className="space-y-4">
            {canViewStudents ? (
              <Field label="اختر الطالب" htmlFor="guardian-link-student" required>
                <select
                  id="guardian-link-student"
                  value={linkStudentId}
                  onChange={(e) => setLinkStudentId(e.target.value)}
                  className={inputClasses(false)}
                  required
                >
                  {students.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.full_name} ({s.student_code ?? 'مسودة'})
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <div className="space-y-2">
                <Field label="رمز الطالب الكامل" htmlFor="guardian-link-student-code" required>
                  <div className="flex gap-2">
                    <input
                      id="guardian-link-student-code"
                      type="text"
                      dir="ltr"
                      value={linkStudentCodeQuery}
                      onChange={(e) => {
                        setLinkStudentCodeQuery(e.target.value);
                        setLookedUpStudent(null);
                      }}
                      placeholder="مثال: STD-1002"
                      className={inputClasses(false, 'font-mono-num flex-1 text-left')}
                    />
                    <button
                      type="button"
                      disabled={lookingUpStudent}
                      onClick={() => void handleLookupStudentByCode()}
                      className={buttonClasses('secondary', 'md')}
                    >
                      {lookingUpStudent ? 'جارٍ البحث...' : 'بحث'}
                    </button>
                  </div>
                </Field>
                {lookedUpStudent && (
                  <div className="rounded-xl border border-teal-200 bg-teal-50 px-3 py-2 text-xs text-teal-950">
                    <div>
                      الطالب المطابق: <strong>{lookedUpStudent.full_name}</strong>
                    </div>
                    <div className="font-mono-num mt-0.5 text-teal-800" dir="ltr">
                      {lookedUpStudent.student_code}
                    </div>
                  </div>
                )}
              </div>
            )}
            <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs font-semibold text-slate-800">
              <input
                type="checkbox"
                checked={identityVerified}
                onChange={(e) => setIdentityVerified(e.target.checked)}
                className="h-4 w-4 accent-teal-800"
                required
              />
              <span>تأكيد إداري بوجود صلة قرابة</span>
            </label>
            <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setModalError(null);
                  setLinkTarget(null);
                }}
                className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={submitting || (!canViewStudents && !lookedUpStudent)}
                className={buttonClasses('primary', 'lg', 'w-full sm:flex-1')}
              >
                {submitting ? 'جارٍ الربط...' : 'ربط الطالب'}
              </button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
