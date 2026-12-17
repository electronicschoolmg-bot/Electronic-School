import type {NextFunction, Request, Response} from 'express';
import {DEFAULT_ROLE_PERMISSIONS, type PermissionKey, type SessionActor, type UserRole} from '../../shared/types.ts';
import type {DbClient} from '../db/client.ts';
import {verifySessionToken} from '../lib/crypto.ts';
import {getSchoolLocalDateIso} from '../lib/finance.ts';

export interface AuthenticatedRequest extends Request {
  actor?: SessionActor;
  sessionId?: string;
}

export interface UsageMetrics {
  startedAt: string;
  totalRequests: number;
  estimatedEgressBytes: number;
  dailyActiveActors: Map<string, Set<string>>;
}

export function createUsageMetrics(): UsageMetrics {
  return {
    startedAt: new Date().toISOString(),
    totalRequests: 0,
    estimatedEgressBytes: 0,
    dailyActiveActors: new Map(),
  };
}

export function usageMetricsMiddleware(metrics: UsageMetrics) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api/')) {
      metrics.totalRequests += 1;
      const origJson = res.json.bind(res);
      res.json = (body: unknown) => {
        try {
          const bytes = Buffer.byteLength(JSON.stringify(body) ?? '', 'utf8');
          metrics.estimatedEgressBytes += bytes;
        } catch {
          // ignore serialization edge cases
        }
        return origJson(body);
      };
    }
    next();
  };
}

export async function writeAuditLog(
  db: DbClient,
  entry: {
    actorKind: string;
    actorId?: number | null;
    actorName: string;
    action: string;
    entityType: string;
    entityId?: string | number | null;
    before?: unknown;
    after?: unknown;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (
      actor_kind, actor_id, actor_name, action, entity_type, entity_id, before_json, after_json
    ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
    [
      entry.actorKind,
      entry.actorId ?? null,
      entry.actorName,
      entry.action,
      entry.entityType,
      entry.entityId !== undefined && entry.entityId !== null ? String(entry.entityId) : null,
      entry.before !== undefined ? JSON.stringify(entry.before) : null,
      entry.after !== undefined ? JSON.stringify(entry.after) : null,
    ],
  );
}

export function resolveEffectivePermissions(role: UserRole, customPermissions: unknown): PermissionKey[] {
  if (role === 'super_admin') {
    return DEFAULT_ROLE_PERMISSIONS.super_admin;
  }
  if (role === 'admin_employee' && Array.isArray(customPermissions) && customPermissions.length > 0) {
    return customPermissions as PermissionKey[];
  }
  return DEFAULT_ROLE_PERMISSIONS[role] ?? [];
}

export function requireAuth(db: DbClient, metrics?: UsageMetrics) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const header = req.headers.authorization;
      if (!header || !header.startsWith('Bearer ')) {
        return res.status(401).json({error: 'يلزم تسجيل الدخول للوصول إلى هذا المورد.'});
      }
      const token = header.slice('Bearer '.length).trim();
      const payload = verifySessionToken(token);
      if (!payload) {
        return res.status(401).json({error: 'انتهت صلاحية الجلسة أو الرمز غير صالح.'});
      }

      const sessRes = await db.query<{id: string; expires_at: string}>(
        'SELECT id, expires_at::text FROM sessions WHERE id = $1 AND account_kind = $2 AND account_id = $3',
        [payload.sid, payload.kind, payload.uid],
      );
      if (sessRes.rows.length === 0 || new Date(sessRes.rows[0].expires_at).getTime() < Date.now()) {
        return res.status(401).json({error: 'الجلسة منتهية أو تم تسجيل الخروج منها.'});
      }

      if (payload.kind === 'staff') {
        const userRes = await db.query<{
          id: number;
          email: string;
          full_name: string;
          role: UserRole;
          permissions_json: unknown;
          is_active: boolean;
          must_change_password: boolean;
          totp_enabled: boolean;
        }>(
          `SELECT id, email, full_name, role, permissions_json, is_active, must_change_password, totp_enabled
           FROM users WHERE id = $1`,
          [payload.uid],
        );
        if (userRes.rows.length === 0 || !userRes.rows[0].is_active) {
          return res.status(403).json({error: 'الحساب غير نشط أو تم تعطيله.'});
        }
        const u = userRes.rows[0];
        req.actor = {
          kind: 'staff',
          id: u.id,
          email: u.email,
          fullName: u.full_name,
          role: u.role,
          permissions: resolveEffectivePermissions(u.role, u.permissions_json),
          mustChangePassword: u.must_change_password,
          totpEnabled: u.totp_enabled,
          dbMode: process.env.DATABASE_URI?.trim() ? 'external' : 'embedded',
        };
      } else {
        const gRes = await db.query<{
          id: number;
          phone: string;
          full_name: string;
          is_active: boolean;
          must_change_password: boolean;
        }>(
          'SELECT id, phone, full_name, is_active, must_change_password FROM guardians WHERE id = $1',
          [payload.uid],
        );
        if (gRes.rows.length === 0 || !gRes.rows[0].is_active) {
          return res.status(403).json({error: 'حساب ولي الأمر غير نشط.'});
        }
        const g = gRes.rows[0];
        req.actor = {
          kind: 'guardian',
          id: g.id,
          phone: g.phone,
          fullName: g.full_name,
          permissions: [],
          mustChangePassword: g.must_change_password,
          totpEnabled: false,
        };
      }

      req.sessionId = payload.sid;
      if (metrics && req.actor) {
        const today = getSchoolLocalDateIso();
        if (!metrics.dailyActiveActors.has(today)) {
          metrics.dailyActiveActors.set(today, new Set());
        }
        metrics.dailyActiveActors.get(today)!.add(`${req.actor.kind}:${req.actor.id}`);
      }
      next();
    } catch (err) {
      console.error('Auth middleware error:', err);
      res.status(500).json({error: 'خطأ في التحقق من الجلسة.'});
    }
  };
}

export function requirePasswordChanged(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.actor) {
    return res.status(401).json({error: 'يلزم تسجيل الدخول للوصول إلى هذا المورد.'});
  }
  if (req.actor.mustChangePassword) {
    return res.status(403).json({error: 'يجب تغيير كلمة المرور المؤقتة أولاً قبل متابعة العمل.'});
  }
  next();
}

export function requireStaff(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.actor || req.actor.kind !== 'staff') {
    return res.status(403).json({error: 'هذه العملية مخصصة لموظفي الإدارة فقط.'});
  }
  if (req.actor.mustChangePassword) {
    return res.status(403).json({error: 'يجب تغيير كلمة المرور المؤقتة أولاً قبل متابعة العمل.'});
  }
  next();
}

export function requireGuardian(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.actor || req.actor.kind !== 'guardian') {
    return res.status(403).json({error: 'هذه البوابة مخصصة لأولياء الأمور فقط.'});
  }
  if (req.actor.mustChangePassword) {
    return res.status(403).json({error: 'يجب تغيير كلمة المرور المؤقتة عند أول دخول.'});
  }
  next();
}

export function requirePermission(permission: PermissionKey) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.actor || req.actor.kind !== 'staff') {
      return res.status(403).json({error: 'غير مصرح بالوصول.'});
    }
    if (req.actor.mustChangePassword) {
      return res.status(403).json({error: 'يجب تغيير كلمة المرور أولاً.'});
    }
    if (!req.actor.permissions.includes(permission)) {
      return res.status(403).json({error: 'ليس لديك الصلاحية الكافية لتنفيذ هذا الإجراء.'});
    }
    next();
  };
}

export function requireAnyPermission(permissions: PermissionKey[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.actor || req.actor.kind !== 'staff') {
      return res.status(403).json({error: 'غير مصرح بالوصول.'});
    }
    if (req.actor.mustChangePassword) {
      return res.status(403).json({error: 'يجب تغيير كلمة المرور أولاً.'});
    }
    if (!permissions.some((p) => req.actor!.permissions.includes(p))) {
      return res.status(403).json({error: 'ليس لديك الصلاحية الكافية لتنفيذ هذا الإجراء.'});
    }
    next();
  };
}

export async function assertGuardianOwnsStudent(
  db: DbClient,
  guardianId: number,
  studentId: number,
): Promise<boolean> {
  const res = await db.query<{id: number}>(
    'SELECT id FROM student_guardians WHERE guardian_id = $1 AND student_id = $2',
    [guardianId, studentId],
  );
  return res.rows.length > 0;
}
