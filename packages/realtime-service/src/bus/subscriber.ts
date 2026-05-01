import Redis from 'ioredis';
import { callStatusUpdateSchema } from '@voycelink/contracts';
import { CallStatusUpdate } from '../types';

const CHANNEL = 'call-status-updates';

export function subscribeToCallUpdates(
  onUpdate: (update: CallStatusUpdate) => void,
): void {
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');

  redis.subscribe(CHANNEL, (err) => {
    if (err) console.error('[redis] subscribe error:', err);
    else console.log(`[redis] subscribed to ${CHANNEL}`);
  });

  redis.on('message', (_channel: string, message: string) => {
    try {
      const data = JSON.parse(message);
      const result = callStatusUpdateSchema.safeParse(data);
      if (!result.success) {
        console.error('[redis] invalid message shape:', result.error.message);
        return;
      }
      onUpdate(result.data);
    } catch (err) {
      console.error('[redis] message parse error:', err);
    }
  });
}
