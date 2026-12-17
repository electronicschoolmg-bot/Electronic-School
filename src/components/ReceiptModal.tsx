import {Printer} from 'lucide-react';
import {useEffect, useState} from 'react';
import {apiRequest} from '../lib/api';
import {formatDateAr, formatMoney, PAYMENT_STATUS_AR} from '../lib/format';
import {buttonClasses, toUserFriendlyErrorMessage} from '../lib/ui';
import {AlertBanner} from './ui/AlertBanner';
import {Modal} from './ui/Modal';

interface ReceiptModalProps {
  receiptNumber: string | null;
  onClose: () => void;
}

export function ReceiptModal({receiptNumber, onClose}: ReceiptModalProps) {
  const [receipt, setReceipt] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!receiptNumber) return;
    setReceipt(null);
    setError(null);
    apiRequest<{receipt: any}>(`/api/finance/receipts/${encodeURIComponent(receiptNumber)}`)
      .then((res) => setReceipt(res.receipt))
      .catch((err) => setError(toUserFriendlyErrorMessage(err, 'تعذر تحميل بيانات الإيصال.')));
  }, [receiptNumber]);

  return (
    <Modal
      open={Boolean(receiptNumber)}
      title="إيصال سداد رسمي"
      maxWidthClass="max-w-xl"
      onClose={onClose}
    >
      {receipt && (
        <div className="no-print mb-4 flex justify-end">
          <button
            type="button"
            onClick={() => window.print()}
            className={buttonClasses('primary', 'sm')}
          >
            <Printer className="h-4 w-4" />
            <span>طباعة الإيصال</span>
          </button>
        </div>
      )}

      {error ? (
        <AlertBanner type="err" message={error} />
      ) : !receipt ? (
        <div className="py-10 text-center text-sm text-slate-500">جارٍ تحميل بيانات الإيصال...</div>
      ) : (
        <div className="space-y-4 rounded-xl border border-slate-300 p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-4">
            <div>
              <h2 className="font-display text-lg font-bold text-teal-950">المدرسة الإلكترونية التعليمية</h2>
              <p className="text-xs text-slate-600">مدارس ورياض كامبردج سيتي العالمية – القسم العربي (أونلاين)</p>
              <p className="mt-0.5 text-[11px] text-slate-500">معتمدة من وزارة التربية والتعليم – الولاية الشمالية – دنقلا</p>
            </div>
            <div className="text-left">
              <div className="text-[11px] text-slate-500">رقم الإيصال</div>
              <div className="font-mono-num text-sm font-bold text-slate-900">{receipt.receipt_number}</div>
              <div
                className={`mt-1 text-xs font-semibold ${
                  receipt.status === 'reversed'
                    ? 'text-rose-700'
                    : receipt.status === 'confirmed'
                      ? 'text-emerald-800'
                      : 'text-amber-800'
                }`}
              >
                {PAYMENT_STATUS_AR[receipt.status] ?? receipt.status}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
            <div>
              <div className="text-xs text-slate-500">اسم الطالب</div>
              <div className="font-semibold text-slate-900">{receipt.student_name}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">الرقم التعريفي للطالب</div>
              <div className="font-mono-num font-semibold text-slate-900">{receipt.student_code ?? '—'}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">دولة التسجيل</div>
              <div className="font-medium text-slate-800">{receipt.country_name}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">العام الدراسي</div>
              <div className="font-mono-num font-medium text-slate-800">{receipt.academic_year_name}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">تاريخ الدفع</div>
              <div className="font-mono-num font-medium text-slate-800">{formatDateAr(receipt.payment_date)}</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">طريقة الدفع / المرجع</div>
              <div className="font-medium text-slate-800">
                {receipt.payment_method} {receipt.reference_number ? `(${receipt.reference_number})` : ''}
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-teal-200 bg-teal-50/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold text-teal-950">المبلغ المعتمد في حساب الطالب</span>
              <span className="font-mono-num text-lg font-bold text-teal-950">
                {formatMoney(receipt.account_amount, receipt.account_currency)}
              </span>
            </div>
            {receipt.received_currency !== receipt.account_currency && (
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-teal-900">
                <span>المبلغ المستلم بالعملة الأجنبية (سعر الصرف {receipt.exchange_rate_applied})</span>
                <span className="font-mono-num font-semibold">
                  {formatMoney(receipt.received_amount, receipt.received_currency)}
                </span>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 border-t border-slate-200 pt-3 text-xs text-slate-600 sm:grid-cols-2">
            <div>استلمه مبدئياً: {receipt.received_by_name ?? '—'}</div>
            <div>اعتمده محاسبياً: {receipt.confirmed_by_name ?? '—'}</div>
          </div>
        </div>
      )}
    </Modal>
  );
}
