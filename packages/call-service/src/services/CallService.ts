import { v4 as uuidv4 } from 'uuid';
import { CallRepository } from '../db/CallRepository';
import { publishStatusUpdate } from '../bus/publisher';
import { InvalidTransitionError, CallNotFoundError } from '../errors';
import type {
  CallStatus,
  EventPayload,
  CallInitiatedPayload,
  CallRoutedPayload,
  CallAnsweredPayload,
  CallHoldPayload,
  CallEndedPayload,
} from '@voycelink/contracts';
import { Call, CallEvent, CallFilters, CallServiceContract } from '../domain/call';

// Defines which events are legal from each status.
// null = no status change (only metadata update).
const VALID_TRANSITIONS: Record<CallStatus, Partial<Record<string, CallStatus | null>>> = {
  waiting: {
    call_routed:   null,      // agent assigned; call stays waiting
    call_answered: 'active',
    call_ended:    'ended',
  },
  active: {
    call_hold:  'on_hold',
    call_ended: 'ended',
  },
  on_hold: {
    call_answered: 'active', // resume from hold
    call_ended:    'ended',
  },
  ended: {}, // terminal — no further transitions
};

export class CallService implements CallServiceContract {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private repo: CallRepository = new CallRepository()) {}

  async processEvent(payload: EventPayload): Promise<CallEvent> {
    switch (payload.event) {
      case 'call_initiated': return this.handleInitiated(payload);
      case 'call_routed':    return this.handleRouted(payload);
      case 'call_answered':  return this.handleAnswered(payload);
      case 'call_hold':      return this.handleHold(payload);
      case 'call_ended':     return this.handleEnded(payload);
    }
  }

  async getCalls(filters: CallFilters): Promise<Call[]> {
    return this.repo.findAll({
      status:  filters.status,
      queueId: filters.queueId,
      limit:   filters.limit,
      cursor:  filters.cursor,
    });
  }

  async getCallEvents(callId: string): Promise<CallEvent[]> {
    const call = await this.repo.findById(callId);
    if (!call) throw new CallNotFoundError(callId);
    return this.repo.findEventsByCallId(callId);
  }

  // ─── Event handlers ──────────────────────────────────────────────────────

  private async handleInitiated(payload: CallInitiatedPayload): Promise<CallEvent> {
    const { callId, type, queueId } = payload;

    const existing = await this.repo.findById(callId);
    if (existing) throw new InvalidTransitionError(`Call ${callId} already exists`);

    const now = new Date();
    const slaDeadline = new Date(now.getTime() + 30_000);
    const eventId = uuidv4();

    const callEvent = await this.repo.transaction(async (tx) => {
      await this.repo.insert({ id: callId, type, queueId, slaDeadline }, tx);
      await this.repo.appendEvent(
        { id: eventId, callId, type: 'call_initiated', metadata: { type, queueId } },
        tx,
      );
      return new CallEvent(eventId, callId, 'call_initiated', now, { type, queueId });
    });

    await publishStatusUpdate({
      callId,
      status:    'waiting',
      eventType: 'call_initiated',
      timestamp: now.toISOString(),
      metadata:  { type, queueId },
    });

    // SLA: flag if still waiting after 30s
    this.scheduleTimer(`sla:${callId}`, 30_000, async () => {
      const call = await this.repo.findById(callId);
      if (call?.status === 'waiting') {
        await this.repo.updateStatus(callId, 'waiting', {
          flags: [...call.flags, 'sla_breach_wait'],
        });
        await publishStatusUpdate({
          callId,
          status:    'waiting',
          eventType: 'call_sla_breached',
          timestamp: new Date().toISOString(),
        });
      }
    });

    return callEvent;
  }

  private async handleRouted(payload: CallRoutedPayload): Promise<CallEvent> {
    const { callId, agentId, routingTime } = payload;
    const call = await this.requireCall(callId, 'call_routed');

    const now = new Date();
    const eventId = uuidv4();

    const callEvent = await this.repo.transaction(async (tx) => {
      await this.repo.updateStatus(callId, call.status, { agentId, lastRoutedAt: now }, tx);
      await this.repo.appendEvent(
        { id: eventId, callId, type: 'call_routed', metadata: { agentId, routingTime } },
        tx,
      );
      return new CallEvent(eventId, callId, 'call_routed', now, { agentId, routingTime });
    });

    await publishStatusUpdate({
      callId,
      status:    call.status,
      eventType: 'call_routed',
      timestamp: now.toISOString(),
      metadata:  { agentId, routingTime },
    });

    // Re-route required if still waiting after 15s
    this.scheduleTimer(`reroute:${callId}`, 15_000, async () => {
      const current = await this.repo.findById(callId);
      if (current?.status === 'waiting') {
        await publishStatusUpdate({
          callId,
          status:    'waiting',
          eventType: 'call_reroute_required',
          timestamp: new Date().toISOString(),
          metadata:  { previousAgentId: agentId },
        });
      }
    });

    return callEvent;
  }

  private async handleAnswered(payload: CallAnsweredPayload): Promise<CallEvent> {
    const { callId, waitTime } = payload;
    const call = await this.requireCall(callId, 'call_answered');

    this.clearTimers(callId, ['sla', 'reroute']);

    const now = new Date();
    const eventId = uuidv4();
    const flagged = waitTime > 30;
    const flags = flagged ? [...call.flags, 'sla_breach_wait'] : call.flags;

    const callEvent = await this.repo.transaction(async (tx) => {
      await this.repo.updateStatus(callId, 'active', { flags, holdStartedAt: null }, tx);
      await this.repo.appendEvent(
        { id: eventId, callId, type: 'call_answered', metadata: { waitTime, flagged } },
        tx,
      );
      return new CallEvent(eventId, callId, 'call_answered', now, { waitTime, flagged });
    });

    await publishStatusUpdate({
      callId,
      status:    'active',
      eventType: 'call_answered',
      timestamp: now.toISOString(),
      metadata:  { waitTime, flagged },
    });

    return callEvent;
  }

  private async handleHold(payload: CallHoldPayload): Promise<CallEvent> {
    const { callId, holdDuration } = payload;
    const call = await this.requireCall(callId, 'call_hold');

    const now = new Date();
    const eventId = uuidv4();
    const flagged = holdDuration > 60;
    const flags = flagged ? [...call.flags, 'hold_exceeded'] : call.flags;

    const callEvent = await this.repo.transaction(async (tx) => {
      await this.repo.updateStatus(callId, 'on_hold', { flags, holdStartedAt: now }, tx);
      await this.repo.appendEvent(
        { id: eventId, callId, type: 'call_hold', metadata: { holdDuration, flagged } },
        tx,
      );
      return new CallEvent(eventId, callId, 'call_hold', now, { holdDuration, flagged });
    });

    await publishStatusUpdate({
      callId,
      status:    'on_hold',
      eventType: 'call_hold',
      timestamp: now.toISOString(),
      metadata:  { holdDuration, flagged },
    });

    return callEvent;
  }

  private async handleEnded(payload: CallEndedPayload): Promise<CallEvent> {
    const { callId, endReason, duration } = payload;
    const call = await this.requireCall(callId, 'call_ended');

    this.clearAllTimers(callId);

    const now = new Date();
    const eventId = uuidv4();
    const flagged = duration < 10;
    const flags = flagged ? [...call.flags, 'short_call'] : call.flags;

    const callEvent = await this.repo.transaction(async (tx) => {
      await this.repo.updateStatus(callId, 'ended', { flags, endTime: now }, tx);
      await this.repo.appendEvent(
        { id: eventId, callId, type: 'call_ended', metadata: { endReason, duration, flagged } },
        tx,
      );
      return new CallEvent(eventId, callId, 'call_ended', now, { endReason, duration, flagged });
    });

    await publishStatusUpdate({
      callId,
      status:    'ended',
      eventType: 'call_ended',
      timestamp: now.toISOString(),
      metadata:  { endReason, duration, flagged },
    });

    return callEvent;
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private async requireCall(callId: string, event: string): Promise<Call> {
    const call = await this.repo.findById(callId);
    if (!call) throw new CallNotFoundError(callId);

    const allowed = VALID_TRANSITIONS[call.status];
    if (!(event in allowed)) {
      throw new InvalidTransitionError(
        `Cannot apply '${event}' to call in status '${call.status}'`,
      );
    }
    return call;
  }

  private scheduleTimer(key: string, ms: number, fn: () => Promise<void>): void {
    this.clearTimer(key);
    this.timers.set(
      key,
      setTimeout(async () => {
        this.timers.delete(key);
        try { await fn(); } catch { /* timer errors are non-fatal */ }
      }, ms),
    );
  }

  private clearTimer(key: string): void {
    const t = this.timers.get(key);
    if (t) { clearTimeout(t); this.timers.delete(key); }
  }

  private clearTimers(callId: string, prefixes: string[]): void {
    for (const prefix of prefixes) this.clearTimer(`${prefix}:${callId}`);
  }

  private clearAllTimers(callId: string): void {
    for (const key of [...this.timers.keys()]) {
      if (key.endsWith(`:${callId}`)) this.clearTimer(key);
    }
  }
}
