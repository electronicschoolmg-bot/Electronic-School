import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const MIN_SESSION_SECRET_BYTES = 32;
const BACKUP_SCRYPT_PARAMS = {N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024} as const;

let runtimeSecretFallback: string | null = null;

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function timingSafeEqualHex(aHex: string, bHex: string): boolean {
  if (!aHex || !bHex || aHex.length !== bHex.length) return false;
  try {
    const a = Buffer.from(aHex, 'hex');
    const b = Buffer.from(bHex, 'hex');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function validateSessionSecretStrength(secret: string): {valid: boolean; reason?: string} {
  const trimmed = secret.trim();
  if (Buffer.byteLength(trimmed, 'utf8') < MIN_SESSION_SECRET_BYTES) {
    return {valid: false, reason: 'يجب أن لا يقل طول SESSION_SECRET عن 32 بايت (32 حرفاً فأكثر).'};
  }
  if (/^(my_|your_|secret|changeme|default|password|admin|test|12345)/i.test(trimmed)) {
    return {valid: false, reason: 'قيمة SESSION_SECRET غير مسموحة لأنها قيمة افتراضية أو ضعيفة.'};
  }
  if (new Set(trimmed).size < 10) {
    return {valid: false, reason: 'قيمة SESSION_SECRET تفتقر إلى التنوع العشوائي الكافي.'};
  }
  return {valid: true};
}

export function validateBackupKeyStrength(key: string): {valid: boolean; reason?: string} {
  const value = key ?? '';
  if (value.length < 16) {
    return {
      valid: false,
      reason: 'يجب أن لا تقل عبارة التشفير (BACKUP_ENCRYPTION_KEY) عن 16 حرفاً (ولا يُقبل 8 أحرف).',
    };
  }
  if (/^(password|changeme|backup|admin|qwerty|12345678)[0-9!@#$%^&*_-]*$/i.test(value.trim())) {
    return {valid: false, reason: 'عبارة التشفير ضعيفة أو شائعة جداً.'};
  }
  if (new Set(value).size < 10) {
    return {valid: false, reason: 'عبارة التشفير متكررة ولا تحقق عشوائية كافية.'};
  }
  const hasLower = /[a-z]/.test(value);
  const hasUpper = /[A-Z]/.test(value);
  const hasDigit = /[0-9]/.test(value);
  const hasSymbol = /[^a-zA-Z0-9\s]/.test(value);
  const classes = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;
  if (value.length < 32 && classes < 3) {
    return {
      valid: false,
      reason:
        'عبارة التشفير التي تقل عن 32 حرفاً يجب أن تجمع بين 3 فئات على الأقل (أحرف كبيرة، صغيرة، أرقام، رموز).',
    };
  }
  return {valid: true};
}

export function validateBootstrapTokenStrength(token: string): {valid: boolean; reason?: string} {
  const trimmed = token.trim();
  if (trimmed.length < 24) {
    return {
      valid: false,
      reason: 'يجب أن لا يقل طول BOOTSTRAP_SETUP_TOKEN عن 24 حرفاً عشوائياً قوياً.',
    };
  }
  if (/^(password|changeme|bootstrap|setup|admin|qwerty|123456)/i.test(trimmed)) {
    return {valid: false, reason: 'قيمة BOOTSTRAP_SETUP_TOKEN غير آمنة لأنها تبدأ بكلمة شائعة.'};
  }
  if (new Set(trimmed).size < 12) {
    return {valid: false, reason: 'قيمة BOOTSTRAP_SETUP_TOKEN تفتقر إلى التنوع العشوائي الكافي (12 حرفاً فريداً على الأقل).'};
  }
  return {valid: true};
}

export function ensureRuntimeSessionSecret(
  secretFilePath = path.resolve(process.cwd(), 'data', '.session-secret'),
): {source: 'env' | 'file' | 'generated' | 'memory'} {
  const existingEnv = process.env.SESSION_SECRET?.trim();
  if (existingEnv && existingEnv.length > 0) {
    return {source: 'env'};
  }

  try {
    if (secretFilePath && fs.existsSync(secretFilePath)) {
      const fromFile = fs.readFileSync(secretFilePath, 'utf8').trim();
      if (validateSessionSecretStrength(fromFile).valid) {
        process.env.SESSION_SECRET = fromFile;
        return {source: 'file'};
      }
    }
  } catch {
    // Ignore file read error and generate a fresh CSPRNG secret
  }

  const generated = crypto.randomBytes(32).toString('hex');
  process.env.SESSION_SECRET = generated;
  try {
    if (secretFilePath) {
      fs.mkdirSync(path.dirname(secretFilePath), {recursive: true});
      fs.writeFileSync(secretFilePath, `${generated}\n`, {encoding: 'utf8', mode: 0o600});
      return {source: 'generated'};
    }
  } catch (err) {
    console.warn('Could not persist generated SESSION_SECRET to disk; using ephemeral runtime secret:', err);
  }
  return {source: 'memory'};
}

export function assertProductionSecurityConfig(): void {
  if (process.env.NODE_ENV === 'production') {
    const sessionSecret = process.env.SESSION_SECRET ?? '';
    const sessionCheck = validateSessionSecretStrength(sessionSecret);
    if (!sessionCheck.valid) {
      throw new Error(`Security configuration error: ${sessionCheck.reason}`);
    }
    const backupKey = process.env.BACKUP_ENCRYPTION_KEY;
    if (backupKey && backupKey.trim().length > 0) {
      const backupCheck = validateBackupKeyStrength(backupKey);
      if (!backupCheck.valid) {
        throw new Error(`Security configuration error: ${backupCheck.reason}`);
      }
    }
    const bootstrapEnvToken = process.env.BOOTSTRAP_SETUP_TOKEN;
    if (bootstrapEnvToken && bootstrapEnvToken.trim().length > 0) {
      const bootCheck = validateBootstrapTokenStrength(bootstrapEnvToken);
      if (!bootCheck.valid) {
        throw new Error(`Security configuration error: ${bootCheck.reason}`);
      }
    }
  }
}

/**
 * في الإنتاج: يرفض الإقلاع إذا لم تُضبط قاعدة بيانات دائمة (DATABASE_URI)،
 * لأن القاعدة المدمجة (PGlite) تُحفظ على قرص مؤقت في الاستضافات السحابية وتضيع بياناتها عند إعادة النشر.
 * للتجربة فقط يمكن ضبط ALLOW_EPHEMERAL_DB=true صراحةً.
 */
export function assertPersistentDatabaseConfigured(
  env: NodeJS.ProcessEnv = process.env,
): {mode: 'not-production' | 'external' | 'ephemeral-allowed'} {
  if (env.NODE_ENV !== 'production') {
    return {mode: 'not-production'};
  }
  if ((env.DATABASE_URI ?? '').trim().length > 0) {
    return {mode: 'external'};
  }
  if ((env.ALLOW_EPHEMERAL_DB ?? '').trim().toLowerCase() === 'true') {
    console.warn(
      'تحذير: النظام يعمل بقاعدة بيانات مؤقتة (ALLOW_EPHEMERAL_DB=true). ستضيع كل البيانات عند إعادة النشر. للتجربة فقط.',
    );
    return {mode: 'ephemeral-allowed'};
  }
  throw new Error(
    'Database configuration error: DATABASE_URI غير مضبوط في بيئة الإنتاج. اربط قاعدة PostgreSQL دائمة حتى لا تضيع بيانات المدرسة عند إعادة النشر. للتجربة فقط يمكن ضبط ALLOW_EPHEMERAL_DB=true.',
  );
}

function getSessionSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured && configured.length > 0) {
    const check = validateSessionSecretStrength(configured);
    if (!check.valid) {
      throw new Error(check.reason ?? 'SESSION_SECRET ضعيف.');
    }
    return configured;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('مفتاح SESSION_SECRET إلزامي في الإنتاج (32 بايت على الأقل) ولا يُسمح بالتشغيل بمفتاح مؤقت.');
  }
  if (!runtimeSecretFallback) {
    runtimeSecretFallback = crypto.randomBytes(32).toString('hex');
  }
  return runtimeSecretFallback;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(keyHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function generateTemporaryPassword(length = 10): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789@#';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(str: string): Buffer {
  const cleaned = str.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function buildOtpAuthUri(accountName: string, issuer: string, secret: string): string {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const iss = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${iss}&algorithm=SHA1&digits=6&period=30`;
}

export function computeTotpCode(secret: string, timeMs = Date.now(), offsetSteps = 0): string {
  const key = base32Decode(secret);
  const counter = Math.floor(timeMs / 1000 / 30) + offsetSteps;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(secret: string, token: string, timeMs = Date.now()): boolean {
  const normalized = token.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) return false;
  const tokenBuf = Buffer.from(normalized, 'utf8');
  for (const step of [-1, 0, 1]) {
    const expected = Buffer.from(computeTotpCode(secret, timeMs, step), 'utf8');
    if (crypto.timingSafeEqual(tokenBuf, expected)) {
      return true;
    }
  }
  return false;
}

export interface SignedSessionPayload {
  sid: string;
  kind: 'staff' | 'guardian';
  uid: number;
  exp: number;
}

export function signSessionToken(payload: SignedSessionPayload): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifySessionToken(token: string): SignedSessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  if (!data || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as SignedSessionPayload;
    if (!parsed || typeof parsed.uid !== 'number' || typeof parsed.exp !== 'number') return null;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface EncryptedBackupEnvelope {
  format: 'eschool-backup-v1' | 'eschool-backup-v2';
  algorithm: 'aes-256-gcm';
  kdf?: {algorithm: 'scrypt'; N: number; r: number; p: number};
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  checksumSha256: string;
  createdAt: string;
}

export function encryptJsonBackup(data: unknown, passphrase: string): EncryptedBackupEnvelope {
  const keyCheck = validateBackupKeyStrength(passphrase);
  if (!keyCheck.valid) {
    throw new Error(keyCheck.reason ?? 'عبارة التشفير غير مستوفية لشروط القوة الأمنية.');
  }
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const checksumSha256 = crypto.createHash('sha256').update(plaintext).digest('hex');
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(passphrase, salt, 32, BACKUP_SCRYPT_PARAMS);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    format: 'eschool-backup-v2',
    algorithm: 'aes-256-gcm',
    kdf: {
      algorithm: 'scrypt',
      N: BACKUP_SCRYPT_PARAMS.N,
      r: BACKUP_SCRYPT_PARAMS.r,
      p: BACKUP_SCRYPT_PARAMS.p,
    },
    salt: salt.toString('hex'),
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    ciphertext: encrypted.toString('base64'),
    checksumSha256,
    createdAt: new Date().toISOString(),
  };
}

export function decryptJsonBackup<T = unknown>(envelope: EncryptedBackupEnvelope, passphrase: string): T {
  if (!envelope || (envelope.format !== 'eschool-backup-v1' && envelope.format !== 'eschool-backup-v2')) {
    throw new Error('صيغة ملف النسخة الاحتياطية غير صالحة.');
  }
  const salt = Buffer.from(envelope.salt, 'hex');
  const iv = Buffer.from(envelope.iv, 'hex');
  const tag = Buffer.from(envelope.tag, 'hex');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  const kdfOptions =
    envelope.kdf?.algorithm === 'scrypt'
      ? {N: envelope.kdf.N, r: envelope.kdf.r, p: envelope.kdf.p, maxmem: 64 * 1024 * 1024}
      : undefined;
  const key = kdfOptions
    ? crypto.scryptSync(passphrase, salt, 32, kdfOptions)
    : crypto.scryptSync(passphrase, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const actualChecksum = crypto.createHash('sha256').update(plaintext).digest('hex');
  if (actualChecksum !== envelope.checksumSha256) {
    throw new Error('فشل التحقق من سلامة النسخة الاحتياطية (checksum mismatch).');
  }
  return JSON.parse(plaintext.toString('utf8')) as T;
}
