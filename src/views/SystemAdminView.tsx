import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSearch,
  HardDrive,
  Lock,
  Plus,
  RotateCcw,
  Settings,
  ShieldCheck,
  Upload,
  Users,
} from 'lucide-react';
import {type ChangeEvent, type FormEvent, useCallback, useEffect, useState} from 'react';
import {
  PERMISSION_LABELS_AR,
  ROLE_LABELS_AR,
  type PermissionKey,
  type SessionActor,
  type UserRole,
} from '../../shared/types';
import {AlertBanner} from '../components/ui/AlertBanner';
import {ConfirmDialog} from '../components/ui/ConfirmDialog';
import {Field} from '../components/ui/Field';
import {apiRequest} from '../lib/api';
import {FEATURES} from '../lib/features';
import {formatBytes, formatDateAr, getLocalDateIso} from '../lib/format';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from '../lib/ui';

interface SystemAdminViewProps {
  actor: SessionActor;
  onRestoreCompleted?: () => void;
}

export function SystemAdminView({actor, onRestoreCompleted}: SystemAdminViewProps) {
  const canUsers = actor.permissions.includes('users.manage');
  const canAudit = actor.permissions.includes('audit.view');
  const canBackup = actor.permissions.includes('backup.manage');
  const canSettings = actor.permissions.includes('settings.manage');

  const defaultSubTab: 'users' | 'backup' | 'audit' | 'settings' = canUsers
    ? 'users'
    : canBackup
      ? 'backup'
      : canAudit
        ? 'audit'
        : 'settings';

  const [subTab, setSubTab] = useState<'users' | 'backup' | 'audit' | 'settings'>(defaultSubTab);
  const [users, setUsers] = useState<any[]>([]);
  const [logs, setLogs] = useState<any[]>([]);
  const [usage, setUsage] = useState<any | null>(null);
  const [settings, setSettings] = useState<any | null>(null);
  const [message, setMessage] = useState<{type: 'ok' | 'err'; text: string} | null>(null);
  const [busyAction, setBusyAction] = useState<
    'createUser' | 'toggleUser' | 'exportBackup' | 'verifyRestore' | 'saveSettings' | null
  >(null);
  const [toggleConfirmUser, setToggleConfirmUser] = useState<any | null>(null);
  const [toggleConfirmError, setToggleConfirmError] = useState<string | null>(null);

  // New staff user form
  const [userForm, setUserForm] = useState({
    email: '',
    fullName: '',
    role: 'accountant' as UserRole,
    permissions: [] as PermissionKey[],
  });
  const [createdTempPass, setCreatedTempPass] = useState<{email: string; tempPassword: string} | null>(null);

  // Encrypted Backup & Real Sandbox Verification
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [exportedEnvelope, setExportedEnvelope] = useState<any | null>(null);
  const [verifyEnvelopeText, setVerifyEnvelopeText] = useState('');
  const [verifyPassphrase, setVerifyPassphrase] = useState('');
  const [verifyReport, setVerifyReport] = useState<any | null>(null);

  // Active DB Full Restore (Super Admin only)
  const [restoreEnvelopeText, setRestoreEnvelopeText] = useState('');
  const [restoreFileName, setRestoreFileName] = useState('');
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [restoreAdminPassword, setRestoreAdminPassword] = useState('');
  const [restoreTotpCode, setRestoreTotpCode] = useState('');
  const [restoreConfirmPhrase, setRestoreConfirmPhrase] = useState('');
  const [restoreAcknowledge, setRestoreAcknowledge] = useState(false);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    const allowed: Record<'users' | 'backup' | 'audit' | 'settings', boolean> = {
      users: canUsers,
      backup: canBackup,
      audit: canAudit,
      settings: canSettings,
    };
    if (!allowed[subTab]) {
      setSubTab(defaultSubTab);
    }
  }, [subTab, canUsers, canBackup, canAudit, canSettings, defaultSubTab]);

  const loadAll = useCallback(async () => {
    try {
      const [uRes, lRes, mRes, sRes] = await Promise.all([
        canUsers ? apiRequest<{users: any[]}>('/api/admin/users') : Promise.resolve({users: []}),
        canAudit ? apiRequest<{logs: any[]}>('/api/admin/audit-logs') : Promise.resolve({logs: []}),
        canBackup ? apiRequest('/api/admin/usage-monitor') : Promise.resolve(null),
        canSettings ? apiRequest<{settings: any}>('/api/admin/settings') : Promise.resolve({settings: null}),
      ]);
      setUsers(uRes.users);
      setLogs(lRes.logs);
      setUsage(mRes);
      setSettings(sRes.settings);
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تحميل إعدادات النظام.')});
    }
  }, [canUsers, canAudit, canBackup, canSettings]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCreateUser = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('createUser');
    setMessage(null);
    try {
      const res = await apiRequest<{user: any; temporaryPassword: string}>('/api/admin/users', {
        method: 'POST',
        body: userForm,
      });
      setCreatedTempPass({email: res.user.email, tempPassword: res.temporaryPassword});
      setUserForm({email: '', fullName: '', role: 'accountant', permissions: []});
      setMessage({type: 'ok', text: `تم إنشاء حساب الموظف (${res.user.full_name}) بنجاح.`});
      await loadAll();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر إنشاء الحساب.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmToggleUser = async () => {
    if (!toggleConfirmUser) return;
    setBusyAction('toggleUser');
    setToggleConfirmError(null);
    try {
      const nextActive = !toggleConfirmUser.is_active;
      await apiRequest(`/api/admin/users/${toggleConfirmUser.id}`, {
        method: 'PATCH',
        body: {isActive: nextActive},
      });
      setMessage({
        type: 'ok',
        text: nextActive
          ? `تمت إعادة تفعيل حساب الموظف (${toggleConfirmUser.full_name}).`
          : `تم تعطيل حساب الموظف (${toggleConfirmUser.full_name}) وإلغاء جلساته النشطة.`,
      });
      setToggleConfirmUser(null);
      await loadAll();
    } catch (err) {
      setToggleConfirmError(toUserFriendlyErrorMessage(err, 'تعذر تحديث حالة الحساب.'));
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportBackup = async (e: FormEvent) => {
    e.preventDefault();
    setBusyAction('exportBackup');
    setMessage(null);
    try {
      const res = await apiRequest<{envelope: any}>('/api/admin/backup/export', {
        method: 'POST',
        body: {passphrase: backupPassphrase},
      });
      setExportedEnvelope(res.envelope);
      const jsonStr = JSON.stringify(res.envelope, null, 2);
      setVerifyEnvelopeText(jsonStr);
      setVerifyPassphrase(backupPassphrase);
      const blob = new Blob([jsonStr], {type: 'application/json'});
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `electronic-school-backup-${getLocalDateIso()}.enc.json`;
      a.click();
      URL.revokeObjectURL(url);
      setMessage({type: 'ok', text: 'تم تصدير النسخة الاحتياطية المشفرة (AES-256-GCM) وتنزيلها بنجاح.'});
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر تصدير النسخة الاحتياطية.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerifyRestore = async () => {
    setBusyAction('verifyRestore');
    setMessage(null);
    try {
      let envelope: unknown;
      try {
        envelope = JSON.parse(verifyEnvelopeText);
      } catch {
        setVerifyReport(null);
        setMessage({type: 'err', text: 'محتوى ملف النسخة المشفرة غير صالح. تأكد من لصق النص الكامل بصيغة JSON صحيحة.'});
        return;
      }
      const res = await apiRequest('/api/admin/backup/verify-restore', {
        method: 'POST',
        body: {envelope, passphrase: verifyPassphrase},
      });
      setVerifyReport(res);
      setMessage(
        res.verified
          ? {
              type: 'ok',
              text: `نجح اختبار الاستعادة الفعلي في قاعدة بيانات معزولة: تم فحص ${res.totalRowsRestored} سجل بدون أي روابط أو سجلات يتيمة.`,
            }
          : {
              type: 'err',
              text: `تحذير: كُشفت ${res.totalBrokenLinks ?? res.orphanPayments} مخالفة تكامل مرجعي أثناء فحص النسخة في القاعدة المعزولة.`,
            },
      );
    } catch (err) {
      setVerifyReport(null);
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'فشل اختبار الاستعادة.')});
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestoreFileUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setRestoreFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setRestoreEnvelopeText(reader.result);
      }
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleFullRestore = async (e: FormEvent) => {
    e.preventDefault();
    if (!restoreAcknowledge) {
      setMessage({type: 'err', text: 'يرجى تأكيد فهمك أن الاستعادة تستبدل جميع البيانات والجلسات الحالية.'});
      return;
    }
    if (restoreConfirmPhrase.trim() !== 'RESTORE_CONFIRMED') {
      setMessage({type: 'err', text: 'يجب كتابة عبارة RESTORE_CONFIRMED بدقة في حقل التأكيد.'});
      return;
    }
    setRestoring(true);
    setMessage(null);
    try {
      let envelope: unknown;
      try {
        envelope = JSON.parse(restoreEnvelopeText);
      } catch {
        setMessage({type: 'err', text: 'ملف النسخة المشفرة غير صالح. تأكد من رفع ملف .enc.json الصحيح أو لصقه كاملاً.'});
        return;
      }
      await apiRequest('/api/admin/backup/restore', {
        method: 'POST',
        headers: {'X-Requested-With': 'ESchool-Restore'},
        body: {
          envelope,
          passphrase: restorePassphrase,
          confirm: restoreConfirmPhrase.trim(),
          adminPassword: restoreAdminPassword,
          totpCode: actor.totpEnabled ? restoreTotpCode.trim() : undefined,
        },
      });
      setRestorePassphrase('');
      setRestoreAdminPassword('');
      setRestoreTotpCode('');
      setRestoreConfirmPhrase('');
      setRestoreAcknowledge(false);
      onRestoreCompleted?.();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر استعادة قاعدة البيانات.')});
    } finally {
      setRestoring(false);
    }
  };

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    setBusyAction('saveSettings');
    setMessage(null);
    try {
      await apiRequest('/api/admin/settings', {
        method: 'PATCH',
        body: settings,
      });
      setMessage({type: 'ok', text: 'تم حفظ إعدادات المدرسة الرسمية بنجاح.'});
      await loadAll();
    } catch (err) {
      setMessage({type: 'err', text: toUserFriendlyErrorMessage(err, 'تعذر حفظ الإعدادات.')});
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-5">
      {message && <AlertBanner type={message.type} message={message.text} onClose={() => setMessage(null)} />}

      <div className="no-print flex max-w-full flex-nowrap items-center gap-2 overflow-x-auto rounded-2xl border border-slate-200 bg-white p-2 sm:flex-wrap">
        {canUsers && (
          <button
            type="button"
            onClick={() => setSubTab('users')}
            className={buttonClasses(subTab === 'users' ? 'primary' : 'ghost', 'sm', 'shrink-0 whitespace-nowrap')}
          >
            <Users className="h-4 w-4" />
            <span>الموظفون والصلاحيات</span>
          </button>
        )}
        {canBackup && (
          <button
            type="button"
            onClick={() => setSubTab('backup')}
            className={buttonClasses(subTab === 'backup' ? 'primary' : 'ghost', 'sm', 'shrink-0 whitespace-nowrap')}
          >
            <HardDrive className="h-4 w-4" />
            <span>النسخ الاحتياطي ومراقبة المجاني</span>
          </button>
        )}
        {canAudit && (
          <button
            type="button"
            onClick={() => setSubTab('audit')}
            className={buttonClasses(subTab === 'audit' ? 'primary' : 'ghost', 'sm', 'shrink-0 whitespace-nowrap')}
          >
            <FileSearch className="h-4 w-4" />
            <span>سجل العمليات والتدقيق</span>
          </button>
        )}
        {canSettings && (
          <button
            type="button"
            onClick={() => setSubTab('settings')}
            className={buttonClasses(subTab === 'settings' ? 'primary' : 'ghost', 'sm', 'shrink-0 whitespace-nowrap')}
          >
            <Settings className="h-4 w-4" />
            <span>إعدادات المدرسة</span>
          </button>
        )}
      </div>

      {/* Staff Users & RBAC */}
      {subTab === 'users' && canUsers && (
        <div className="space-y-5">
          {createdTempPass && (
            <div className="rounded-2xl border-2 border-teal-700 bg-teal-50 p-4 text-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="font-bold text-teal-950">تم إنشاء حساب الموظف (كلمة المرور المؤقتة تُعرض مرة واحدة):</div>
                  <div className="mt-1.5 flex flex-wrap gap-4">
                    <span>
                      البريد:{' '}
                      <strong className="font-mono-num" dir="ltr">
                        {createdTempPass.email}
                      </strong>
                    </span>
                    <span>
                      كلمة المرور المؤقتة:{' '}
                      <strong className="font-mono-num select-all rounded bg-white px-2 py-0.5" dir="ltr">
                        {createdTempPass.tempPassword}
                      </strong>
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setCreatedTempPass(null)}
                  className={buttonClasses('secondary', 'sm', 'border-teal-300 text-teal-900')}
                >
                  تم النسخ والإغلاق
                </button>
              </div>
            </div>
          )}

          <form onSubmit={handleCreateUser} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5">
            <h3 className="font-display text-base font-bold text-slate-900">إضافة حساب موظف جديد</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field label="الاسم الكامل للموظف" htmlFor="new-staff-name" required>
                <input
                  id="new-staff-name"
                  type="text"
                  placeholder="مثال: أحمد محمد علي"
                  value={userForm.fullName}
                  onChange={(e) => setUserForm({...userForm, fullName: e.target.value})}
                  className={inputClasses(false)}
                  required
                />
              </Field>
              <Field label="البريد الإلكتروني" htmlFor="new-staff-email" required>
                <input
                  id="new-staff-email"
                  type="email"
                  dir="ltr"
                  placeholder="staff@school.edu"
                  value={userForm.email}
                  onChange={(e) => setUserForm({...userForm, email: e.target.value})}
                  className={inputClasses(false, 'font-mono-num text-left')}
                  required
                />
              </Field>
              <Field label="الدور الوظيفي" htmlFor="new-staff-role" required>
                <select
                  id="new-staff-role"
                  value={userForm.role}
                  onChange={(e) => setUserForm({...userForm, role: e.target.value as UserRole})}
                  className={inputClasses(false)}
                >
                  <option value="accountant">المحاسب (Accountant)</option>
                  <option value="academic_supervisor">المشرف الأكاديمي (Academic Supervisor)</option>
                  <option value="admin_employee">موظف إداري بصلاحيات مخصصة</option>
                  <option value="super_admin">مدير عام (Super Admin)</option>
                </select>
              </Field>
            </div>

            {userForm.role === 'admin_employee' && (
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                <div className="mb-2 text-xs font-bold text-slate-700">تخصيص صلاحيات الموظف الإداري:</div>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                  {(Object.entries(PERMISSION_LABELS_AR) as Array<[PermissionKey, string]>)
                    .filter(([k]) => FEATURES.exams || (k !== 'exams.view' && k !== 'exams.manage'))
                    .map(([k, label]) => (
                    <label key={k} className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={userForm.permissions.includes(k)}
                        onChange={(e) =>
                          setUserForm((p) => ({
                            ...p,
                            permissions: e.target.checked
                              ? [...p.permissions, k]
                              : p.permissions.filter((x) => x !== k),
                          }))
                        }
                        className="accent-teal-800"
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            <button
              type="submit"
              disabled={busyAction === 'createUser'}
              className={buttonClasses('primary', 'md')}
            >
              <Plus className="h-4 w-4" />
              <span>{busyAction === 'createUser' ? 'جارٍ الإنشاء...' : 'إنشاء الحساب وتوليد كلمة مرور مؤقتة'}</span>
            </button>
          </form>

          <div className="rounded-2xl border border-slate-200 bg-white p-5">
            <h3 className="font-display mb-3 text-base font-bold text-slate-900">حسابات الطاقم الإداري</h3>
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    <th className="px-3 py-2">الاسم</th>
                    <th className="px-3 py-2">البريد</th>
                    <th className="px-3 py-2">الدور</th>
                    <th className="px-3 py-2">المصادقة الثنائية</th>
                    <th className="px-3 py-2">الحالة</th>
                    <th className="px-3 py-2 text-left">إجراء</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {users.map((u) => (
                    <tr key={u.id}>
                      <td className="px-3 py-2 font-semibold">{u.full_name}</td>
                      <td className="font-mono-num px-3 py-2 text-xs" dir="ltr">
                        {u.email}
                      </td>
                      <td className="px-3 py-2 text-xs">{ROLE_LABELS_AR[u.role as UserRole] ?? u.role}</td>
                      <td className="px-3 py-2 text-xs">
                        {u.totp_enabled ? (
                          <span className="inline-flex items-center gap-1 font-semibold text-emerald-800">
                            <ShieldCheck className="h-3.5 w-3.5" /> مفعلة
                          </span>
                        ) : (
                          <span className="text-slate-500">غير مفعلة</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-xs font-semibold">
                        {u.is_active ? <span className="text-emerald-800">نشط</span> : <span className="text-rose-700">معطل</span>}
                      </td>
                      <td className="px-3 py-2 text-left">
                        {u.id !== actor.id && (
                          <button
                            type="button"
                            onClick={() => {
                              setToggleConfirmError(null);
                              setToggleConfirmUser(u);
                            }}
                            className={buttonClasses(u.is_active ? 'outlineDanger' : 'outlinePrimary', 'sm')}
                          >
                            {u.is_active ? 'تعطيل الحساب' : 'إعادة التفعيل'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Backup & Free-Tier Quota Monitor */}
      {subTab === 'backup' && canBackup && (
        <div className="space-y-6">
          {usage && (
            <section className="rounded-2xl border border-slate-200 bg-white p-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Activity className="h-5 w-5 text-teal-800" />
                  <h3 className="font-display text-base font-bold text-slate-900">
                    مراقب استهلاك الباقة المجانية (حدود Supabase Free: 500 MB تخزين / 5 GB نقل بيانات)
                  </h3>
                </div>
                <span
                  className={`rounded-lg px-2.5 py-1 text-xs font-bold ${
                    usage.alertLevel === 'healthy'
                      ? 'bg-emerald-50 text-emerald-800'
                      : usage.alertLevel === 'warning'
                        ? 'bg-amber-50 text-amber-800'
                        : 'bg-rose-50 text-rose-800'
                  }`}
                >
                  {usage.alertLevel === 'healthy' ? 'استهلاك آمن' : usage.alertLevel === 'warning' ? 'اقتراب من الحد' : 'تحذير حرج'}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                  <div className="text-xs text-slate-600">حجم قاعدة البيانات</div>
                  <div className="font-mono-num mt-1 text-lg font-bold text-slate-900">
                    <span dir="ltr" className="inline-block">
                      {formatBytes(usage.databaseSizeBytes)} / 500 MB
                    </span>
                  </div>
                  <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-200">
                    <div
                      className="h-full bg-teal-800"
                      style={{width: `${Math.min(100, Math.max(2, usage.dbUsagePercent))}%`}}
                    />
                  </div>
                  <div className="mt-1 text-[11px] text-slate-500">
                    <span className="font-mono-num" dir="ltr">{usage.dbUsagePercent}%</span> مستخدم
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                  <div className="text-xs text-slate-600">تقدير نقل البيانات الشهري (Egress)</div>
                  <div className="font-mono-num mt-1 text-lg font-bold text-slate-900">
                    <span dir="ltr" className="inline-block">
                      {formatBytes(usage.estimatedEgressBytes)} / 5 GB
                    </span>
                  </div>
                  <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-200">
                    <div
                      className="h-full bg-teal-800"
                      style={{width: `${Math.min(100, Math.max(1, usage.egressUsagePercent))}%`}}
                    />
                  </div>
                  <div className="mt-1 text-[11px] text-slate-500">
                    <span className="font-mono-num" dir="ltr">{usage.egressUsagePercent}%</span> من الحد
                  </div>
                </div>

                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                  <div className="text-xs text-slate-600">حالة الخادم والنشاط اليومي</div>
                  <div className="mt-1 text-lg font-bold text-slate-900">
                    <span className="font-mono-num">{usage.todayActiveUsers}</span> مستخدم نشط اليوم
                  </div>
                  <div className="mt-1 text-xs text-slate-600">
                    المحرك الحالي: <strong className="font-mono-num" dir="ltr">{usage.engine}</strong>
                  </div>
                </div>
              </div>
            </section>
          )}

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <form onSubmit={handleExportBackup} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
              <div className="flex items-center gap-2">
                <Lock className="h-5 w-5 text-teal-800" />
                <h3 className="font-display text-base font-bold text-slate-900">تصدير نسخة احتياطية مشفرة</h3>
              </div>
              <p className="text-xs leading-relaxed text-slate-600">
                الباقة المجانية لا تتضمن نسخاً تلقائية مدمجة؛ لذلك ينشئ النظام نسخة كاملة مشفرة بخوارزمية AES-256-GCM لحفظها خارج الخادم.
              </p>
              <Field
                label="عبارة سر التشفير"
                htmlFor="backup-export-passphrase"
                required
                hint="16 حرفاً فأكثر: أحرف كبيرة وصغيرة وأرقام ورموز"
              >
                <input
                  id="backup-export-passphrase"
                  type="password"
                  dir="ltr"
                  minLength={16}
                  placeholder="••••••••••••••"
                  value={backupPassphrase}
                  onChange={(e) => setBackupPassphrase(e.target.value)}
                  className={inputClasses(false, 'text-left')}
                  required
                />
              </Field>
              <button
                type="submit"
                disabled={busyAction === 'exportBackup'}
                className={buttonClasses('primary', 'md', 'w-full')}
              >
                <Download className="h-4 w-4" />
                <span>{busyAction === 'exportBackup' ? 'جارٍ التشفير والتصدير...' : 'توليد وتنزيل النسخة المشفرة (.enc.json)'}</span>
              </button>
              {exportedEnvelope && (
                <div className="font-mono-num break-all rounded-lg bg-slate-50 p-2 text-[11px] text-slate-600" dir="ltr">
                  SHA-256: {exportedEnvelope.checksumSha256}
                </div>
              )}
            </form>

            <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
              <div className="flex items-center gap-2">
                <Upload className="h-5 w-5 text-teal-800" />
                <h3 className="font-display text-base font-bold text-slate-900">اختبار الاستعادة الفعلي في قاعدة معزولة</h3>
              </div>
              <p className="text-xs text-slate-600">
                يفك التشفير وينشئ قاعدة PostgreSQL مؤقتة معزولة ويستعيد كافة الجداول للتحقق من سلامتها دون المساس بالبيانات الفعلية.
              </p>
              <Field label="محتوى ملف النسخة المشفرة (JSON)" htmlFor="verify-envelope-json" required>
                <textarea
                  id="verify-envelope-json"
                  rows={4}
                  dir="ltr"
                  value={verifyEnvelopeText}
                  onChange={(e) => setVerifyEnvelopeText(e.target.value)}
                  placeholder='{"format":"eschool-backup-v2", ...}'
                  className="font-mono-num w-full rounded-xl border border-slate-300 bg-white p-2.5 text-left text-[11px] focus:border-teal-800 focus:outline-none focus:ring-2 focus:ring-teal-800/15"
                />
              </Field>
              <Field label="كلمة سر فك التشفير" htmlFor="verify-passphrase" required>
                <input
                  id="verify-passphrase"
                  type="password"
                  dir="ltr"
                  placeholder="••••••••"
                  value={verifyPassphrase}
                  onChange={(e) => setVerifyPassphrase(e.target.value)}
                  className={inputClasses(false, 'text-left')}
                />
              </Field>
              <button
                type="button"
                disabled={busyAction === 'verifyRestore'}
                onClick={() => void handleVerifyRestore()}
                className={buttonClasses('outlinePrimary', 'md', 'w-full')}
              >
                <CheckCircle2 className="h-4 w-4" />
                <span>{busyAction === 'verifyRestore' ? 'جارٍ الاختبار في القاعدة المعزولة...' : 'تنفيذ اختبار الاستعادة الفعلي (Sandbox)'}</span>
              </button>
              {verifyReport && (
                <div
                  className={`space-y-2 rounded-xl border p-3 text-xs ${
                    verifyReport.verified
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                      : 'border-rose-200 bg-rose-50 text-rose-900'
                  }`}
                >
                  <div>
                    تم فحص <strong>{verifyReport.totalRowsRestored}</strong> سجل • إجمالي الروابط المكسورة:{' '}
                    <strong>{verifyReport.totalBrokenLinks ?? verifyReport.orphanPayments ?? 0}</strong>
                  </div>
                  {verifyReport.integrityChecks && (
                    <div className="grid grid-cols-2 gap-1.5 text-[11px] sm:grid-cols-4">
                      <div>مدفوعات يتيمة: <strong>{verifyReport.integrityChecks.orphanPayments}</strong></div>
                      <div>حسابات يتيمة: <strong>{verifyReport.integrityChecks.orphanFeeAccounts}</strong></div>
                      <div>أقساط يتيمة: <strong>{verifyReport.integrityChecks.orphanInstallments}</strong></div>
                      <div>قيود عكسية يتيمة: <strong>{verifyReport.integrityChecks.orphanReversals}</strong></div>
                      <div>تسجيلات يتيمة: <strong>{verifyReport.integrityChecks.orphanEnrollments}</strong></div>
                      <div>ربط أولياء أمور: <strong>{verifyReport.integrityChecks.orphanStudentGuardians}</strong></div>
                      <div>روابط دفع غير متطابقة: <strong>{verifyReport.integrityChecks.invalidPaymentLinks}</strong></div>
                      <div>صفوف/فصول مكسورة: <strong>{verifyReport.integrityChecks.brokenGradesClasses}</strong></div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {actor.role === 'super_admin' && (
            <form
              onSubmit={handleFullRestore}
              className="space-y-4 rounded-2xl border-2 border-rose-200 bg-white p-5"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-700" />
                <div>
                  <h3 className="font-display text-base font-bold text-rose-950">
                    الاستعادة الكاملة للقاعدة النشطة (للمدير العام فقط)
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-slate-600">
                    تستبدل هذه العملية جميع بيانات قاعدة البيانات الحالية بمحتوى النسخة الاحتياطية المشفرة ضمن معاملة واحدة آمنة، وتُلغي كافة الجلسات النشطة فوراً لحماية الحسابات.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                <div className="space-y-2">
                  <Field label="رفع ملف النسخة المشفرة (.enc.json)" htmlFor="restore-file-input">
                    <input
                      id="restore-file-input"
                      type="file"
                      accept=".json,.enc.json,application/json"
                      onChange={handleRestoreFileUpload}
                      className="block min-h-[42px] w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-700"
                    />
                  </Field>
                  {restoreFileName && (
                    <div className="font-mono-num text-[11px] text-teal-800" dir="ltr">
                      {restoreFileName}
                    </div>
                  )}
                </div>

                <Field label="أو لصق محتوى النسخة المشفرة (JSON)" htmlFor="restore-envelope-json" required>
                  <textarea
                    id="restore-envelope-json"
                    rows={3}
                    dir="ltr"
                    value={restoreEnvelopeText}
                    onChange={(e) => setRestoreEnvelopeText(e.target.value)}
                    placeholder='{"format":"eschool-backup-v2", ...}'
                    className="font-mono-num w-full rounded-xl border border-slate-300 bg-white p-2.5 text-left text-[11px] focus:border-teal-800 focus:outline-none focus:ring-2 focus:ring-teal-800/15"
                    required
                  />
                </Field>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="عبارة سر فك تشفير النسخة" htmlFor="restore-passphrase" required>
                  <input
                    id="restore-passphrase"
                    type="password"
                    dir="ltr"
                    value={restorePassphrase}
                    onChange={(e) => setRestorePassphrase(e.target.value)}
                    placeholder="Passphrase"
                    className={inputClasses(false, 'text-left')}
                    required
                  />
                </Field>
                <Field label="إعادة إدخال كلمة مرور المدير العام" htmlFor="restore-admin-password" required>
                  <input
                    id="restore-admin-password"
                    type="password"
                    dir="ltr"
                    value={restoreAdminPassword}
                    onChange={(e) => setRestoreAdminPassword(e.target.value)}
                    placeholder="Admin password"
                    className={inputClasses(false, 'text-left')}
                    required
                  />
                </Field>
                {actor.totpEnabled && (
                  <Field label="رمز المصادقة الثنائية (TOTP)" htmlFor="restore-totp" required>
                    <input
                      id="restore-totp"
                      type="text"
                      inputMode="numeric"
                      dir="ltr"
                      maxLength={6}
                      value={restoreTotpCode}
                      onChange={(e) => setRestoreTotpCode(e.target.value)}
                      placeholder="123456"
                      className={inputClasses(false, 'font-mono-num text-left')}
                      required
                    />
                  </Field>
                )}
                <Field
                  label="عبارة التأكيد (RESTORE_CONFIRMED)"
                  htmlFor="restore-confirm-phrase"
                  required
                  hint="اكتب RESTORE_CONFIRMED بأحرف كبيرة بالضبط"
                >
                  <input
                    id="restore-confirm-phrase"
                    type="text"
                    dir="ltr"
                    value={restoreConfirmPhrase}
                    onChange={(e) => setRestoreConfirmPhrase(e.target.value)}
                    placeholder="RESTORE_CONFIRMED"
                    className={inputClasses(false, 'font-mono-num border-rose-300 text-left')}
                    required
                  />
                </Field>
              </div>

              <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-rose-100 bg-rose-50/70 p-3 text-xs font-medium text-rose-950">
                <input
                  type="checkbox"
                  checked={restoreAcknowledge}
                  onChange={(e) => setRestoreAcknowledge(e.target.checked)}
                  className="accent-rose-700"
                />
                <span>
                  أقر بأن هذه العملية ستستبدل كافة البيانات الحالية بالنسخة المحددة وستُخرج جميع المستخدمين من الجلسات النشطة فوراً.
                </span>
              </label>

              <button
                type="submit"
                disabled={restoring || !restoreAcknowledge || restoreConfirmPhrase.trim() !== 'RESTORE_CONFIRMED'}
                className={buttonClasses('danger', 'lg')}
              >
                <RotateCcw className="h-4 w-4" />
                <span>{restoring ? 'جارٍ التحقق والاستعادة...' : 'تنفيذ الاستعادة الكاملة للقاعدة النشطة'}</span>
              </button>
            </form>
          )}
        </div>
      )}

      {/* Audit Logs */}
      {subTab === 'audit' && canAudit && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5">
          <h3 className="font-display mb-3 text-base font-bold text-slate-900">سجل العمليات والتدقيق الأمني</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-right text-xs">
              <thead className="bg-slate-50 text-slate-600">
                <tr>
                  <th className="px-3 py-2">#</th>
                  <th className="px-3 py-2">المنفذ</th>
                  <th className="px-3 py-2">العملية</th>
                  <th className="px-3 py-2">الكيان</th>
                  <th className="px-3 py-2">التاريخ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td className="font-mono-num px-3 py-2 text-slate-500">{l.id}</td>
                    <td className="px-3 py-2 font-semibold">{l.actor_name}</td>
                    <td className="font-mono-num px-3 py-2 text-teal-900">{l.action}</td>
                    <td className="font-mono-num px-3 py-2">
                      {l.entity_type} {l.entity_id ? `#${l.entity_id}` : ''}
                    </td>
                    <td className="font-mono-num px-3 py-2 text-slate-500">{formatDateAr(l.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* School Settings */}
      {subTab === 'settings' && canSettings && settings && (
        <form onSubmit={handleSaveSettings} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5">
          <h3 className="font-display text-base font-bold text-slate-900">إعدادات المدرسة والهوية الرسمية</h3>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="الاسم الرسمي" htmlFor="school-official-name">
              <input
                id="school-official-name"
                type="text"
                disabled
                value={settings.official_name_ar}
                className={inputClasses(false, 'border-slate-200 bg-slate-50 text-slate-600')}
              />
            </Field>
            <Field label="المسؤول" htmlFor="school-responsible-person">
              <input
                id="school-responsible-person"
                type="text"
                value={settings.responsible_person}
                onChange={(e) => setSettings({...settings, responsible_person: e.target.value})}
                className={inputClasses(false)}
              />
            </Field>
            <Field label="الموقع الرسمي" htmlFor="school-website-url">
              <input
                id="school-website-url"
                type="url"
                dir="ltr"
                value={settings.website_url}
                onChange={(e) => setSettings({...settings, website_url: e.target.value})}
                className={inputClasses(false, 'font-mono-num text-left')}
              />
            </Field>
            <Field label="رابط بوت تيليجرام" htmlFor="school-telegram-url">
              <input
                id="school-telegram-url"
                type="url"
                dir="ltr"
                value={settings.telegram_bot_url}
                onChange={(e) => setSettings({...settings, telegram_bot_url: e.target.value})}
                className={inputClasses(false, 'font-mono-num text-left')}
              />
            </Field>
          </div>
          <button
            type="submit"
            disabled={busyAction === 'saveSettings'}
            className={buttonClasses('primary', 'md')}
          >
            {busyAction === 'saveSettings' ? 'جارٍ الحفظ...' : 'حفظ التغييرات'}
          </button>
        </form>
      )}

      <ConfirmDialog
        open={Boolean(toggleConfirmUser)}
        title={toggleConfirmUser?.is_active ? 'تعطيل حساب موظف' : 'إعادة تفعيل حساب موظف'}
        targetLabel={
          toggleConfirmUser ? `${toggleConfirmUser.full_name} (${toggleConfirmUser.email})` : undefined
        }
        description={
          toggleConfirmUser?.is_active
            ? 'تعطيل الحساب يمنع الموظف من تسجيل الدخول ويلغي جميع جلساته النشطة فوراً، مع الحفاظ الكامل على سجل التدقيق التاريخي للعمليات التي نفذها.'
            : 'إعادة التفعيل تسمح للموظف بتسجيل الدخول مجدداً وفق صلاحياته المحددة.'
        }
        confirmLabel={toggleConfirmUser?.is_active ? 'نعم، تعطيل الحساب' : 'نعم، تفعيل الحساب'}
        loadingLabel="جارٍ التحديث..."
        tone={toggleConfirmUser?.is_active ? 'danger' : 'primary'}
        loading={busyAction === 'toggleUser'}
        error={toggleConfirmError}
        onClearError={() => setToggleConfirmError(null)}
        onConfirm={handleConfirmToggleUser}
        onCancel={() => {
          setToggleConfirmError(null);
          setToggleConfirmUser(null);
        }}
      />
    </div>
  );
}

