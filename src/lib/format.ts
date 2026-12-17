export function formatMoney(amount: number | string | null | undefined, currencyCode?: string): string {
  const num = Number(amount ?? 0);
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(num) ? num : 0);
  return currencyCode ? `\u2066${formatted} ${currencyCode}\u2069` : formatted;
}

export function formatDateAr(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const str = value instanceof Date ? getLocalDateIso(value) : String(value).slice(0, 10);
  return str;
}

export function getLocalDateIso(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const STUDENT_STATUS_AR: Record<string, string> = {
  draft: 'مسودة غير مدفوعة',
  pending_payment: 'بانتظار تأكيد المحاسب',
  active: 'نشط ومعتمد',
  suspended: 'موقوف مؤقتاً',
  withdrawn: 'منسحب',
  graduated: 'متخرج',
  archived: 'مؤرشف',
};

export const PAYMENT_STATUS_AR: Record<string, string> = {
  pending: 'بانتظار التأكيد',
  confirmed: 'مؤكد',
  reversed: 'معكوس بقيد',
  rejected: 'مرفوض',
};

export const ATTENDANCE_STATUS_AR: Record<string, string> = {
  present: 'حاضر',
  absent: 'غائب',
  late: 'متأخر',
  excused: 'غائب بعذر',
};

export function makeIdempotencyKey(prefix = 'op'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
