import {CheckCircle2, KeyRound, Lock, Mail, Phone, ShieldCheck, UserCheck} from 'lucide-react';
import {type FormEvent, useState} from 'react';
import type {SessionActor} from '../../shared/types';
import {apiRequest, setAuthToken} from '../lib/api';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage, validatePasswordPair} from '../lib/ui';
import {AlertBanner} from './ui/AlertBanner';
import {Field} from './ui/Field';

interface AuthScreenProps {
  initialized: boolean;
  onAuthenticated: (actor: SessionActor) => void;
}

type FieldErrors = Record<string, string | undefined>;

export function AuthScreen({initialized, onAuthenticated}: AuthScreenProps) {
  const [mode, setMode] = useState<'staff' | 'guardian'>('staff');
  const [email, setEmail] = useState('');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [phone, setPhone] = useState('');
  const [fullName, setFullName] = useState('أ. صلاح الدين');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [requiresTotp, setRequiresTotp] = useState(false);
  const [enableTotpSetup, setEnableTotpSetup] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  // Post-bootstrap TOTP QR screen before entering dashboard
  const [totpStepData, setTotpStepData] = useState<{
    actor: SessionActor;
    secret: string;
    qrDataUrl: string;
  } | null>(null);
  const [verifyTotpInput, setVerifyTotpInput] = useState('');

  const clearFieldError = (name: string) => {
    setFieldErrors((prev) => (prev[name] ? {...prev, [name]: undefined} : prev));
  };

  const handleBootstrap = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const nextErrors: FieldErrors = {};
    if (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      nextErrors.email = 'يرجى إدخال بريد إلكتروني صحيح.';
    }
    if (!bootstrapToken.trim()) {
      nextErrors.bootstrapToken = 'يرجى إدخال رمز التهيئة أحادي الاستخدام.';
    }
    if (!fullName.trim() || fullName.trim().length < 2) {
      nextErrors.fullName = 'يرجى إدخال الاسم الكامل للمدير العام.';
    }
    const passErrs = validatePasswordPair(password, confirmPassword, 8);
    if (passErrs.password) nextErrors.password = passErrs.password;
    if (passErrs.confirmPassword) nextErrors.confirmPassword = passErrs.confirmPassword;

    if (Object.values(nextErrors).some(Boolean)) {
      setFieldErrors(nextErrors);
      return;
    }

    setFieldErrors({});
    setLoading(true);
    try {
      const res = await apiRequest<{
        token: string;
        actor: SessionActor;
        totpSetup: {secret: string; qrDataUrl: string} | null;
      }>('/api/auth/bootstrap', {
        method: 'POST',
        body: {
          email: email.trim().toLowerCase(),
          fullName: fullName.trim(),
          password,
          bootstrapToken: bootstrapToken.trim(),
          enableTotp: enableTotpSetup,
        },
      });
      setAuthToken(res.token);
      if (res.totpSetup) {
        setTotpStepData({
          actor: res.actor,
          secret: res.totpSetup.secret,
          qrDataUrl: res.totpSetup.qrDataUrl,
        });
      } else {
        onAuthenticated(res.actor);
      }
    } catch (err) {
      setError(toUserFriendlyErrorMessage(err, 'تعذر إتمام تهيئة النظام. تحقق من البيانات وأعد المحاولة.'));
    } finally {
      setLoading(false);
    }
  };

  const handleConfirmTotp = async (e: FormEvent) => {
    e.preventDefault();
    if (!totpStepData) return;
    setError(null);
    if (verifyTotpInput.trim().length !== 6) {
      setFieldErrors({verifyTotpInput: 'أدخل رمز التحقق المكون من 6 أرقام.'});
      return;
    }
    setFieldErrors({});
    setLoading(true);
    try {
      await apiRequest('/api/auth/totp/enable', {
        method: 'POST',
        body: {code: verifyTotpInput.trim()},
      });
      onAuthenticated({...totpStepData.actor, totpEnabled: true});
    } catch (err) {
      setError(toUserFriendlyErrorMessage(err, 'الرمز غير صحيح. تأكد من الرمز الظاهر في التطبيق وأعد المحاولة.'));
    } finally {
      setLoading(false);
    }
  };

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const nextErrors: FieldErrors = {};
    if (mode === 'staff') {
      if (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        nextErrors.email = 'يرجى إدخال البريد الإلكتروني الصحيح.';
      }
    } else if (!phone.trim() || phone.replace(/\s+/g, '').length < 6) {
      nextErrors.phone = 'يرجى إدخال رقم هاتف ولي الأمر بشكل صحيح.';
    }
    if (!password) {
      nextErrors.password = 'يرجى إدخال كلمة المرور.';
    }
    if (mode === 'staff' && requiresTotp && totpCode.trim().length !== 6) {
      nextErrors.totpCode = 'يرجى إدخال رمز المصادقة الثنائية المكون من 6 أرقام.';
    }
    if (Object.values(nextErrors).some(Boolean)) {
      setFieldErrors(nextErrors);
      return;
    }

    setFieldErrors({});
    setLoading(true);
    try {
      const payload =
        mode === 'staff'
          ? {mode: 'staff', email: email.trim().toLowerCase(), password, totpCode: totpCode.trim() || undefined}
          : {mode: 'guardian', phone: phone.replace(/\s+/g, ''), password};

      const res = await apiRequest<{requiresTotp?: boolean; token?: string; actor?: SessionActor}>('/api/auth/login', {
        method: 'POST',
        body: payload,
      });

      if (res.requiresTotp) {
        setRequiresTotp(true);
        setLoading(false);
        return;
      }
      if (res.token && res.actor) {
        setAuthToken(res.token);
        onAuthenticated(res.actor);
      }
    } catch (err) {
      setError(toUserFriendlyErrorMessage(err, 'تعذر تسجيل الدخول. تحقق من البيانات وحاول مرة أخرى.'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col justify-center bg-slate-50 px-4 py-8">
      <div className="mx-auto w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-8">
        <div className="mb-6 border-b border-slate-100 pb-5 text-center">
          <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-xl bg-teal-900 text-white shadow-sm">
            <img src="/icon.svg" alt="شعار المدرسة الإلكترونية التعليمية" className="h-10 w-10 rounded-lg" />
          </div>
          <h1 className="font-display text-xl font-bold text-slate-900">المدرسة الإلكترونية التعليمية</h1>
          <p className="mt-1 text-xs text-slate-600">مدارس ورياض كامبردج سيتي العالمية – القسم العربي (أونلاين)</p>
          <p className="mt-1 text-[11px] font-medium text-teal-800">مدرستك... حيثما كنت</p>
        </div>

        {error && (
          <AlertBanner
            type="err"
            message={error}
            onClose={() => setError(null)}
            className="mb-4"
          />
        )}

        {totpStepData ? (
          <form onSubmit={handleConfirmTotp} noValidate className="space-y-4">
            <div className="rounded-xl border border-teal-200 bg-teal-50/70 p-4 text-sm text-teal-950">
              <div className="flex items-center gap-2 font-bold">
                <ShieldCheck className="h-5 w-5 text-teal-800" />
                <span>تفعيل المصادقة الثنائية (Google Authenticator)</span>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-teal-900">
                امسح رمز QR بتطبيق Google Authenticator لحماية حساب الإدارة مجاناً دون الحاجة لرسائل SMS.
              </p>
            </div>
            <div className="flex flex-col items-center rounded-xl border border-slate-200 bg-white p-4">
              <img src={totpStepData.qrDataUrl} alt="رمز QR للمصادقة الثنائية" className="h-44 w-44" />
              <div className="mt-2 text-center">
                <span className="text-[11px] text-slate-500">أو أدخل المفتاح يدوياً:</span>
                <div
                  dir="ltr"
                  className="font-mono-num mt-1 select-all rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800"
                >
                  {totpStepData.secret}
                </div>
              </div>
            </div>
            <Field label="رمز التحقق (6 أرقام)" htmlFor="bootstrap-totp-code" required error={fieldErrors.verifyTotpInput}>
              <input
                id="bootstrap-totp-code"
                type="text"
                inputMode="numeric"
                dir="ltr"
                maxLength={6}
                value={verifyTotpInput}
                onChange={(e) => {
                  setVerifyTotpInput(e.target.value);
                  clearFieldError('verifyTotpInput');
                }}
                placeholder="123456"
                className={inputClasses(Boolean(fieldErrors.verifyTotpInput), 'font-mono-num min-h-[44px] text-center text-lg tracking-widest')}
              />
            </Field>
            <div className="flex flex-col gap-2 sm:flex-row">
              <button
                type="submit"
                disabled={loading}
                className={buttonClasses('primary', 'lg', 'flex-1')}
              >
                {loading ? 'جارٍ التفعيل...' : 'تأكيد وتفعيل الحماية'}
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => onAuthenticated(totpStepData.actor)}
                className={buttonClasses('secondary', 'lg')}
              >
                تخطي مؤقتاً
              </button>
            </div>
          </form>
        ) : !initialized ? (
          <form onSubmit={handleBootstrap} noValidate className="space-y-4">
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-relaxed text-amber-950">
              <strong className="block font-bold">إعداد المدير العام الأول للنظام</strong>
              هذا الإعداد يتم لمرة واحدة فقط لتعيين كلمة مرور حساب الإدارة الرئيسي دون أي كلمات مرور افتراضية.
            </div>

            <Field label="البريد الإلكتروني المعتمد" htmlFor="bootstrap-email" required error={fieldErrors.email}>
              <div className="relative">
                <Mail className="pointer-events-none absolute right-3 top-3.5 h-4 w-4 text-slate-400" />
                <input
                  id="bootstrap-email"
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    clearFieldError('email');
                  }}
                  placeholder="admin@school.example"
                  className={inputClasses(Boolean(fieldErrors.email), 'font-mono-num min-h-[44px] pl-3 pr-9 text-left')}
                  dir="ltr"
                  autoComplete="email"
                />
              </div>
            </Field>

            <Field
              label="رمز التهيئة أحادي الاستخدام (Setup Token)"
              htmlFor="bootstrap-token"
              required
              hint="يُؤخذ الرمز من ملف data/.bootstrap-setup-token أو من قاعدة البيانات."
              error={fieldErrors.bootstrapToken}
            >
              <div className="relative">
                <KeyRound className="pointer-events-none absolute right-3 top-3.5 h-4 w-4 text-slate-400" />
                <input
                  id="bootstrap-token"
                  type="password"
                  value={bootstrapToken}
                  onChange={(e) => {
                    setBootstrapToken(e.target.value);
                    clearFieldError('bootstrapToken');
                  }}
                  placeholder="Setup token"
                  className={inputClasses(Boolean(fieldErrors.bootstrapToken), 'font-mono-num min-h-[44px] pl-3 pr-9 text-left')}
                  dir="ltr"
                  autoComplete="one-time-code"
                />
              </div>
            </Field>

            <Field label="الاسم الكامل للمدير العام" htmlFor="bootstrap-fullname" required error={fieldErrors.fullName}>
              <div className="relative">
                <UserCheck className="pointer-events-none absolute right-3 top-3.5 h-4 w-4 text-slate-400" />
                <input
                  id="bootstrap-fullname"
                  type="text"
                  value={fullName}
                  onChange={(e) => {
                    setFullName(e.target.value);
                    clearFieldError('fullName');
                  }}
                  className={inputClasses(Boolean(fieldErrors.fullName), 'min-h-[44px] pl-3 pr-9 text-right')}
                />
              </div>
            </Field>

            <Field label="كلمة المرور (8 أحرف فأكثر)" htmlFor="bootstrap-password" required error={fieldErrors.password}>
              <div className="relative">
                <Lock className="pointer-events-none absolute right-3 top-3.5 h-4 w-4 text-slate-400" />
                <input
                  id="bootstrap-password"
                  type="password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    clearFieldError('password');
                  }}
                  className={inputClasses(Boolean(fieldErrors.password), 'min-h-[44px] pl-3 pr-9')}
                  autoComplete="new-password"
                />
              </div>
            </Field>

            <Field label="تأكيد كلمة المرور" htmlFor="bootstrap-confirm-password" required error={fieldErrors.confirmPassword}>
              <div className="relative">
                <Lock className="pointer-events-none absolute right-3 top-3.5 h-4 w-4 text-slate-400" />
                <input
                  id="bootstrap-confirm-password"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    clearFieldError('confirmPassword');
                  }}
                  className={inputClasses(Boolean(fieldErrors.confirmPassword), 'min-h-[44px] pl-3 pr-9')}
                  autoComplete="new-password"
                />
              </div>
            </Field>

            <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={enableTotpSetup}
                onChange={(e) => setEnableTotpSetup(e.target.checked)}
                className="h-4 w-4 shrink-0 accent-teal-800"
              />
              <span>إعداد المصادقة الثنائية عبر Google Authenticator فوراً (موصى به)</span>
            </label>

            <button
              type="submit"
              disabled={loading}
              className={buttonClasses('primary', 'lg', 'w-full')}
            >
              {loading ? 'جارٍ التهيئة...' : 'تفعيل النظام والدخول'}
            </button>
          </form>
        ) : (
          <div>
            <div className="mb-5 grid grid-cols-2 rounded-xl border border-slate-200 bg-slate-100 p-1">
              <button
                type="button"
                onClick={() => {
                  setMode('staff');
                  setError(null);
                  setFieldErrors({});
                  setRequiresTotp(false);
                }}
                className={`min-h-[40px] rounded-lg px-2 text-xs font-semibold transition sm:text-sm ${
                  mode === 'staff' ? 'bg-white text-teal-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                دخول الإدارة والموظفين
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('guardian');
                  setError(null);
                  setFieldErrors({});
                  setRequiresTotp(false);
                }}
                className={`min-h-[40px] rounded-lg px-2 text-xs font-semibold transition sm:text-sm ${
                  mode === 'guardian' ? 'bg-white text-teal-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                بوابة ولي الأمر
              </button>
            </div>

            <form onSubmit={handleLogin} noValidate className="space-y-4">
              {mode === 'staff' ? (
                <Field label="البريد الإلكتروني" htmlFor="login-email" required error={fieldErrors.email}>
                  <div className="relative">
                    <Mail className="pointer-events-none absolute right-3 top-3.5 h-4 w-4 text-slate-400" />
                    <input
                      id="login-email"
                      type="email"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        clearFieldError('email');
                      }}
                      dir="ltr"
                      placeholder="staff@school.example"
                      className={inputClasses(Boolean(fieldErrors.email), 'font-mono-num min-h-[44px] pl-3 pr-9 text-left')}
                      autoComplete="email"
                    />
                  </div>
                </Field>
              ) : (
                <Field
                  label="رقم هاتف ولي الأمر"
                  htmlFor="login-phone"
                  required
                  hint="أدخل رقم الهاتف مع رمز الدولة كما هو مسجل لدى المدرسة."
                  error={fieldErrors.phone}
                >
                  <div className="relative">
                    <Phone className="pointer-events-none absolute right-3 top-3.5 h-4 w-4 text-slate-400" />
                    <input
                      id="login-phone"
                      type="tel"
                      value={phone}
                      onChange={(e) => {
                        setPhone(e.target.value);
                        clearFieldError('phone');
                      }}
                      dir="ltr"
                      placeholder="+249912345678"
                      className={inputClasses(Boolean(fieldErrors.phone), 'font-mono-num min-h-[44px] pl-3 pr-9 text-left')}
                      autoComplete="tel"
                    />
                  </div>
                </Field>
              )}

              <Field label="كلمة المرور" htmlFor="login-password" required error={fieldErrors.password}>
                <div className="relative">
                  <Lock className="pointer-events-none absolute right-3 top-3.5 h-4 w-4 text-slate-400" />
                  <input
                    id="login-password"
                    type="password"
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      clearFieldError('password');
                    }}
                    className={inputClasses(Boolean(fieldErrors.password), 'min-h-[44px] pl-3 pr-9')}
                    autoComplete="current-password"
                  />
                </div>
              </Field>

              {mode === 'staff' && requiresTotp && (
                <Field
                  label="رمز المصادقة الثنائية (Google Authenticator)"
                  htmlFor="login-totp"
                  required
                  error={fieldErrors.totpCode}
                >
                  <div className="relative">
                    <KeyRound className="pointer-events-none absolute right-3 top-3.5 h-4 w-4 text-teal-700" />
                    <input
                      id="login-totp"
                      type="text"
                      inputMode="numeric"
                      dir="ltr"
                      maxLength={6}
                      value={totpCode}
                      onChange={(e) => {
                        setTotpCode(e.target.value);
                        clearFieldError('totpCode');
                      }}
                      placeholder="123456"
                      className={inputClasses(
                        Boolean(fieldErrors.totpCode),
                        'font-mono-num min-h-[44px] border-teal-500 bg-teal-50/40 pl-3 pr-9 text-center text-base tracking-widest',
                      )}
                    />
                  </div>
                </Field>
              )}

              <button
                type="submit"
                disabled={loading}
                className={buttonClasses('primary', 'lg', 'w-full')}
              >
                {loading ? 'جارٍ التحقق...' : 'تسجيل الدخول'}
              </button>
            </form>

            {mode === 'guardian' && (
              <p className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs leading-relaxed text-slate-600">
                يتم تفعيل حساب ولي الأمر تلقائياً عند اعتماد القسط الأول من قِبل المحاسب. في حال نسيان كلمة المرور، تواصل مع إدارة المدرسة للتحقق من الهوية وإعادة التعيين.
              </p>
            )}
          </div>
        )}
      </div>

      <footer className="mt-6 text-center text-xs text-slate-500">
        معتمدة من وزارة التربية والتعليم – الولاية الشمالية – دنقلا
      </footer>
    </div>
  );
}

interface ForcePasswordChangeProps {
  actor: SessionActor;
  onChanged: () => void;
  onLogout: () => void;
}

export function ForcePasswordChangeScreen({actor, onChanged, onLogout}: ForcePasswordChangeProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const nextErrors: FieldErrors = {};
    if (!currentPassword) {
      nextErrors.currentPassword = 'يرجى إدخال كلمة المرور المؤقتة الحالية.';
    }
    const passErrs = validatePasswordPair(newPassword, confirmPassword, 8);
    if (passErrs.password) nextErrors.newPassword = passErrs.password;
    if (passErrs.confirmPassword) nextErrors.confirmPassword = passErrs.confirmPassword;
    if (Object.values(nextErrors).some(Boolean)) {
      setFieldErrors(nextErrors);
      return;
    }

    setFieldErrors({});
    setLoading(true);
    try {
      await apiRequest('/api/auth/change-password', {
        method: 'POST',
        body: {currentPassword, newPassword},
      });
      onChanged();
    } catch (err) {
      setError(toUserFriendlyErrorMessage(err, 'تعذر تحديث كلمة المرور. تحقق من كلمة المرور الحالية.'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-8">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-8">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-800">
            <CheckCircle2 className="h-6 w-6" />
          </div>
          <div>
            <h2 className="font-display text-lg font-bold text-slate-900">تغيير كلمة المرور المؤقتة</h2>
            <p className="text-xs text-slate-600">مرحباً {actor.fullName} — يلزم تعيين كلمة مرور خاصة بك قبل المتابعة.</p>
          </div>
        </div>

        {error && (
          <AlertBanner
            type="err"
            message={error}
            onClose={() => setError(null)}
            className="mb-4"
          />
        )}

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          <Field label="كلمة المرور المؤقتة الحالية" htmlFor="force-current-password" required error={fieldErrors.currentPassword}>
            <input
              id="force-current-password"
              type="password"
              value={currentPassword}
              onChange={(e) => {
                setCurrentPassword(e.target.value);
                setFieldErrors((p) => ({...p, currentPassword: undefined}));
              }}
              className={inputClasses(Boolean(fieldErrors.currentPassword), 'min-h-[44px]')}
              autoComplete="current-password"
            />
          </Field>
          <Field label="كلمة المرور الجديدة (8 أحرف فأكثر)" htmlFor="force-new-password" required error={fieldErrors.newPassword}>
            <input
              id="force-new-password"
              type="password"
              value={newPassword}
              onChange={(e) => {
                setNewPassword(e.target.value);
                setFieldErrors((p) => ({...p, newPassword: undefined}));
              }}
              className={inputClasses(Boolean(fieldErrors.newPassword), 'min-h-[44px]')}
              autoComplete="new-password"
            />
          </Field>
          <Field label="تأكيد كلمة المرور الجديدة" htmlFor="force-confirm-password" required error={fieldErrors.confirmPassword}>
            <input
              id="force-confirm-password"
              type="password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                setFieldErrors((p) => ({...p, confirmPassword: undefined}));
              }}
              className={inputClasses(Boolean(fieldErrors.confirmPassword), 'min-h-[44px]')}
              autoComplete="new-password"
            />
          </Field>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={loading}
              className={buttonClasses('primary', 'lg', 'flex-1')}
            >
              {loading ? 'جارٍ الحفظ...' : 'حفظ والدخول'}
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={onLogout}
              className={buttonClasses('secondary', 'lg')}
            >
              خروج
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
