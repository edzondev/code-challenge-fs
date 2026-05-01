import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';

// vi.mock is hoisted — these run before any imports below
vi.mock('../config', () => ({
  config: {
    port: 3001,
    databaseUrl: 'postgresql://localhost/test',
    redisUrl:    'redis://localhost:6379',
    apiKey:      'test-key',
  },
}));

vi.mock('../services', () => ({
  callService: {
    processEvent:   vi.fn(),
    getCalls:       vi.fn(),
    getCallEvents:  vi.fn(),
  },
}));

import eventsRouter         from './events';
import { callService }      from '../services';
import { InvalidTransitionError, CallNotFoundError } from '../errors';

const app = express();
app.use(express.json());
app.use('/api/events', eventsRouter);

const VALID_PAYLOAD = {
  event:   'call_initiated',
  callId:  'c-test-1',
  type:    'voice',
  queueId: 'medical_english',
} as const;

const MOCK_EVENT = {
  id:        'evt-1',
  callId:    'c-test-1',
  type:      'call_initiated',
  timestamp: new Date().toISOString(),
  metadata:  { type: 'voice', queueId: 'medical_english' },
};

describe('POST /api/events', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns 201 and the event for a valid call_initiated payload', async () => {
    vi.mocked(callService.processEvent).mockResolvedValueOnce(MOCK_EVENT as never);

    const res = await request(app)
      .post('/api/events')
      .set('x-api-key', 'test-key')
      .send(VALID_PAYLOAD);

    expect(res.status).toBe(201);
    expect(res.body.callId).toBe('c-test-1');
    expect(res.body.type).toBe('call_initiated');
    expect(callService.processEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'call_initiated', callId: 'c-test-1' }),
    );
  });

  it('returns 400 for an invalid payload (missing required fields)', async () => {
    const res = await request(app)
      .post('/api/events')
      .set('x-api-key', 'test-key')
      .send({ event: 'call_initiated', callId: 'c-1' }); // missing type + queueId

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid event payload');
    expect(res.body.issues).toBeDefined();
  });

  it('returns 400 for unknown event type', async () => {
    const res = await request(app)
      .post('/api/events')
      .set('x-api-key', 'test-key')
      .send({ event: 'call_unknown', callId: 'c-1' });

    expect(res.status).toBe(400);
  });

  it('returns 401 when the API key is missing', async () => {
    const res = await request(app)
      .post('/api/events')
      .send(VALID_PAYLOAD);

    expect(res.status).toBe(401);
    expect(callService.processEvent).not.toHaveBeenCalled();
  });

  it('returns 401 when the API key is wrong', async () => {
    const res = await request(app)
      .post('/api/events')
      .set('x-api-key', 'wrong-key')
      .send(VALID_PAYLOAD);

    expect(res.status).toBe(401);
  });

  it('returns 409 when the service throws InvalidTransitionError', async () => {
    vi.mocked(callService.processEvent).mockRejectedValueOnce(
      new InvalidTransitionError('Call c-test-1 already exists'),
    );

    const res = await request(app)
      .post('/api/events')
      .set('x-api-key', 'test-key')
      .send(VALID_PAYLOAD);

    expect(res.status).toBe(409);
    expect(res.body.message).toContain('already exists');
  });

  it('returns 404 when the service throws CallNotFoundError', async () => {
    vi.mocked(callService.processEvent).mockRejectedValueOnce(
      new CallNotFoundError('c-missing'),
    );

    const res = await request(app)
      .post('/api/events')
      .set('x-api-key', 'test-key')
      .send({ event: 'call_answered', callId: 'c-missing', waitTime: 10 });

    expect(res.status).toBe(404);
  });
});
