import Redis from 'ioredis';
import { config } from '../config';
import type { CallStatusUpdate } from '../domain/call';

const redis = new Redis(config.redisUrl);

export const CHANNEL = 'call-status-updates';

export async function publishStatusUpdate(update: CallStatusUpdate): Promise<void> {
  try {
    await redis.publish(CHANNEL, JSON.stringify(update));
  } catch (err) {
    console.error('[publisher] publish failed, queuing for retry:', err);
    try {
      await redis.rpush('failed-publishes', JSON.stringify({ channel: CHANNEL, payload: update }));
    } catch {
      console.error('[publisher] dead-letter queue also failed, dropping message');
    }
  }
}
