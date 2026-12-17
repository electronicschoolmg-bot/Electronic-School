import {X} from 'lucide-react';
import {type ReactNode, useEffect, useId} from 'react';
import {AlertBanner} from './AlertBanner';

interface ModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  titleTone?: 'default' | 'danger';
  maxWidthClass?: string;
  busy?: boolean;
  error?: string | null;
  onClearError?: () => void;
  onClose: () => void;
  children: ReactNode;
}

export function Modal({
  open,
  title,
  subtitle,
  titleTone = 'default',
  maxWidthClass = 'max-w-lg',
  busy = false,
  error,
  onClearError,
  onClose,
  children,
}: ModalProps) {
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, busy, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`max-h-[92vh] w-full ${maxWidthClass} overflow-y-auto rounded-2xl border border-slate-200 bg-white p-4 shadow-xl sm:p-6`}
      >
        <div className="no-print mb-4 flex items-start justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="min-w-0">
            <h3
              id={titleId}
              className={`font-display text-base font-bold sm:text-lg ${
                titleTone === 'danger' ? 'text-rose-900' : 'text-slate-900'
              }`}
            >
              {title}
            </h3>
            {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="إغلاق النافذة"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {error && (
          <AlertBanner
            type="err"
            message={error}
            onClose={onClearError}
            className="no-print mb-4"
          />
        )}

        {children}
      </div>
    </div>
  );
}
