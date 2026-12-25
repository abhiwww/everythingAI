import { activeTransaction, db, isPostgresConfigured } from './index.js';
import type { PoolClient } from 'pg';

export class WorkflowError extends Error {
  isOperational = true;
  constructor(public statusCode: number, message: string) { super(message); }
}

// Booking guarantees require a real database, never the demo SQL emulator.
export async function transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (!isPostgresConfigured()) throw new WorkflowError(503, 'Booking requires PostgreSQL. Demo chat remains available.');
  const current = activeTransaction.getStore();
  if (current) return fn(current);
  const client = await db().connect();
  try {
    await client.query('BEGIN');
    const result = await activeTransaction.run(client, () => fn(client));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    if (['23505', '23P01', '40001', '40P01'].includes((error as any).code)) {
      throw new WorkflowError(409, 'This request or time slot has already been taken. Refresh and try again.');
    }
    throw error;
  } finally { client.release(); }
}
