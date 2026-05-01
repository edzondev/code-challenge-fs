import { Pool, PoolClient } from 'pg';
import { db } from './client';
import type { CallStatus, CallType, QueueId } from '../domain/call';
import { Call, CallEvent } from '../domain/call';
import { mapCallRow, mapCallEventRow, CallRow, CallEventRow } from './mappers';

export interface InsertCallInput {
  id: string;
  type: CallType;
  queueId: QueueId;
  slaDeadline: Date;
}

export interface UpdateStatusInput {
  agentId?: string;
  lastRoutedAt?: Date;
  holdStartedAt?: Date | null;
  endTime?: Date;
  flags?: string[];
}

export interface AppendEventInput {
  id: string;
  callId: string;
  type: string;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
}

export class CallRepository {
  constructor(protected pool: Pool = db) {}

  async findById(id: string, client?: PoolClient): Promise<Call | null> {
    const pg = client ?? this.pool;
    const res = await pg.query<CallRow>('SELECT * FROM calls WHERE id = $1', [id]);
    return res.rows[0] ? mapCallRow(res.rows[0]) : null;
  }

  async insert(input: InsertCallInput, client?: PoolClient): Promise<void> {
    const pg = client ?? this.pool;
    await pg.query(
      `INSERT INTO calls (id, type, status, queue_id, sla_deadline)
       VALUES ($1, $2, 'waiting', $3, $4)`,
      [input.id, input.type, input.queueId, input.slaDeadline],
    );
  }

  async updateStatus(
    id: string,
    status: CallStatus,
    extra: UpdateStatusInput = {},
    client?: PoolClient,
  ): Promise<void> {
    const pg = client ?? this.pool;
    const sets: string[] = ['status = $2'];
    const vals: unknown[] = [id, status];
    let i = 3;

    if (extra.agentId !== undefined)     { sets.push(`agent_id = $${i++}`);       vals.push(extra.agentId); }
    if (extra.lastRoutedAt !== undefined) { sets.push(`last_routed_at = $${i++}`); vals.push(extra.lastRoutedAt); }
    if ('holdStartedAt' in extra)         { sets.push(`hold_started_at = $${i++}`);vals.push(extra.holdStartedAt ?? null); }
    if (extra.endTime !== undefined)      { sets.push(`end_time = $${i++}`);        vals.push(extra.endTime); }
    if (extra.flags !== undefined)        { sets.push(`flags = $${i++}`);           vals.push(JSON.stringify(extra.flags)); }

    await pg.query(`UPDATE calls SET ${sets.join(', ')} WHERE id = $1`, vals);
  }

  async appendEvent(input: AppendEventInput, client?: PoolClient): Promise<void> {
    const pg = client ?? this.pool;
    await pg.query(
      `INSERT INTO call_events (id, call_id, type, metadata, idempotency_key)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        input.id,
        input.callId,
        input.type,
        input.metadata != null ? JSON.stringify(input.metadata) : null,
        input.idempotencyKey ?? null,
      ],
    );
  }

  async findEventByIdempotencyKey(key: string): Promise<CallEvent | null> {
    const res = await this.pool.query<CallEventRow>(
      `SELECT * FROM call_events WHERE idempotency_key = $1`,
      [key],
    );
    return res.rows[0] ? mapCallEventRow(res.rows[0]) : null;
  }

  async findAll(filters: {
    status?: string;
    queueId?: string;
    limit?: number;
    cursor?: string;
  }): Promise<Call[]> {
    const conds: string[] = [];
    const vals: unknown[] = [];
    let i = 1;

    if (filters.status && filters.status !== 'all') {
      conds.push(`status = $${i++}`);
      vals.push(filters.status);
    }
    if (filters.queueId) {
      conds.push(`queue_id = $${i++}`);
      vals.push(filters.queueId);
    }
    if (filters.cursor) {
      conds.push(`start_time < $${i++}`);
      vals.push(filters.cursor);
    }

    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const limit = filters.limit ?? 50;
    vals.push(limit);

    const res = await this.pool.query<CallRow>(
      `SELECT * FROM calls ${where} ORDER BY start_time DESC LIMIT $${i}`,
      vals,
    );
    return res.rows.map(mapCallRow);
  }

  async findEventsByCallId(callId: string): Promise<CallEvent[]> {
    const res = await this.pool.query<CallEventRow>(
      `SELECT * FROM call_events WHERE call_id = $1 ORDER BY timestamp ASC`,
      [callId],
    );
    return res.rows.map(mapCallEventRow);
  }

  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
