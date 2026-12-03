import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  crashAlertFromEvent,
  crashLogMessage,
  crashMapLink,
  crashSourceExplanation,
  crashTitle,
  CRASH_DISCLAIMER,
} from "../src/lib/crashAlert.ts";
import type {
  AckMessage, CrashCancelledMessage, CrashEventMessage, DiagMessage, GpsFixMessage, GpsNoFixMessage, Telemetry,
} from "../src/lib/serialProtocol.ts";
import {
  deriveFixStatus, fixStatusLabel, formatSatellites, initialTelemetryState, telemetryReducer,
  type TelemetryAction, type TelemetryState,
} from "../src/lib/telemetryStore.ts";

const base = { device: "SafeRide-UNO", fw: "1.2.0" };
const fix = (over: Partial<GpsFixMessage> = {}): GpsFixMessage => ({
  ...base, type: "gps", fix: true, lat: 8.7, lon: 78.1, speed_kmph: 1, satellites: 7, sats_view: 9, hdop: 1.2, age_ms: 100, sim: false, ...over,
});
const noFix = (over: Partial<GpsNoFixMessage> = {}): GpsNoFixMessage => ({
  ...base, type: "gps", fix: false, satellites: 0, sats_view: 5, hdop: null, age_ms: null, sim: false, ...over,
});
const crash = (over: Partial<CrashEventMessage> = {}): CrashEventMessage => ({
  ...base, type: "event", event: "crash", id: 1, source: "gps_decel", speed_before: 60, speed_after: 2, peak_g: null, lat: 8.7, lon: 78.1, ...over,
});
const cancelled = (id: number): CrashCancelledMessage => ({ ...base, type: "event", event: "crash_cancelled", id });
const diag = (over: Partial<DiagMessage> = {}): DiagMessage => ({
  ...base, type: "diag", event: "periodic", oled: "ok", gps_chars: 100, gps_ok: 10, gps_bad: 0, uptime_s: 20, free_ram: 900, i2c_err: null, imu: "ok", ...over,
});
const ack = (over: Partial<AckMessage> = {}): AckMessage => ({ ...base, type: "ack", cmd: "cancel", ok: true, error: null, info: null, ...over });

function run(actions: TelemetryAction[], from: TelemetryState = initialTelemetryState): TelemetryState {
  return actions.reduce(telemetryReducer, from);
}
const tel = (telemetry: Telemetry, at = 1000): TelemetryAction => ({ type: "telemetry", telemetry, at });
const connected = (): TelemetryState => run([{ type: "connection", status: "connected", at: 0 }]);
const last = (s: TelemetryState) => s.log[s.log.length - 1];

Deno.test("crash event activates the alert and is logged", () => {
  const s = run([tel(crash({ id: 7 }), 5000)], connected());
  assert(s.crashAlert !== null);
  assertEquals(s.crashAlert.id, 7);
  assertEquals(s.crashAlert.simulated, false);
  assertEquals(s.crashAlert.at, 5000);
  assertEquals(s.crashAlert.speed_before, 60);
  assertEquals(last(s).level, "error");
  assert(last(s).message.includes("Possible crash detected"));
  assertEquals(s.lastEvent?.event.event, "crash");
});

Deno.test("simulated crash is flagged simulated and logged as a test", () => {
  const s = run([tel(crash({ source: "simulated", speed_before: null, speed_after: null }))], connected());
  assertEquals(s.crashAlert?.simulated, true);
  assertEquals(last(s).level, "warn");
  assert(last(s).message.includes("Simulated crash (test)"));
});

Deno.test("crash_cancelled with the same id clears the alert and logs", () => {
  const s = run([tel(crash({ id: 4 })), tel(cancelled(4))], connected());
  assertEquals(s.crashAlert, null);
  assert(last(s).message.includes("cancelled"));
  assertEquals(s.lastEvent?.event.event, "crash_cancelled");
});

Deno.test("crash_cancelled for another id leaves the alert up but still logs", () => {
  const s = run([tel(crash({ id: 4 })), tel(cancelled(9))], connected());
  assertEquals(s.crashAlert?.id, 4);
  assert(last(s).message.includes("id 9"));
});

Deno.test("crash_cancelled with no alert is harmless", () => {
  const s = run([tel(cancelled(2))], connected());
  assertEquals(s.crashAlert, null);
  assertEquals(s.log.length, 2); // "Serial: connected" + the cancel line
});

Deno.test("repeated crash line with the same id while active is a no-op", () => {
  const once = run([tel(crash({ id: 4 }))], connected());
  const twice = run([tel(crash({ id: 4 }), 9999)], once);
  assertEquals(twice.crashAlert, once.crashAlert);
  assertEquals(twice.log.length, once.log.length);
  assert(twice.lastEvent === once.lastEvent);
  // A different id replaces it.
  assertEquals(run([tel(crash({ id: 5 }))], once).crashAlert?.id, 5);
});

Deno.test("an id can be reused after the alert was cancelled", () => {
  const s = run([tel(crash({ id: 1 })), tel(cancelled(1)), tel(crash({ id: 1 }))], connected());
  assertEquals(s.crashAlert?.id, 1);
});

Deno.test("a GPS reading does not touch the crash alert", () => {
  const s = run([tel(crash()), tel(fix())], connected());
  assert(s.crashAlert !== null);
});

Deno.test("sim flag is carried into the store", () => {
  const s = run([tel(fix({ sim: true }))], connected());
  assertEquals(s.latestGps?.sim, true);
  assertEquals(s.latestFix?.sim, true);
  const live = run([tel(fix({ sim: false }))], s);
  assertEquals(live.latestFix?.sim, false);
});

Deno.test("satellite display data", () => {
  assertEquals(formatSatellites(7, 9), "7 / 9");
  assertEquals(formatSatellites(0, 0), "0 / 0");
  assertEquals(formatSatellites(7, null), "7");
  assertEquals(formatSatellites(null, 9), "n/a / 9");
  assertEquals(formatSatellites(null, null), "n/a");
  const s = run([tel(noFix({ satellites: 0, sats_view: 5 }))], connected());
  assertEquals(s.latestGps?.sats_view, 5);
});

Deno.test("searching message shows satellites in view while there is no fix", () => {
  assertEquals(fixStatusLabel("searching", 5), "Searching — 5 satellites in view");
  assertEquals(fixStatusLabel("signal_lost", 1), "Searching — 1 satellite in view");
  assertEquals(fixStatusLabel("searching", 0), "Searching — 0 satellites in view");
  assertEquals(fixStatusLabel("searching", null), "Searching for GPS fix");
  assertEquals(fixStatusLabel("fix", 9), "Fix acquired"); // never overridden when there is a fix
  assertEquals(fixStatusLabel("stale", 9), "Data is stale. No recent GPS message.");
  assertEquals(fixStatusLabel("disconnected", null), "Device disconnected. Not live.");
  const s = run([tel(noFix({ sats_view: 3 }), 1000)], connected());
  assertEquals(deriveFixStatus(s, 1500), "signal_lost");
});

Deno.test("fix status derivation still works with the new fields", () => {
  const s = run([tel(fix())], connected());
  assertEquals(deriveFixStatus(s, 1500), "fix");
  assertEquals(deriveFixStatus(s, 1000 + 4000), "stale");
  assertEquals(deriveFixStatus(initialTelemetryState, 0), "disconnected");
});

Deno.test("diag: imu none at boot warns; imu ok stays quiet", () => {
  const warn = run([tel(diag({ event: "boot", imu: "none" }))], connected());
  assert(warn.log.some((e) => e.level === "warn" && e.message.includes("Impact sensor not found")));
  const quiet = run([tel(diag({ event: "boot", imu: "ok" }))], connected());
  assertEquals(quiet.log.length, 1);
  const old = run([tel(diag({ event: "boot", imu: null }))], connected());
  assertEquals(old.log.length, 1);
});

Deno.test("diag request logs a status line and keeps the periodic baseline", () => {
  const afterPeriodic = run([tel(diag({ gps_chars: 100 }))], connected());
  const afterRequest = run([tel(diag({ event: "request", gps_chars: 105, uptime_s: 22 }))], afterPeriodic);
  assert(last(afterRequest).message.startsWith("Device status:"));
  assert(last(afterRequest).message.includes("impact sensor ok"));
  assertEquals(afterRequest.latestDiag?.gps_chars, 100);
  // A periodic line that follows the request must not trigger a false "GPS sends nothing".
  const next = run([tel(diag({ gps_chars: 130, gps_ok: 12 }))], afterRequest);
  assert(!next.log.some((e) => e.level === "warn"));
});

Deno.test("diag periodic still warns when the GPS byte counter stops", () => {
  const s = run([tel(diag({ gps_chars: 100 })), tel(diag({ gps_chars: 100 }))], connected());
  assert(s.log.some((e) => e.message.includes("GPS sends nothing")));
});

Deno.test("ack lines are logged", () => {
  const ok = run([tel(ack({ info: "alert cleared" }))], connected());
  assertEquals(last(ok).level, "info");
  assert(last(ok).message.includes("cancel ok (alert cleared)"));
  const bad = run([tel(ack({ cmd: "sim", ok: false, error: "bad argument" }))], connected());
  assertEquals(last(bad).level, "warn");
  assert(last(bad).message.includes("sim failed: bad argument"));
  assertEquals(bad.crashAlert, null);
});

Deno.test("crash alert wording", () => {
  const detected = crashAlertFromEvent(crash({ source: "gps_decel", speed_before: 62.5, speed_after: 1.2 }), 0);
  assertEquals(crashTitle(detected), "Possible crash detected");
  assert(crashSourceExplanation(detected).includes("62.5 km/h to 1.2 km/h"));
  const impact = crashAlertFromEvent(crash({ source: "impact", peak_g: 8.25 }), 0);
  assertEquals(crashTitle(impact), "Possible crash detected");
  assert(crashSourceExplanation(impact).includes("8.3 g") || crashSourceExplanation(impact).includes("8.2 g"));
  const sim = crashAlertFromEvent(crash({ source: "simulated" }), 0);
  assertEquals(crashTitle(sim), "Simulated crash (test)");
  assert(crashSourceExplanation(sim).includes("No crash happened"));
  assert(crashLogMessage(sim).startsWith("Simulated crash (test)"));
  assert(CRASH_DISCLAIMER.includes("prototype and does not contact emergency services"));
});

Deno.test("crash map link needs both coordinates", () => {
  const withPos = crashAlertFromEvent(crash({ lat: 8.5, lon: 78.25 }), 0);
  assertEquals(crashMapLink(withPos), "https://www.openstreetmap.org/?mlat=8.5&mlon=78.25#map=17/8.5/78.25");
  assertEquals(crashMapLink(crashAlertFromEvent(crash({ lat: null, lon: null }), 0)), null);
});

Deno.test("log is capped", () => {
  const actions: TelemetryAction[] = [];
  for (let i = 0; i < 80; i++) actions.push({ type: "log", level: "info", message: `m${i}`, at: i });
  assertEquals(run(actions).log.length, 50);
});
