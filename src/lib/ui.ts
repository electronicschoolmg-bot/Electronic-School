const TECHNICAL_ERROR_PATTERNS = [
  /failed to fetch/i,
  /networkerror/i,
  /load failed/i,
  /syntaxerror/i,
  /typeerror/i,
  /referenceerror/i,
  /unexpected token/i,
  /json/i,
  /econnrefused/i,
  /etimedout/i,
  /internal server error/i,
  /sqlstate/i,
  /postgres/i,
  /pglite/i,
  /violates .* constraint/i,
  /duplicate key/i,
  /stack trace/i,
];

const HAS_ARABIC_REGEX = /[\u0600-\u06FF]/;

export function toUserFriendlyErrorMessage(
  err: unknown,
  fallback = 'تعذر إتمام العملية حالياً. يرجى المحاولة مرة أخرى.',
): string {
  const status =
    typeof err === 'object' && err !== null && 'status' in err && typeof (err as {status: unknown}).status === 'number'
      ? (err as {status: number}).status
      : undefined;

  const rawMessage =
    typeof err === 'string'
      ? err.trim()
      : err instanceof Error
        ? err.message.trim()
        : typeof err === 'object' && err !== null && 'message' in err
          ? String((err as {message: unknown}).message ?? '').trim()
          : '';

  if (status === 0 || /failed to fetch|networkerror|load failed|econnrefused|etimedout/i.test(rawMessage)) {
    return 'تعذر الاتصال بخادم المدرسة. تحقق من اتصال الإنترنت ثم أعد المحاولة.';
  }

  if (status !== undefined && status >= 500 && !HAS_ARABIC_REGEX.test(rawMessage)) {
    return 'حدث خلل مؤقت في الخادم أثناء تنفيذ الطلب. يرجى المحاولة بعد قليل.';
  }

  if (!rawMessage) {
    return fallback;
  }

  if (TECHNICAL_ERROR_PATTERNS.some((pattern) => pattern.test(rawMessage)) && !HAS_ARABIC_REGEX.test(rawMessage)) {
    return fallback;
  }

  if (status !== undefined && status >= 500 && TECHNICAL_ERROR_PATTERNS.some((pattern) => pattern.test(rawMessage))) {
    return 'حدث خلل مؤقت في الخادم أثناء تنفيذ الطلب. يرجى المحاولة بعد قليل.';
  }

  // Strip trailing parenthetical technical codes such as (SQLSTATE 23505) or [ERR_...]
  const cleaned = rawMessage
    .replace(/\s*\((?:SQLSTATE|ERR_[A-Z0-9_]+|HTTP\s*\d{3})[^)]*\)\s*/gi, ' ')
    .replace(/\s*\[(?:ERR_[A-Z0-9_]+|HTTP\s*\d{3})\]\s*/gi, ' ')
    .trim();

  if (!HAS_ARABIC_REGEX.test(cleaned)) {
    return fallback;
  }

  return cleaned || fallback;
}

export function validatePasswordPair(
  password: string,
  confirmPassword: string,
  minLength = 8,
): {password?: string; confirmPassword?: string} {
  const errors: {password?: string; confirmPassword?: string} = {};
  if (!password) {
    errors.password = 'يرجى إدخال كلمة المرور.';
  } else if (password.length < minLength) {
    errors.password = `كلمة المرور يجب ألا تقل عن ${minLength} أحرف.`;
  }
  if (!confirmPassword) {
    errors.confirmPassword = 'يرجى تأكيد كلمة المرور.';
  } else if (password && password !== confirmPassword) {
    errors.confirmPassword = 'كلمتا المرور غير متطابقتين.';
  }
  return errors;
}

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'outlinePrimary' | 'outlineDanger' | 'ghost';
export type ButtonSize = 'sm' | 'md' | 'lg';

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary: 'bg-teal-900 text-white hover:bg-teal-800 shadow-xs',
  secondary: 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50',
  danger: 'bg-rose-700 text-white hover:bg-rose-800 shadow-xs',
  outlinePrimary: 'border border-teal-800 bg-white text-teal-900 hover:bg-teal-50',
  outlineDanger: 'border border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100',
  ghost: 'text-slate-600 hover:bg-slate-100 hover:text-slate-900',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'min-h-[40px] px-3 text-xs',
  md: 'min-h-[42px] px-4 text-xs sm:text-sm',
  lg: 'min-h-[44px] px-5 text-sm',
};

export function buttonClasses(
  variant: ButtonVariant = 'primary',
  size: ButtonSize = 'md',
  extra = '',
): string {
  return [
    'inline-flex items-center justify-center gap-1.5 rounded-xl font-semibold transition',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-800',
    'disabled:cursor-not-allowed disabled:opacity-50',
    VARIANT_CLASSES[variant],
    SIZE_CLASSES[size],
    extra,
  ]
    .filter(Boolean)
    .join(' ');
}

export function inputClasses(hasError = false, extra = ''): string {
  return [
    'min-h-[42px] w-full rounded-xl border bg-white px-3 text-sm text-slate-900 transition',
    'focus:outline-none focus:ring-2',
    hasError
      ? 'border-rose-400 focus:border-rose-700 focus:ring-rose-700/15'
      : 'border-slate-300 focus:border-teal-800 focus:ring-teal-800/15',
    extra,
  ]
    .filter(Boolean)
    .join(' ');
}
