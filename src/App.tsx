import {type FormEvent, useCallback, useEffect, useState} from 'react';
import type {SessionActor} from '../shared/types';
import {AuthScreen, ForcePasswordChangeScreen} from './components/AuthScreen';
import {type AdminTabKey, Layout} from './components/Layout';
import {Field} from './components/ui/Field';
import {Modal} from './components/ui/Modal';
import {apiRequest, setAuthToken} from './lib/api';
import {FEATURES} from './lib/features';
import {buttonClasses, inputClasses, toUserFriendlyErrorMessage} from './lib/ui';
import {AcademicView} from './views/AcademicView';
import {AttendanceView} from './views/AttendanceView';
import {CommunicationsView} from './views/CommunicationsView';
import {DashboardView} from './views/DashboardView';
import {ExamsView} from './views/ExamsView';
import {FinanceView} from './views/FinanceView';
import {GuardiansView} from './views/GuardiansView';
import {ParentPortalView} from './views/ParentPortalView';
import {StudentsView} from './views/StudentsView';
import {SystemAdminView} from './views/SystemAdminView';

export default function App() {
  const [bootStatus, setBootStatus] = useState<{initialized: boolean; requiresBootstrapToken?: boolean} | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [actor, setActor] = useState<SessionActor | null>(null);
  const [activeTab, setActiveTab] = useState<AdminTabKey>('dashboard');
  const [unreadNotifications, setUnreadNotifications] = useState(0);

  // Staff TOTP setup modal
  const [totpModalOpen, setTotpModalOpen] = useState(false);
  const [totpModal, setTotpModal] = useState<{secret: string; qrDataUrl: string} | null>(null);
  const [totpCodeInput, setTotpCodeInput] = useState('');
  const [totpErr, setTotpErr] = useState<string | null>(null);
  const [totpLoadingSetup, setTotpLoadingSetup] = useState(false);
  const [totpSubmitting, setTotpSubmitting] = useState(false);

  const loadBootstrap = useCallback(async () => {
    try {
      const res = await apiRequest<{initialized: boolean; requiresBootstrapToken?: boolean}>('/api/auth/bootstrap-status');
      setBootStatus(res);
    } catch (err) {
      setBootError(toUserFriendlyErrorMessage(err, 'تعذر الاتصال بخادم المدرسة.'));
    }
  }, []);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  const refreshNotificationsCount = useCallback(async () => {
    if (!actor || actor.mustChangePassword) return;
    try {
      const res = await apiRequest<{notifications: Array<{is_read: boolean}>}>('/api/ops/notifications');
      setUnreadNotifications(res.notifications.filter((n) => !n.is_read).length);
    } catch {
      // ignore background count error
    }
  }, [actor]);

  useEffect(() => {
    void refreshNotificationsCount();
  }, [refreshNotificationsCount]);

  useEffect(() => {
    if (!FEATURES.exams && activeTab === 'exams') {
      setActiveTab('dashboard');
    }
  }, [activeTab]);

  const handleSelectTab = useCallback((tab: AdminTabKey) => {
    setActiveTab(!FEATURES.exams && tab === 'exams' ? 'dashboard' : tab);
  }, []);

  const handleLogout = async () => {
    try {
      await apiRequest('/api/auth/logout', {method: 'POST'});
    } catch {
      // ignore
    }
    setAuthToken(null);
    setActor(null);
    setUnreadNotifications(0);
    setTotpModalOpen(false);
    setTotpModal(null);
    setTotpErr(null);
    setTotpCodeInput('');
    setActiveTab('dashboard');
    await loadBootstrap();
  };

  const handleCloseTotpModal = () => {
    if (totpLoadingSetup || totpSubmitting) return;
    setTotpModalOpen(false);
    setTotpModal(null);
    setTotpErr(null);
    setTotpCodeInput('');
  };

  const handleOpenTotpModal = async () => {
    if (totpLoadingSetup || totpSubmitting) return;
    setTotpErr(null);
    setTotpModal(null);
    setTotpCodeInput('');
    setTotpModalOpen(true);
    setTotpLoadingSetup(true);
    try {
      const res = await apiRequest<{secret: string; qrDataUrl: string}>('/api/auth/totp/setup', {
        method: 'POST',
      });
      setTotpModal({secret: res.secret, qrDataUrl: res.qrDataUrl});
      setTotpCodeInput('');
    } catch (err) {
      setTotpErr(toUserFriendlyErrorMessage(err, 'تعذر بدء إعداد المصادقة الثنائية.'));
    } finally {
      setTotpLoadingSetup(false);
    }
  };

  const handleEnableTotp = async (e: FormEvent) => {
    e.preventDefault();
    setTotpErr(null);
    if (totpCodeInput.trim().length !== 6) {
      setTotpErr('يرجى إدخال رمز التحقق المكون من 6 أرقام.');
      return;
    }
    setTotpSubmitting(true);
    try {
      await apiRequest('/api/auth/totp/enable', {
        method: 'POST',
        body: {code: totpCodeInput.trim()},
      });
      setTotpModalOpen(false);
      setTotpModal(null);
      setTotpErr(null);
      setTotpCodeInput('');
      if (actor) {
        setActor({...actor, totpEnabled: true});
      }
    } catch (err) {
      setTotpErr(toUserFriendlyErrorMessage(err, 'الرمز غير صحيح. تأكد من التطبيق وأعد المحاولة.'));
    } finally {
      setTotpSubmitting(false);
    }
  };

  if (bootError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 text-center">
        <div className="max-w-md rounded-2xl border border-rose-200 bg-white p-6">
          <h1 className="font-display text-lg font-bold text-rose-900">تعذر الاتصال بالخادم</h1>
          <p className="mt-2 text-sm text-slate-600">{bootError}</p>
          <button
            type="button"
            onClick={() => {
              setBootError(null);
              void loadBootstrap();
            }}
            className={buttonClasses('primary', 'lg', 'mt-4')}
          >
            إعادة المحاولة
          </button>
        </div>
      </div>
    );
  }

  if (!bootStatus) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-600">
        جارٍ تشغيل نظام المدرسة الإلكترونية التعليمية...
      </div>
    );
  }

  if (!actor) {
    return (
      <AuthScreen
        initialized={bootStatus.initialized}
        onAuthenticated={(loggedActor) => {
          setActor({
            ...loggedActor,
            permissions: Array.isArray(loggedActor.permissions) ? loggedActor.permissions : [],
          });
          setActiveTab('dashboard');
          void loadBootstrap();
        }}
      />
    );
  }

  if (actor.mustChangePassword) {
    return (
      <ForcePasswordChangeScreen
        actor={actor}
        onChanged={() => setActor({...actor, mustChangePassword: false})}
        onLogout={() => void handleLogout()}
      />
    );
  }

  if (actor.kind === 'guardian') {
    return <ParentPortalView actor={actor} onLogout={() => void handleLogout()} />;
  }

  return (
    <>
      <Layout
        actor={actor}
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        unreadNotifications={unreadNotifications}
        onLogout={() => void handleLogout()}
        onOpenTotpModal={() => void handleOpenTotpModal()}
      >
        {(activeTab === 'dashboard' || (!FEATURES.exams && activeTab === 'exams')) && (
          <DashboardView actor={actor} onNavigate={handleSelectTab} />
        )}
        {activeTab === 'students' && <StudentsView actor={actor} />}
        {activeTab === 'guardians' && <GuardiansView actor={actor} />}
        {activeTab === 'academic' && <AcademicView actor={actor} />}
        {activeTab === 'finance' && <FinanceView actor={actor} />}
        {activeTab === 'attendance' && <AttendanceView actor={actor} />}
        {FEATURES.exams && activeTab === 'exams' && <ExamsView actor={actor} />}
        {activeTab === 'communications' && (
          <CommunicationsView actor={actor} onNotificationsChanged={() => void refreshNotificationsCount()} />
        )}
        {activeTab === 'system' && (
          <SystemAdminView
            actor={actor}
            onRestoreCompleted={() => {
              setAuthToken(null);
              setActor(null);
              setActiveTab('dashboard');
              void loadBootstrap();
            }}
          />
        )}
      </Layout>

      <Modal
        open={totpModalOpen}
        title="تفعيل المصادقة الثنائية"
        subtitle="امسح الرمز عبر تطبيق Google Authenticator ثم أدخل رمز التحقق."
        maxWidthClass="max-w-md"
        busy={totpLoadingSetup || totpSubmitting}
        error={totpErr}
        onClearError={() => setTotpErr(null)}
        onClose={handleCloseTotpModal}
      >
        {totpLoadingSetup && !totpModal ? (
          <div className="py-8 text-center text-sm text-slate-500">جارٍ تجهيز رمز المصادقة الثنائية...</div>
        ) : totpModal ? (
          <>
            <div className="flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50 p-4">
              <img src={totpModal.qrDataUrl} alt="TOTP QR" className="h-40 w-40" />
              <div
                dir="ltr"
                className="font-mono-num mt-2 select-all rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800"
              >
                {totpModal.secret}
              </div>
            </div>
            <form onSubmit={handleEnableTotp} noValidate className="mt-4 space-y-3">
              <Field label="رمز التحقق (6 أرقام)" htmlFor="app-totp-code" required>
                <input
                  id="app-totp-code"
                  type="text"
                  inputMode="numeric"
                  dir="ltr"
                  maxLength={6}
                  placeholder="123456"
                  value={totpCodeInput}
                  onChange={(e) => setTotpCodeInput(e.target.value)}
                  className={inputClasses(false, 'font-mono-num min-h-[44px] text-center text-base tracking-widest')}
                />
              </Field>
              <button
                type="submit"
                disabled={totpSubmitting}
                className={buttonClasses('primary', 'lg', 'w-full')}
              >
                {totpSubmitting ? 'جارٍ التفعيل...' : 'تأكيد التفعيل'}
              </button>
            </form>
          </>
        ) : (
          <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={handleCloseTotpModal}
              className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
            >
              إغلاق
            </button>
            <button
              type="button"
              onClick={() => void handleOpenTotpModal()}
              className={buttonClasses('outlinePrimary', 'lg', 'w-full sm:w-auto')}
            >
              إعادة المحاولة
            </button>
          </div>
        )}
      </Modal>
    </>
  );
}
