import type { GpsTelemetry } from "./serialProtocol";

/** Location forwarding is capped at one request per second, and one in flight. */
export const MIN_FORWARD_INTERVAL_MS = 1000;

/** Simulated readings are never sent to the backend, whatever the toggles say. */
export function shouldForwardTelemetry(gps: GpsTelemetry): boolean {
  return gps.sim !== true;
}

/**
 * Admits at most one request per minIntervalMs, and only one at a time.
 * `now` is injectable so the rule can be tested without waiting.
 */
export class ForwardLimiter {
  private inFlight = false;
  private lastStartedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly minIntervalMs: number = MIN_FORWARD_INTERVAL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when a request may start now. The caller must then call finish(). */
  tryStart(): boolean {
    const t = this.now();
    if (this.inFlight || t - this.lastStartedAt < this.minIntervalMs) return false;
    this.inFlight = true;
    this.lastStartedAt = t;
    return true;
  }

  finish(): void {
    this.inFlight = false;
  }
}
