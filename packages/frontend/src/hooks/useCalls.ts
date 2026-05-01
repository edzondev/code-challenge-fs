'use client';

import { useState, useEffect, useCallback } from 'react';
import { Call, CallFilters, CallStatusUpdate } from '../types';
import { fetchCalls } from '../lib/api';
import { getSocket } from '../lib/socket';

export function useCalls(filters: CallFilters) {
  const [calls, setCalls] = useState<Call[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchCalls(filters);
      setCalls(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load calls');
    } finally {
      setLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters.status, filters.queueId]);

  // Re-fetch whenever filters change
  useEffect(() => {
    load();
  }, [load]);

  // Socket.io: connect once, reconcile updates in real time
  useEffect(() => {
    const socket = getSocket();
    socket.connect();

    const onConnect    = () => setConnected(true);
    const onDisconnect = () => setConnected(false);

    const onUpdate = (update: CallStatusUpdate) => {
      setCalls((prev) => {
        const idx = prev.findIndex((c) => c.id === update.callId);
        if (idx === -1) {
          // Call not in current list — re-fetch to include it
          load();
          return prev;
        }
        const next = [...prev];
        const patch: Partial<Call> = { status: update.status };
        if (update.status === 'ended') patch.endTime = update.timestamp;
        next[idx] = { ...next[idx], ...patch };
        return next;
      });
    };

    socket.on('connect',            onConnect);
    socket.on('disconnect',         onDisconnect);
    socket.on('call_status_update', onUpdate);

    if (socket.connected) setConnected(true);

    return () => {
      socket.off('connect',            onConnect);
      socket.off('disconnect',         onDisconnect);
      socket.off('call_status_update', onUpdate);
    };
  }, [load]);

  return { calls, loading, error, connected, setCalls };
}
