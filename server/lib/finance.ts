import type {InstallmentRule} from '../../shared/types.ts';

export interface FeePlanInput {
  totalAmount: number;
  registrationFee: number;
  isRegistrationIncluded: boolean;
  installments: InstallmentRule[];
}

export interface ComputedAccountTerms {
  lockedTotalAmount: number;
  lockedRegistrationFee: number;
  tuitionAmount: number;
  discountApplied: number;
  netTotalDue: number;
  firstRequiredAmount: number;
  schedule: Array<{
    installmentNumber: number;
    title: string;
    amountDue: number;
    dueDate: string;
    isRegistrationOnly?: boolean;
  }>;
}

export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * (1 + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const [y, m, d] = trimmed.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export const DEFAULT_SCHOOL_TIMEZONE = 'Africa/Khartoum';

export function getSchoolLocalDateIso(
  date: Date = new Date(),
  timeZone: string = process.env.SCHOOL_TIMEZONE || DEFAULT_SCHOOL_TIMEZONE,
): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error('صيغة التاريخ غير صالحة.');
  }
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
    if (isValidIsoDate(formatted)) {
      return formatted;
    }
  } catch {
    // Fallback to Africa/Khartoum if invalid SCHOOL_TIMEZONE env value was provided
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DEFAULT_SCHOOL_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function toIsoDate(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return getSchoolLocalDateIso();
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('صيغة التاريخ غير صالحة.');
    }
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string') {
    const candidate = value.trim().slice(0, 10);
    if (isValidIsoDate(candidate)) {
      return candidate;
    }
  }
  throw new Error('صيغة التاريخ غير صالحة (المطلوب YYYY-MM-DD).');
}

export function addDaysIso(baseDateIso: string | Date, days: number): string {
  if (!Number.isInteger(days) || days < -36500 || days > 36500) {
    throw new Error('عدد أيام استحقاق القسط غير صالح أو خارج النطاق المسموح.');
  }
  const date = new Date(`${toIsoDate(baseDateIso)}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) {
    throw new Error('تاريخ الأساس غير صالح لاحتساب القسط.');
  }
  date.setUTCDate(date.getUTCDate() + days);
  if (Number.isNaN(date.getTime())) {
    throw new Error('تعذر احتساب تاريخ استحقاق القسط.');
  }
  return date.toISOString().slice(0, 10);
}

export function validateAndNormalizeFeePlanInput(input: {
  academicYearId: unknown;
  countryCode: unknown;
  title: unknown;
  totalAmount: unknown;
  registrationFee: unknown;
  isRegistrationIncluded: unknown;
  effectiveFrom: unknown;
  installmentRules: unknown;
}): {
  academicYearId: number;
  countryCode: string;
  title: string;
  totalAmount: number;
  registrationFee: number;
  isRegistrationIncluded: boolean;
  effectiveFrom: string;
  installmentRules: InstallmentRule[];
} {
  const academicYearId = Number(input.academicYearId);
  if (!Number.isInteger(academicYearId) || academicYearId <= 0) {
    throw new Error('معرف العام الدراسي غير صالح.');
  }
  const countryCode = String(input.countryCode ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2,5}$/.test(countryCode)) {
    throw new Error('رمز الدولة غير صالح.');
  }
  const title = String(input.title ?? '').trim();
  if (title.length < 2) {
    throw new Error('عنوان خطة الرسوم مطلوب.');
  }

  if (
    input.totalAmount === undefined ||
    input.totalAmount === null ||
    typeof input.totalAmount === 'boolean' ||
    String(input.totalAmount).trim() === ''
  ) {
    throw new Error('المبلغ الإجمالي لخطة الرسوم مطلوب.');
  }
  const rawTotal = Number(input.totalAmount);
  if (!Number.isFinite(rawTotal) || rawTotal < 0) {
    throw new Error('المبلغ الإجمالي لخطة الرسوم غير صالح.');
  }
  const totalAmount = roundMoney(rawTotal);

  const hasRegFee =
    input.registrationFee !== undefined &&
    input.registrationFee !== null &&
    String(input.registrationFee).trim() !== '';
  if (typeof input.registrationFee === 'boolean') {
    throw new Error('قيمة رسوم التسجيل غير صالحة.');
  }
  const rawRegFee = hasRegFee ? Number(input.registrationFee) : 0;
  if (!Number.isFinite(rawRegFee) || rawRegFee < 0) {
    throw new Error('رسوم التسجيل يجب أن تكون رقماً غير سالب.');
  }
  const registrationFee = roundMoney(rawRegFee);
  const isRegistrationIncluded = Boolean(input.isRegistrationIncluded ?? true);

  if (isRegistrationIncluded && registrationFee > totalAmount + 0.001) {
    throw new Error('رسوم التسجيل المشمولة لا يمكن أن تتجاوز إجمالي الرسوم.');
  }

  const hasEffectiveFrom =
    input.effectiveFrom !== undefined &&
    input.effectiveFrom !== null &&
    String(input.effectiveFrom).trim() !== '';
  const effectiveFrom = hasEffectiveFrom
    ? (() => {
        const s = String(input.effectiveFrom).trim();
        if (!isValidIsoDate(s)) {
          throw new Error('تاريخ سريان الخطة غير صالح (المطلوب YYYY-MM-DD).');
        }
        return s;
      })()
    : getSchoolLocalDateIso();

  if (!Array.isArray(input.installmentRules) || input.installmentRules.length === 0) {
    throw new Error('يجب إدخال قاعدة قسط واحدة على الأقل.');
  }
  if (input.installmentRules.length > 60) {
    throw new Error('عدد الأقساط يتجاوز الحد الأقصى المسموح (60 قسطاً).');
  }

  const seenNumbers = new Set<number>();
  const normalizedRules: InstallmentRule[] = [];
  let rulesSum = 0;

  for (let i = 0; i < input.installmentRules.length; i += 1) {
    const rawRule = input.installmentRules[i] as Record<string, unknown> | null;
    if (!rawRule || typeof rawRule !== 'object') {
      throw new Error(`بيانات القسط رقم ${i + 1} غير صالحة.`);
    }
    const instNum = Number(rawRule.installmentNumber);
    if (!Number.isInteger(instNum) || instNum <= 0) {
      throw new Error(`رقم القسط في البند ${i + 1} يجب أن يكون عدداً صحيحاً موجباً.`);
    }
    if (seenNumbers.has(instNum)) {
      throw new Error(`رقم القسط ${instNum} مكرر في جدول الأقساط.`);
    }
    seenNumbers.add(instNum);

    const ruleTitle = String(rawRule.title ?? '').trim();
    if (!ruleTitle) {
      throw new Error(`عنوان القسط رقم ${instNum} مطلوب.`);
    }

    if (
      rawRule.amount === undefined ||
      rawRule.amount === null ||
      typeof rawRule.amount === 'boolean' ||
      String(rawRule.amount).trim() === ''
    ) {
      throw new Error(`مبلغ القسط رقم ${instNum} مطلوب.`);
    }
    const rawAmount = Number(rawRule.amount);
    if (!Number.isFinite(rawAmount) || rawAmount < 0) {
      throw new Error(`مبلغ القسط رقم ${instNum} غير صالح.`);
    }
    const amount = roundMoney(rawAmount);

    if (
      rawRule.dueOffsetDays === undefined ||
      rawRule.dueOffsetDays === null ||
      typeof rawRule.dueOffsetDays === 'boolean' ||
      String(rawRule.dueOffsetDays).trim() === ''
    ) {
      throw new Error(`عدد أيام الاستحقاق للقسط رقم ${instNum} مطلوب.`);
    }
    const dueOffsetDays = Number(rawRule.dueOffsetDays);
    if (!Number.isInteger(dueOffsetDays) || dueOffsetDays < 0 || dueOffsetDays > 3650) {
      throw new Error(`عدد أيام الاستحقاق للقسط رقم ${instNum} يجب أن يكون عدداً صحيحاً بين 0 و 3650.`);
    }

    rulesSum = roundMoney(rulesSum + amount);
    normalizedRules.push({
      installmentNumber: instNum,
      title: ruleTitle,
      amount,
      dueOffsetDays,
    });
  }

  if (Math.abs(rulesSum - totalAmount) > 0.01) {
    throw new Error(
      `مجموع مبالغ الأقساط (${rulesSum}) يجب أن يطابق المبلغ الإجمالي للخطة (${totalAmount}).`,
    );
  }

  return {
    academicYearId,
    countryCode,
    title,
    totalAmount,
    registrationFee,
    isRegistrationIncluded,
    effectiveFrom,
    installmentRules: normalizedRules.sort((a, b) => a.installmentNumber - b.installmentNumber),
  };
}

/**
 * Computes immutable fee account terms for a student at enrollment/renewal time.
 * Ensures registration fee is never double-counted and orphan exemptions waive tuition installments only.
 */
export function computeFeeAccountPlanTerms(params: {
  plan: FeePlanInput;
  isOrphanExempt: boolean;
  approvedDiscount?: number;
  anchorDateIso: string;
}): ComputedAccountTerms {
  const {plan, isOrphanExempt, anchorDateIso} = params;
  const regFee = roundMoney(Math.max(0, plan.registrationFee));
  const baseTotal = roundMoney(Math.max(0, plan.totalAmount));

  // If registration fee is included in totalAmount, total due before exemption is totalAmount.
  // If NOT included, total due before exemption is totalAmount + registrationFee (charged once).
  const fullGrossTotal = plan.isRegistrationIncluded ? baseTotal : roundMoney(baseTotal + regFee);
  const tuitionPortion = Math.max(0, roundMoney(fullGrossTotal - regFee));

  if (isOrphanExempt) {
    const netRegDue = regFee;
    return {
      lockedTotalAmount: netRegDue,
      lockedRegistrationFee: regFee,
      tuitionAmount: 0,
      discountApplied: tuitionPortion,
      netTotalDue: netRegDue,
      firstRequiredAmount: netRegDue,
      schedule: [
        {
          installmentNumber: 1,
          title: 'رسوم التسجيل (إعفاء يتيم من الأقساط الدراسية)',
          amountDue: netRegDue,
          dueDate: anchorDateIso.slice(0, 10),
          isRegistrationOnly: true,
        },
      ],
    };
  }

  const rawDiscount = Math.max(0, roundMoney(params.approvedDiscount ?? 0));
  const discountApplied = Math.min(rawDiscount, fullGrossTotal);
  const netTotalDue = roundMoney(Math.max(0, fullGrossTotal - discountApplied));

  // Build installments from plan rules and distribute discount starting from the last installment backwards
  const sortedRules = [...plan.installments].sort((a, b) => a.installmentNumber - b.installmentNumber);
  if (sortedRules.length === 0) {
    return {
      lockedTotalAmount: fullGrossTotal,
      lockedRegistrationFee: regFee,
      tuitionAmount: tuitionPortion,
      discountApplied,
      netTotalDue,
      firstRequiredAmount: netTotalDue,
      schedule: [
        {
          installmentNumber: 1,
          title: 'الدفعة الكاملة',
          amountDue: netTotalDue,
          dueDate: anchorDateIso.slice(0, 10),
        },
      ],
    };
  }

  const ruleSum = roundMoney(sortedRules.reduce((acc, r) => acc + Math.max(0, r.amount), 0));
  const amounts = sortedRules.map((r) => roundMoney(Math.max(0, r.amount)));

  // If registration fee is NOT included in totalAmount and wasn't included in ruleSum, add it to installment 1 once
  if (!plan.isRegistrationIncluded && Math.abs(ruleSum - baseTotal) < 0.01 && regFee > 0) {
    amounts[0] = roundMoney(amounts[0] + regFee);
  }

  // Apply discount from last installment backwards so installment #1 keeps required registration threshold unless discount exceeds later installments
  let remainingDiscount = discountApplied;
  for (let i = amounts.length - 1; i >= 0 && remainingDiscount > 0; i--) {
    const deduct = Math.min(amounts[i], remainingDiscount);
    amounts[i] = roundMoney(amounts[i] - deduct);
    remainingDiscount = roundMoney(remainingDiscount - deduct);
  }

  const schedule = sortedRules.map((rule, idx) => ({
    installmentNumber: rule.installmentNumber,
    title: rule.title,
    amountDue: amounts[idx],
    dueDate: addDaysIso(anchorDateIso, rule.dueOffsetDays),
  }));

  return {
    lockedTotalAmount: fullGrossTotal,
    lockedRegistrationFee: regFee,
    tuitionAmount: tuitionPortion,
    discountApplied,
    netTotalDue,
    firstRequiredAmount: schedule[0]?.amountDue ?? netTotalDue,
    schedule,
  };
}

export function convertPaymentCurrency(params: {
  receivedAmount: number;
  receivedCurrency: string;
  accountCurrency: string;
  exchangeRate: number;
}): {
  receivedAmount: number;
  receivedCurrency: string;
  exchangeRateApplied: number;
  accountAmount: number;
  accountCurrency: string;
} {
  const receivedAmount = roundMoney(params.receivedAmount);
  if (receivedAmount <= 0) {
    throw new Error('يجب أن يكون المبلغ المدفوع أكبر من صفر.');
  }
  const recCur = params.receivedCurrency.trim().toUpperCase();
  const accCur = params.accountCurrency.trim().toUpperCase();
  if (recCur === accCur) {
    return {
      receivedAmount,
      receivedCurrency: recCur,
      exchangeRateApplied: 1,
      accountAmount: receivedAmount,
      accountCurrency: accCur,
    };
  }
  if (!Number.isFinite(params.exchangeRate) || params.exchangeRate <= 0) {
    throw new Error('سعر الصرف غير صالح للتحويل بين العملات.');
  }
  return {
    receivedAmount,
    receivedCurrency: recCur,
    exchangeRateApplied: params.exchangeRate,
    accountAmount: roundMoney(receivedAmount * params.exchangeRate),
    accountCurrency: accCur,
  };
}

export interface InstallmentRow {
  id: number;
  installmentNumber: number;
  title: string;
  amountDue: number;
  dueDate: string;
}

export interface PaymentRow {
  amountAccountCurrency: number;
  status: 'pending' | 'confirmed' | 'reversed' | 'rejected';
}

export interface ReconciledAccountSummary {
  netTotalDue: number;
  confirmedPaid: number;
  pendingAmount: number;
  reversedAmount: number;
  remainingBalance: number;
  creditBalance: number;
  installments: Array<
    InstallmentRow & {
      amountPaid: number;
      remaining: number;
      status: 'paid' | 'partial' | 'unpaid' | 'overdue';
    }
  >;
}

export function reconcileAccountSummary(params: {
  netTotalDue: number;
  installments: InstallmentRow[];
  payments: PaymentRow[];
  todayIso?: string;
}): ReconciledAccountSummary {
  const today = (params.todayIso ?? getSchoolLocalDateIso()).slice(0, 10);
  const confirmedPaid = roundMoney(
    params.payments
      .filter((p) => p.status === 'confirmed')
      .reduce((acc, p) => acc + p.amountAccountCurrency, 0),
  );
  const pendingAmount = roundMoney(
    params.payments
      .filter((p) => p.status === 'pending')
      .reduce((acc, p) => acc + p.amountAccountCurrency, 0),
  );
  const reversedAmount = roundMoney(
    params.payments
      .filter((p) => p.status === 'reversed')
      .reduce((acc, p) => acc + p.amountAccountCurrency, 0),
  );
  const netTotalDue = roundMoney(Math.max(0, params.netTotalDue));
  const remainingBalance = roundMoney(Math.max(0, netTotalDue - confirmedPaid));
  const creditBalance = roundMoney(Math.max(0, confirmedPaid - netTotalDue));

  // FIFO allocation of confirmed payments across installments
  let pool = confirmedPaid;
  const sorted = [...params.installments].sort((a, b) => a.installmentNumber - b.installmentNumber);
  const installments = sorted.map((inst) => {
    const due = roundMoney(Math.max(0, inst.amountDue));
    const paid = roundMoney(Math.min(due, pool));
    pool = roundMoney(Math.max(0, pool - paid));
    const rem = roundMoney(Math.max(0, due - paid));
    let status: 'paid' | 'partial' | 'unpaid' | 'overdue' = 'unpaid';
    if (rem <= 0.009) {
      status = 'paid';
    } else if (inst.dueDate < today) {
      status = 'overdue';
    } else if (paid > 0) {
      status = 'partial';
    }
    return {
      ...inst,
      amountPaid: paid,
      remaining: rem,
      status,
    };
  });

  return {
    netTotalDue,
    confirmedPaid,
    pendingAmount,
    reversedAmount,
    remainingBalance,
    creditBalance,
    installments,
  };
}

export interface CurrencyLedgerEntry {
  currencyCode: string;
  expectedAmount: number;
  collectedAmount: number;
  remainingAmount: number;
  creditBalance?: number;
  grossCollectedAmount?: number;
}

export function aggregateByCurrency(entries: CurrencyLedgerEntry[]): Record<string, Required<CurrencyLedgerEntry>> {
  const grouped: Record<string, Required<CurrencyLedgerEntry>> = {};
  for (const entry of entries) {
    const code = entry.currencyCode.trim().toUpperCase();
    if (!grouped[code]) {
      grouped[code] = {
        currencyCode: code,
        expectedAmount: 0,
        collectedAmount: 0,
        remainingAmount: 0,
        creditBalance: 0,
        grossCollectedAmount: 0,
      };
    }
    const credit = entry.creditBalance ?? 0;
    const gross = entry.grossCollectedAmount ?? roundMoney(entry.collectedAmount + credit);
    grouped[code].expectedAmount = roundMoney(grouped[code].expectedAmount + entry.expectedAmount);
    grouped[code].collectedAmount = roundMoney(grouped[code].collectedAmount + entry.collectedAmount);
    grouped[code].remainingAmount = roundMoney(grouped[code].remainingAmount + entry.remainingAmount);
    grouped[code].creditBalance = roundMoney(grouped[code].creditBalance + credit);
    grouped[code].grossCollectedAmount = roundMoney(grouped[code].grossCollectedAmount + gross);
  }
  return grouped;
}

export function convertTotalsToBaseCurrency(params: {
  byCurrency: Record<string, CurrencyLedgerEntry>;
  baseCurrency: string;
  ratesToBase: Record<string, {rate: number; effectiveDate: string}>;
}): {
  baseCurrency: string;
  expectedTotal: number;
  collectedTotal: number;
  remainingTotal: number;
  creditTotal: number;
  grossCollectedTotal: number;
  appliedRates: Array<{fromCurrency: string; toCurrency: string; rate: number; effectiveDate: string}>;
} {
  const base = params.baseCurrency.trim().toUpperCase();
  let expectedTotal = 0;
  let collectedTotal = 0;
  let remainingTotal = 0;
  let creditTotal = 0;
  let grossCollectedTotal = 0;
  const appliedRates: Array<{fromCurrency: string; toCurrency: string; rate: number; effectiveDate: string}> = [];

  for (const [code, bucket] of Object.entries(params.byCurrency)) {
    const credit = bucket.creditBalance ?? 0;
    const gross = bucket.grossCollectedAmount ?? roundMoney(bucket.collectedAmount + credit);
    if (code === base) {
      expectedTotal = roundMoney(expectedTotal + bucket.expectedAmount);
      collectedTotal = roundMoney(collectedTotal + bucket.collectedAmount);
      remainingTotal = roundMoney(remainingTotal + bucket.remainingAmount);
      creditTotal = roundMoney(creditTotal + credit);
      grossCollectedTotal = roundMoney(grossCollectedTotal + gross);
      continue;
    }
    const rateInfo = params.ratesToBase[code];
    if (!rateInfo || rateInfo.rate <= 0) {
      throw new Error(`لا يوجد سعر صرف موثق لتحويل العملة ${code} إلى ${base}.`);
    }
    expectedTotal = roundMoney(expectedTotal + bucket.expectedAmount * rateInfo.rate);
    collectedTotal = roundMoney(collectedTotal + bucket.collectedAmount * rateInfo.rate);
    remainingTotal = roundMoney(remainingTotal + bucket.remainingAmount * rateInfo.rate);
    creditTotal = roundMoney(creditTotal + credit * rateInfo.rate);
    grossCollectedTotal = roundMoney(grossCollectedTotal + gross * rateInfo.rate);
    appliedRates.push({
      fromCurrency: code,
      toCurrency: base,
      rate: rateInfo.rate,
      effectiveDate: rateInfo.effectiveDate,
    });
  }

  return {
    baseCurrency: base,
    expectedTotal,
    collectedTotal,
    remainingTotal,
    creditTotal,
    grossCollectedTotal,
    appliedRates,
  };
}
