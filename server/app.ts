import express from 'express';
import type {DbClient} from './db/client.ts';
import {createUsageMetrics, type UsageMetrics, usageMetricsMiddleware} from './middleware/auth.ts';
import {createAcademicRouter} from './routes/academic.ts';
import {createAcademicsOpsRouter} from './routes/academicsOps.ts';
import {createAdminRouter} from './routes/admin.ts';
import {createAuthRouter} from './routes/auth.ts';
import {createFinanceRouter} from './routes/finance.ts';
import {createParentRouter} from './routes/parent.ts';
import {createStudentsRouter} from './routes/students.ts';

export function createApp(options: {db: DbClient; metrics?: UsageMetrics; bootstrapTokenFilePath?: string}) {
  const app = express();
  const metrics = options.metrics ?? createUsageMetrics();

  app.set('trust proxy', 1);
  app.use(express.json({limit: '10mb'}));
  app.use(usageMetricsMiddleware(metrics));

  app.get('/api/health', async (_req, res) => {
    try {
      await options.db.query('SELECT 1');
      res.json({ok: true, timestamp: new Date().toISOString()});
    } catch {
      res.status(503).json({ok: false});
    }
  });

  app.use('/api/auth', createAuthRouter(options.db, metrics, {bootstrapTokenFilePath: options.bootstrapTokenFilePath}));
  app.use('/api/admin', createAdminRouter(options.db, metrics));
  app.use('/api/academic', createAcademicRouter(options.db, metrics));
  app.use('/api/students', createStudentsRouter(options.db, metrics));
  app.use('/api/finance', createFinanceRouter(options.db, metrics));
  app.use('/api/ops', createAcademicsOpsRouter(options.db, metrics));
  app.use('/api/parent', createParentRouter(options.db, metrics));

  return app;
}
