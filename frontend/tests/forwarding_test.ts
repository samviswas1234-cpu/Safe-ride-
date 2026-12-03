import { assert, assertEquals } from "jsr:@std/assert@1";
import { ForwardLimiter, MIN_FORWARD_INTERVAL_MS, shouldForwardTelemetry } from "../src/lib/forwardingRules.ts";
import type { GpsFixMessage, GpsNoFixMessage } from "../src/lib/serialProtocol.ts";

const fix: GpsFixMessage = {
  device: "SafeRide-UNO", fw: "1.2.0", type: "gps", fix: true, lat: 8.7, lon: 78.1,
  speed_kmph: 1, satellites: 7, sats_view: 9, hdop: 1.2, age_ms: 100, sim: false,
};
const noFix: GpsNoFixMessage = {
  device: "SafeRide-UNO", fw: "1.2.0", type: "gps", fix: false, satellites: 0, sats_view: 3, hdop: null, age_ms: null, sim: false,
};

Deno.test("simulated readings are never forwarded", () => {
  assertEquals(shouldForwardTelemetry({ ...fix, sim: true }), false);
  assertEquals(shouldForwardTelemetry({ ...noFix, sim: true }), false);
});

Deno.test("real readings are forwardable, fix or no fix", () => {
  assertEquals(shouldForwardTelemetry(fix), true);
  assertEquals(shouldForwardTelemetry(noFix), true);
});

Deno.test("rate limit: one request per second", () => {
  let t = 10_000;
  const limiter = new ForwardLimiter(MIN_FORWARD_INTERVAL_MS, () => t);
  assert(limiter.tryStart());
  limiter.finish();
  t += 999;
  assertEquals(limiter.tryStart(), false); // too soon
  t += 1;
  assert(limiter.tryStart()); // exactly one second later
  limiter.finish();
});

Deno.test("rate limit: only one request in flight", () => {
  let t = 0;
  const limiter = new ForwardLimiter(1000, () => t);
  assert(limiter.tryStart());
  t += 5000;
  assertEquals(limiter.tryStart(), false); // previous still running
  limiter.finish();
  assert(limiter.tryStart());
});

Deno.test("rate limit: a skipped attempt does not reset the window", () => {
  let t = 0;
  const limiter = new ForwardLimiter(1000, () => t);
  assert(limiter.tryStart());
  limiter.finish();
  t = 600;
  assertEquals(limiter.tryStart(), false);
  t = 1000;
  assert(limiter.tryStart());
});

Deno.test("the first request is always admitted", () => {
  assert(new ForwardLimiter(1000, () => 0).tryStart());
});
