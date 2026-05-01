import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../config', () => ({ config: { port: 3001, databaseUrl: 'postgresql://localhost/test', redisUrl: 'redis://localhost:6379', apiKey: 'test-key' } }));
vi.mock('../db/client', () => ({ db: {} }));
import { CallService } from './CallService';
import { CallRepository } from '../db/CallRepository';
import { Call, CallEvent } from '../domain/call';
import type { CallStatus, CallType, QueueId } from '../domain/call';
import { InvalidTransitionError, CallNotFoundError } from '../errors';

// Prevent real Redis from being created when publisher is imported
vi.mock('../bus/publisher', () => ({
  publishStatusUpdate: vi.fn().mockResolvedValue(undefined),
}));

// ─── In-memory fake repository ───────────────────────────────────────────────

class FakeCallRepository extends CallRepository {
  calls  = new Map<string, Call>();
  events: CallEvent[] = [];

  constructor() { super({} as never); }

  override async findById(id: string): Promise<Call | null> {
    return this.calls.get(id) ?? null;
  }

  override async insert(input: {
    id: string; type: CallType; queueId: QueueId; slaDeadline: Date;
  }): Promise<void> {
    this.calls.set(
      input.id,
      new Call(input.id, input.type, 'waiting', input.queueId, new Date(),
               undefined, [], undefined, input.slaDeadline),
    );
  }

  override async updateStatus(
    id: string,
    status: CallStatus,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const call = this.calls.get(id);
    if (!call) return;
    call.status = status;
    if (Array.isArray(extra.flags))    call.flags       = extra.flags as string[];
    if (extra.agentId)                 call.agentId     = extra.agentId as string;
    if (extra.endTime instanceof Date) call.endTime     = extra.endTime;
    if ('holdStartedAt' in extra)      call.holdStartedAt = (extra.holdStartedAt as Date | undefined) ?? undefined;
  }

  override async appendEvent(input: {
    id: string; callId: string; type: string; metadata?: Record<string, unknown>;
  }): Promise<void> {
    this.events.push(new CallEvent(input.id, input.callId, input.type, new Date(), input.metadata));
  }

  override async findEventsByCallId(callId: string): Promise<CallEvent[]> {
    return this.events.filter((e) => e.callId === callId);
  }

  override async transaction<T>(fn: (client: never) => Promise<T>): Promise<T> {
    return fn(null as never);
  }
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('CallService', () => {
  let service: CallService;
  let repo: FakeCallRepository;

  beforeEach(() => {
    repo    = new FakeCallRepository();
    service = new CallService(repo);
    vi.clearAllMocks();
  });

  it('processes call_initiated and persists the call', async () => {
    const event = await service.processEvent({
      event: 'call_initiated', callId: 'c-1', type: 'voice', queueId: 'medical_english',
    });

    expect(event.type).toBe('call_initiated');
    expect(event.callId).toBe('c-1');

    const call = await repo.findById('c-1');
    expect(call?.status).toBe('waiting');
    expect(call?.queueId).toBe('medical_english');
  });

  it('processes call_answered and updates call status to active', async () => {
    await service.processEvent({ event: 'call_initiated', callId: 'c-2', type: 'voice', queueId: 'medical_english' });
    await service.processEvent({ event: 'call_routed',    callId: 'c-2', agentId: 'agent-1', routingTime: 5 });
    await service.processEvent({ event: 'call_answered',  callId: 'c-2', waitTime: 10 });

    const call = await repo.findById('c-2');
    expect(call?.status).toBe('active');
  });

  it('flags call_answered when waitTime exceeds 30 seconds', async () => {
    await service.processEvent({ event: 'call_initiated', callId: 'c-3', type: 'voice', queueId: 'medical_english' });
    await service.processEvent({ event: 'call_answered',  callId: 'c-3', waitTime: 35 });

    const call = await repo.findById('c-3');
    expect(call?.flags).toContain('sla_breach_wait');

    const events = await repo.findEventsByCallId('c-3');
    const answeredEvent = events.find((e) => e.type === 'call_answered');
    expect(answeredEvent?.metadata?.flagged).toBe(true);
  });

  it('does NOT flag call_answered when waitTime is exactly 30 seconds', async () => {
    await service.processEvent({ event: 'call_initiated', callId: 'c-3b', type: 'voice', queueId: 'medical_english' });
    await service.processEvent({ event: 'call_answered',  callId: 'c-3b', waitTime: 30 });

    const call = await repo.findById('c-3b');
    expect(call?.flags).not.toContain('sla_breach_wait');
  });

  it('flags call_hold when holdDuration exceeds 60 seconds', async () => {
    await service.processEvent({ event: 'call_initiated', callId: 'c-4', type: 'voice', queueId: 'medical_english' });
    await service.processEvent({ event: 'call_answered',  callId: 'c-4', waitTime: 10 });
    await service.processEvent({ event: 'call_hold',      callId: 'c-4', holdDuration: 70 });

    const call = await repo.findById('c-4');
    expect(call?.flags).toContain('hold_exceeded');
  });

  it('flags call_ended when duration is under 10 seconds', async () => {
    await service.processEvent({ event: 'call_initiated', callId: 'c-5', type: 'voice', queueId: 'medical_english' });
    await service.processEvent({ event: 'call_answered',  callId: 'c-5', waitTime: 5 });
    await service.processEvent({ event: 'call_ended',     callId: 'c-5', endReason: 'completed', duration: 5 });

    const call = await repo.findById('c-5');
    expect(call?.flags).toContain('short_call');
  });

  it('does NOT flag call_ended when duration is exactly 10 seconds', async () => {
    await service.processEvent({ event: 'call_initiated', callId: 'c-5b', type: 'voice', queueId: 'medical_english' });
    await service.processEvent({ event: 'call_answered',  callId: 'c-5b', waitTime: 5 });
    await service.processEvent({ event: 'call_ended',     callId: 'c-5b', endReason: 'completed', duration: 10 });

    const call = await repo.findById('c-5b');
    expect(call?.flags).not.toContain('short_call');
  });

  it('throws InvalidTransitionError for invalid state transitions', async () => {
    await service.processEvent({ event: 'call_initiated', callId: 'c-6', type: 'voice', queueId: 'medical_english' });
    await service.processEvent({ event: 'call_answered',  callId: 'c-6', waitTime: 5 });
    await service.processEvent({ event: 'call_ended',     callId: 'c-6', endReason: 'completed', duration: 30 });

    await expect(
      service.processEvent({ event: 'call_hold', callId: 'c-6', holdDuration: 10 }),
    ).rejects.toThrow(InvalidTransitionError);
  });

  it('throws CallNotFoundError for unknown callId', async () => {
    await expect(
      service.processEvent({ event: 'call_answered', callId: 'no-such-call', waitTime: 5 }),
    ).rejects.toThrow(CallNotFoundError);
  });

  it('throws InvalidTransitionError when call_initiated is sent twice for same callId', async () => {
    await service.processEvent({ event: 'call_initiated', callId: 'c-7', type: 'voice', queueId: 'medical_english' });

    await expect(
      service.processEvent({ event: 'call_initiated', callId: 'c-7', type: 'voice', queueId: 'medical_english' }),
    ).rejects.toThrow(InvalidTransitionError);
  });

  it('resolves call from on_hold back to active via call_answered', async () => {
    await service.processEvent({ event: 'call_initiated', callId: 'c-8', type: 'voice', queueId: 'medical_english' });
    await service.processEvent({ event: 'call_answered',  callId: 'c-8', waitTime: 5 });
    await service.processEvent({ event: 'call_hold',      callId: 'c-8', holdDuration: 10 });
    await service.processEvent({ event: 'call_answered',  callId: 'c-8', waitTime: 0 });

    const call = await repo.findById('c-8');
    expect(call?.status).toBe('active');
  });
});
