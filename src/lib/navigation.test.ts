import test from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_ROLE_PERMISSIONS, type PermissionKey} from '../../shared/types';
import {FEATURES} from './features';
import {
  getMobileBottomShortcuts,
  getVisibleNavItems,
  isMoreButtonActive,
  NAV_ITEMS_META,
} from './navigation';

test('all mobileShortLabel values are complete, non-empty, and never single-word truncated prefixes', () => {
  for (const item of NAV_ITEMS_META) {
    assert.ok(item.mobileShortLabel.trim().length > 0);
    assert.notEqual(item.mobileShortLabel, 'لوحة');
    assert.notEqual(item.mobileShortLabel, 'أولياء');
    assert.notEqual(item.mobileShortLabel, 'الهيكل');
  }
});

test('super_admin gets dashboard, students, and finance as 3 mobile shortcuts', () => {
  const shortcuts = getMobileBottomShortcuts({
    role: 'super_admin',
    permissions: DEFAULT_ROLE_PERMISSIONS.super_admin,
  });
  assert.deepEqual(
    shortcuts.map((s) => s.key),
    ['dashboard', 'students', 'finance'],
  );
  assert.equal(isMoreButtonActive('dashboard', shortcuts), false);
  assert.equal(isMoreButtonActive('students', shortcuts), false);
  assert.equal(isMoreButtonActive('finance', shortcuts), false);
  assert.equal(isMoreButtonActive('system', shortcuts), true);
  assert.equal(isMoreButtonActive('attendance', shortcuts), true);
  assert.equal(isMoreButtonActive('communications', shortcuts), true);
});

test('accountant gets dashboard, finance, and students as 3 mobile shortcuts', () => {
  const shortcuts = getMobileBottomShortcuts({
    role: 'accountant',
    permissions: DEFAULT_ROLE_PERMISSIONS.accountant,
  });
  assert.deepEqual(
    shortcuts.map((s) => s.key),
    ['dashboard', 'finance', 'students'],
  );
  assert.equal(isMoreButtonActive('guardians', shortcuts), true);
});

test('academic_supervisor gets dashboard, students, and attendance as 3 mobile shortcuts', () => {
  const shortcuts = getMobileBottomShortcuts({
    role: 'academic_supervisor',
    permissions: DEFAULT_ROLE_PERMISSIONS.academic_supervisor,
  });
  assert.deepEqual(
    shortcuts.map((s) => s.key),
    ['dashboard', 'students', 'attendance'],
  );
  assert.equal(isMoreButtonActive('communications', shortcuts), true);
  assert.equal(isMoreButtonActive('academic', shortcuts), true);
});

test('default admin_employee gets dashboard, students, and attendance as 3 mobile shortcuts', () => {
  const shortcuts = getMobileBottomShortcuts({
    role: 'admin_employee',
    permissions: DEFAULT_ROLE_PERMISSIONS.admin_employee,
  });
  assert.deepEqual(
    shortcuts.map((s) => s.key),
    ['dashboard', 'students', 'attendance'],
  );
  assert.equal(isMoreButtonActive('finance', shortcuts), true);
});

test('custom admin_employee only receives shortcuts they actually have permission to access', () => {
  const financeOnlyPerms: PermissionKey[] = ['finance.view', 'finance.confirm_payment'];
  const visible = getVisibleNavItems(financeOnlyPerms);
  const shortcuts = getMobileBottomShortcuts({
    role: 'admin_employee',
    permissions: financeOnlyPerms,
  });

  assert.deepEqual(
    shortcuts.map((s) => s.key),
    ['dashboard', 'finance', 'communications'],
  );
  for (const s of shortcuts) {
    assert.ok(visible.some((v) => v.key === s.key));
  }
});

test('employee with minimal permissions receives at most visible items and never unauthorized tabs', () => {
  const minimalPerms: PermissionKey[] = [];
  const shortcuts = getMobileBottomShortcuts({
    role: 'admin_employee',
    permissions: minimalPerms,
  });

  assert.deepEqual(
    shortcuts.map((s) => s.key),
    ['dashboard', 'communications'],
  );
});

test('accountant with reduced custom permissions drops restricted tabs from shortcuts', () => {
  const restrictedAccountant: PermissionKey[] = ['finance.view'];
  const shortcuts = getMobileBottomShortcuts({
    role: 'accountant',
    permissions: restrictedAccountant,
  });
  assert.deepEqual(
    shortcuts.map((s) => s.key),
    ['dashboard', 'finance', 'communications'],
  );
});

test('undefined or unknown runtime role falls back safely without crashing', () => {
  const undefinedRoleShortcuts = getMobileBottomShortcuts({
    role: undefined,
    permissions: ['finance.confirm_payment', 'students.view'],
  });
  assert.deepEqual(
    undefinedRoleShortcuts.map((s) => s.key),
    ['dashboard', 'finance', 'students'],
  );

  const unknownRoleShortcuts = getMobileBottomShortcuts({
    role: 'custom_unknown_role' as any,
    permissions: ['attendance.view', 'students.view'],
  });
  assert.deepEqual(
    unknownRoleShortcuts.map((s) => s.key),
    ['dashboard', 'students', 'attendance'],
  );
});

test('non-array or invalid permissions never crash navigation helpers', () => {
  assert.deepEqual(
    getVisibleNavItems(null as any).map((i) => i.key),
    ['dashboard', 'communications'],
  );
  assert.deepEqual(
    getMobileBottomShortcuts({role: 'super_admin', permissions: undefined as any}).map((i) => i.key),
    ['dashboard', 'communications'],
  );
});

test('maxShortcuts bounds (1, 0, negative, NaN) are handled safely', () => {
  const actor = {role: 'super_admin' as const, permissions: DEFAULT_ROLE_PERMISSIONS.super_admin};
  assert.deepEqual(
    getMobileBottomShortcuts(actor, 1).map((s) => s.key),
    ['dashboard'],
  );
  assert.deepEqual(getMobileBottomShortcuts(actor, 0), []);
  assert.deepEqual(getMobileBottomShortcuts(actor, -2), []);
  assert.deepEqual(getMobileBottomShortcuts(actor, Number.NaN), []);
});

test('admin_employee with finance.record_payment + students + attendance prioritizes students and attendance over secondary finance', () => {
  const shortcuts = getMobileBottomShortcuts({
    role: 'admin_employee',
    permissions: ['students.view', 'attendance.view', 'finance.record_payment'],
  });
  assert.deepEqual(
    shortcuts.map((s) => s.key),
    ['dashboard', 'students', 'attendance'],
  );
});

test('admin_employee with users.manage only includes system in mobile shortcuts', () => {
  const shortcuts = getMobileBottomShortcuts({
    role: 'admin_employee',
    permissions: ['users.manage'],
  });
  assert.deepEqual(
    shortcuts.map((s) => s.key),
    ['dashboard', 'communications', 'system'],
  );
});

test('sub-permissions unlock finance, academic, and guardians tabs even without base view permissions', () => {
  for (const perm of ['finance.manage_plans', 'finance.expenses', 'finance.reverse_payment'] as PermissionKey[]) {
    const visible = getVisibleNavItems([perm]).map((i) => i.key);
    assert.ok(visible.includes('finance'), `${perm} should expose finance tab`);
    const shortcuts = getMobileBottomShortcuts({role: 'admin_employee', permissions: [perm]}).map((i) => i.key);
    assert.deepEqual(shortcuts, ['dashboard', 'finance', 'communications']);
  }

  assert.ok(getVisibleNavItems(['academic.manage']).some((i) => i.key === 'academic'));
  assert.ok(getVisibleNavItems(['guardians.edit']).some((i) => i.key === 'guardians'));
  assert.ok(getVisibleNavItems(['guardians.reset_auth']).some((i) => i.key === 'guardians'));
});

test('exams never appears in nav or mobile shortcuts for any role when FEATURES.exams is false', () => {
  assert.ok(NAV_ITEMS_META.some((i) => i.key === 'exams'));
  const roles = ['super_admin', 'accountant', 'academic_supervisor', 'admin_employee'] as const;
  if (!FEATURES.exams) {
    for (const role of roles) {
      const permissions = DEFAULT_ROLE_PERMISSIONS[role];
      const visibleKeys = getVisibleNavItems(permissions).map((i) => i.key);
      const shortcutKeys = getMobileBottomShortcuts({role, permissions}).map((i) => i.key);
      assert.equal(visibleKeys.includes('exams'), false, `${role} should not see exams in nav`);
      assert.equal(shortcutKeys.includes('exams'), false, `${role} should not see exams in shortcuts`);
    }
    const examsOnlyVisible = getVisibleNavItems(['exams.view', 'exams.manage']).map((i) => i.key);
    assert.equal(examsOnlyVisible.includes('exams'), false);
    const examsOnlyShortcuts = getMobileBottomShortcuts({
      role: 'admin_employee',
      permissions: ['exams.view', 'exams.manage'],
    }).map((i) => i.key);
    assert.equal(examsOnlyShortcuts.includes('exams'), false);
  }
});
