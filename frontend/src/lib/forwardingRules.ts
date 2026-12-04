import type { GpsTelemetry } from "./serialProtocol";

/** Location forwarding to the cloud is capped at one request per 5 seconds, and one in flight. */
export const CLOUD_FORWARD_INTERVAL_MS = 5000;

/** An in-flight request older than this is treated as lost, so it cannot block forwarding. */
export const FORWARD_REQUEST_TIMEOUT_MS = 10_000;

/** Simulated readings are never sent to the backend, whatever the toggles say. */
export function shouldForwardTelemetry(gps: GpsTelemetry): boolean {
  return gps.sim !== true;
}

/**
 * Admits at most one request per minIntervalMs, and only one at a time. A request
 * still unfinished after requestTimeoutMs no longer holds the slot.
 * `now` is injectable so the rule can be tested without waiting.
 */
export class ForwardLimiter {
  private inFlightSince: number | null = null;
  private lastStartedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly minIntervalMs: number = CLOUD_FORWARD_INTERVAL_MS,
    private readonly requestTimeoutMs: number = FORWARD_REQUEST_TIMEOUT_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when a request may start now. The caller must then call finish(). */
  tryStart(): boolean {
    const t = this.now();
    const busy = this.inFlightSince !== null && t - this.inFlightSince < this.requestTimeoutMs;
    if (busy || t - this.lastStartedAt < this.minIntervalMs) return false;
    this.inFlightSince = t;
    this.lastStartedAt = t;
    return true;
  }

  finish(): void {
    this.inFlightSince = null;
  }
}
