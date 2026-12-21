// In-process event bus for order status changes. The web app subscribes through
// GET /api/orders/events (server-sent events) to show live tracking in the chat (G3).
import { EventEmitter } from "node:events";

export interface OrderEvent {
  userId: string;
  orderId: string;
  status: string;
}

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(1000);
