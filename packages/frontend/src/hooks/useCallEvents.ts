'use client';

import { useState, useEffect, useCallback } from 'react';
import { CallEvent, CallStatusUpdate } from '../types';
import { fetchCallEvents } from '../lib/api';
import { getSocket, subscribeToCall, unsubscribeFromCall } from '../lib/socket';

export function useCallEvents(callId: string | null) {
  const [events, setEvents] = useState<CallEvent[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(() => {
    if (!callId) return;
    setLoading(true);
    fetchCallEvents(callId)
      .then(setEvents)
      .catch(() => setEvents([]))
      .finally(() => setLoading(false));
  }, [callId]);

  useEffect(() => {
    if (!callId) {
      setEvents([]);
      return;
    }

    load();

    const socket = getSocket();
    subscribeToCall(callId);

    // Re-fetch event history whenever this call changes
    const onUpdate = (update: CallStatusUpdate) => {
      if (update.callId !== callId) return;
      load();
    };

    socket.on('call_status_update', onUpdate);

    return () => {
      socket.off('call_status_update', onUpdate);
      unsubscribeFromCall(callId);
    };
  }, [callId, load]);

  return { events, loading };
}
