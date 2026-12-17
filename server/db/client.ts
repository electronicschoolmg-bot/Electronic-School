import {PGlite} from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import {Pool} from 'pg';

export interface QueryResultRow {
  [key: string]: unknown;
}

export interface DbClient {
  query<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<{rows: T[]; rowCount: number}>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
  getStats(): Promise<{engine: 'pglite' | 'postgres'; databaseSizeBytes: number; tableCounts: Record<string, number>}>;
  close(): Promise<void>;
}

class PGliteAdapter implements DbClient {
  private pg: PGlite;
  private dataDir?: string;

  constructor(pg: PGlite, dataDir?: string) {
    this.pg = pg;
    this.dataDir = dataDir;
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{rows: T[]; rowCount: number}> {
    const res = await this.pg.query<T>(sql, params);
    return {
      rows: res.rows,
      rowCount: res.affectedRows ?? res.rows.length,
    };
  }

  async exec(sql: string): Promise<void> {
    await this.pg.exec(sql);
  }

  async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (txObj) => {
      const txClient: DbClient = {
        query: async <R extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) => {
          const r = await txObj.query<R>(sql, params);
          return {rows: r.rows, rowCount: r.affectedRows ?? r.rows.length};
        },
        exec: async (sql: string) => {
          await txObj.exec(sql);
        },
        transaction: async <U>(inner: (t: DbClient) => Promise<U>) => inner(txClient),
        getStats: () => this.getStats(),
        close: async () => {},
      };
      return fn(txClient);
    });
  }

  async getStats() {
    const sizeRes = await this.query<{size_bytes: string}>('SELECT pg_database_size(current_database())::text AS size_bytes');
    let databaseSizeBytes = Number(sizeRes.rows[0]?.size_bytes ?? 0);
    if ((!databaseSizeBytes || Number.isNaN(databaseSizeBytes)) && this.dataDir && fs.existsSync(this.dataDir)) {
      databaseSizeBytes = dirSizeBytes(this.dataDir);
    }
    const tables = ['users', 'guardians', 'students', 'enrollments', 'payments', 'audit_logs', 'attendance_records', 'student_results'];
    const tableCounts: Record<string, number> = {};
    for (const tbl of tables) {
      const c = await this.query<{cnt: string}>(`SELECT COUNT(*)::text AS cnt FROM ${tbl}`);
      tableCounts[tbl] = Number(c.rows[0]?.cnt ?? 0);
    }
    return {engine: 'pglite' as const, databaseSizeBytes, tableCounts};
  }

  async close(): Promise<void> {
    await this.pg.close();
  }
}

class PgPoolAdapter implements DbClient {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[] = [],
  ): Promise<{rows: T[]; rowCount: number}> {
    const res = await this.pool.query<T>(sql, params);
    return {rows: res.rows, rowCount: res.rowCount ?? res.rows.length};
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const txClient: DbClient = {
        query: async <R extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) => {
          const r = await client.query<R>(sql, params);
          return {rows: r.rows, rowCount: r.rowCount ?? r.rows.length};
        },
        exec: async (sql: string) => {
          await client.query(sql);
        },
        transaction: async <U>(inner: (t: DbClient) => Promise<U>) => inner(txClient),
        getStats: () => this.getStats(),
        close: async () => {},
      };
      const result = await fn(txClient);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getStats() {
    const sizeRes = await this.query<{size_bytes: string}>('SELECT pg_database_size(current_database())::text AS size_bytes');
    const databaseSizeBytes = Number(sizeRes.rows[0]?.size_bytes ?? 0);
    const tables = ['users', 'guardians', 'students', 'enrollments', 'payments', 'audit_logs', 'attendance_records', 'student_results'];
    const tableCounts: Record<string, number> = {};
    for (const tbl of tables) {
      const c = await this.query<{cnt: string}>(`SELECT COUNT(*)::text AS cnt FROM ${tbl}`);
      tableCounts[tbl] = Number(c.rows[0]?.cnt ?? 0);
    }
    return {engine: 'postgres' as const, databaseSizeBytes, tableCounts};
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function dirSizeBytes(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(p);
    else total += fs.statSync(p).size;
  }
  return total;
}

export async function createDatabase(options?: {inMemory?: boolean; dataDir?: string; databaseUri?: string}): Promise<DbClient> {
  const dbUri = options?.databaseUri ?? process.env.DATABASE_URI;
  let client: DbClient;

  if (options?.inMemory) {
    const pg = new PGlite();
    await pg.waitReady;
    client = new PGliteAdapter(pg);
    const schemaSql = fs.readFileSync(path.resolve(process.cwd(), 'server', 'db', 'schema.sql'), 'utf8');
    const rpcSql = fs.readFileSync(path.resolve(process.cwd(), 'server', 'db', 'rpc.sql'), 'utf8');
    await client.exec(schemaSql);
    await client.exec(rpcSql);
  } else if (dbUri && dbUri.trim().length > 0) {
    const pool = new Pool({
      connectionString: dbUri.trim(),
      ssl: dbUri.includes('localhost') || dbUri.includes('127.0.0.1') ? false : {rejectUnauthorized: false},
    });
    client = new PgPoolAdapter(pool);
    const schemaSql = fs.readFileSync(path.resolve(process.cwd(), 'server', 'db', 'schema.sql'), 'utf8');
    const rpcSql = fs.readFileSync(path.resolve(process.cwd(), 'server', 'db', 'rpc.sql'), 'utf8');
    await client.exec(schemaSql);
    await client.exec(rpcSql);
  } else {
    const dir = options?.dataDir ?? path.resolve(process.cwd(), 'data', 'pgdata');
    const schemaSql = fs.readFileSync(path.resolve(process.cwd(), 'server', 'db', 'schema.sql'), 'utf8');
    const rpcSql = fs.readFileSync(path.resolve(process.cwd(), 'server', 'db', 'rpc.sql'), 'utf8');
    fs.mkdirSync(dir, {recursive: true});

    const openAndVerifyLocalPg = async (targetDir: string): Promise<DbClient> => {
      const pg = new PGlite(targetDir);
      await pg.waitReady;
      const adapter = new PGliteAdapter(pg, targetDir);
      try {
        await adapter.exec(schemaSql);
        await adapter.exec(rpcSql);
        // Probe core relation heap files (e.g. after partial snapshot truncation of data/pgdata/base/5/*)
        await adapter.exec(`
          SELECT 1 FROM users LIMIT 1;
          SELECT 1 FROM expense_categories LIMIT 1;
          SELECT 1 FROM fee_plans LIMIT 1;
          SELECT 1 FROM students LIMIT 1;
          SELECT 1 FROM payments LIMIT 1;
          SELECT 1 FROM audit_logs LIMIT 1;
        `);
        return adapter;
      } catch (innerErr) {
        await pg.close().catch(() => {});
        throw innerErr;
      }
    };

    try {
      client = await openAndVerifyLocalPg(dir);
    } catch (err) {
      const backupDir = `${dir}.corrupt-${Date.now()}`;
      console.error(
        `Failed to initialize or verify PGlite directory "${dir}". Quarantining to "${backupDir}" and re-initializing cleanly.`,
        err,
      );
      if (fs.existsSync(dir)) {
        fs.renameSync(dir, backupDir);
      }
      fs.mkdirSync(dir, {recursive: true});
      client = await openAndVerifyLocalPg(dir);
    }
  }

  return client;
}
