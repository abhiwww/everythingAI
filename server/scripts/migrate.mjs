// Versioned PostgreSQL migration runner.
// Applies migrations/*.sql once, in filename order, under a PostgreSQL advisory
// lock, and records a SHA-256 checksum for every applied file.
//
// Usage: DATABASE_URL=postgresql://... node scripts/migrate.mjs [--status]
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const migrationsDir = path.join(root, 'migrations');
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is required to run migrations.');
  process.exit(1);
}

const LOCK_KEY = 0x53484f50; // "SHOP"
const pool = new pg.Pool({ connectionString, max: 1 });
const client = await pool.connect();
try {
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  const applied = new Map(
    (await client.query('SELECT name, checksum FROM schema_migrations')).rows.map((row) => [
      row.name,
      row.checksum,
    ]),
  );
  const files = (await readdir(migrationsDir)).filter((file) => /^\d+.*\.sql$/.test(file)).sort();

  if (process.argv.includes('--status')) {
    for (const file of files) {
      console.log(`${applied.has(file) ? 'applied' : 'pending'}  ${file}`);
    }
  } else {
    let ran = 0;
    for (const file of files) {
      const sql = await readFile(path.join(migrationsDir, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const existing = applied.get(file);
      if (existing) {
        if (existing !== checksum) {
          throw new Error(`Migration ${file} was modified after it was applied. Add a new migration instead.`);
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [file, checksum]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${error?.message ?? error}`);
      }
      ran++;
      console.log(`applied  ${file}`);
    }
    console.log(ran ? `Migrations complete: ${ran} applied.` : 'Migrations up to date.');
  }
} finally {
  await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
  client.release();
  await pool.end();
}
