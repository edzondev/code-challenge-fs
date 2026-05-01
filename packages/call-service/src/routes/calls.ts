import { Router, Request, Response } from 'express';
import type { QueueId } from '@voycelink/contracts';
import type { CallFilters, CallStatus } from '../domain/call';
import { callService } from '../services';
import { CallNotFoundError } from '../errors';

const router = Router();

router.get('/', async (req: Request, res: Response) => {
  try {
    const filters: CallFilters = {
      status:
        typeof req.query.status === 'string'
          ? (req.query.status as CallStatus | 'all')
          : undefined,
      queueId:
        typeof req.query.queueId === 'string'
          ? (req.query.queueId as QueueId)
          : undefined,
      limit:
        typeof req.query.limit === 'string'
          ? parseInt(req.query.limit, 10)
          : undefined,
      cursor:
        typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
    };
    const calls = await callService.getCalls(filters);
    res.json(calls);
  } catch (_error) {
    res.status(500).json({ message: 'Internal server error' });
  }
});

router.get('/:id/events', async (req: Request, res: Response) => {
  try {
    const events = await callService.getCallEvents(req.params.id);
    res.json(events);
  } catch (error) {
    if (error instanceof CallNotFoundError) {
      res.status(404).json({ message: (error as Error).message });
      return;
    }
    res.status(500).json({ message: 'Internal server error' });
  }
});

export default router;
