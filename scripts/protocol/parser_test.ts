// Run from the repo root: deno test scripts/protocol
import { assert, assertEquals } from "jsr:@std/assert@1";
import { LineSplitter } from "./serialProtocol.ts";
import { parseTelemetryLine } from "./telemetryValidation.ts";

const H = '"device":"SafeRide-ESP32","fw":"2.0.0"';
const line = (rest: string) => `{${H},${rest}}`;
const parse = (s: string) => parseTelemetryLine(s);
const rejected = (s: string) => assertEquals(parse(s), null, s);

const GPS_FIX = line(
  '"type":"gps","fix":true,"lat":8.7642,"lon":78.1348,"speed_kmph":0.8,"satellites":7,"sats_view":9,"hdop":1.2,"age_ms":450',
);
const CRASH = line(
  '"type":"event","event":"crash","id":3,"source":"gps_decel","speed_before":62.5,"speed_after":1.2,"peak_g":null,"lat":8.7642,"lon":78.1348',
);

Deno.test("status lines", () => {
  assertEquals(parse(line('"type":"status","status":"boot"')), {
    type: "status", device: "SafeRide-ESP32", fw: "2.0.0", status: "boot",
  });
  assertEquals(parse(line('"type":"status","status":"no_gps_data"'))?.type, "status");
  rejected(line('"type":"status","status":"weird"'));
  rejected(line('"type":"status"'));
});

Deno.test("gps fix line", () => {
  const m = parse(GPS_FIX);
  assert(m?.type === "gps" && m.fix);
  assertEquals(m.lat, 8.7642);
  assertEquals(m.satellites, 7);
  assertEquals(m.sats_view, 9);
  assertEquals(m.sim, false);
});

Deno.test("gps no-fix line carries sats_view and drops coordinates", () => {
  const m = parse(line('"type":"gps","fix":false,"satellites":0,"sats_view":4,"hdop":null,"age_ms":null,"lat":1,"lon":2'));
  assert(m?.type === "gps" && !m.fix);
  assertEquals(m.sats_view, 4);
  assertEquals(m.satellites, 0);
  assertEquals("lat" in m, false);
});

Deno.test("gps sim flag", () => {
  const m = parse(GPS_FIX.replace(/}$/, ',"sim":true}'));
  assert(m?.type === "gps");
  assertEquals(m.sim, true);
  assertEquals(parse(GPS_FIX.replace(/}$/, ',"sim":false}'))?.type, "gps");
  rejected(GPS_FIX.replace(/}$/, ',"sim":"yes"}'));
  rejected(GPS_FIX.replace(/}$/, ',"sim":null}'));
  const noFixSim = parse(line('"type":"gps","fix":false,"satellites":null,"sats_view":null,"hdop":null,"age_ms":null,"sim":true'));
  assert(noFixSim?.type === "gps");
  assertEquals(noFixSim.sim, true);
});

Deno.test("old firmware (no sats_view, no sim) still parses", () => {
  const old = '{"device":"SafeRide-UNO","fw":"1.1.0","type":"gps","fix":true,"lat":8.7,"lon":78.1,"speed_kmph":1,"satellites":6,"hdop":1.5,"age_ms":100}';
  const m = parse(old);
  assert(m?.type === "gps" && m.fix);
  assertEquals(m.sats_view, null);
  assertEquals(m.sim, false);
  const oldNoFix = parse('{"device":"SafeRide-UNO","fw":"1.0.0","type":"gps","fix":false,"satellites":null,"hdop":null,"age_ms":null}');
  assert(oldNoFix?.type === "gps");
  assertEquals(oldNoFix.sats_view, null);
});

Deno.test("sats_view must be an integer 0..99", () => {
  const bad = (v: string) => rejected(GPS_FIX.replace('"sats_view":9', `"sats_view":${v}`));
  bad("-1");
  bad("2.5");
  bad("100");
  bad('"9"');
  assert(parse(GPS_FIX.replace('"sats_view":9', '"sats_view":0'))?.type === "gps");
  assert(parse(GPS_FIX.replace('"sats_view":9', '"sats_view":null'))?.type === "gps");
});

Deno.test("gps range checks still apply", () => {
  rejected(GPS_FIX.replace('"lat":8.7642', '"lat":91'));
  rejected(GPS_FIX.replace('"lon":78.1348', '"lon":-181'));
  rejected(GPS_FIX.replace('"fix":true', '"fix":"true"'));
  rejected(GPS_FIX.replace('"satellites":7', '"satellites":2.5'));
});

const DIAG = (extra: string, event = "periodic") =>
  line(`"type":"diag","event":"${event}","oled":"ok","gps_chars":10,"gps_ok":2,"gps_bad":0,"uptime_s":5,"free_ram":900,"i2c_err":null${extra}`);

Deno.test("diag lines: imu and request event", () => {
  assertEquals((parse(DIAG(',"imu":"ok"')) as { imu: string }).imu, "ok");
  assertEquals((parse(DIAG(',"imu":"none"')) as { imu: string }).imu, "none");
  assertEquals((parse(DIAG("")) as { imu: unknown }).imu, null); // older firmware
  assertEquals((parse(DIAG("", "request")) as { event: string }).event, "request");
  assertEquals((parse(DIAG("", "boot")) as { event: string }).event, "boot");
  rejected(DIAG(',"imu":"maybe"'));
  rejected(DIAG("", "bogus"));
  rejected(DIAG("").replace('"oled":"ok"', '"oled":"half"'));
  rejected(DIAG("").replace('"uptime_s":5', '"uptime_s":-1'));
  rejected(DIAG("").replace('"i2c_err":null', '"i2c_err":9'));
});

const DIAG20 =
  ',"imu":"none","wifi":"connected","rssi":-61,"cloud":"ready","uploads_ok":12,"uploads_failed":1,"last_http":200';

Deno.test("diag lines: ESP32 wifi and cloud fields", () => {
  const m = parse(DIAG(DIAG20));
  assert(m?.type === "diag");
  assertEquals([m.wifi, m.rssi, m.cloud, m.uploads_ok, m.uploads_failed, m.last_http], ["connected", -61, "ready", 12, 1, 200]);
  // Older firmware: all optional, parse as null.
  const old = parse(DIAG(',"imu":"none"'));
  assert(old?.type === "diag");
  assertEquals([old.wifi, old.rssi, old.cloud, old.uploads_ok, old.uploads_failed, old.last_http], [null, null, null, null, null, null]);
  // Not connected: rssi and last_http null.
  const off = parse(DIAG(',"wifi":"off","rssi":null,"cloud":"off","uploads_ok":0,"uploads_failed":0,"last_http":null'));
  assert(off?.type === "diag");
  assertEquals([off.wifi, off.rssi, off.cloud, off.last_http], ["off", null, "off", null]);
  for (const cloud of ["off", "ready", "auth_failed", "error"]) assert(parse(DIAG(`,"cloud":"${cloud}"`))?.type === "diag");
  rejected(DIAG(',"wifi":"roaming"'));
  rejected(DIAG(',"cloud":"great"'));
  rejected(DIAG(',"rssi":5'));
  rejected(DIAG(',"rssi":"-61"'));
  rejected(DIAG(',"uploads_ok":-1'));
  rejected(DIAG(',"uploads_failed":1.5'));
  rejected(DIAG(',"last_http":99'));
  rejected(DIAG(',"last_http":"200"'));
});

const CONFIG =
  line('"type":"config","ssid":"My Net","url":"https://happy-animal-123.convex.site","interval":5,"cloud":"on","token_set":true,"pass_set":true');

Deno.test("config line", () => {
  assertEquals(parse(CONFIG), {
    type: "config", device: "SafeRide-ESP32", fw: "2.0.0", ssid: "My Net",
    url: "https://happy-animal-123.convex.site", interval: 5, cloud: "on", token_set: true, pass_set: true,
  });
  // Nothing configured yet: empty strings are fine.
  const blank = parse(line('"type":"config","ssid":"","url":"","interval":5,"cloud":"off","token_set":false,"pass_set":false'));
  assert(blank?.type === "config");
  assertEquals(blank.ssid, "");
  assertEquals(blank.cloud, "off");
  rejected(CONFIG.replace('"interval":5', '"interval":4'));
  rejected(CONFIG.replace('"interval":5', '"interval":3601'));
  rejected(CONFIG.replace('"interval":5', '"interval":5.5'));
  rejected(CONFIG.replace('"cloud":"on"', '"cloud":"maybe"'));
  rejected(CONFIG.replace('"token_set":true', '"token_set":"yes"'));
  rejected(CONFIG.replace(',"pass_set":true', ""));
  rejected(CONFIG.replace('"ssid":"My Net"', `"ssid":"${"x".repeat(33)}"`));
  rejected(CONFIG.replace('"ssid":"My Net"', '"ssid":5'));
  rejected(CONFIG.replace('"url":"https://happy-animal-123.convex.site"', `"url":"${"x".repeat(96)}"`));
});

Deno.test("cloud status lines", () => {
  for (const status of ["wifi_connected", "wifi_lost", "upload_dropped", "auth_failed", "event_expired", "event_queue_full"]) {
    assertEquals((parse(line(`"type":"status","status":"${status}"`)) as { status: string }).status, status);
  }
  // An http field on upload_dropped / auth_failed is ignored.
  assertEquals((parse(line('"type":"status","status":"auth_failed","http":401')) as { status: string }).status, "auth_failed");
});

Deno.test("crash event: valid", () => {
  const m = parse(CRASH);
  assertEquals(m, {
    type: "event", event: "crash", device: "SafeRide-ESP32", fw: "2.0.0", id: 3, source: "gps_decel",
    speed_before: 62.5, speed_after: 1.2, peak_g: null, lat: 8.7642, lon: 78.1348,
  });
});

Deno.test("crash event: every source, id bounds, null position, absent optionals", () => {
  for (const source of ["gps_decel", "impact", "simulated"]) {
    assert(parse(CRASH.replace('"gps_decel"', `"${source}"`))?.type === "event");
  }
  assertEquals((parse(CRASH.replace('"id":3', '"id":0')) as { id: number }).id, 0);
  assertEquals((parse(CRASH.replace('"id":3', '"id":65535')) as { id: number }).id, 65535);
  const noPos = parse(line('"type":"event","event":"crash","id":1,"source":"impact","speed_before":null,"speed_after":null,"peak_g":9.5,"lat":null,"lon":null'));
  assert(noPos?.type === "event" && noPos.event === "crash");
  assertEquals(noPos.lat, null);
  assertEquals(noPos.peak_g, 9.5);
  const bare = parse(line('"type":"event","event":"crash","id":1,"source":"simulated"'));
  assert(bare?.type === "event" && bare.event === "crash");
  assertEquals(bare.speed_before, null);
  assertEquals(bare.lon, null);
});

Deno.test("crash event: invalid", () => {
  rejected(CRASH.replace('"gps_decel"', '"meteor"'));
  rejected(CRASH.replace('"source":"gps_decel",', ""));
  rejected(CRASH.replace('"id":3', '"id":-1'));
  rejected(CRASH.replace('"id":3', '"id":65536'));
  rejected(CRASH.replace('"id":3', '"id":1.5'));
  rejected(CRASH.replace('"id":3', '"id":"3"'));
  rejected(CRASH.replace('"id":3,', ""));
  rejected(CRASH.replace('"event":"crash"', '"event":"explosion"'));
  rejected(CRASH.replace('"speed_before":62.5', '"speed_before":-1'));
  rejected(CRASH.replace('"speed_before":62.5', '"speed_before":501'));
  rejected(CRASH.replace('"speed_after":1.2', '"speed_after":"fast"'));
  rejected(CRASH.replace('"peak_g":null', '"peak_g":-0.5'));
  rejected(CRASH.replace('"peak_g":null', '"peak_g":201'));
  rejected(CRASH.replace('"lat":8.7642', '"lat":95'));
  rejected(CRASH.replace('"lon":78.1348', '"lon":181'));
  rejected(CRASH.replace('"lat":8.7642', '"lat":null')); // lon without lat
  rejected(CRASH.replace('"lon":78.1348', '"lon":null')); // lat without lon
});

Deno.test("crash_cancelled event", () => {
  const m = parse(line('"type":"event","event":"crash_cancelled","id":3'));
  assertEquals(m, { type: "event", event: "crash_cancelled", device: "SafeRide-ESP32", fw: "2.0.0", id: 3 });
  rejected(line('"type":"event","event":"crash_cancelled"'));
  rejected(line('"type":"event","event":"crash_cancelled","id":70000'));
  rejected(line('"type":"event"'));
});

Deno.test("ack lines", () => {
  assertEquals(parse(line('"type":"ack","cmd":"cancel","ok":true')), {
    type: "ack", device: "SafeRide-ESP32", fw: "2.0.0", cmd: "cancel", ok: true, error: null, info: null,
  });
  const failed = parse(line('"type":"ack","cmd":"sim","ok":false,"error":"bad argument","info":"usage: sim(lat,lon)"'));
  assert(failed?.type === "ack");
  assertEquals(failed.ok, false);
  assertEquals(failed.error, "bad argument");
  assertEquals(failed.info, "usage: sim(lat,lon)");
  rejected(line('"type":"ack","ok":true'));
  rejected(line('"type":"ack","cmd":"","ok":true'));
  rejected(line('"type":"ack","cmd":"cancel"'));
  rejected(line('"type":"ack","cmd":"cancel","ok":"yes"'));
  rejected(line('"type":"ack","cmd":"cancel","ok":true,"error":5'));
  rejected(line(`"type":"ack","cmd":"cancel","ok":false,"error":"${"x".repeat(201)}"`));
});

Deno.test("non-protocol input is rejected", () => {
  rejected("");
  rejected("   ");
  rejected("not json");
  rejected("[1,2]");
  rejected("null");
  rejected(line('"type":"mystery"'));
  rejected(`{${H}}`);
  rejected(line('"type":"gps","fix":true,"lat":1,"lon":1,"pad":"' + "x".repeat(600) + '"'));
  assert(parse(`  ${GPS_FIX}\r`) !== null); // surrounding whitespace is tolerated
});

Deno.test("device and fw header validation", () => {
  rejected(`{"device":"${"x".repeat(33)}","type":"status","status":"boot"}`);
  assertEquals((parse('{"type":"status","status":"boot"}') as { device: unknown }).device, null);
});

Deno.test("LineSplitter handles chunks and overflow", () => {
  const s = new LineSplitter();
  assertEquals(s.push('{"a":1}\r\n{"b"'), ['{"a":1}']);
  assertEquals(s.push(":2}\n"), ['{"b":2}']);
  const small = new LineSplitter(10);
  assertEquals(small.push("x".repeat(50) + "\nok\n"), ["ok"]);
});
