import type {DbClient} from '../db/client.ts';
import {convertPaymentCurrency} from './finance.ts';

export class ExchangeRateError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function resolvePaymentWithDocumentedRate(
  db: DbClient,
  params: {
    receivedAmount: number;
    receivedCurrency: string;
    accountCurrency: string;
    providedExchangeRate?: unknown;
  },
): Promise<{
  receivedAmount: number;
  receivedCurrency: string;
  exchangeRateApplied: number;
  accountAmount: number;
  accountCurrency: string;
}> {
  const recCur = params.receivedCurrency.trim().toUpperCase();
  const accCur = params.accountCurrency.trim().toUpperCase();

  const rawProvided = params.providedExchangeRate;
  const hasExplicitRate =
    rawProvided !== undefined && rawProvided !== null && String(rawProvided).trim() !== '';
  const parsedProvided = hasExplicitRate ? Number(rawProvided) : undefined;

  if (hasExplicitRate && (!Number.isFinite(parsedProvided) || (parsedProvided ?? 0) <= 0)) {
    throw new ExchangeRateError('سعر الصرف المدخل غير صالح.', 400);
  }

  if (recCur === accCur) {
    if (hasExplicitRate && Math.abs((parsedProvided as number) - 1) > 0.0001) {
      throw new ExchangeRateError(
        'لا يمكن إدخال سعر صرف مختلف عن 1 عندما تطابق العملة المستلمة عملة حساب الرسوم.',
        400,
      );
    }
    return convertPaymentCurrency({
      receivedAmount: params.receivedAmount,
      receivedCurrency: recCur,
      accountCurrency: accCur,
      exchangeRate: 1,
    });
  }

  const rateRes = await db.query<{rate: string}>(
    `SELECT rate::text
     FROM exchange_rates
     WHERE from_currency = $1 AND to_currency = $2
     ORDER BY effective_date DESC, id DESC
     LIMIT 1`,
    [recCur, accCur],
  );

  if (rateRes.rows.length === 0) {
    throw new ExchangeRateError(
      `لا يوجد سعر صرف موثق لتحويل العملة ${recCur} إلى ${accCur}. يرجى توثيقه من الإدارة المالية أولاً.`,
      400,
    );
  }

  const documentedRate = Number(rateRes.rows[0].rate);
  if (!Number.isFinite(documentedRate) || documentedRate <= 0) {
    throw new ExchangeRateError('سعر الصرف الموثق في النظام غير صالح.', 400);
  }

  if (hasExplicitRate && Math.abs((parsedProvided as number) - documentedRate) > 0.0001) {
    throw new ExchangeRateError(
      'غير مصرح باستخدام سعر صرف غير مطابق للسعر الموثق من الإدارة المالية.',
      403,
    );
  }

  return convertPaymentCurrency({
    receivedAmount: params.receivedAmount,
    receivedCurrency: recCur,
    accountCurrency: accCur,
    exchangeRate: documentedRate,
  });
}
