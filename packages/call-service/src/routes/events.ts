import { Router, Request, Response } from 'express';
import { eventPayloadSchema } from '@voycelink/contracts';
import type { EventPayload } from '../domain/call';
import { callService } from '../services';
import { apiKeyAuth } from '../middleware/apiKey';
import { InvalidTransitionError, CallNotFoundError } from '../errors';

const router = Router();

function isZodError(e: unknown): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    'issues' in e &&
    Array.isArray((e as { issues: unknown }).issues)
  );
}

router.post('/', apiKeyAuth, async (req: Request, res: Response) => {
  try {
    const payload: EventPayload = eventPayloadSchema.parse(req.body);
    const event = await callService.processEvent(payload);
    res.status(201).json(event);
  } catch (error) {
    if (isZodError(error)) {
      res.status(400).json({
        message: 'Invalid event payload',
        issues: (error as { issues: unknown }).issues,
      });
      return;
    }
    if (error instanceof InvalidTransitionError) {
      res.status(409).json({ message: error.message });
      return;
    }
    if (error instanceof CallNotFoundError) {
      res.status(404).json({ message: error.message });
      return;
    }
    console.error('[events] unexpected error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

export default router;
