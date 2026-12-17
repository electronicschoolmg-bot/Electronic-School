import {AlertTriangle} from 'lucide-react';
import {buttonClasses} from '../../lib/ui';
import {Modal} from './Modal';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  targetLabel?: string;
  description: string;
  confirmLabel?: string;
  loadingLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'warning' | 'primary';
  loading?: boolean;
  error?: string | null;
  onClearError?: () => void;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  targetLabel,
  description,
  confirmLabel = 'تأكيد التنفيذ',
  loadingLabel = 'جارٍ التنفيذ...',
  cancelLabel = 'إلغاء',
  tone = 'danger',
  loading = false,
  error,
  onClearError,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const toneBox =
    tone === 'danger'
      ? 'border-rose-200 bg-rose-50 text-rose-950'
      : tone === 'warning'
        ? 'border-amber-200 bg-amber-50 text-amber-950'
        : 'border-teal-200 bg-teal-50/70 text-teal-950';

  const confirmVariant = tone === 'danger' ? 'danger' : 'primary';

  return (
    <Modal
      open={open}
      title={title}
      titleTone={tone === 'danger' ? 'danger' : 'default'}
      maxWidthClass="max-w-md"
      busy={loading}
      error={error}
      onClearError={onClearError}
      onClose={onCancel}
    >
      <div className="space-y-4">
        <div className={`flex items-start gap-2.5 rounded-xl border p-3.5 text-xs leading-relaxed ${toneBox}`}>
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            {targetLabel && <div className="text-sm font-bold">{targetLabel}</div>}
            <p>{description}</p>
          </div>
        </div>

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            disabled={loading}
            onClick={onCancel}
            className={buttonClasses('secondary', 'lg', 'w-full sm:w-auto')}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void onConfirm()}
            className={buttonClasses(confirmVariant, 'lg', 'w-full sm:w-auto')}
          >
            {loading ? loadingLabel : confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
