import {
  Award,
  Bell,
  BookOpen,
  CalendarCheck,
  CreditCard,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  MoreHorizontal,
  Settings,
  ShieldCheck,
  Users,
  UserCheck,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {type ReactNode, useEffect, useState} from 'react';
import {ROLE_LABELS_AR, type SessionActor} from '../../shared/types';
import {useOnlineStatus} from '../hooks/useOnlineStatus';
import {
  type AdminTabKey,
  getMobileBottomShortcuts,
  getVisibleNavItems,
  isMoreButtonActive,
  NAV_ITEMS_META,
} from '../lib/navigation';
import {PWAInstallButton} from './PWAInstallButton';

export type {AdminTabKey};

const NAV_ICONS: Record<AdminTabKey, typeof LayoutDashboard> = {
  dashboard: LayoutDashboard,
  students: Users,
  guardians: UserCheck,
  academic: BookOpen,
  finance: CreditCard,
  attendance: CalendarCheck,
  exams: Award,
  communications: Megaphone,
  system: Settings,
};

interface LayoutProps {
  actor: SessionActor;
  activeTab: AdminTabKey;
  onSelectTab: (tab: AdminTabKey) => void;
  unreadNotifications: number;
  onLogout: () => void;
  onOpenTotpModal: () => void;
  children: ReactNode;
}

export function Layout({
  actor,
  activeTab,
  onSelectTab,
  unreadNotifications,
  onLogout,
  onOpenTotpModal,
  children,
}: LayoutProps) {
  const isOnline = useOnlineStatus();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const visibleNav = getVisibleNavItems(actor.permissions);
  const mobileShortcuts = getMobileBottomShortcuts(actor, 3);
  const moreActive = isMoreButtonActive(activeTab, mobileShortcuts);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileMenuOpen]);

  const handleSelect = (tab: AdminTabKey) => {
    onSelectTab(tab);
    setMobileMenuOpen(false);
  };

  const bottomGridCols =
    mobileShortcuts.length >= 3
      ? 'grid-cols-4'
      : mobileShortcuts.length === 2
        ? 'grid-cols-3'
        : 'grid-cols-2';

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="no-print fixed inset-y-0 right-0 z-30 hidden w-64 flex-col border-l border-slate-200 bg-white lg:flex">
        <div className="flex items-center gap-3 border-b border-slate-200 px-5 py-4">
          <img src="/icon.svg" alt="شعار المدرسة" className="h-10 w-10 rounded-lg border border-slate-200" />
          <div className="min-w-0">
            <div className="font-display truncate text-sm font-bold text-slate-900">المدرسة الإلكترونية</div>
            <div className="truncate text-[11px] text-slate-500">كامبردج سيتي – أونلاين</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-4" aria-label="القائمة الرئيسية">
          {visibleNav.map((item) => {
            const Icon = NAV_ICONS[item.key];
            const active = activeTab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => handleSelect(item.key)}
                className={`flex min-h-[42px] w-full items-center gap-3 rounded-xl px-3 text-sm font-medium transition ${
                  active
                    ? 'bg-teal-900 text-white shadow-xs'
                    : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
                {item.key === 'communications' && unreadNotifications > 0 && (
                  <span className="font-mono-num mr-auto rounded-md bg-amber-500 px-1.5 py-0.5 text-[11px] font-bold text-white">
                    {unreadNotifications}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 p-4">
          <div className="mb-3 rounded-xl bg-slate-50 p-3">
            <div className="truncate text-sm font-bold text-slate-900">{actor.fullName}</div>
            <div className="text-xs text-slate-600">{actor.role ? ROLE_LABELS_AR[actor.role] : 'موظف'}</div>
            {!actor.totpEnabled && (
              <button
                type="button"
                onClick={onOpenTotpModal}
                className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-teal-800 hover:underline"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>تفعيل المصادقة الثنائية</span>
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onLogout}
            className="flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl border border-slate-200 px-3 text-xs font-semibold text-rose-700 hover:bg-rose-50"
          >
            <LogOut className="h-4 w-4" />
            <span>تسجيل الخروج</span>
          </button>
        </div>
      </aside>

      {/* Top Header */}
      <header className="no-print sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur lg:pr-64">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-2 px-4 sm:px-6">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="فتح القائمة"
              aria-expanded={mobileMenuOpen}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 text-slate-700 lg:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>
            <span className="font-display truncate text-sm font-bold text-slate-900 sm:text-base">
              {NAV_ITEMS_META.find((n) => n.key === activeTab)?.label ?? 'لوحة التحكم'}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {!isOnline ? (
              <div className="flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900">
                <WifiOff className="h-3.5 w-3.5" />
                <span>غير متصل</span>
              </div>
            ) : (
              <div className="hidden items-center gap-1.5 text-xs text-slate-500 sm:flex">
                <Wifi className="h-3.5 w-3.5 text-emerald-700" />
                <span>متصل</span>
              </div>
            )}

            <PWAInstallButton />

            <button
              type="button"
              onClick={() => handleSelect('communications')}
              aria-label="الإشعارات"
              className="relative flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 text-slate-700 hover:bg-slate-50"
            >
              <Bell className="h-4 w-4" />
              {unreadNotifications > 0 && (
                <span className="font-mono-num absolute -top-1 -left-1 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-amber-600 px-1 text-[10px] font-bold text-white">
                  {unreadNotifications}
                </span>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="قائمة التنقل الرئيسية"
          className="no-print fixed inset-0 z-50 flex lg:hidden"
        >
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setMobileMenuOpen(false)} />
          <div className="relative z-10 flex w-72 max-w-[85vw] flex-col bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3.5">
              <div className="min-w-0">
                <div className="font-display truncate text-sm font-bold text-slate-900">{actor.fullName}</div>
                <div className="text-xs text-slate-500">{actor.role ? ROLE_LABELS_AR[actor.role] : 'موظف'}</div>
              </div>
              <button
                type="button"
                aria-label="إغلاق القائمة"
                onClick={() => setMobileMenuOpen(false)}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 space-y-1 overflow-y-auto p-3" aria-label="أقسام النظام">
              {visibleNav.map((item) => {
                const Icon = NAV_ICONS[item.key];
                const active = activeTab === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => handleSelect(item.key)}
                    className={`flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 text-sm font-medium transition ${
                      active ? 'bg-teal-900 text-white shadow-xs' : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                    {item.key === 'communications' && unreadNotifications > 0 && (
                      <span className="font-mono-num mr-auto rounded-md bg-amber-500 px-1.5 py-0.5 text-[11px] font-bold text-white">
                        {unreadNotifications}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
            <div className="space-y-2 border-t border-slate-200 p-3">
              {!actor.totpEnabled && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    onOpenTotpModal();
                  }}
                  className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-teal-200 bg-teal-50 px-3 text-xs font-semibold text-teal-900 transition hover:bg-teal-100"
                >
                  <ShieldCheck className="h-4 w-4 shrink-0" />
                  <span>تفعيل المصادقة الثنائية</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onLogout();
                }}
                className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-rose-200 bg-rose-50 text-sm font-semibold text-rose-800 hover:bg-rose-100"
              >
                <LogOut className="h-4 w-4" />
                <span>تسجيل الخروج</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content */}
      <main className="pb-20 lg:pb-8 lg:pr-64">
        {actor.dbMode === 'embedded' && (
          <div className="no-print border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs font-semibold text-amber-950 sm:px-6">
            <div className="mx-auto max-w-7xl">
              وضع المعاينة المدمج (PGlite) — بيانات مؤقتة للتجربة فقط، لا تُدخل بيانات طلاب حقيقية.
            </div>
          </div>
        )}
        <div className="mx-auto max-w-7xl px-4 py-5 sm:px-6">{children}</div>
      </main>

      {/* Mobile Quick Bottom Bar */}
      <nav
        aria-label="التنقل السريع على الهاتف"
        className={`no-print fixed inset-x-0 bottom-0 z-20 grid ${bottomGridCols} border-t border-slate-200 bg-white lg:hidden`}
      >
        {mobileShortcuts.map((item) => {
          const Icon = NAV_ICONS[item.key];
          const isCurrent = activeTab === item.key;
          const active = isCurrent && !mobileMenuOpen;
          return (
            <button
              key={item.key}
              type="button"
              aria-current={isCurrent ? 'page' : undefined}
              onClick={() => handleSelect(item.key)}
              className={`relative flex min-h-[58px] flex-col items-center justify-center gap-1 px-1 text-[11px] leading-tight transition ${
                active ? 'bg-teal-50/70 font-bold text-teal-900' : 'font-medium text-slate-600 hover:bg-slate-50'
              }`}
            >
              {active && <span aria-hidden="true" className="absolute inset-x-3 top-0 h-0.5 rounded-b bg-teal-900" />}
              <Icon className="h-4 w-4 shrink-0" />
              <span className="whitespace-nowrap">{item.mobileShortLabel}</span>
            </button>
          );
        })}
        <button
          type="button"
          aria-expanded={mobileMenuOpen}
          aria-current={moreActive ? 'page' : undefined}
          onClick={() => setMobileMenuOpen(true)}
          className={`relative flex min-h-[58px] flex-col items-center justify-center gap-1 px-1 text-[11px] leading-tight transition ${
            moreActive || mobileMenuOpen
              ? 'bg-teal-50/70 font-bold text-teal-900'
              : 'font-medium text-slate-600 hover:bg-slate-50'
          }`}
        >
          {(moreActive || mobileMenuOpen) && (
            <span aria-hidden="true" className="absolute inset-x-3 top-0 h-0.5 rounded-b bg-teal-900" />
          )}
          <MoreHorizontal className="h-4 w-4 shrink-0" />
          <span className="whitespace-nowrap">المزيد</span>
        </button>
      </nav>
    </div>
  );
}
