import {Router} from 'express';
import type {InstallmentRule} from '../../shared/types.ts';
import type {DbClient} from '../db/client.ts';
import {parseOptionalPositiveId, RouteError, validateAcademicPlacement} from '../lib/academicValidation.ts';
import {generateTemporaryPassword, hashPassword} from '../lib/crypto.ts';
import {
  aggregateByCurrency,
  computeFeeAccountPlanTerms,
  convertTotalsToBaseCurrency,
  getSchoolLocalDateIso,
  isValidIsoDate,
  reconcileAccountSummary,
  roundMoney,
  toIsoDate,
} from '../lib/finance.ts';
import {ExchangeRateError, resolvePaymentWithDocumentedRate} from '../lib/paymentCurrency.ts';
import {
  type AuthenticatedRequest,
  requireAnyPermission,
  requireAuth,
  requirePasswordChanged,
  requirePermission,
  type UsageMetrics,
  writeAuditLog,
} from '../middleware/auth.ts';

export function createFinanceRouter(db: DbClient, metrics: UsageMetrics): Router {
  const router = Router();
  const auth = requireAuth(db, metrics);
  const canReadFeePlans = requireAnyPermission([
    'finance.view',
    'finance.record_payment',
    'finance.confirm_payment',
    'finance.manage_plans',
  ]);
  const canReadExchangeRates = requireAnyPermission([
    'finance.view',
    'finance.confirm_payment',
    'finance.manage_plans',
  ]);

  router.get('/fee-plans', auth, canReadFeePlans, async (req: AuthenticatedRequest, res) => {
    try {
      const canSeeAllPlans =
        req.actor!.permissions.includes('finance.view') ||
        req.actor!.permissions.includes('finance.confirm_payment') ||
        req.actor!.permissions.includes('finance.manage_plans');
      const where = canSeeAllPlans ? '' : 'WHERE fp.is_active = TRUE';
      const r = await db.query(
        `SELECT fp.*, c.name_ar AS country_name, ay.name AS academic_year_name
         FROM fee_plans fp
         JOIN countries c ON c.code = fp.country_code
         JOIN academic_years ay ON ay.id = fp.academic_year_id
         ${where}
         ORDER BY fp.academic_year_id DESC, c.name_ar ASC, fp.id DESC`,
      );
      res.json({feePlans: r.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل خطط الرسوم.'});
    }
  });

  router.get('/exchange-rates', auth, canReadExchangeRates, async (_req, res) => {
    try {
      const r = await db.query('SELECT * FROM exchange_rates ORDER BY effective_date DESC, id DESC');
      res.json({exchangeRates: r.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل أسعار الصرف.'});
    }
  });

  router.get(
    '/payable-students',
    auth,
    requireAnyPermission(['finance.record_payment', 'finance.confirm_payment', 'finance.view', 'students.view']),
    async (_req, res) => {
      try {
        const r = await db.query(
          `SELECT s.id, s.student_code, s.full_name, s.status, s.registration_country_code,
                  c.currency_code AS country_currency, c.name_ar AS country_name,
                  s.draft_academic_year_id, s.draft_stage_id, s.draft_grade_id, s.is_orphan
           FROM students s
           JOIN countries c ON c.code = s.registration_country_code
           WHERE s.status IN ('active', 'draft', 'suspended', 'withdrawn')
              OR (
                s.status = 'graduated'
                AND EXISTS (
                  SELECT 1 FROM student_fee_accounts sfa
                  WHERE sfa.student_id = s.id AND sfa.status = 'open'
                )
              )
           ORDER BY s.id DESC`,
        );
        res.json({students: r.rows});
      } catch (err) {
        console.error(err);
        res.status(500).json({error: 'تعذر تحميل قائمة الطلاب المستحقين للدفع.'});
      }
    },
  );

  // Financial Dashboard & Multi-Currency Reports
  router.get('/dashboard', auth, requirePermission('finance.view'), async (req, res) => {
    try {
      const rawYearId = req.query.academicYearId ? Number(req.query.academicYearId) : null;
      if (rawYearId !== null && (!Number.isInteger(rawYearId) || rawYearId <= 0)) {
        return res.status(400).json({error: 'معرف العام الدراسي غير صالح.'});
      }
      const academicYearId = rawYearId;
      const targetCurrency = req.query.targetCurrency ? String(req.query.targetCurrency).trim().toUpperCase() : null;

      const yearClause = academicYearId ? 'WHERE sfa.academic_year_id = $1' : '';
      const params = academicYearId ? [academicYearId] : [];

      const [accountsRes, paymentsRes, pendingRes, expensesRes, ratesRes] = await Promise.all([
        db.query<{
          id: number;
          student_id: number;
          academic_year_id: number;
          country_code: string;
          country_name: string;
          currency_code: string;
          net_total_due: string;
        }>(
          `SELECT sfa.id, sfa.student_id, sfa.academic_year_id, sfa.country_code, c.name_ar AS country_name, sfa.currency_code, sfa.net_total_due
           FROM student_fee_accounts sfa
           JOIN countries c ON c.code = sfa.country_code
           ${yearClause}`,
          params,
        ),
        db.query<{
          fee_account_id: number | null;
          student_id: number;
          academic_year_id: number;
          account_amount: string;
          account_currency: string;
          status: string;
          payment_date: string;
        }>(
          `SELECT fee_account_id, student_id, academic_year_id, account_amount, account_currency, status, payment_date::text
           FROM payments ${academicYearId ? 'WHERE academic_year_id = $1' : ''}`,
          params,
        ),
        db.query(
          `SELECT p.*, s.full_name AS student_name, s.student_code,
                  COALESCE(sfa.country_code, p.target_country_code, s.registration_country_code) AS registration_country_code,
                  c.name_ar AS target_country_name,
                  s.is_orphan, ay.name AS academic_year_name, u.full_name AS received_by_name
           FROM payments p
           JOIN students s ON s.id = p.student_id
           JOIN academic_years ay ON ay.id = p.academic_year_id
           LEFT JOIN student_fee_accounts sfa ON sfa.id = p.fee_account_id
           LEFT JOIN countries c ON c.code = COALESCE(sfa.country_code, p.target_country_code, s.registration_country_code)
           LEFT JOIN users u ON u.id = p.received_by
           WHERE p.status = 'pending' ${academicYearId ? 'AND p.academic_year_id = $1' : ''}
           ORDER BY p.id DESC`,
          params,
        ),
        db.query<{currency_code: string; total_exp: string}>(
          `SELECT currency_code, SUM(amount)::text AS total_exp
           FROM expenses ${academicYearId ? 'WHERE academic_year_id = $1 AND status = \'approved\'' : "WHERE status = 'approved'"}
           GROUP BY currency_code`,
          params,
        ),
        db.query<{from_currency: string; to_currency: string; rate: string; effective_date: string}>(
          `SELECT DISTINCT ON (from_currency, to_currency) from_currency, to_currency, rate::text, effective_date::text
           FROM exchange_rates ORDER BY from_currency, to_currency, effective_date DESC, id DESC`,
        ),
      ]);

      // Group confirmed paid per fee account & track status breakdown per currency
      const accountByStudentYear = new Map<string, number>();
      for (const acc of accountsRes.rows) {
        accountByStudentYear.set(`${acc.student_id}:${acc.academic_year_id}`, acc.id);
      }
      const paidByAccount = new Map<number, number>();
      const today = getSchoolLocalDateIso();
      const monthPrefix = today.slice(0, 7);
      const todayByCurrency: Record<string, number> = {};
      const monthByCurrency: Record<string, number> = {};
      const statusBreakdownByCurrency: Record<
        string,
        {
          currencyCode: string;
          confirmed: {count: number; amount: number};
          pending: {count: number; amount: number};
          reversed: {count: number; amount: number};
          rejected: {count: number; amount: number};
        }
      > = {};

      for (const p of paymentsRes.rows) {
        const amt = roundMoney(Number(p.account_amount));
        const cur = p.account_currency.trim().toUpperCase();
        if (!statusBreakdownByCurrency[cur]) {
          statusBreakdownByCurrency[cur] = {
            currencyCode: cur,
            confirmed: {count: 0, amount: 0},
            pending: {count: 0, amount: 0},
            reversed: {count: 0, amount: 0},
            rejected: {count: 0, amount: 0},
          };
        }
        if (p.status === 'confirmed' || p.status === 'pending' || p.status === 'reversed' || p.status === 'rejected') {
          statusBreakdownByCurrency[cur][p.status].count += 1;
          statusBreakdownByCurrency[cur][p.status].amount = roundMoney(
            statusBreakdownByCurrency[cur][p.status].amount + amt,
          );
        }

        if (p.status !== 'confirmed') continue;
        const targetAccId = p.fee_account_id ?? accountByStudentYear.get(`${p.student_id}:${p.academic_year_id}`) ?? null;
        if (targetAccId) {
          paidByAccount.set(targetAccId, roundMoney((paidByAccount.get(targetAccId) ?? 0) + amt));
        }
        const pDate = toIsoDate(p.payment_date);
        if (pDate === today) {
          todayByCurrency[cur] = roundMoney((todayByCurrency[cur] ?? 0) + amt);
        }
        if (pDate.slice(0, 7) === monthPrefix) {
          monthByCurrency[cur] = roundMoney((monthByCurrency[cur] ?? 0) + amt);
        }
      }

      const ledgerEntries = accountsRes.rows.map((acc) => {
        const exp = roundMoney(Number(acc.net_total_due));
        const rawPaid = roundMoney(paidByAccount.get(acc.id) ?? 0);
        const col = roundMoney(Math.min(exp, rawPaid));
        const rem = roundMoney(Math.max(0, exp - col));
        const credit = roundMoney(Math.max(0, rawPaid - exp));
        return {
          currencyCode: acc.currency_code,
          expectedAmount: exp,
          collectedAmount: col,
          remainingAmount: rem,
          creditBalance: credit,
          grossCollectedAmount: rawPaid,
        };
      });

      const byCurrency = aggregateByCurrency(ledgerEntries);

      // Country breakdown (consistent with byCurrency capped collected amounts + explicit creditBalance/grossCollected)
      const byCountry: Record<
        string,
        {
          countryCode: string;
          countryName: string;
          currencyCode: string;
          studentsCount: number;
          expected: number;
          collected: number;
          remaining: number;
          creditBalance: number;
          grossCollected: number;
        }
      > = {};
      for (const acc of accountsRes.rows) {
        const exp = roundMoney(Number(acc.net_total_due));
        const rawPaid = roundMoney(paidByAccount.get(acc.id) ?? 0);
        const col = roundMoney(Math.min(exp, rawPaid));
        const rem = roundMoney(Math.max(0, exp - col));
        const credit = roundMoney(Math.max(0, rawPaid - exp));
        if (!byCountry[acc.country_code]) {
          byCountry[acc.country_code] = {
            countryCode: acc.country_code,
            countryName: acc.country_name,
            currencyCode: acc.currency_code,
            studentsCount: 0,
            expected: 0,
            collected: 0,
            remaining: 0,
            creditBalance: 0,
            grossCollected: 0,
          };
        }
        byCountry[acc.country_code].studentsCount += 1;
        byCountry[acc.country_code].expected = roundMoney(byCountry[acc.country_code].expected + exp);
        byCountry[acc.country_code].collected = roundMoney(byCountry[acc.country_code].collected + col);
        byCountry[acc.country_code].remaining = roundMoney(byCountry[acc.country_code].remaining + rem);
        byCountry[acc.country_code].creditBalance = roundMoney(byCountry[acc.country_code].creditBalance + credit);
        byCountry[acc.country_code].grossCollected = roundMoney(byCountry[acc.country_code].grossCollected + rawPaid);
      }

      // Payment status counts
      let fullyPaidCount = 0;
      let partiallyPaidCount = 0;
      let unpaidCount = 0;
      for (const acc of accountsRes.rows) {
        const exp = Number(acc.net_total_due);
        const col = paidByAccount.get(acc.id) ?? 0;
        if (col >= exp - 0.01) fullyPaidCount += 1;
        else if (col > 0) partiallyPaidCount += 1;
        else unpaidCount += 1;
      }

      let unifiedReport: unknown = null;
      let unifiedError: string | null = null;
      if (targetCurrency) {
        const ratesToBase: Record<string, {rate: number; effectiveDate: string}> = {};
        for (const rt of ratesRes.rows) {
          if (rt.to_currency === targetCurrency) {
            ratesToBase[rt.from_currency] = {rate: Number(rt.rate), effectiveDate: rt.effective_date};
          }
        }
        try {
          unifiedReport = convertTotalsToBaseCurrency({byCurrency, baseCurrency: targetCurrency, ratesToBase});
        } catch (err) {
          unifiedError = err instanceof Error ? err.message : 'تعذر التحويل للعملة الموحدة.';
        }
      }

      res.json({
        byCurrency,
        byCountry: Object.values(byCountry),
        todayByCurrency,
        monthByCurrency,
        statusBreakdownByCurrency: Object.values(statusBreakdownByCurrency),
        expensesByCurrency: expensesRes.rows,
        pendingPayments: pendingRes.rows,
        studentPaymentCounts: {fullyPaidCount, partiallyPaidCount, unpaidCount},
        unifiedReport,
        unifiedError,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل البيانات المالية.'});
    }
  });

  router.get('/payments', auth, requirePasswordChanged, async (req: AuthenticatedRequest, res) => {
    try {
      const status = req.query.status ? String(req.query.status).trim() : null;
      const rawYearId = req.query.academicYearId ? Number(req.query.academicYearId) : null;
      const rawStudentId = req.query.studentId ? Number(req.query.studentId) : null;
      if (rawYearId !== null && (!Number.isInteger(rawYearId) || rawYearId <= 0)) {
        return res.status(400).json({error: 'معرف العام الدراسي غير صالح.'});
      }
      if (rawStudentId !== null && (!Number.isInteger(rawStudentId) || rawStudentId <= 0)) {
        return res.status(400).json({error: 'معرف الطالب غير صالح.'});
      }
      const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : 50;
      const rawOffset = req.query.offset !== undefined ? Number(req.query.offset) : 0;
      const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(200, rawLimit) : 50;
      const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

      const perms = req.actor!.kind === 'staff' ? req.actor!.permissions : [];
      const hasFullView = perms.includes('finance.view');
      const canPendingOnly = perms.includes('finance.confirm_payment') && status === 'pending';
      const canConfirmedOnly = perms.includes('finance.reverse_payment') && status === 'confirmed';
      if (!hasFullView && !canPendingOnly && !canConfirmedOnly) {
        return res.status(403).json({error: 'ليس لديك الصلاحية الكافية للاطلاع على سجل المدفوعات.'});
      }

      const clauses: string[] = [];
      const params: unknown[] = [];
      if (status) {
        params.push(status);
        clauses.push(`p.status = $${params.length}`);
      }
      if (rawYearId !== null) {
        params.push(rawYearId);
        clauses.push(`p.academic_year_id = $${params.length}`);
      }
      if (rawStudentId !== null) {
        params.push(rawStudentId);
        clauses.push(`p.student_id = $${params.length}`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

      const [countRes, r] = await Promise.all([
        db.query<{cnt: string}>(`SELECT COUNT(*)::text AS cnt FROM payments p ${where}`, params),
        db.query(
          `SELECT p.*, s.full_name AS student_name, s.student_code,
                  COALESCE(sfa.country_code, p.target_country_code, s.registration_country_code) AS registration_country_code,
                  c.name_ar AS country_name, c.name_ar AS target_country_name, s.is_orphan,
                  ay.name AS academic_year_name, u1.full_name AS received_by_name, u2.full_name AS confirmed_by_name
           FROM payments p
           JOIN students s ON s.id = p.student_id
           JOIN academic_years ay ON ay.id = p.academic_year_id
           LEFT JOIN student_fee_accounts sfa ON sfa.id = p.fee_account_id
           LEFT JOIN countries c ON c.code = COALESCE(sfa.country_code, p.target_country_code, s.registration_country_code)
           LEFT JOIN users u1 ON u1.id = p.received_by
           LEFT JOIN users u2 ON u2.id = p.confirmed_by
           ${where}
           ORDER BY p.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, limit, offset],
        ),
      ]);
      const total = Number(countRes.rows[0]?.cnt ?? 0);
      res.json({
        payments: r.rows,
        total,
        limit,
        offset,
        hasMore: offset + r.rows.length < total,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر جلب سجل المدفوعات.'});
    }
  });

  // Record a new payment for an existing fee account OR a draft student's first installment (stays 'pending' until Accountant confirms!)
  router.post('/payments', auth, requirePermission('finance.record_payment'), async (req: AuthenticatedRequest, res) => {
    try {
      const studentId = Number(req.body?.studentId);
      const academicYearId = Number(req.body?.academicYearId);
      const receivedAmount = Number(req.body?.receivedAmount);
      const receivedCurrency = String(req.body?.receivedCurrency ?? '').trim().toUpperCase();
      const paymentMethod = String(req.body?.paymentMethod ?? 'نقداً').trim();
      const referenceNumber = req.body?.referenceNumber ? String(req.body.referenceNumber).trim() : null;
      const rawPaymentDate =
        req.body?.paymentDate !== undefined && req.body?.paymentDate !== null && String(req.body.paymentDate).trim() !== ''
          ? String(req.body.paymentDate).trim()
          : getSchoolLocalDateIso();
      const idempotencyKey = String(req.body?.idempotencyKey ?? '').trim();
      const notes = req.body?.notes ? String(req.body.notes).trim() : null;
      const parsedClassOverride =
        req.body?.classId !== undefined ? parseOptionalPositiveId(req.body.classId) : null;
      if (parsedClassOverride && !parsedClassOverride.ok) {
        return res.status(400).json({error: 'معرف الشعبة/الفصل غير صالح.'});
      }

      if (!Number.isInteger(studentId) || studentId <= 0 || !Number.isInteger(academicYearId) || academicYearId <= 0 || !idempotencyKey || !receivedCurrency) {
        return res.status(400).json({error: 'بيانات الدفعة ومفتاح عدم التكرار مطلوبة.'});
      }
      if (!Number.isFinite(receivedAmount) || receivedAmount <= 0) {
        return res.status(400).json({
          error:
            'يجب أن يكون مبلغ الدفعة أكبر من صفر؛ للحالات المعفاة أو الصفرية يُعتمد الطالب بدون تحصيل عبر المحاسب.',
        });
      }
      if (!isValidIsoDate(rawPaymentDate)) {
        return res.status(400).json({error: 'صيغة تاريخ الدفع غير صالحة (المطلوب YYYY-MM-DD).'});
      }
      const paymentDate = rawPaymentDate;

      const result = await db.transaction(async (tx) => {
        const accRes = await tx.query<{
          id: number;
          currency_code: string;
          fee_plan_id: number;
          status: string;
        }>(
          'SELECT id, currency_code, fee_plan_id, status FROM student_fee_accounts WHERE student_id = $1 AND academic_year_id = $2 FOR UPDATE',
          [studentId, academicYearId],
        );

        if (accRes.rows.length > 0) {
          const acc = accRes.rows[0];
          const stuLock = await tx.query<{id: number; status: string}>(
            'SELECT id, status FROM students WHERE id = $1 FOR UPDATE',
            [studentId],
          );
          if (stuLock.rows.length === 0) {
            throw new RouteError('الطالب غير موجود.', 404);
          }
          if (acc.status === 'archived' || stuLock.rows[0].status === 'archived') {
            throw new RouteError('لا يمكن تسجيل دفعات على حساب مالي أو طالب مؤرشف.', 409);
          }
          if (req.body?.feePlanId !== undefined && req.body?.feePlanId !== null && Number(req.body.feePlanId) !== acc.fee_plan_id) {
            throw new RouteError('لا يمكن تغيير خطة الرسوم المثبتة في الحساب المالي المفتوح.', 400);
          }

          const conv = await resolvePaymentWithDocumentedRate(tx, {
            receivedAmount,
            receivedCurrency,
            accountCurrency: acc.currency_code,
            providedExchangeRate: req.body?.exchangeRate,
          });

          const inserted = await tx.query<{id: number}>(
            `INSERT INTO payments (
              fee_account_id, student_id, academic_year_id, received_amount, received_currency,
              exchange_rate_applied, account_amount, account_currency, payment_method,
              reference_number, payment_date, received_by, idempotency_key,
              is_first_installment, status, notes
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,FALSE,'pending',$14)
            RETURNING *`,
            [
              acc.id,
              studentId,
              academicYearId,
              conv.receivedAmount,
              conv.receivedCurrency,
              conv.exchangeRateApplied,
              conv.accountAmount,
              conv.accountCurrency,
              paymentMethod,
              referenceNumber,
              paymentDate,
              req.actor!.id,
              idempotencyKey,
              notes,
            ],
          );

          await writeAuditLog(tx, {
            actorKind: 'staff',
            actorId: req.actor!.id,
            actorName: req.actor!.fullName,
            action: 'record_pending_payment',
            entityType: 'payments',
            entityId: inserted.rows[0].id,
            after: inserted.rows[0],
          });

          return inserted.rows[0];
        }

        const stuRes = await tx.query<{
          id: number;
          status: string;
          registration_country_code: string;
          is_orphan: boolean;
          draft_academic_year_id: number | null;
          draft_stage_id: number | null;
          draft_grade_id: number | null;
          draft_class_id: number | null;
        }>(
          `SELECT id, status, registration_country_code, is_orphan, draft_academic_year_id,
                  draft_stage_id, draft_grade_id, draft_class_id
           FROM students WHERE id = $1 FOR UPDATE`,
          [studentId],
        );
        if (stuRes.rows.length === 0) {
          throw new RouteError('الطالب غير موجود.', 404);
        }
        const stu = stuRes.rows[0];
        if (stu.status === 'archived') {
          throw new RouteError('لا يمكن تسجيل دفعات على حساب مالي أو طالب مؤرشف.', 409);
        }
        if (stu.status === 'pending_payment') {
          throw new RouteError('يوجد طلب دفع معلق لهذا الطالب بانتظار المراجعة.', 409);
        }
        if (stu.status !== 'draft') {
          throw new RouteError('لا يوجد حساب مالي مفتوح لهذا الطالب في العام المحدد؛ يرجى استخدام مسار التجديد للأعوام الجديدة.', 404);
        }
        if (!stu.draft_stage_id || !stu.draft_grade_id) {
          throw new RouteError('يرجى تحديد المرحلة والصف للطالب المسودة قبل تسجيل الدفعة الأولى.', 400);
        }

        const yearRes = await tx.query<{id: number; is_closed: boolean}>(
          'SELECT id, is_closed FROM academic_years WHERE id = $1',
          [academicYearId],
        );
        if (yearRes.rows.length === 0) {
          throw new RouteError('العام الدراسي المحدد غير موجود.', 404);
        }
        if (yearRes.rows[0].is_closed) {
          throw new RouteError('لا يمكن تسجيل قسط أول في عام دراسي مغلق.', 409);
        }

        const effectiveClassId = parsedClassOverride
          ? parsedClassOverride.value
          : stu.draft_academic_year_id === academicYearId
            ? stu.draft_class_id
            : null;

        await validateAcademicPlacement(tx, {
          academicYearId,
          countryCode: stu.registration_country_code,
          stageId: stu.draft_stage_id,
          gradeId: stu.draft_grade_id,
          classId: effectiveClassId,
        });

        const existingFirst = await tx.query<{id: number}>(
          `SELECT id FROM payments
           WHERE student_id = $1 AND academic_year_id = $2
             AND is_first_installment = TRUE AND status IN ('pending', 'confirmed')
           FOR UPDATE`,
          [studentId, academicYearId],
        );
        if (existingFirst.rows.length > 0) {
          throw new RouteError('يوجد قسط أول معلق أو مؤكد مسبقاً لهذا الطالب في هذا العام الدراسي.', 409);
        }

        const planRes = await tx.query<{
          id: number;
          currency_code: string;
          total_amount: string;
          registration_fee: string;
          is_registration_included: boolean;
          installment_rules_json: InstallmentRule[];
        }>(
          `SELECT * FROM fee_plans
           WHERE academic_year_id = $1 AND country_code = $2 AND is_active = TRUE
           ORDER BY effective_from DESC, id DESC LIMIT 1`,
          [academicYearId, stu.registration_country_code],
        );
        if (planRes.rows.length === 0) {
          throw new RouteError(
            `لا توجد خطة رسوم نشطة لدولة الطالب (${stu.registration_country_code}) في العام المحدد.`,
            400,
          );
        }
        const plan = planRes.rows[0];
        if (req.body?.feePlanId !== undefined && req.body?.feePlanId !== null && Number(req.body.feePlanId) !== plan.id) {
          throw new RouteError('لا يمكن تمرير خطة رسوم غير مطابقة للخطة النشطة المعتمدة للدولة والعام.', 400);
        }

        const terms = computeFeeAccountPlanTerms({
          plan: {
            totalAmount: Number(plan.total_amount),
            registrationFee: Number(plan.registration_fee),
            isRegistrationIncluded: plan.is_registration_included,
            installments: plan.installment_rules_json,
          },
          isOrphanExempt: stu.is_orphan,
          anchorDateIso: paymentDate,
        });

        const conv = await resolvePaymentWithDocumentedRate(tx, {
          receivedAmount,
          receivedCurrency,
          accountCurrency: plan.currency_code,
          providedExchangeRate: req.body?.exchangeRate,
        });
        if (conv.accountAmount < terms.firstRequiredAmount) {
          throw new RouteError(
            `القسط الأول المطلوب لاعتماد الطالب في خطة هذه الدولة هو ${terms.firstRequiredAmount} ${plan.currency_code} على الأقل.`,
            400,
          );
        }

        const inserted = await tx.query<{id: number}>(
          `INSERT INTO payments (
            fee_account_id, fee_plan_id, student_id, academic_year_id,
            target_country_code, target_stage_id, target_grade_id, target_class_id,
            received_amount, received_currency, exchange_rate_applied,
            account_amount, account_currency, payment_method, reference_number,
            payment_date, received_by, idempotency_key, is_first_installment, status, notes
          ) VALUES (NULL,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,TRUE,'pending',$18)
          RETURNING *`,
          [
            plan.id,
            studentId,
            academicYearId,
            stu.registration_country_code,
            stu.draft_stage_id,
            stu.draft_grade_id,
            effectiveClassId,
            conv.receivedAmount,
            conv.receivedCurrency,
            conv.exchangeRateApplied,
            conv.accountAmount,
            conv.accountCurrency,
            paymentMethod,
            referenceNumber,
            paymentDate,
            req.actor!.id,
            idempotencyKey,
            notes,
          ],
        );

        await tx.query(
          `UPDATE students SET status = 'pending_payment', draft_academic_year_id = $1, draft_class_id = $2, updated_at = NOW() WHERE id = $3`,
          [academicYearId, effectiveClassId, studentId],
        );

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'record_pending_payment',
          entityType: 'payments',
          entityId: inserted.rows[0].id,
          after: inserted.rows[0],
        });

        return inserted.rows[0];
      });

      res.status(201).json({payment: result});
    } catch (err) {
      if (err instanceof RouteError || err instanceof ExchangeRateError) {
        return res.status(err.status).json({error: err.message});
      }
      const msg = err instanceof Error ? err.message : 'تعذر تسجيل الدفعة.';
      if (msg.includes('idempotency_key')) {
        return res.status(409).json({error: 'هذه الدفعة مسجلة مسبقاً بنفس مفتاح العملية (منع التكرار).'});
      }
      if (msg.includes('uq_payments_first_installment_active')) {
        return res.status(409).json({error: 'يوجد قسط أول معلق أو مؤكد مسبقاً لهذا الطالب في هذا العام.'});
      }
      const statusCode = (err as {statusCode?: number})?.statusCode ?? 400;
      res.status(statusCode).json({error: msg});
    }
  });

  // Accountant Payment Confirmation (Atomic PostgreSQL RPC + First-Installment Approval & Auto Parent Account Creation!)
  router.post('/payments/:id/confirm', auth, requirePermission('finance.confirm_payment'), async (req: AuthenticatedRequest, res) => {
    try {
      const paymentId = Number(req.params.id);
      if (!Number.isInteger(paymentId) || paymentId <= 0) {
        return res.status(400).json({error: 'معرف الدفعة غير صالح.'});
      }
      const rawDiscount = req.body?.approvedDiscount ?? 0;
      const parsedDiscount = Number(rawDiscount);
      if (!Number.isFinite(parsedDiscount) || parsedDiscount < 0) {
        return res.status(400).json({error: 'قيمة الخصم المعتمد غير صالحة.'});
      }
      const approvedDiscount = roundMoney(parsedDiscount);

      const outcome = await db.transaction(async (tx) => {
        const preCheck = await tx.query<{id: number; status: string}>(
          'SELECT id, status FROM payments WHERE id = $1 FOR UPDATE',
          [paymentId],
        );
        if (preCheck.rows.length === 0) {
          throw Object.assign(new Error('الدفعة غير موجودة.'), {statusCode: 404});
        }
        if (preCheck.rows[0].status !== 'pending') {
          throw Object.assign(new Error(`لا يمكن تأكيد دفعة حالتها الحالية: ${preCheck.rows[0].status}`), {
            statusCode: 409,
          });
        }

        // Call PostgreSQL PL/pgSQL RPC function for atomic lock + receipt generation + status transition
        const rpcRes = await tx.query<{
          payment_id: number;
          receipt_number: string;
          student_id: number;
          new_status: string;
        }>('SELECT * FROM confirm_payment_rpc($1, $2)', [paymentId, req.actor!.id]);
        const confirmed = rpcRes.rows[0];

        const pRes = await tx.query<{
          id: number;
          fee_account_id: number | null;
          student_id: number;
          academic_year_id: number;
          account_amount: string;
          account_currency: string;
          payment_date: string;
          is_first_installment: boolean;
          target_country_code: string | null;
          target_stage_id: number | null;
          target_grade_id: number | null;
          target_class_id: number | null;
          fee_plan_id: number | null;
        }>('SELECT * FROM payments WHERE id = $1', [paymentId]);
        const payment = pRes.rows[0];

        const sRes = await tx.query<{
          id: number;
          student_code: string | null;
          full_name: string;
          status: string;
          registration_country_code: string;
          is_orphan: boolean;
          draft_academic_year_id: number | null;
          draft_stage_id: number | null;
          draft_grade_id: number | null;
          draft_class_id: number | null;
          draft_guardian_name: string | null;
          draft_guardian_phone: string | null;
          draft_guardian_alt_phone: string | null;
          draft_guardian_relation: string | null;
        }>('SELECT * FROM students WHERE id = $1 FOR UPDATE', [payment.student_id]);
        const student = sRes.rows[0];

        let feeAccountId = payment.fee_account_id;
        let studentCode = student.student_code;
        let createdGuardianCredentials: {guardianId: number; phone: string; fullName: string; temporaryPassword: string} | null = null;
        let linkedGuardianId: number | null = null;

        // Lock student fee account row for this (student, year) if it already exists
        const existingAccount = await tx.query<{
          id: number;
          currency_code: string;
          net_total_due: string;
          status: string;
        }>(
          'SELECT id, currency_code, net_total_due::text, status FROM student_fee_accounts WHERE student_id = $1 AND academic_year_id = $2 FOR UPDATE',
          [student.id, payment.academic_year_id],
        );

        if (existingAccount.rows.length === 0) {
          if (!studentCode) {
            const codeRes = await tx.query<{code: string}>('SELECT generate_next_student_code() AS code');
            studentCode = codeRes.rows[0].code;
          }

          const effectiveCountryCode = payment.target_country_code ?? student.registration_country_code;
          const effectiveStageId = payment.target_stage_id ?? student.draft_stage_id;
          const effectiveGradeId = payment.target_grade_id ?? student.draft_grade_id;
          const effectiveClassId =
            payment.target_stage_id !== null ? payment.target_class_id : (payment.target_class_id ?? student.draft_class_id);

          // Apply new placement/country to student master record ONLY upon Accountant confirmation!
          if (payment.target_country_code !== null || payment.target_stage_id !== null) {
            await tx.query(
              `UPDATE students
               SET student_code = $1,
                   status = 'active',
                   registration_country_code = $2,
                   draft_academic_year_id = $3,
                   draft_stage_id = $4,
                   draft_grade_id = $5,
                   draft_class_id = $6,
                   updated_at = NOW()
               WHERE id = $7`,
              [
                studentCode,
                effectiveCountryCode,
                payment.academic_year_id,
                effectiveStageId,
                effectiveGradeId,
                effectiveClassId,
                student.id,
              ],
            );
          } else {
            await tx.query(
              `UPDATE students SET student_code = $1, status = 'active', updated_at = NOW() WHERE id = $2`,
              [studentCode, student.id],
            );
          }

          // Create or update annual enrollment record for the renewed/enrolled year
          if (effectiveStageId && effectiveGradeId) {
            await tx.query(
              `INSERT INTO enrollments (
                student_id, academic_year_id, stage_id, grade_id, class_id, country_code, status
              ) VALUES ($1, $2, $3, $4, $5, $6, 'active')
              ON CONFLICT (student_id, academic_year_id) DO UPDATE SET
                stage_id = EXCLUDED.stage_id,
                grade_id = EXCLUDED.grade_id,
                class_id = EXCLUDED.class_id,
                country_code = EXCLUDED.country_code,
                status = 'active'`,
              [
                student.id,
                payment.academic_year_id,
                effectiveStageId,
                effectiveGradeId,
                effectiveClassId,
                effectiveCountryCode,
              ],
            );
          }

          // Lock immutable fee plan snapshot pinned at submission time (fallback to active plan only for legacy rows)
          const planRes = payment.fee_plan_id
            ? await tx.query<{
                id: number;
                currency_code: string;
                total_amount: string;
                registration_fee: string;
                is_registration_included: boolean;
                installment_rules_json: InstallmentRule[];
              }>('SELECT * FROM fee_plans WHERE id = $1', [payment.fee_plan_id])
            : await tx.query<{
                id: number;
                currency_code: string;
                total_amount: string;
                registration_fee: string;
                is_registration_included: boolean;
                installment_rules_json: InstallmentRule[];
              }>(
                `SELECT * FROM fee_plans
                 WHERE academic_year_id = $1 AND country_code = $2 AND is_active = TRUE
                 ORDER BY effective_from DESC, id DESC LIMIT 1`,
                [payment.academic_year_id, effectiveCountryCode],
              );
          if (planRes.rows.length === 0) {
            throw new Error('لا توجد خطة رسوم نشطة لدولة الطالب في هذا العام الدراسي.');
          }
          const plan = planRes.rows[0];
          if (payment.account_currency !== plan.currency_code) {
            throw new Error(
              `عملة الدفعة (${payment.account_currency}) لا تطابق عملة خطة رسوم الدولة (${plan.currency_code}).`,
            );
          }

          const terms = computeFeeAccountPlanTerms({
            plan: {
              totalAmount: Number(plan.total_amount),
              registrationFee: Number(plan.registration_fee),
              isRegistrationIncluded: plan.is_registration_included,
              installments: plan.installment_rules_json,
            },
            isOrphanExempt: student.is_orphan,
            approvedDiscount,
            anchorDateIso: toIsoDate(payment.payment_date),
          });

          const accIns = await tx.query<{id: number}>(
            `INSERT INTO student_fee_accounts (
              student_id, academic_year_id, fee_plan_id, country_code, currency_code,
              locked_total_amount, locked_registration_fee, is_registration_included,
              is_orphan_exempt, approved_discount, net_total_due, status
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
            [
              student.id,
              payment.academic_year_id,
              plan.id,
              effectiveCountryCode,
              plan.currency_code,
              terms.lockedTotalAmount,
              terms.lockedRegistrationFee,
              plan.is_registration_included,
              student.is_orphan,
              terms.discountApplied,
              terms.netTotalDue,
              Number(payment.account_amount) >= terms.netTotalDue - 0.01 ? 'settled' : 'open',
            ],
          );
          feeAccountId = accIns.rows[0].id;

          for (const inst of terms.schedule) {
            await tx.query(
              `INSERT INTO installments (fee_account_id, installment_number, title, amount_due, due_date)
               VALUES ($1, $2, $3, $4, $5)`,
              [feeAccountId, inst.installmentNumber, inst.title, inst.amountDue, inst.dueDate],
            );
          }

          // Link this payment AND any other unlinked non-rejected payments for the same (student, year, currency)
          await tx.query(
            `UPDATE payments
             SET fee_account_id = $1
             WHERE id = $2
                OR (
                  student_id = $3
                  AND academic_year_id = $4
                  AND fee_account_id IS NULL
                  AND account_currency = $5
                  AND status IN ('pending', 'confirmed', 'reversed')
                )`,
            [feeAccountId, payment.id, student.id, payment.academic_year_id, plan.currency_code],
          );

          // Auto-create or link Guardian Account by primary phone number!
          const gLink = await tx.query<{guardian_id: number}>(
            'SELECT guardian_id FROM student_guardians WHERE student_id = $1 AND is_primary = TRUE',
            [student.id],
          );
          if (gLink.rows.length > 0) {
            linkedGuardianId = gLink.rows[0].guardian_id;
          } else if (student.draft_guardian_phone) {
            const existingG = await tx.query<{id: number; full_name: string; phone: string}>(
              'SELECT id, full_name, phone FROM guardians WHERE phone = $1',
              [student.draft_guardian_phone],
            );
            if (existingG.rows.length > 0) {
              linkedGuardianId = existingG.rows[0].id;
            } else {
              const tempPass = generateTemporaryPassword(10);
              const gIns = await tx.query<{id: number}>(
                `INSERT INTO guardians (
                  full_name, phone, alt_phone, relation, password_hash, must_change_password, is_active
                ) VALUES ($1, $2, $3, $4, $5, TRUE, TRUE) RETURNING id`,
                [
                  student.draft_guardian_name || 'ولي أمر',
                  student.draft_guardian_phone,
                  student.draft_guardian_alt_phone,
                  student.draft_guardian_relation || 'ولي أمر',
                  hashPassword(tempPass),
                ],
              );
              linkedGuardianId = gIns.rows[0].id;
              createdGuardianCredentials = {
                guardianId: linkedGuardianId,
                phone: student.draft_guardian_phone,
                fullName: student.draft_guardian_name || 'ولي أمر',
                temporaryPassword: tempPass, // Returned ONCE! Never logged or stored in plaintext
              };
            }

            await tx.query(
              `INSERT INTO student_guardians (student_id, guardian_id, is_primary)
               VALUES ($1, $2, TRUE) ON CONFLICT DO NOTHING`,
              [student.id, linkedGuardianId],
            );
          }
        } else {
          const acc = existingAccount.rows[0];
          feeAccountId = acc.id;

          if (payment.account_currency !== acc.currency_code) {
            throw new Error(
              `عملة الدفعة (${payment.account_currency}) لا تطابق عملة الحساب المالي المفتوح (${acc.currency_code}).`,
            );
          }
          if (payment.fee_account_id !== null && payment.fee_account_id !== feeAccountId) {
            throw new Error('هذه الدفعة مرتبطة بحساب مالي مختلف عن الحساب المعتمد للعام الدراسي.');
          }

          // ALWAYS link payment.fee_account_id when it was NULL (e.g., pending payments created before account creation!)
          if (payment.fee_account_id === null) {
            await tx.query(
              `UPDATE payments
               SET fee_account_id = $1
               WHERE id = $2
                  OR (
                    student_id = $3
                    AND academic_year_id = $4
                    AND fee_account_id IS NULL
                    AND account_currency = $5
                    AND status IN ('pending', 'confirmed', 'reversed')
                  )`,
              [feeAccountId, payment.id, student.id, payment.academic_year_id, acc.currency_code],
            );
          }

          // Recompute total confirmed paid and sync account status ('settled' / 'open')
          const sumRes = await tx.query<{total_paid: string}>(
            `SELECT COALESCE(SUM(account_amount), 0)::text AS total_paid
             FROM payments
             WHERE fee_account_id = $1 AND status = 'confirmed'`,
            [feeAccountId],
          );
          if (acc.status !== 'archived') {
            const nextAccStatus =
              Number(sumRes.rows[0].total_paid) >= Number(acc.net_total_due) - 0.01 ? 'settled' : 'open';
            await tx.query('UPDATE student_fee_accounts SET status = $1 WHERE id = $2', [nextAccStatus, feeAccountId]);
          }

          const gLink = await tx.query<{guardian_id: number}>(
            'SELECT guardian_id FROM student_guardians WHERE student_id = $1 ORDER BY is_primary DESC, id ASC LIMIT 1',
            [student.id],
          );
          linkedGuardianId = gLink.rows[0]?.guardian_id ?? null;
        }

        if (linkedGuardianId) {
          await tx.query(
            `INSERT INTO notifications (recipient_kind, recipient_id, event_type, title, message)
             VALUES ('guardian', $1, 'payment_confirmed', $2, $3)`,
            [
              linkedGuardianId,
              'تأكيد سداد واعتماد مالي',
              `تم تأكيد دفع مبلغ ${payment.account_amount} ${payment.account_currency} للطالب ${student.full_name} وإصدار الإيصال رقم ${confirmed.receipt_number}.`,
            ],
          );
        }

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'confirm_payment_and_enrollment',
          entityType: 'payments',
          entityId: payment.id,
          after: {
            receiptNumber: confirmed.receipt_number,
            studentCode,
            feeAccountId,
            linkedGuardianId,
            guardianAutoCreated: Boolean(createdGuardianCredentials),
          },
        });

        return {
          paymentId: payment.id,
          receiptNumber: confirmed.receipt_number,
          studentCode,
          feeAccountId,
          guardianCredentials: createdGuardianCredentials,
        };
      });

      res.json(outcome);
    } catch (err) {
      const statusCode = (err as {statusCode?: number})?.statusCode ?? 400;
      const msg = err instanceof Error ? err.message : 'تعذر تأكيد الدفعة.';
      res.status(statusCode).json({error: msg});
    }
  });

  // Accountant Approval Without Collection (for genuine 0-first-required cases: exempt orphans with registration_fee = 0 or 0-first-installment plans)
  // Does NOT create any fake 0-amount payment or 0-value receipt; writes explicit audit log instead.
  router.post('/exempt-approve', auth, requirePermission('finance.confirm_payment'), async (req: AuthenticatedRequest, res) => {
    try {
      const studentId = Number(req.body?.studentId);
      const academicYearId = Number(req.body?.academicYearId);
      const customReason = String(req.body?.reason ?? '').trim();
      const parsedClassOverride =
        req.body?.classId !== undefined ? parseOptionalPositiveId(req.body.classId) : null;
      if (parsedClassOverride && !parsedClassOverride.ok) {
        return res.status(400).json({error: 'معرف الشعبة/الفصل غير صالح.'});
      }
      if (!Number.isInteger(studentId) || studentId <= 0 || !Number.isInteger(academicYearId) || academicYearId <= 0) {
        return res.status(400).json({error: 'معرف الطالب والعام الدراسي مطلوبان.'});
      }
      if (req.body?.approvedDiscount !== undefined && Number(req.body.approvedDiscount) !== 0) {
        return res.status(400).json({
          error: 'لا يُسمح باستخدام خصم إضافي لتصفير القسط الأول في مسار الاعتماد بدون تحصيل.',
        });
      }

      const outcome = await db.transaction(async (tx) => {
        const sRes = await tx.query<{
          id: number;
          student_code: string | null;
          full_name: string;
          status: string;
          registration_country_code: string;
          is_orphan: boolean;
          draft_academic_year_id: number | null;
          draft_stage_id: number | null;
          draft_grade_id: number | null;
          draft_class_id: number | null;
          draft_guardian_name: string | null;
          draft_guardian_phone: string | null;
          draft_guardian_alt_phone: string | null;
          draft_guardian_relation: string | null;
        }>('SELECT * FROM students WHERE id = $1 FOR UPDATE', [studentId]);
        if (sRes.rows.length === 0) {
          throw new RouteError('الطالب غير موجود.', 404);
        }
        const student = sRes.rows[0];

        if (student.status === 'archived') {
          throw new RouteError('لا يمكن اعتماد طالب مؤرشف.', 409);
        }
        if (student.status === 'pending_payment') {
          throw new RouteError('يوجد طلب دفع معلق لهذا الطالب؛ يجب تأكيده أو رفضه أولاً.', 409);
        }
        if (!['draft', 'active', 'withdrawn'].includes(student.status)) {
          throw new RouteError('حالة الطالب الحالية لا تسمح بالاعتماد أو التجديد.', 409);
        }

        const yearRes = await tx.query<{id: number; is_closed: boolean}>(
          'SELECT id, is_closed FROM academic_years WHERE id = $1',
          [academicYearId],
        );
        if (yearRes.rows.length === 0) {
          throw new RouteError('العام الدراسي المحدد غير موجود.', 404);
        }
        if (yearRes.rows[0].is_closed) {
          throw new RouteError('لا يمكن اعتماد أو تجديد طالب في عام دراسي مغلق.', 409);
        }

        const [existingAcc, existingFirstPay] = await Promise.all([
          tx.query<{id: number}>(
            'SELECT id FROM student_fee_accounts WHERE student_id = $1 AND academic_year_id = $2 FOR UPDATE',
            [studentId, academicYearId],
          ),
          tx.query<{id: number}>(
            `SELECT id FROM payments
             WHERE student_id = $1 AND academic_year_id = $2
               AND is_first_installment = TRUE AND status IN ('pending', 'confirmed')
             FOR UPDATE`,
            [studentId, academicYearId],
          ),
        ]);
        if (existingAcc.rows.length > 0 || existingFirstPay.rows.length > 0) {
          throw new RouteError('الطالب لديه حساب رسوم أو دفعة قسط أول مسجلة بالفعل لهذا العام الدراسي.', 409);
        }

        let effectiveCountryCode: string;
        let effectiveStageId: number | null;
        let effectiveGradeId: number | null;
        let effectiveClassId: number | null;

        if (student.status === 'draft') {
          effectiveCountryCode = req.body?.countryCode
            ? String(req.body.countryCode).trim().toUpperCase()
            : student.registration_country_code;
          effectiveStageId =
            req.body?.stageId !== undefined && req.body?.stageId !== null
              ? Number(req.body.stageId)
              : student.draft_stage_id;
          effectiveGradeId =
            req.body?.gradeId !== undefined && req.body?.gradeId !== null
              ? Number(req.body.gradeId)
              : student.draft_grade_id;
          effectiveClassId = parsedClassOverride
            ? parsedClassOverride.value
            : student.draft_academic_year_id === academicYearId
              ? student.draft_class_id
              : null;
          if (!effectiveStageId || !effectiveGradeId) {
            throw new RouteError('يرجى تحديد المرحلة والصف للطالب المسودة قبل الاعتماد.', 400);
          }
        } else {
          const priorEnrollment = await tx.query<{id: number}>(
            'SELECT id FROM enrollments WHERE student_id = $1 LIMIT 1',
            [studentId],
          );
          if (priorEnrollment.rows.length === 0) {
            throw new RouteError('لا يوجد قيد أكاديمي سابق معتمد لهذا الطالب يؤهله للتجديد.', 409);
          }
          effectiveCountryCode = req.body?.countryCode
            ? String(req.body.countryCode).trim().toUpperCase()
            : student.registration_country_code;
          effectiveStageId = Number(req.body?.stageId);
          effectiveGradeId = Number(req.body?.gradeId);
          effectiveClassId = parsedClassOverride ? parsedClassOverride.value : null;
          if (!Number.isInteger(effectiveStageId) || effectiveStageId <= 0 || !Number.isInteger(effectiveGradeId) || effectiveGradeId <= 0) {
            throw new RouteError('يجب تحديد المرحلة والصف لتجديد قيد الطالب في العام الجديد.', 400);
          }
        }

        await validateAcademicPlacement(tx, {
          academicYearId,
          countryCode: effectiveCountryCode,
          stageId: effectiveStageId,
          gradeId: effectiveGradeId,
          classId: effectiveClassId,
        });

        const planRes = await tx.query<{
          id: number;
          currency_code: string;
          total_amount: string;
          registration_fee: string;
          is_registration_included: boolean;
          installment_rules_json: InstallmentRule[];
        }>(
          `SELECT * FROM fee_plans
           WHERE academic_year_id = $1 AND country_code = $2 AND is_active = TRUE
           ORDER BY effective_from DESC, id DESC LIMIT 1`,
          [academicYearId, effectiveCountryCode],
        );
        if (planRes.rows.length === 0) {
          throw new RouteError(
            `لا توجد خطة رسوم نشطة لدولة الطالب (${effectiveCountryCode}) في العام المحدد.`,
            400,
          );
        }
        const plan = planRes.rows[0];
        if (req.body?.feePlanId !== undefined && req.body?.feePlanId !== null && Number(req.body.feePlanId) !== plan.id) {
          throw new RouteError('لا يمكن تمرير خطة رسوم غير مطابقة للخطة النشطة المعتمدة للدولة والعام.', 400);
        }

        const todayIso = getSchoolLocalDateIso();
        const terms = computeFeeAccountPlanTerms({
          plan: {
            totalAmount: Number(plan.total_amount),
            registrationFee: Number(plan.registration_fee),
            isRegistrationIncluded: plan.is_registration_included,
            installments: plan.installment_rules_json,
          },
          isOrphanExempt: student.is_orphan,
          approvedDiscount: 0,
          anchorDateIso: todayIso,
        });

        if (terms.firstRequiredAmount > 0) {
          throw new RouteError(
            `لا يمكن اعتماد الطالب بدون تحصيل مالي لأن القسط الأول المطلوب في الخطة هو ${terms.firstRequiredAmount} ${plan.currency_code}.`,
            400,
          );
        }

        if (!student.is_orphan && customReason.length < 3) {
          throw new RouteError(
            'يجب ذكر سبب واضح للاعتماد بدون تحصيل في الخطط الصفرية لغير الأيتام (3 أحرف على الأقل).',
            400,
          );
        }

        const approvalReason = student.is_orphan
          ? customReason.length >= 3
            ? `إعفاء يتيم (القسط الأول/رسوم التسجيل = 0): ${customReason}`
            : 'اعتماد تسجيل طالب يتيم معفى وفق خطة الرسوم المعتمدة (رسوم التسجيل = 0)'
          : customReason;

        let studentCode = student.student_code;
        if (!studentCode) {
          const codeRes = await tx.query<{code: string}>('SELECT generate_next_student_code() AS code');
          studentCode = codeRes.rows[0].code;
        }

        await tx.query(
          `UPDATE students
           SET student_code = $1,
               status = 'active',
               registration_country_code = $2,
               draft_academic_year_id = $3,
               draft_stage_id = $4,
               draft_grade_id = $5,
               draft_class_id = $6,
               updated_at = NOW()
           WHERE id = $7`,
          [
            studentCode,
            effectiveCountryCode,
            academicYearId,
            effectiveStageId,
            effectiveGradeId,
            effectiveClassId,
            student.id,
          ],
        );

        await tx.query(
          `INSERT INTO enrollments (
            student_id, academic_year_id, stage_id, grade_id, class_id, country_code, status
          ) VALUES ($1, $2, $3, $4, $5, $6, 'active')
          ON CONFLICT (student_id, academic_year_id) DO UPDATE SET
            stage_id = EXCLUDED.stage_id,
            grade_id = EXCLUDED.grade_id,
            class_id = EXCLUDED.class_id,
            country_code = EXCLUDED.country_code,
            status = 'active'`,
          [student.id, academicYearId, effectiveStageId, effectiveGradeId, effectiveClassId, effectiveCountryCode],
        );

        const accountStatus = terms.netTotalDue <= 0.01 ? 'settled' : 'open';
        const accIns = await tx.query<{id: number}>(
          `INSERT INTO student_fee_accounts (
            student_id, academic_year_id, fee_plan_id, country_code, currency_code,
            locked_total_amount, locked_registration_fee, is_registration_included,
            is_orphan_exempt, approved_discount, net_total_due, status
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [
            student.id,
            academicYearId,
            plan.id,
            effectiveCountryCode,
            plan.currency_code,
            terms.lockedTotalAmount,
            terms.lockedRegistrationFee,
            plan.is_registration_included,
            student.is_orphan,
            terms.discountApplied,
            terms.netTotalDue,
            accountStatus,
          ],
        );
        const feeAccountId = accIns.rows[0].id;

        for (const inst of terms.schedule) {
          await tx.query(
            `INSERT INTO installments (fee_account_id, installment_number, title, amount_due, due_date)
             VALUES ($1, $2, $3, $4, $5)`,
            [feeAccountId, inst.installmentNumber, inst.title, inst.amountDue, inst.dueDate],
          );
        }

        let createdGuardianCredentials: {guardianId: number; phone: string; fullName: string; temporaryPassword: string} | null = null;
        let linkedGuardianId: number | null = null;
        const gLink = await tx.query<{guardian_id: number}>(
          'SELECT guardian_id FROM student_guardians WHERE student_id = $1 AND is_primary = TRUE',
          [student.id],
        );
        if (gLink.rows.length > 0) {
          linkedGuardianId = gLink.rows[0].guardian_id;
        } else if (student.draft_guardian_phone) {
          const existingG = await tx.query<{id: number; full_name: string; phone: string}>(
            'SELECT id, full_name, phone FROM guardians WHERE phone = $1',
            [student.draft_guardian_phone],
          );
          if (existingG.rows.length > 0) {
            linkedGuardianId = existingG.rows[0].id;
          } else {
            const tempPass = generateTemporaryPassword(10);
            const gIns = await tx.query<{id: number}>(
              `INSERT INTO guardians (
                full_name, phone, alt_phone, relation, password_hash, must_change_password, is_active
              ) VALUES ($1, $2, $3, $4, $5, TRUE, TRUE) RETURNING id`,
              [
                student.draft_guardian_name || 'ولي أمر',
                student.draft_guardian_phone,
                student.draft_guardian_alt_phone,
                student.draft_guardian_relation || 'ولي أمر',
                hashPassword(tempPass),
              ],
            );
            linkedGuardianId = gIns.rows[0].id;
            createdGuardianCredentials = {
              guardianId: linkedGuardianId,
              phone: student.draft_guardian_phone,
              fullName: student.draft_guardian_name || 'ولي أمر',
              temporaryPassword: tempPass,
            };
          }

          await tx.query(
            `INSERT INTO student_guardians (student_id, guardian_id, is_primary)
             VALUES ($1, $2, TRUE) ON CONFLICT DO NOTHING`,
            [student.id, linkedGuardianId],
          );
        }

        if (linkedGuardianId) {
          await tx.query(
            `INSERT INTO notifications (recipient_kind, recipient_id, event_type, title, message)
             VALUES ('guardian', $1, 'payment_confirmed', $2, $3)`,
            [
              linkedGuardianId,
              'اعتماد التسجيل دون تحصيل',
              `تم اعتماد قيد الطالب ${student.full_name} دون تحصيل مالي (${approvalReason}).`,
            ],
          );
        }

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'approve_student_without_collection',
          entityType: 'students',
          entityId: student.id,
          after: {
            academicYearId,
            feePlanId: plan.id,
            feeAccountId,
            studentCode,
            accountStatus,
            isOrphanExempt: student.is_orphan,
            exemptionType: student.is_orphan ? 'orphan_exemption' : 'zero_first_installment_plan',
            firstRequiredAmount: 0,
            netTotalDue: terms.netTotalDue,
            approvalReason,
            paymentCreated: false,
            receiptIssued: false,
            linkedGuardianId,
            guardianAutoCreated: Boolean(createdGuardianCredentials),
          },
        });

        return {
          ok: true,
          studentId: student.id,
          studentCode,
          studentStatus: 'active',
          feeAccountId,
          accountStatus,
          netTotalDue: terms.netTotalDue,
          paymentCreated: false,
          receiptIssued: false,
          approvalReason,
          guardianCredentials: createdGuardianCredentials,
        };
      });

      res.json(outcome);
    } catch (err) {
      if (err instanceof RouteError) {
        return res.status(err.status).json({error: err.message});
      }
      const statusCode = (err as {statusCode?: number})?.statusCode ?? 400;
      const msg = err instanceof Error ? err.message : 'تعذر اعتماد الطالب بدون تحصيل.';
      res.status(statusCode).json({error: msg});
    }
  });

  // Reject/Cancel a Pending Payment (Accountant review — preserves record as 'rejected', releases pending 1st installment lock, reverts pre-enrollment pending student to 'draft')
  router.post('/payments/:id/reject', auth, requirePermission('finance.confirm_payment'), async (req: AuthenticatedRequest, res) => {
    try {
      const paymentId = Number(req.params.id);
      if (!Number.isInteger(paymentId) || paymentId <= 0) {
        return res.status(400).json({error: 'معرف الدفعة غير صالح.'});
      }
      const reason = String(req.body?.reason ?? '').trim();
      if (reason.length < 3) {
        return res.status(400).json({error: 'يجب ذكر سبب واضح لرفض الدفعة المعلقة (3 أحرف على الأقل).'});
      }

      const outcome = await db.transaction(async (tx) => {
        const pRes = await tx.query<{
          id: number;
          student_id: number;
          academic_year_id: number;
          status: string;
          is_first_installment: boolean;
          notes: string | null;
        }>('SELECT id, student_id, academic_year_id, status, is_first_installment, notes FROM payments WHERE id = $1 FOR UPDATE', [
          paymentId,
        ]);
        if (pRes.rows.length === 0) {
          throw Object.assign(new Error('الدفعة غير موجودة.'), {statusCode: 404});
        }
        const payment = pRes.rows[0];
        if (payment.status !== 'pending') {
          throw Object.assign(new Error(`لا يمكن رفض دفعة حالتها الحالية: ${payment.status}`), {statusCode: 409});
        }

        const updatedNotes = payment.notes ? `${payment.notes} | سبب الرفض: ${reason}` : `سبب الرفض: ${reason}`;
        await tx.query(
          `UPDATE payments
           SET status = 'rejected', confirmed_by = $1, confirmed_at = NOW(), notes = $2
           WHERE id = $3`,
          [req.actor!.id, updatedNotes, paymentId],
        );

        let revertedStudentStatus: string | null = null;
        if (payment.is_first_installment) {
          const sRes = await tx.query<{id: number; status: string}>(
            'SELECT id, status FROM students WHERE id = $1 FOR UPDATE',
            [payment.student_id],
          );
          if (sRes.rows.length > 0 && sRes.rows[0].status === 'pending_payment') {
            const [enrCnt, accCnt] = await Promise.all([
              tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM enrollments WHERE student_id = $1', [
                payment.student_id,
              ]),
              tx.query<{cnt: string}>('SELECT COUNT(*)::text AS cnt FROM student_fee_accounts WHERE student_id = $1', [
                payment.student_id,
              ]),
            ]);
            if (Number(enrCnt.rows[0].cnt) === 0 && Number(accCnt.rows[0].cnt) === 0) {
              await tx.query("UPDATE students SET status = 'draft', updated_at = NOW() WHERE id = $1", [
                payment.student_id,
              ]);
              revertedStudentStatus = 'draft';
            }
          }
        }

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'reject_pending_payment',
          entityType: 'payments',
          entityId: paymentId,
          after: {
            studentId: payment.student_id,
            academicYearId: payment.academic_year_id,
            reason,
            revertedStudentStatus,
          },
        });

        return {ok: true, paymentId, status: 'rejected', revertedStudentStatus};
      });

      res.json(outcome);
    } catch (err) {
      const statusCode = (err as {statusCode?: number})?.statusCode ?? 400;
      res.status(statusCode).json({error: err instanceof Error ? err.message : 'تعذر رفض الدفعة المعلقة.'});
    }
  });

  // Reverse a Confirmed Payment (never delete!)
  router.post('/payments/:id/reverse', auth, requirePermission('finance.reverse_payment'), async (req: AuthenticatedRequest, res) => {
    try {
      const paymentId = Number(req.params.id);
      if (!Number.isInteger(paymentId) || paymentId <= 0) {
        return res.status(400).json({error: 'معرف الدفعة غير صالح.'});
      }
      const reason = String(req.body?.reason ?? '').trim();
      const outcome = await db.transaction(async (tx) => {
        const preCheck = await tx.query<{id: number; status: string; fee_account_id: number | null}>(
          'SELECT id, status, fee_account_id FROM payments WHERE id = $1 FOR UPDATE',
          [paymentId],
        );
        if (preCheck.rows.length === 0) {
          throw Object.assign(new Error('الدفعة غير موجودة.'), {statusCode: 404});
        }
        if (preCheck.rows[0].status !== 'confirmed') {
          throw Object.assign(new Error('يمكن عكس الدفعات المؤكدة فقط.'), {statusCode: 409});
        }

        const rpc = await tx.query<{rev_id: number}>(
          'SELECT reverse_payment_rpc($1, $2, $3) AS rev_id',
          [paymentId, req.actor!.id, reason],
        );
        let accountStatus: string | null = null;
        if (preCheck.rows[0].fee_account_id !== null) {
          const accAfter = await tx.query<{status: string}>(
            'SELECT status FROM student_fee_accounts WHERE id = $1',
            [preCheck.rows[0].fee_account_id],
          );
          accountStatus = accAfter.rows[0]?.status ?? null;
        }
        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: req.actor!.id,
          actorName: req.actor!.fullName,
          action: 'reverse_payment',
          entityType: 'payments',
          entityId: paymentId,
          after: {reversalId: rpc.rows[0].rev_id, reason, accountStatus},
        });
        return {reversalId: rpc.rows[0].rev_id, accountStatus};
      });
      res.json({ok: true, ...outcome});
    } catch (err) {
      const statusCode = (err as {statusCode?: number})?.statusCode ?? 400;
      res.status(statusCode).json({error: err instanceof Error ? err.message : 'تعذر عكس القيد.'});
    }
  });

  // Printable Receipt Data
  router.get('/receipts/:receiptNumber', auth, requirePasswordChanged, async (req: AuthenticatedRequest, res) => {
    try {
      if (req.actor!.kind === 'staff') {
        const canViewReceipts = ['finance.view', 'finance.confirm_payment', 'finance.record_payment', 'reports.view'].some(
          (p) => req.actor!.permissions.includes(p as never),
        );
        if (!canViewReceipts) {
          return res.status(403).json({error: 'ليس لديك الصلاحية الكافية للاطلاع على الإيصالات المالية.'});
        }
      }

      const receiptNumber = String(req.params.receiptNumber).trim();
      const r = await db.query(
        `SELECT p.*, s.full_name AS student_name, s.student_code,
                COALESCE(sfa.country_code, p.target_country_code, s.registration_country_code) AS registration_country_code,
                COALESCE(sfa.country_code, p.target_country_code, s.registration_country_code) AS country_code,
                c.name_ar AS country_name, ay.name AS academic_year_name,
                u1.full_name AS received_by_name, u2.full_name AS confirmed_by_name,
                sfa.net_total_due, sfa.currency_code AS account_currency_code
         FROM payments p
         JOIN students s ON s.id = p.student_id
         JOIN academic_years ay ON ay.id = p.academic_year_id
         LEFT JOIN student_fee_accounts sfa ON sfa.id = p.fee_account_id
         JOIN countries c ON c.code = COALESCE(sfa.country_code, p.target_country_code, s.registration_country_code)
         LEFT JOIN users u1 ON u1.id = p.received_by
         LEFT JOIN users u2 ON u2.id = p.confirmed_by
         WHERE p.receipt_number = $1`,
        [receiptNumber],
      );
      if (r.rows.length === 0) return res.status(404).json({error: 'الإيصال غير موجود.'});
      const row = r.rows[0];

      // Enforce ownership if guardian
      if (req.actor!.kind === 'guardian') {
        const own = await db.query(
          'SELECT id FROM student_guardians WHERE guardian_id = $1 AND student_id = $2',
          [req.actor!.id, row.student_id],
        );
        if (own.rows.length === 0) return res.status(403).json({error: 'غير مصرح بالوصول إلى هذا الإيصال.'});
      }

      res.json({receipt: row});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر عرض الإيصال.'});
    }
  });

  // Student Account Reconciled Statement
  router.get('/accounts/:studentId', auth, requirePermission('finance.view'), async (req, res) => {
    try {
      const studentId = Number(req.params.studentId);
      if (!Number.isInteger(studentId) || studentId <= 0) {
        return res.status(400).json({error: 'معرف الطالب غير صالح.'});
      }
      const accounts = await db.query(
        `SELECT sfa.*, ay.name AS academic_year_name, c.name_ar AS country_name
         FROM student_fee_accounts sfa
         JOIN academic_years ay ON ay.id = sfa.academic_year_id
         JOIN countries c ON c.code = sfa.country_code
         WHERE sfa.student_id = $1 ORDER BY ay.start_date DESC`,
        [studentId],
      );
      const result = [];
      for (const acc of accounts.rows) {
        const [insts, pays] = await Promise.all([
          db.query<{id: number; installment_number: number; title: string; amount_due: string; due_date: string}>(
            'SELECT id, installment_number, title, amount_due::text, due_date::text FROM installments WHERE fee_account_id = $1',
            [acc.id],
          ),
          db.query<{account_amount: string; status: 'pending' | 'confirmed' | 'reversed' | 'rejected'}>(
            'SELECT account_amount::text, status FROM payments WHERE fee_account_id = $1',
            [acc.id],
          ),
        ]);
        const summary = reconcileAccountSummary({
          netTotalDue: Number(acc.net_total_due),
          installments: insts.rows.map((i) => ({
            id: i.id,
            installmentNumber: i.installment_number,
            title: i.title,
            amountDue: Number(i.amount_due),
            dueDate: toIsoDate(i.due_date),
          })),
          payments: pays.rows.map((p) => ({
            amountAccountCurrency: Number(p.account_amount),
            status: p.status,
          })),
        });
        result.push({account: acc, summary});
      }
      res.json({accounts: result});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تحميل كشف الحساب.'});
    }
  });

  // Expenses & Categories
  router.get('/expenses', auth, requirePermission('finance.expenses'), async (_req, res) => {
    try {
      const [cats, exps] = await Promise.all([
        db.query('SELECT * FROM expense_categories ORDER BY id ASC'),
        db.query(
          `SELECT e.*, ec.name_ar AS category_name, ay.name AS academic_year_name, u.full_name AS recorded_by_name
           FROM expenses e
           JOIN expense_categories ec ON ec.id = e.category_id
           JOIN academic_years ay ON ay.id = e.academic_year_id
           LEFT JOIN users u ON u.id = e.recorded_by
           ORDER BY e.expense_date DESC, e.id DESC LIMIT 200`,
        ),
      ]);
      res.json({categories: cats.rows, expenses: exps.rows});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر جلب المصروفات.'});
    }
  });

  router.post('/expenses', auth, requirePermission('finance.expenses'), async (req: AuthenticatedRequest, res) => {
    try {
      const academicYearId = Number(req.body?.academicYearId);
      const categoryId = Number(req.body?.categoryId);
      const description = String(req.body?.description ?? '').trim();
      const amount = Number(req.body?.amount);
      const currencyCode = String(req.body?.currencyCode ?? 'SDG').trim().toUpperCase();
      const expenseDate =
        req.body?.expenseDate !== undefined && req.body?.expenseDate !== null && String(req.body.expenseDate).trim() !== ''
          ? String(req.body.expenseDate).trim()
          : getSchoolLocalDateIso();
      const paymentMethod = String(req.body?.paymentMethod ?? 'نقداً').trim();
      const responsibleName = String(req.body?.responsibleName ?? req.actor!.fullName).trim();

      if (!academicYearId || !categoryId || description.length < 3 || !Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({error: 'يرجى إدخال تفاصيل المصروف ومبلغه الصحيح.'});
      }
      if (!/^[A-Z]{3}$/.test(currencyCode)) {
        return res.status(400).json({error: 'رمز عملة المصروف يجب أن يتكون من 3 أحرف دولية (مثل SDG أو SAR).'});
      }
      if (!isValidIsoDate(expenseDate)) {
        return res.status(400).json({error: 'صيغة تاريخ المصروف غير صالحة (المطلوب YYYY-MM-DD).'});
      }

      const inserted = await db.query<{id: number}>(
        `INSERT INTO expenses (
          academic_year_id, category_id, description, amount, currency_code,
          expense_date, payment_method, responsible_name, status, recorded_by
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'approved',$9) RETURNING *`,
        [academicYearId, categoryId, description, amount, currencyCode, expenseDate, paymentMethod, responsibleName, req.actor!.id],
      );

      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: req.actor!.id,
        actorName: req.actor!.fullName,
        action: 'record_expense',
        entityType: 'expenses',
        entityId: inserted.rows[0].id,
        after: inserted.rows[0],
      });

      res.status(201).json({expense: inserted.rows[0]});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تسجيل المصروف.'});
    }
  });

  router.post('/expense-categories', auth, requirePermission('finance.expenses'), async (req, res) => {
    try {
      const nameAr = String(req.body?.nameAr ?? '').trim();
      if (nameAr.length < 2) return res.status(400).json({error: 'اسم التصنيف مطلوب.'});
      const inserted = await db.query(
        'INSERT INTO expense_categories (name_ar, is_active) VALUES ($1, TRUE) RETURNING *',
        [nameAr],
      );
      res.status(201).json({category: inserted.rows[0]});
    } catch {
      res.status(409).json({error: 'تصنيف المصروف موجود مسبقاً.'});
    }
  });

  return router;
}
