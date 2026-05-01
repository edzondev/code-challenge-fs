import { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import { ServerToClientEvents, ClientToServerEvents, CallStatusUpdate } from '../types';

type IoServer = Server<ClientToServerEvents, ServerToClientEvents>;

let io: IoServer;

export function createSocketServer(httpServer: HttpServer): IoServer {
  io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    cors: { origin: '*' },
  });

  io.on('connection', (socket) => {
    console.log(`[ws] client connected    ${socket.id}`);

    // Every client auto-joins the global room for table-level updates
    socket.join('calls:all');

    socket.on('subscribe_call', (callId) => {
      socket.join(callId);
    });

    socket.on('unsubscribe_call', (callId) => {
      socket.leave(callId);
    });

    socket.on('disconnect', () => {
      console.log(`[ws] client disconnected ${socket.id}`);
    });
  });

  return io;
}

export function broadcastStatusUpdate(update: CallStatusUpdate): void {
  if (!io) return;
  // Emit to the specific call room (detail view) AND the global room (table)
  io.to(update.callId).to('calls:all').emit('call_status_update', update);
}
