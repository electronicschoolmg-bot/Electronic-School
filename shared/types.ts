export type UserRole =
  | 'super_admin'
  | 'accountant'
  | 'academic_supervisor'
  | 'admin_employee';

export type AccountKind = 'staff' | 'guardian';

export type PermissionKey =
  | 'students.view'
  | 'students.create'
  | 'students.edit'
  | 'students.archive'
  | 'students.delete_draft'
  | 'students.import_export'
  | 'guardians.view'
  | 'guardians.edit'
  | 'guardians.reset_auth'
  | 'academic.view'
  | 'academic.manage'
  | 'schedules.manage'
  | 'finance.view'
  | 'finance.record_payment'
  | 'finance.confirm_payment'
  | 'finance.reverse_payment'
  | 'finance.manage_plans'
  | 'finance.expenses'
  | 'attendance.view'
  | 'attendance.manage'
  | 'exams.view'
  | 'exams.manage'
  | 'announcements.manage'
  | 'reports.view'
  | 'users.manage'
  | 'audit.view'
  | 'backup.manage'
  | 'settings.manage';

export const ROLE_LABELS_AR: Record<UserRole, string> = {
  super_admin: 'المدير العام',
  accountant: 'المحاسب',
  academic_supervisor: 'المشرف الأكاديمي',
  admin_employee: 'الموظف الإداري',
};

export const PERMISSION_LABELS_AR: Record<PermissionKey, string> = {
  'students.view': 'عرض الطلاب',
  'students.create': 'إدخال طلاب ومسودات',
  'students.edit': 'تعديل بيانات الطلاب',
  'students.archive': 'أرشفة الطلاب',
  'students.delete_draft': 'حذف المسودات والطلاب غير المرتبطين بسجلات',
  'students.import_export': 'استيراد وتصدير بيانات الطلاب',
  'guardians.view': 'عرض أولياء الأمور',
  'guardians.edit': 'تعديل وربط أولياء الأمور',
  'guardians.reset_auth': 'إعادة تعيين كلمة مرور/هاتف ولي الأمر بعد التحقق',
  'academic.view': 'عرض الهيكل الأكاديمي',
  'academic.manage': 'إدارة السنوات والمراحل والصفوف والفصول والمواد',
  'schedules.manage': 'إدارة الجداول الدراسية',
  'finance.view': 'عرض الشؤون المالية',
  'finance.record_payment': 'تسجيل دفعة أولية (بانتظار التأكيد)',
  'finance.confirm_payment': 'تأكيد المدفوعات واعتماد التسجيل وإصدار الإيصالات',
  'finance.reverse_payment': 'عكس القيود المالية الموثق',
  'finance.manage_plans': 'إدارة الدول والعملات وخطط الرسوم وأسعار الصرف',
  'finance.expenses': 'إدارة المصروفات',
  'attendance.view': 'عرض الحضور والغياب',
  'attendance.manage': 'تسجيل وتعديل الحضور والغياب',
  'exams.view': 'عرض الامتحانات والنتائج',
  'exams.manage': 'إدارة الامتحانات وسلالم الدرجات ورصد النتائج',
  'announcements.manage': 'إدارة الإعلانات والتعاميم',
  'reports.view': 'عرض وطباعة وتصدير التقارير',
  'users.manage': 'إدارة المستخدمين والصلاحيات',
  'audit.view': 'عرض سجل العمليات والتدقيق',
  'backup.manage': 'إدارة النسخ الاحتياطي والاستعادة',
  'settings.manage': 'إدارة إعدادات المدرسة',
};

export const DEFAULT_ROLE_PERMISSIONS: Record<UserRole, PermissionKey[]> = {
  super_admin: Object.keys(PERMISSION_LABELS_AR) as PermissionKey[],
  accountant: [
    'students.view',
    'guardians.view',
    'academic.view',
    'finance.view',
    'finance.record_payment',
    'finance.confirm_payment',
    'finance.reverse_payment',
    'finance.manage_plans',
    'finance.expenses',
    'reports.view',
  ],
  academic_supervisor: [
    'students.view',
    'students.edit',
    'guardians.view',
    'academic.view',
    'academic.manage',
    'schedules.manage',
    'attendance.view',
    'attendance.manage',
    'exams.view',
    'exams.manage',
    'announcements.manage',
    'reports.view',
  ],
  admin_employee: [
    'students.view',
    'students.create',
    'students.edit',
    'guardians.view',
    'academic.view',
    'finance.record_payment',
    'attendance.view',
    'attendance.manage',
    'announcements.manage',
  ],
};

export type StudentStatus = 'draft' | 'pending_payment' | 'active' | 'suspended' | 'withdrawn' | 'graduated' | 'archived';

export interface SessionActor {
  kind: AccountKind;
  id: number;
  email?: string;
  phone?: string;
  fullName: string;
  role?: UserRole;
  permissions: PermissionKey[];
  mustChangePassword: boolean;
  totpEnabled: boolean;
  dbMode?: 'embedded' | 'external';
}

export interface InstallmentRule {
  installmentNumber: number;
  title: string;
  amount: number;
  dueOffsetDays: number;
}
