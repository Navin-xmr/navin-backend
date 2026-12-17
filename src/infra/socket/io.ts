import { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import { config } from '../../config/index.js';
import { notifyShipmentUsers } from '../notifications/notify.js';
import { socketAuth } from '../../shared/middleware/socketAuth.js';
import {
  joinShipmentRoom,
  leaveAllShipmentRoomsOnDisconnect,
  leaveShipmentRoom,
  shipmentRoomName,
} from './shipmentRooms.js';
import {
  SOCKET_EVENTS,
  type TelemetryUpdatePayload,
  type AnomalyAlertPayload,
  type StatusUpdatePayload,
  type SettlementStatusPayload,
  type NotificationPayload,
} from '../../shared/types/socketEvents.js';
import {
  fanoutAnomalyDetected,
  fanoutLocationUpdate,
  fanoutSettlementStatus,
  fanoutStatusUpdate,
  safeFanout,
} from '../sse/fanout.js';
import { logger } from '../../shared/logger/logger.js';
import { recordShipmentEvent } from '../redis/shipmentRecentEvents.js';
let io: Server | null = null;
/** Tracks connected sockets: socket.id → userId */ const activeUsers = new Map<string, string>();
export function getActiveUsers(): ReadonlyMap<string, string> {
  return activeUsers;
}
export function initSocketIO(httpServer: HttpServer): Server {
  const allowedOrigins = config.allowedOrigins;
  io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins.length > 0 ? allowedOrigins : false,
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });
  io.use(socketAuth);
  io.on('connection', socket => {
    if (socket.user?.userId) {
      activeUsers.set(socket.id, socket.user.userId);
    }
    leaveAllShipmentRoomsOnDisconnect(socket);
    socket.on('disconnecting', reason => {
      logger.info(
        { socketId: socket.id, reason, rooms: [...socket.rooms] },
        `[Socket] Disconnecting: ${socket.id} | Reason: ${reason} | Rooms: ${[...socket.rooms].join(', ')}`
      );
    });
    socket.on('disconnect', reason => {
      logger.info({ socketId: socket.id, reason }, 'Socket client disconnected');
      activeUsers.delete(socket.id);
    });
    socket.on('join_shipment', async (shipmentId: string) => {
      await joinShipmentRoom(socket, shipmentId);
    });
    socket.on('leave_shipment', async (shipmentId: string) => {
      await leaveShipmentRoom(socket, shipmentId);
    });
  });
  return io;
}
export function getIO(): Server {
  if (!io) throw new Error('Socket.io not initialized');
  return io;
}
export function closeSocketIO(): Promise<void> {
  return new Promise(resolve => {
    if (io) {
      io.close(() => resolve());
      io = null;
    } else {
      resolve();
    }
  });
}
/** * Emits `anomaly:detected` to the shipment room and fans out SSE. */ export function emitAnomalyDetected(
  shipmentId: string,
  anomaly: AnomalyAlertPayload
): void {
  const { type: anomalyType, ...anomalyFields } = anomaly;
  void recordShipmentEvent(shipmentId, {
    ...anomalyFields,
    type: SOCKET_EVENTS.ANOMALY_DETECTED,
    anomalyType,
  });
  getIO().to(shipmentRoomName(shipmentId)).emit(SOCKET_EVENTS.ANOMALY_DETECTED, anomaly);
  void safeFanout(SOCKET_EVENTS.ANOMALY_DETECTED, shipmentId, () =>
    fanoutAnomalyDetected(shipmentId, anomaly)
  );
  void notifyShipmentUsers(
    shipmentId,
    { type: 'shipments', title: 'Anomaly detected', description: anomaly.message },
    emitNotificationNew
  );
}
/** * Emits `location:update` to the shipment room and fans out SSE. */ export function emitTelemetryUpdate(
  shipmentId: string,
  telemetry: TelemetryUpdatePayload
): void {
  void recordShipmentEvent(shipmentId, { type: SOCKET_EVENTS.LOCATION_UPDATE, ...telemetry });
  getIO().to(shipmentRoomName(shipmentId)).emit(SOCKET_EVENTS.LOCATION_UPDATE, telemetry);
  void safeFanout(SOCKET_EVENTS.LOCATION_UPDATE, shipmentId, () =>
    fanoutLocationUpdate(shipmentId, telemetry)
  );
}
/** * Emits `shipment:status` to the shipment room and fans out SSE. */ export function emitStatusUpdate(
  shipmentId: string,
  statusData: StatusUpdatePayload
): void {
  void recordShipmentEvent(shipmentId, { type: SOCKET_EVENTS.SHIPMENT_STATUS, ...statusData });
  getIO().to(shipmentRoomName(shipmentId)).emit(SOCKET_EVENTS.SHIPMENT_STATUS, statusData);
  void safeFanout(SOCKET_EVENTS.SHIPMENT_STATUS, shipmentId, () =>
    fanoutStatusUpdate(shipmentId, statusData)
  );
  void notifyShipmentUsers(
    shipmentId,
    {
      type: 'shipments',
      event: statusData.status === 'DELIVERED' ? 'delivery_confirmed' : 'status_changed',
      title: 'Shipment status updated',
      description: `Shipment is now ${statusData.status}`,
    },
    emitNotificationNew
  );
}
/** * Emits `settlement:status` to the shipment room and fans out SSE. */ export function emitPaymentStatusChange(
  shipmentId: string,
  settlementData: SettlementStatusPayload
): void {
  void recordShipmentEvent(shipmentId, {
    type: SOCKET_EVENTS.SETTLEMENT_STATUS,
    ...settlementData,
  });
  getIO().to(shipmentRoomName(shipmentId)).emit(SOCKET_EVENTS.SETTLEMENT_STATUS, settlementData);
  void safeFanout(SOCKET_EVENTS.SETTLEMENT_STATUS, shipmentId, () =>
    fanoutSettlementStatus(shipmentId, settlementData)
  );
  void notifyShipmentUsers(
    shipmentId,
    {
      type: 'settlements',
      event: 'payment_received',
      title: 'Settlement updated',
      description: `Settlement moved from ${settlementData.oldStatus} to ${settlementData.newStatus}`,
    },
    emitNotificationNew
  );
}
/** * Emits `notification:new` to a user-scoped room. */ export function emitNotificationNew(
  recipientId: string,
  notification: NotificationPayload
): void {
  getIO().to(recipientId).emit(SOCKET_EVENTS.NOTIFICATION_NEW, notification);
}
