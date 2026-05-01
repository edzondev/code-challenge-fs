import type { QueueId } from '@voycelink/contracts';
import { Call, CallEvent } from '../domain/call';

export interface CallRow {
  id: string;
  type: Call['type'];
  status: Call['status'];
  queue_id: QueueId;
  agent_id: string | null;
  flags: string[];
  sla_deadline: Date | null;
  last_routed_at: Date | null;
  hold_started_at: Date | null;
  start_time: Date;
  end_time: Date | null;
}

export interface CallEventRow {
  id: string;
  call_id: string;
  type: string;
  timestamp: Date;
  metadata: Record<string, unknown> | null;
  idempotency_key: string | null;
}

export function mapCallRow(row: CallRow): Call {
  return new Call(
    row.id,
    row.type,
    row.status,
    row.queue_id,
    row.start_time,
    row.end_time ?? undefined,
    Array.isArray(row.flags) ? row.flags : [],
    row.agent_id ?? undefined,
    row.sla_deadline ?? undefined,
    row.last_routed_at ?? undefined,
    row.hold_started_at ?? undefined,
  );
}

export function mapCallEventRow(row: CallEventRow): CallEvent {
  return new CallEvent(
    row.id,
    row.call_id,
    row.type,
    row.timestamp,
    row.metadata ?? undefined,
  );
}
