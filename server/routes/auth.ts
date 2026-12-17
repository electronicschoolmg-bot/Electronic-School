import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {type Request, type Response, Router} from 'express';
import QRCode from 'qrcode';
import {DEFAULT_ROLE_PERMISSIONS, type UserRole} from '../../shared/types.ts';
import type {DbClient} from '../db/client.ts';
import {
  buildOtpAuthUri,
  generateTotpSecret,
  hashPassword,
  sha256Hex,
  signSessionToken,
  timingSafeEqualHex,
  validateBootstrapTokenStrength,
  verifyPassword,
  verifyTotpCode,
} from '../lib/crypto.ts';
import {
  type AuthenticatedRequest,
  requireAuth,
  requireStaff,
  resolveEffectivePermissions,
  type UsageMetrics,
  writeAuditLog,
} from '../middleware/auth.ts';

const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
const DEFAULT_BOOTSTRAP_TOKEN_FILE = path.resolve(process.cwd(), 'data', '.bootstrap-setup-token');

export async function ensureBootstrapSetupToken(
  db: DbClient,
  tokenFilePath = DEFAULT_BOOTSTRAP_TOKEN_FILE,
  envTokenOverride?: string,
): Promise<{created: boolean; source: 'none' | 'env' | 'file'}> {
  const existingAdmin = await db.query<{cnt: string}>("SELECT COUNT(*)::text AS cnt FROM users WHERE role = 'super_admin'");
  const stateRes = await db.query<{consumed_at: string | null; token_hash: string | null}>(
    'SELECT consumed_at::text, token_hash FROM bootstrap_state WHERE id = 1',
  );
  const alreadyInitialized = Number(existingAdmin.rows[0]?.cnt ?? 0) > 0 || Boolean(stateRes.rows[0]?.consumed_at);

  if (alreadyInitialized) {
    if (tokenFilePath && fs.existsSync(tokenFilePath)) {
      fs.rmSync(tokenFilePath, {force: true});
    }
    return {created: false, source: 'none'};
  }

  // Never overwrite an already-established bootstrap token hash on server restart
  if (stateRes.rows[0]?.token_hash) {
    return {created: false, source: 'none'};
  }

  const configuredEnvToken = (envTokenOverride ?? process.env.BOOTSTRAP_SETUP_TOKEN ?? '').trim();
  if (configuredEnvToken.length > 0) {
    const check = validateBootstrapTokenStrength(configuredEnvToken);
    if (!check.valid) {
      throw new Error(check.reason ?? 'BOOTSTRAP_SETUP_TOKEN غير صالح.');
    }
    const tokenHash = sha256Hex(configuredEnvToken);
    const inserted = await db.query<{id: number}>(
      `INSERT INTO bootstrap_state (id, token_hash)
       VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET token_hash = EXCLUDED.token_hash
       WHERE bootstrap_state.consumed_at IS NULL AND bootstrap_state.token_hash IS NULL
       RETURNING id`,
      [tokenHash],
    );
    if (inserted.rows.length > 0) {
      if (tokenFilePath && fs.existsSync(tokenFilePath)) {
        fs.rmSync(tokenFilePath, {force: true});
      }
      return {created: true, source: 'env'};
    }
    return {created: false, source: 'none'};
  }

  const rawToken = crypto.randomBytes(24).toString('base64url');
  const tokenHash = sha256Hex(rawToken);
  const inserted = await db.query<{id: number}>(
    `INSERT INTO bootstrap_state (id, token_hash)
     VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET token_hash = EXCLUDED.token_hash
     WHERE bootstrap_state.consumed_at IS NULL AND bootstrap_state.token_hash IS NULL
     RETURNING id`,
    [tokenHash],
  );

  if (inserted.rows.length > 0 && tokenFilePath) {
    fs.mkdirSync(path.dirname(tokenFilePath), {recursive: true});
    fs.writeFileSync(tokenFilePath, `${rawToken}\n`, {encoding: 'utf8', mode: 0o600});
    return {created: true, source: 'file'};
  }
  return {created: false, source: 'none'};
}

export function createAuthRouter(
  db: DbClient,
  metrics?: UsageMetrics,
  options?: {bootstrapTokenFilePath?: string},
): Router {
  const router = Router();
  const initialAdminEmail = (process.env.INITIAL_ADMIN_EMAIL ?? 'electronic.school.mg@gmail.com').trim().toLowerCase();
  const tokenFilePath = options?.bootstrapTokenFilePath ?? DEFAULT_BOOTSTRAP_TOKEN_FILE;

  // Sliding window per-IP rate limiter scoped to this router instance
  const ipAttemptWindows = new Map<string, number[]>();
  function checkAuthIpRateLimit(req: Request, res: Response, maxAttempts = 25, windowMs = 15 * 60_000): boolean {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const recent = (ipAttemptWindows.get(ip) ?? []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxAttempts) {
      res.status(429).json({error: 'تم تجاوز الحد المسموح به من محاولات الدخول. يرجى المحاولة لاحقاً.'});
      return false;
    }
    recent.push(now);
    ipAttemptWindows.set(ip, recent);
    return true;
  }

  router.get('/bootstrap-status', async (_req, res) => {
    try {
      const [uRes, bRes] = await Promise.all([
        db.query<{cnt: string}>("SELECT COUNT(*)::text AS cnt FROM users WHERE role = 'super_admin'"),
        db.query<{consumed_at: string | null}>('SELECT consumed_at::text FROM bootstrap_state WHERE id = 1'),
      ]);
      const initialized = Number(uRes.rows[0]?.cnt ?? 0) > 0 || Boolean(bRes.rows[0]?.consumed_at);
      res.json({
        initialized,
        requiresBootstrapToken: !initialized,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر التحقق من حالة تهيئة النظام.'});
    }
  });

  // First-run secure bootstrap for the initial Super Admin (protected by single-use CSPRNG token + DB advisory lock)
  router.post('/bootstrap', async (req, res) => {
    if (!checkAuthIpRateLimit(req, res, 15)) return;
    try {
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const fullName = String(req.body?.fullName ?? '').trim();
      const password = String(req.body?.password ?? '');
      const providedToken = String(req.body?.bootstrapToken ?? '').trim();
      const enableTotp = Boolean(req.body?.enableTotp ?? true);

      if (!email.includes('@')) {
        return res.status(400).json({error: 'البريد الإلكتروني غير صالح.'});
      }
      if (fullName.length < 3) {
        return res.status(400).json({error: 'يرجى إدخال الاسم الكامل للمدير العام.'});
      }
      if (password.length < 8) {
        return res.status(400).json({error: 'كلمة المرور يجب أن لا تقل عن 8 أحرف.'});
      }
      if (!providedToken) {
        return res.status(403).json({error: 'يلزم إدخال رمز التهيئة أحادي الاستخدام (Setup Token).'});
      }

      const passwordHash = hashPassword(password);
      const totpSecret = enableTotp ? generateTotpSecret() : null;
      const providedHash = sha256Hex(providedToken);

      type BootstrapOutcome =
        | {status: 'conflict'}
        | {status: 'unavailable'}
        | {status: 'locked'}
        | {status: 'forbidden'; error: string}
        | {status: 'ok'; user: {id: number; email: string; full_name: string; role: UserRole}};

      const outcome = await db.transaction<BootstrapOutcome>(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(9001001)');

        const existing = await tx.query<{cnt: string}>("SELECT COUNT(*)::text AS cnt FROM users WHERE role = 'super_admin'");
        if (Number(existing.rows[0].cnt) > 0) {
          return {status: 'conflict'};
        }

        const stateRes = await tx.query<{
          token_hash: string | null;
          failed_attempts: number;
          locked_until: string | null;
          consumed_at: string | null;
        }>('SELECT token_hash, failed_attempts, locked_until::text, consumed_at::text FROM bootstrap_state WHERE id = 1 FOR UPDATE');

        const state = stateRes.rows[0];
        if (!state) {
          return {status: 'unavailable'};
        }
        if (state.consumed_at) {
          return {status: 'conflict'};
        }
        if (!state.token_hash) {
          return {status: 'unavailable'};
        }
        if (state.locked_until && new Date(state.locked_until).getTime() > Date.now()) {
          return {status: 'locked'};
        }

        const emailMatches = email === initialAdminEmail;
        const tokenMatches = timingSafeEqualHex(providedHash, state.token_hash);

        if (!emailMatches || !tokenMatches) {
          const nextAttempts = state.failed_attempts + 1;
          const lockedUntil =
            nextAttempts >= MAX_LOGIN_ATTEMPTS
              ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString()
              : null;
          await tx.query('UPDATE bootstrap_state SET failed_attempts = $1, locked_until = $2 WHERE id = 1', [
            nextAttempts,
            lockedUntil,
          ]);
          return {
            status: 'forbidden',
            error: lockedUntil
              ? 'تم تجاوز محاولات التهيئة الخاطئة. أُقفلت بوابة الإعداد مؤقتاً لمدة 15 دقيقة.'
              : 'البريد الإلكتروني أو رمز التهيئة أحادي الاستخدام غير صحيح.',
          };
        }

        const inserted = await tx.query<{
          id: number;
          email: string;
          full_name: string;
          role: UserRole;
        }>(
          `INSERT INTO users (
            email, full_name, role, permissions_json, password_hash,
            totp_secret, totp_enabled, is_active, must_change_password
          ) VALUES ($1, $2, 'super_admin', $3::jsonb, $4, $5, FALSE, TRUE, FALSE)
          RETURNING id, email, full_name, role`,
          [email, fullName, JSON.stringify(DEFAULT_ROLE_PERMISSIONS.super_admin), passwordHash, totpSecret],
        );

        await tx.query(
          `UPDATE bootstrap_state
           SET consumed_at = NOW(), consumed_by = $1, token_hash = NULL, failed_attempts = 0, locked_until = NULL
           WHERE id = 1`,
          [inserted.rows[0].id],
        );

        await writeAuditLog(tx, {
          actorKind: 'staff',
          actorId: inserted.rows[0].id,
          actorName: fullName,
          action: 'bootstrap_super_admin',
          entityType: 'users',
          entityId: inserted.rows[0].id,
          after: {email, role: 'super_admin', totpPrepared: Boolean(totpSecret)},
        });

        return {status: 'ok', user: inserted.rows[0]};
      });

      if (outcome.status === 'conflict') {
        return res.status(409).json({error: 'تمت تهيئة حساب المدير العام مسبقاً وإغلاق بوابة الإعداد الأولي.'});
      }
      if (outcome.status === 'unavailable') {
        return res.status(503).json({error: 'لم يتم تجهيز رمز التهيئة الأولي في قاعدة البيانات بعد.'});
      }
      if (outcome.status === 'locked') {
        return res.status(429).json({error: 'تم قفل بوابة التهيئة مؤقتاً بسبب تكرار المحاولات الخاطئة.'});
      }
      if (outcome.status === 'forbidden') {
        return res.status(403).json({error: outcome.error});
      }

      if (tokenFilePath && fs.existsSync(tokenFilePath)) {
        fs.rmSync(tokenFilePath, {force: true});
      }

      const user = outcome.user;
      const sid = crypto.randomUUID();
      const exp = Date.now() + SESSION_TTL_MS;
      await db.query(
        'INSERT INTO sessions (id, account_kind, account_id, expires_at) VALUES ($1, $2, $3, $4)',
        [sid, 'staff', user.id, new Date(exp).toISOString()],
      );
      const token = signSessionToken({sid, kind: 'staff', uid: user.id, exp});

      let qrDataUrl: string | null = null;
      let otpauthUri: string | null = null;
      if (totpSecret) {
        otpauthUri = buildOtpAuthUri(email, 'المدرسة الإلكترونية', totpSecret);
        qrDataUrl = await QRCode.toDataURL(otpauthUri);
      }

      res.status(201).json({
        token,
        actor: {
          kind: 'staff',
          id: user.id,
          email: user.email,
          fullName: user.full_name,
          role: user.role,
          permissions: DEFAULT_ROLE_PERMISSIONS.super_admin,
          mustChangePassword: false,
          totpEnabled: false,
          dbMode: process.env.DATABASE_URI?.trim() ? 'external' : 'embedded',
        },
        totpSetup: totpSecret
          ? {secret: totpSecret, otpauthUri, qrDataUrl}
          : null,
      });
    } catch (err) {
      console.error('Bootstrap error:', err);
      res.status(500).json({error: 'تعذر إنشاء حساب المدير العام.'});
    }
  });

  // Login for both staff (email + password + optional TOTP) and guardians (phone + password)
  router.post('/login', async (req, res) => {
    if (!checkAuthIpRateLimit(req, res, 30)) return;
    try {
      const mode = req.body?.mode === 'guardian' ? 'guardian' : 'staff';
      const password = String(req.body?.password ?? '');
      if (!password) {
        return res.status(400).json({error: 'يرجى إدخال كلمة المرور.'});
      }

      if (mode === 'staff') {
        const email = String(req.body?.email ?? '').trim().toLowerCase();
        const totpCode = req.body?.totpCode ? String(req.body.totpCode).trim() : '';
        if (!email) {
          return res.status(400).json({error: 'يرجى إدخال البريد الإلكتروني.'});
        }

        const uRes = await db.query<{
          id: number;
          email: string;
          full_name: string;
          role: UserRole;
          permissions_json: unknown;
          password_hash: string;
          totp_secret: string | null;
          totp_enabled: boolean;
          is_active: boolean;
          must_change_password: boolean;
          failed_attempts: number;
          locked_until: string | null;
        }>('SELECT * FROM users WHERE LOWER(email) = $1', [email]);

        if (uRes.rows.length === 0) {
          return res.status(401).json({error: 'بيانات الدخول غير صحيحة.'});
        }
        const user = uRes.rows[0];

        if (!user.is_active) {
          return res.status(403).json({error: 'تم تعطيل هذا الحساب من قبل الإدارة.'});
        }
        if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
          return res.status(429).json({
            error: 'تم قفل الحساب مؤقتاً بسبب تكرار المحاولات الخاطئة. حاول بعد 15 دقيقة.',
          });
        }

        const validPass = verifyPassword(password, user.password_hash);
        if (!validPass) {
          const nextAttempts = user.failed_attempts + 1;
          const lockedUntil =
            nextAttempts >= MAX_LOGIN_ATTEMPTS
              ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString()
              : null;
          await db.query(
            'UPDATE users SET failed_attempts = $1, locked_until = $2 WHERE id = $3',
            [nextAttempts, lockedUntil, user.id],
          );
          return res.status(401).json({
            error: lockedUntil
              ? 'تم تجاوز عدد المحاولات المسموح به. الحساب مقفل لمدة 15 دقيقة.'
              : 'بيانات الدخول غير صحيحة.',
          });
        }

        if (user.totp_enabled && user.totp_secret) {
          if (!totpCode) {
            return res.status(200).json({requiresTotp: true});
          }
          if (!verifyTotpCode(user.totp_secret, totpCode)) {
            const nextAttempts = user.failed_attempts + 1;
            const lockedUntil =
              nextAttempts >= MAX_LOGIN_ATTEMPTS
                ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString()
                : null;
            await db.query(
              'UPDATE users SET failed_attempts = $1, locked_until = $2 WHERE id = $3',
              [nextAttempts, lockedUntil, user.id],
            );
            return res.status(401).json({error: 'رمز المصادقة الثنائية (TOTP) غير صحيح.', requiresTotp: true});
          }
        }

        await db.query('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = $1', [user.id]);
        const sid = crypto.randomUUID();
        const exp = Date.now() + SESSION_TTL_MS;
        await db.query(
          'INSERT INTO sessions (id, account_kind, account_id, expires_at) VALUES ($1, $2, $3, $4)',
          [sid, 'staff', user.id, new Date(exp).toISOString()],
        );
        const token = signSessionToken({sid, kind: 'staff', uid: user.id, exp});

        await writeAuditLog(db, {
          actorKind: 'staff',
          actorId: user.id,
          actorName: user.full_name,
          action: 'staff_login',
          entityType: 'users',
          entityId: user.id,
        });

        return res.json({
          token,
          actor: {
            kind: 'staff',
            id: user.id,
            email: user.email,
            fullName: user.full_name,
            role: user.role,
            permissions: resolveEffectivePermissions(user.role, user.permissions_json),
            mustChangePassword: user.must_change_password,
            totpEnabled: user.totp_enabled,
            dbMode: process.env.DATABASE_URI?.trim() ? 'external' : 'embedded',
          },
        });
      }

      // Guardian login (phone + password)
      const phone = String(req.body?.phone ?? '').replace(/\s+/g, '');
      if (!phone) {
        return res.status(400).json({error: 'يرجى إدخال رقم الهاتف.'});
      }

      const gRes = await db.query<{
        id: number;
        full_name: string;
        phone: string;
        password_hash: string;
        must_change_password: boolean;
        is_active: boolean;
        failed_attempts: number;
        locked_until: string | null;
      }>('SELECT * FROM guardians WHERE phone = $1', [phone]);

      if (gRes.rows.length === 0) {
        return res.status(401).json({error: 'رقم الهاتف أو كلمة المرور غير صحيحة.'});
      }
      const g = gRes.rows[0];
      if (!g.is_active) {
        return res.status(403).json({error: 'تم تعطيل حساب ولي الأمر. تواصل مع إدارة المدرسة.'});
      }
      if (g.locked_until && new Date(g.locked_until).getTime() > Date.now()) {
        return res.status(429).json({
          error: 'تم قفل الحساب مؤقتاً بسبب تكرار المحاولات الخاطئة. حاول بعد 15 دقيقة.',
        });
      }

      const validPass = verifyPassword(password, g.password_hash);
      if (!validPass) {
        const nextAttempts = g.failed_attempts + 1;
        const lockedUntil =
          nextAttempts >= MAX_LOGIN_ATTEMPTS
            ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString()
            : null;
        await db.query(
          'UPDATE guardians SET failed_attempts = $1, locked_until = $2 WHERE id = $3',
          [nextAttempts, lockedUntil, g.id],
        );
        return res.status(401).json({
          error: lockedUntil
            ? 'تم تجاوز عدد المحاولات المسموح به. الحساب مقفل لمدة 15 دقيقة.'
            : 'رقم الهاتف أو كلمة المرور غير صحيحة.',
        });
      }

      await db.query('UPDATE guardians SET failed_attempts = 0, locked_until = NULL WHERE id = $1', [g.id]);
      const sid = crypto.randomUUID();
      const exp = Date.now() + SESSION_TTL_MS;
      await db.query(
        'INSERT INTO sessions (id, account_kind, account_id, expires_at) VALUES ($1, $2, $3, $4)',
        [sid, 'guardian', g.id, new Date(exp).toISOString()],
      );
      const token = signSessionToken({sid, kind: 'guardian', uid: g.id, exp});

      await writeAuditLog(db, {
        actorKind: 'guardian',
        actorId: g.id,
        actorName: g.full_name,
        action: 'guardian_login',
        entityType: 'guardians',
        entityId: g.id,
      });

      return res.json({
        token,
        actor: {
          kind: 'guardian',
          id: g.id,
          phone: g.phone,
          fullName: g.full_name,
          permissions: [],
          mustChangePassword: g.must_change_password,
          totpEnabled: false,
        },
      });
    } catch (err) {
      console.error('Login error:', err);
      res.status(500).json({error: 'تعذر إتمام تسجيل الدخول.'});
    }
  });

  router.get('/me', requireAuth(db, metrics), (req: AuthenticatedRequest, res) => {
    res.json({actor: req.actor});
  });

  router.post('/logout', requireAuth(db, metrics), async (req: AuthenticatedRequest, res) => {
    try {
      if (req.sessionId) {
        await db.query('DELETE FROM sessions WHERE id = $1', [req.sessionId]);
      }
      res.json({ok: true});
    } catch {
      res.status(500).json({error: 'تعذر تسجيل الخروج.'});
    }
  });

  router.post('/change-password', requireAuth(db, metrics), async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.actor!;
      const currentPassword = String(req.body?.currentPassword ?? '');
      const newPassword = String(req.body?.newPassword ?? '');

      if (newPassword.length < 8) {
        return res.status(400).json({error: 'كلمة المرور الجديدة يجب أن لا تقل عن 8 أحرف.'});
      }
      if (currentPassword === newPassword) {
        return res.status(400).json({error: 'يجب اختيار كلمة مرور جديدة مختلفة عن المؤقتة/الحالية.'});
      }

      if (actor.kind === 'staff') {
        const r = await db.query<{password_hash: string}>('SELECT password_hash FROM users WHERE id = $1', [actor.id]);
        if (r.rows.length === 0 || !verifyPassword(currentPassword, r.rows[0].password_hash)) {
          return res.status(401).json({error: 'كلمة المرور الحالية غير صحيحة.'});
        }
        await db.query(
          'UPDATE users SET password_hash = $1, must_change_password = FALSE, updated_at = NOW() WHERE id = $2',
          [hashPassword(newPassword), actor.id],
        );
      } else {
        const r = await db.query<{password_hash: string}>('SELECT password_hash FROM guardians WHERE id = $1', [actor.id]);
        if (r.rows.length === 0 || !verifyPassword(currentPassword, r.rows[0].password_hash)) {
          return res.status(401).json({error: 'كلمة المرور الحالية غير صحيحة.'});
        }
        await db.query(
          'UPDATE guardians SET password_hash = $1, must_change_password = FALSE, updated_at = NOW() WHERE id = $2',
          [hashPassword(newPassword), actor.id],
        );
      }

      await db.query(
        'DELETE FROM sessions WHERE account_kind = $1 AND account_id = $2 AND id <> $3',
        [actor.kind, actor.id, req.sessionId ?? ''],
      );

      await writeAuditLog(db, {
        actorKind: actor.kind,
        actorId: actor.id,
        actorName: actor.fullName,
        action: 'change_password',
        entityType: actor.kind === 'staff' ? 'users' : 'guardians',
        entityId: actor.id,
      });

      res.json({ok: true});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تغيير كلمة المرور.'});
    }
  });

  // TOTP Setup & Enable for Staff (Google Authenticator)
  router.post('/totp/setup', requireAuth(db, metrics), requireStaff, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.actor!;
      const uRes = await db.query<{totp_secret: string | null; totp_enabled: boolean}>(
        'SELECT totp_secret, totp_enabled FROM users WHERE id = $1',
        [actor.id],
      );
      const secret = uRes.rows[0]?.totp_secret || generateTotpSecret();
      await db.query('UPDATE users SET totp_secret = $1 WHERE id = $2', [secret, actor.id]);
      const otpauthUri = buildOtpAuthUri(actor.email ?? actor.fullName, 'المدرسة الإلكترونية', secret);
      const qrDataUrl = await QRCode.toDataURL(otpauthUri);
      res.json({secret, otpauthUri, qrDataUrl, alreadyEnabled: Boolean(uRes.rows[0]?.totp_enabled)});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تجهيز رمز المصادقة الثنائية.'});
    }
  });

  router.post('/totp/enable', requireAuth(db, metrics), requireStaff, async (req: AuthenticatedRequest, res) => {
    try {
      const actor = req.actor!;
      const code = String(req.body?.code ?? '').trim();
      const uRes = await db.query<{totp_secret: string | null}>('SELECT totp_secret FROM users WHERE id = $1', [actor.id]);
      const secret = uRes.rows[0]?.totp_secret;
      if (!secret) {
        return res.status(400).json({error: 'يرجى توليد رمز المصادقة الثنائية أولاً.'});
      }
      if (!verifyTotpCode(secret, code)) {
        return res.status(400).json({error: 'الرمز المدخل غير مطابق لتطبيق Google Authenticator.'});
      }
      await db.query('UPDATE users SET totp_enabled = TRUE, updated_at = NOW() WHERE id = $1', [actor.id]);
      await writeAuditLog(db, {
        actorKind: 'staff',
        actorId: actor.id,
        actorName: actor.fullName,
        action: 'enable_totp_2fa',
        entityType: 'users',
        entityId: actor.id,
      });
      res.json({ok: true, totpEnabled: true});
    } catch (err) {
      console.error(err);
      res.status(500).json({error: 'تعذر تفعيل المصادقة الثنائية.'});
    }
  });

  return router;
}
