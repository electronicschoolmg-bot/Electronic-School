import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createApp} from '../app.ts';
import {createDatabase} from '../db/client.ts';
import {seedBaselineConfig} from '../db/seed.ts';
import {ensureBootstrapSetupToken} from '../routes/auth.ts';

test('Concurrent Load & Payment Idempotency Stress Simulation (60 concurrent reads + 15 simultaneous duplicate payment submissions)', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eschool-load-'));
  const tokenFile = path.join(tempDir, '.bootstrap-setup-token');
  const db = await createDatabase({inMemory: true});
  await seedBaselineConfig(db);
  await ensureBootstrapSetupToken(db, tokenFile);
  const setupToken = fs.readFileSync(tokenFile, 'utf8').trim();
  const app = createApp({db, bootstrapTokenFilePath: tokenFile});
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as {port: number};
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Setup admin & one enrolled student
    const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        email: 'electronic.school.mg@gmail.com',
        fullName: 'أ. صلاح الدين',
        password: 'LoadTestPassword!2026',
        bootstrapToken: setupToken,
        enableTotp: false,
      }),
    });
    const boot = await bootRes.json();
    const token = boot.token as string;

    const ovRes = await fetch(`${baseUrl}/api/academic/overview`, {
      headers: {Authorization: `Bearer ${token}`},
    });
    const ov = await ovRes.json();
    const yearId = ov.academicYears[0].id;
    const stageId = ov.stages[0].id;
    const gradeId = ov.grades[0].id;

    // Concurrent student draft creation with duplicate idempotency key (15 simultaneous requests!)
    const idempResults = await Promise.all(
      Array.from({length: 15}, (_, idx) =>
        fetch(`${baseUrl}/api/students`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
          body: JSON.stringify({
            fullName: `طالب اختبار تزامن ${idx}`,
            gender: 'male',
            countryCode: 'SD',
            academicYearId: yearId,
            stageId,
            gradeId,
            guardianName: `ولي أمر ${idx}`,
            guardianPhone: `+249900000${String(idx).padStart(3, '0')}`,
            firstPayment: {
              receivedAmount: 110000,
              paymentMethod: 'تحويل بنكي',
              idempotencyKey: 'shared-concurrent-key',
            },
          }),
        }).then((r) => r.status),
      ),
    );
    const createdCount = idempResults.filter((s) => s === 201).length;
    assert.equal(createdCount, 1, 'Exactly one payment with the same idempotencyKey may succeed under concurrency');

    // Simulate 60 concurrent dashboard + academic + finance reads
    const t0 = Date.now();
    const readStatuses = await Promise.all(
      Array.from({length: 60}, (_, i) => {
        const path =
          i % 3 === 0
            ? '/api/ops/dashboard-summary'
            : i % 3 === 1
              ? '/api/finance/dashboard'
              : '/api/students';
        return fetch(`${baseUrl}${path}`, {
          headers: {Authorization: `Bearer ${token}`},
        }).then((r) => r.status);
      }),
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(readStatuses.every((s) => s === 200), 'All 60 concurrent authenticated reads must return 200');
    assert.ok(elapsedMs < 10000, `60 concurrent reads completed cleanly in ${elapsedMs}ms`);
  } finally {
    server.close();
    await db.close();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});
