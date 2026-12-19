import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {createApp} from './server/app.ts';
import {createDatabase} from './server/db/client.ts';
import {seedBaselineConfig} from './server/db/seed.ts';
import {
  assertPersistentDatabaseConfigured,
  assertProductionSecurityConfig,
  ensureRuntimeSessionSecret,
} from './server/lib/crypto.ts';
import {ensureBootstrapSetupToken} from './server/routes/auth.ts';

function resolveServerPort(): number {
  const explicitAppPort = process.env.APP_PORT?.trim();
  if (explicitAppPort && /^\d+$/.test(explicitAppPort)) {
    return Number(explicitAppPort);
  }
  const envPort = process.env.PORT?.trim();
  const nginxPort = process.env.NGINX_PORT?.trim();
  const defaultAppPort = process.env.DEFAULT_APP_PORT?.trim();
  if (envPort && nginxPort && envPort === nginxPort) {
    return Number(defaultAppPort && /^\d+$/.test(defaultAppPort) ? defaultAppPort : 3000);
  }
  return Number(envPort && /^\d+$/.test(envPort) ? envPort : 3000);
}

async function startServer() {
  ensureRuntimeSessionSecret();
  assertProductionSecurityConfig();
  assertPersistentDatabaseConfigured();
  let db: Awaited<ReturnType<typeof createDatabase>> | null = null;
  let vite: {close: () => Promise<void>} | null = null;
  let httpServer: ReturnType<ReturnType<typeof createApp>['listen']> | null = null;
  let shuttingDown = false;

  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (httpServer) {
        await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      }
      if (vite) {
        await vite.close();
      }
      if (db) {
        await db.close();
      }
    } catch (closeErr) {
      console.error(`Error during ${signal} shutdown:`, closeErr);
    } finally {
      process.exit(exitCode);
    }
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.once('SIGINT', () => void shutdown('SIGINT', 0));

  try {
    db = await createDatabase();
    await seedBaselineConfig(db);
    await ensureBootstrapSetupToken(db);

    const app = createApp({db});

    if (process.env.NODE_ENV !== 'production') {
      const {createServer: createViteServer} = await import('vite');
      const viteServer = await createViteServer({
        server: {middlewareMode: true, hmr: false, ws: false},
        appType: 'spa',
      });
      vite = viteServer;
      app.use(viteServer.middlewares);
    } else {
      const distDir = path.resolve(process.cwd(), 'dist');
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        const indexHtml = path.join(distDir, 'index.html');
        if (fs.existsSync(indexHtml)) {
          res.sendFile(indexHtml);
        } else {
          res.status(404).send('Build not found');
        }
      });
    }

    const port = resolveServerPort();
    await new Promise<void>((resolve, reject) => {
      const server = app.listen(port, '0.0.0.0', () => {
        console.log(`School Management Server running on http://0.0.0.0:${port}`);
        resolve();
      });
      server.once('error', (err) => reject(err));
      httpServer = server;
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    await shutdown('startup-error', 1);
  }
}

void startServer();
