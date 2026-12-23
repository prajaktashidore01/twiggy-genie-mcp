// Order lifecycle: PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED.
// The status is a pure function of how much (simulated) time has passed since the order
// was placed. That keeps the simulator simple and correct even if the server sleeps
// (free hosting) and wakes up later: on the next read every order catches up.
import type { OrderStatus } from "./types.js";

export const FLOW: OrderStatus[] = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

/** Orders can be cancelled until the kitchen starts cooking. */
export const CANCELLABLE: OrderStatus[] = ["PLACED", "ACCEPTED"];

export const ACCEPT_AFTER_MINUTES = 1;

export interface Timeline {
  status: OrderStatus;
  at: number; // minutes after placing
}

/** When the order reaches each status, in simulated minutes after it was placed. */
export function timeline(prepMinutes: number, travelMinutes: number): Timeline[] {
  const accepted = ACCEPT_AFTER_MINUTES;
  const preparing = accepted + 1;
  const outForDelivery = preparing + Math.max(1, prepMinutes - 2);
  const delivered = outForDelivery + Math.max(1, travelMinutes);
  return [
    { status: "PLACED", at: 0 },
    { status: "ACCEPTED", at: accepted },
    { status: "PREPARING", at: preparing },
    { status: "OUT_FOR_DELIVERY", at: outForDelivery },
    { status: "DELIVERED", at: delivered },
  ];
}

/** The status an order should have after elapsedMinutes of simulated time. */
export function statusAfter(elapsedMinutes: number, prepMinutes: number, travelMinutes: number): OrderStatus {
  let current: OrderStatus = "PLACED";
  for (const step of timeline(prepMinutes, travelMinutes)) {
    if (elapsedMinutes >= step.at) current = step.status;
  }
  return current;
}

/**
 * Simulated minutes elapsed between two real moments, given the simulator speed.
 *
 * At demo speed (60x) cooking would start 2 real seconds after ordering, so nobody could ever
 * cancel. `graceSeconds` is real time during which the clock runs slowly, stopping just short of
 * PREPARING; after it, the clock runs at full speed.
 */
export function simulatedMinutes(placedAt: Date, now: Date, speed: number, graceSeconds = 0): number {
  const seconds = (now.getTime() - placedAt.getTime()) / 1000;
  const beforeCooking = ACCEPT_AFTER_MINUTES + 0.9;
  if (graceSeconds <= 0 || (graceSeconds / 60) * speed <= beforeCooking) return (seconds / 60) * speed;
  if (seconds <= graceSeconds) return (seconds / graceSeconds) * beforeCooking;
  return beforeCooking + ((seconds - graceSeconds) / 60) * speed;
}

/** Statuses strictly after `from` up to and including `to`, in order (for event logs). */
export function stepsBetween(from: OrderStatus, to: OrderStatus): OrderStatus[] {
  const start = FLOW.indexOf(from);
  const end = FLOW.indexOf(to);
  if (start < 0 || end <= start) return [];
  return FLOW.slice(start + 1, end + 1);
}
