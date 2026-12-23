import type {PermissionKey, SessionActor} from '../../shared/types';
import {FEATURES} from './features';

export type AdminTabKey =
  | 'dashboard'
  | 'students'
  | 'guardians'
  | 'academic'
  | 'finance'
  | 'attendance'
  | 'exams'
  | 'communications'
  | 'system';

export interface NavItemMeta {
  key: AdminTabKey;
  label: string;
  mobileShortLabel: string;
  requiredAny?: PermissionKey[];
}

export const NAV_ITEMS_META: NavItemMeta[] = [
  {key: 'dashboard', label: 'لوحة التحكم', mobileShortLabel: 'لوحة التحكم'},
  {
    key: 'students',
    label: 'الطلاب والتسجيل',
    mobileShortLabel: 'الطلاب',
    requiredAny: ['students.view', 'students.create'],
  },
  {
    key: 'guardians',
    label: 'أولياء الأمور',
    mobileShortLabel: 'أولياء الأمور',
    requiredAny: ['guardians.view', 'guardians.edit', 'guardians.reset_auth'],
  },
  {
    key: 'academic',
    label: 'الهيكل والجداول',
    mobileShortLabel: 'الأكاديمي',
    requiredAny: ['academic.view', 'academic.manage', 'schedules.manage'],
  },
  {
    key: 'finance',
    label: 'المالية والرسوم',
    mobileShortLabel: 'المالية',
    requiredAny: [
      'finance.view',
      'finance.confirm_payment',
      'finance.record_payment',
      'finance.reverse_payment',
      'finance.manage_plans',
      'finance.expenses',
    ],
  },
  {
    key: 'attendance',
    label: 'الحضور والغياب',
    mobileShortLabel: 'الحضور',
    requiredAny: ['attendance.view', 'attendance.manage'],
  },
  {
    key: 'exams',
    label: 'الامتحانات والنتائج',
    mobileShortLabel: 'الامتحانات',
    requiredAny: ['exams.view', 'exams.manage'],
  },
  {key: 'communications', label: 'الإعلانات والإشعارات', mobileShortLabel: 'الإعلانات'},
  {
    key: 'system',
    label: 'الإدارة والنسخ الاحتياطي',
    mobileShortLabel: 'الإدارة',
    requiredAny: ['users.manage', 'audit.view', 'backup.manage', 'settings.manage'],
  },
];

function normalizePermissions(permissions: unknown): PermissionKey[] {
  return Array.isArray(permissions) ? (permissions as PermissionKey[]) : [];
}

export function hasNavItemAccess(item: NavItemMeta, permissions: PermissionKey[]): boolean {
  if (item.key === 'exams' && !FEATURES.exams) return false;
  if (!item.requiredAny || item.requiredAny.length === 0) return true;
  const safePermissions = normalizePermissions(permissions);
  return item.requiredAny.some((p) => safePermissions.includes(p));
}

export function getVisibleNavItems(permissions: PermissionKey[]): NavItemMeta[] {
  const safePermissions = normalizePermissions(permissions);
  return NAV_ITEMS_META.filter((item) => hasNavItemAccess(item, safePermissions));
}

const ROLE_SHORTCUT_PRIORITY: Record<NonNullable<SessionActor['role']>, AdminTabKey[]> = {
  super_admin: ['dashboard', 'students', 'finance', 'attendance', 'guardians', 'academic', 'exams', 'communications', 'system'],
  accountant: ['dashboard', 'finance', 'students', 'guardians', 'communications', 'academic', 'attendance', 'exams', 'system'],
  academic_supervisor: ['dashboard', 'students', 'attendance', 'exams', 'academic', 'guardians', 'communications', 'finance', 'system'],
  admin_employee: ['dashboard', 'students', 'attendance', 'finance', 'guardians', 'academic', 'exams', 'communications', 'system'],
};

function getPriorityOrderForActor(actor: Pick<SessionActor, 'role' | 'permissions'>): AdminTabKey[] {
  const perms = normalizePermissions(actor?.permissions);
  const role = actor?.role;
  if (role === 'admin_employee' || !role || !(role in ROLE_SHORTCUT_PRIORITY)) {
    const order: AdminTabKey[] = ['dashboard'];
    const hasFinanceFocus = perms.includes('finance.confirm_payment') || perms.includes('finance.view');
    const hasStudents = perms.includes('students.view') || perms.includes('students.create');
    const hasAttendance = perms.includes('attendance.manage') || perms.includes('attendance.view');
    const hasSecondaryFinance =
      perms.includes('finance.record_payment') ||
      perms.includes('finance.reverse_payment') ||
      perms.includes('finance.manage_plans') ||
      perms.includes('finance.expenses');
    const hasExams = perms.includes('exams.manage') || perms.includes('exams.view');

    if (hasFinanceFocus) order.push('finance');
    if (hasStudents) order.push('students');
    if (hasAttendance) order.push('attendance');
    if (!hasFinanceFocus && hasSecondaryFinance) order.push('finance');
    if (hasExams) order.push('exams');

    for (const fallback of ROLE_SHORTCUT_PRIORITY.admin_employee) {
      if (!order.includes(fallback)) order.push(fallback);
    }
    return order;
  }

  return ROLE_SHORTCUT_PRIORITY[role];
}

export function getMobileBottomShortcuts(
  actor: Pick<SessionActor, 'role' | 'permissions'>,
  maxShortcuts = 3,
): NavItemMeta[] {
  const limit = Number.isFinite(maxShortcuts) ? Math.max(0, Math.floor(maxShortcuts)) : 0;
  if (limit === 0) return [];

  const visible = getVisibleNavItems(actor?.permissions);
  const visibleByKey = new Map(visible.map((item) => [item.key, item]));
  const priorityOrder = getPriorityOrderForActor(actor);

  const selected: NavItemMeta[] = [];
  for (const key of priorityOrder) {
    const item = visibleByKey.get(key);
    if (item && !selected.some((s) => s.key === item.key)) {
      selected.push(item);
    }
    if (selected.length >= limit) break;
  }

  return selected;
}

export function isMoreButtonActive(activeTab: AdminTabKey, shortcuts: NavItemMeta[]): boolean {
  return !shortcuts.some((item) => item.key === activeTab);
}
