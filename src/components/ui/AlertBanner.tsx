import {AlertCircle, AlertTriangle, CheckCircle2, Info, X} from 'lucide-react';

export type AlertType = 'ok' | 'err' | 'warn' | 'info';

interface AlertBannerProps {
  type: AlertType;
  message: string;
  onClose?: () => void;
  className?: string;
}

const ALERT_STYLES: Record<AlertType, {container: string; icon: typeof CheckCircle2}> = {
  ok: {
    container: 'border-emerald-200 bg-emerald-50 text-emerald-950',
    icon: CheckCircle2,
  },
  err: {
    container: 'border-rose-200 bg-rose-50 text-rose-900',
    icon: AlertCircle,
  },
  warn: {
    container: 'border-amber-300 bg-amber-50 text-amber-950',
    icon: AlertTriangle,
  },
  info: {
    container: 'border-teal-200 bg-teal-50/80 text-teal-950',
    icon: Info,
  },
};

export function AlertBanner({type, message, onClose, className = ''}: AlertBannerProps) {
  const {container, icon: Icon} = ALERT_STYLES[type];
  return (
    <div
      role={type === 'err' ? 'alert' : 'status'}
      aria-live="polite"
      className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${container} ${className}`}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <Icon className="mt-0.5 h-4 w-4 shrink-0" />
        <span className="leading-relaxed">{message}</span>
      </div>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label="إغلاق التنبيه"
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-current/70 transition hover:bg-black/5 hover:text-current"
        >
          <X className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
