import type {DbClient} from '../db/client.ts';

export interface RateLimitRule {
  /** عدد المحاولات المسموح بها داخل النافذة الزمنية قبل الإيقاف المؤقت. */
  max: number;
  /** طول النافذة الزمنية بالثواني. */
  windowSeconds: number;
}

export interface RateLimitStatus {
  blocked: boolean;
  retryAfterSeconds: number;
}

/**
 * يقرأ حالة العدّاد دون زيادته. يعتمد على جدول security_rate_limits الموجود أصلاً.
 * الإيقاف المؤقت يسري عندما يبلغ العدّاد الحد الأقصى داخل النافذة الزمنية الحالية.
 */
export async function peekRateLimit(db: DbClient, scopeKey: string, rule: RateLimitRule): Promise<RateLimitStatus> {
  const r = await db.query<{failed_attempts: number; retry_after: number}>(
    `SELECT failed_attempts,
            CEIL(EXTRACT(EPOCH FROM (window_started_at + ($2::int * INTERVAL '1 second') - NOW())))::int AS retry_after
     FROM security_rate_limits
     WHERE scope_key = $1`,
    [scopeKey, rule.windowSeconds],
  );
  const row = r.rows[0];
  if (!row || Number(row.retry_after) <= 0 || Number(row.failed_attempts) < rule.max) {
    return {blocked: false, retryAfterSeconds: 0};
  }
  return {blocked: true, retryAfterSeconds: Number(row.retry_after)};
}

/**
 * يسجّل محاولة واحدة بعملية ذرية واحدة (آمنة مع الطلبات المتزامنة).
 * إذا انتهت النافذة الزمنية السابقة يبدأ عدّ جديد من 1.
 */
export async function recordRateLimitHit(db: DbClient, scopeKey: string, rule: RateLimitRule): Promise<void> {
  await db.query(
    `INSERT INTO security_rate_limits (scope_key, failed_attempts, window_started_at, updated_at)
     VALUES ($1, 1, NOW(), NOW())
     ON CONFLICT (scope_key) DO UPDATE SET
       failed_attempts = CASE
         WHEN security_rate_limits.window_started_at + ($2::int * INTERVAL '1 second') <= NOW() THEN 1
         ELSE security_rate_limits.failed_attempts + 1
       END,
       window_started_at = CASE
         WHEN security_rate_limits.window_started_at + ($2::int * INTERVAL '1 second') <= NOW() THEN NOW()
         ELSE security_rate_limits.window_started_at
       END,
       updated_at = NOW()`,
    [scopeKey, rule.windowSeconds],
  );
}
