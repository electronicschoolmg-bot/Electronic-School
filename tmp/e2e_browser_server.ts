import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '/app/applet/server/app.ts';
import {createDatabase} from '/app/applet/server/db/client.ts';
import {seedBaselineConfig} from '/app/applet/server/db/seed.ts';
import {ensureBootstrapSetupToken} from '/app/applet/server/routes/auth.ts';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eschool-ui-'));
const tokenFile = path.join(tempDir, '.bootstrap-setup-token');
const db = await createDatabase({inMemory: true});
await seedBaselineConfig(db);
await ensureBootstrapSetupToken(db, tokenFile);
const app = createApp({db, bootstrapTokenFilePath: tokenFile});

const distDir = path.resolve('/app/applet/dist');
app.use(express.static(distDir));
app.get('*', (_req, res) => {
  res.sendFile(path.join(distDir, 'index.html'));
});

const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(3199, '127.0.0.1', resolve));
const baseUrl = 'http://127.0.0.1:3199';

async function api(reqPath: string, opts?: {method?: string; token?: string; body?: unknown}) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method: opts?.method ?? 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts?.token ? {Authorization: `Bearer ${opts.token}`} : {}),
    },
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return {status: res.status, data: await res.json().catch(() => ({}))};
}

const setupToken = fs.readFileSync(tokenFile, 'utf8').trim();
const boot = await api('/api/auth/bootstrap', {
  method: 'POST',
  body: {
    email: 'admin@test.local',
    fullName: 'المدير العام',
    password: 'AdminPass!2026',
    bootstrapToken: setupToken,
    enableTotp: false,
  },
});
const adminToken = boot.data.token as string;
const acad = await api('/api/academic/overview', {token: adminToken});
const y1 = acad.data.academicYears.find((y: any) => y.is_active);
const g1 = acad.data.grades[0];
const g2 = acad.data.grades[1];

const y2Res = await api('/api/academic/years', {
  method: 'POST',
  token: adminToken,
  body: {name: '2027-2028', startDate: '2027-09-01', endDate: '2028-06-30', isActive: false},
});
const y2Id = y2Res.data.year.id as number;
await api('/api/academic/fee-plans', {
  method: 'POST',
  token: adminToken,
  body: {
    academicYearId: y2Id,
    countryCode: 'SA',
    title: 'خطة السعودية 2027-2028',
    totalAmount: 2400,
    registrationFee: 200,
    isRegistrationIncluded: true,
    installmentRules: [
      {installmentNumber: 1, title: 'القسط 1', amount: 800, dueOffsetDays: 0},
      {installmentNumber: 2, title: 'القسط 2', amount: 800, dueOffsetDays: 30},
      {installmentNumber: 3, title: 'القسط 3', amount: 800, dueOffsetDays: 60},
    ],
  },
});

const stuA = await api('/api/students', {
  method: 'POST',
  token: adminToken,
  body: {
    fullName: 'أحمد محمد الفاتح',
    gender: 'male',
    countryCode: 'SD',
    academicYearId: y1.id,
    stageId: g1.stage_id,
    gradeId: g1.id,
    guardianName: 'محمد الفاتح',
    guardianPhone: '+249911112222',
    firstPayment: {receivedAmount: 110000, paymentMethod: 'نقداً', idempotencyKey: 'ui-s1-p1'},
  },
});
const conf1 = await api(`/api/finance/payments/${stuA.data.pendingPayment.id}/confirm`, {
  method: 'POST',
  token: adminToken,
  body: {},
});
const gTemp = conf1.data.guardianCredentials.temporaryPassword as string;

const pOver = await api('/api/finance/payments', {
  method: 'POST',
  token: adminToken,
  body: {
    studentId: stuA.data.student.id,
    academicYearId: y1.id,
    receivedAmount: 400000,
    receivedCurrency: 'SDG',
    paymentMethod: 'تحويل بنكي',
    idempotencyKey: 'ui-s1-over',
  },
});
await api(`/api/finance/payments/${pOver.data.payment.id}/confirm`, {
  method: 'POST',
  token: adminToken,
  body: {},
});

const renRej = await api(`/api/students/${stuA.data.student.id}/renew`, {
  method: 'POST',
  token: adminToken,
  body: {
    academicYearId: y2Id,
    stageId: g2.stage_id,
    gradeId: g2.id,
    countryCode: 'SA',
    firstPayment: {receivedAmount: 800, receivedCurrency: 'SAR', paymentMethod: 'حوالة خارجية', idempotencyKey: 'ui-s1-ren-rej'},
  },
});
await api(`/api/finance/payments/${renRej.data.pendingPayment.id}/reject`, {
  method: 'POST',
  token: adminToken,
  body: {reason: 'رقم إشعار الحوالة غير مطابق للمصرف'},
});

const gLogin = await api('/api/auth/login', {
  method: 'POST',
  body: {mode: 'guardian', phone: '+249911112222', password: gTemp},
});
await api('/api/auth/change-password', {
  method: 'POST',
  token: gLogin.data.token,
  body: {currentPassword: gTemp, newPassword: 'GuardianUi!2026'},
});

await api('/api/students', {
  method: 'POST',
  token: adminToken,
  body: {
    fullName: 'سارة علي المسودة',
    gender: 'female',
    countryCode: 'SD',
    academicYearId: y1.id,
    stageId: g1.stage_id,
    gradeId: g1.id,
    guardianName: 'علي حسن',
    guardianPhone: '+249922223333',
  },
});

console.log('E2E_SERVER_READY');

const shutdown = async () => {
  server.close();
  await db.close();
  fs.rmSync(tempDir, {recursive: true, force: true});
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
