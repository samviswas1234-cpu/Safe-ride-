// Run from the repo root: npm test
import { assert, expect, test } from "vitest";
import { LineSplitter, proveCommand, UNBOND_COMMAND } from "./serialProtocol.ts";
import { parseTelemetryLine } from "./telemetryValidation.ts";

const H = '"device":"SafeRide-ESP32","fw":"2.0.0"';
const line = (rest: string) => `{${H},${rest}}`;
const parse = (s: string) => parseTelemetryLine(s);
const rejected = (s: string) => expect(parse(s), s).toStrictEqual(null);

const GPS_FIX = line(
  '"type":"gps","fix":true,"lat":8.7642,"lon":78.1348,"speed_kmph":0.8,"satellites":7,"sats_view":9,"hdop":1.2,"age_ms":450',
);
const CRASH = line(
  '"type":"event","event":"crash","id":3,"source":"gps_decel","speed_before":62.5,"speed_after":1.2,"peak_g":null,"lat":8.7642,"lon":78.1348',
);

test("status lines", () => {
  expect(parse(line('"type":"status","status":"boot"'))).toStrictEqual({
    type: "status", device: "SafeRide-ESP32", fw: "2.0.0", status: "boot",
  });
  expect(parse(line('"type":"status","status":"no_gps_data"'))?.type).toStrictEqual("status");
  rejected(line('"type":"status","status":"weird"'));
  rejected(line('"type":"status"'));
});

test("gps fix line", () => {
  const m = parse(GPS_FIX);
  assert(m?.type === "gps" && m.fix);
  expect(m.lat).toStrictEqual(8.7642);
  expect(m.satellites).toStrictEqual(7);
  expect(m.sats_view).toStrictEqual(9);
  expect(m.sim).toStrictEqual(false);
});

test("gps no-fix line carries sats_view and drops coordinates", () => {
  const m = parse(line('"type":"gps","fix":false,"satellites":0,"sats_view":4,"hdop":null,"age_ms":null,"lat":1,"lon":2'));
  assert(m?.type === "gps" && !m.fix);
  expect(m.sats_view).toStrictEqual(4);
  expect(m.satellites).toStrictEqual(0);
  expect("lat" in m).toStrictEqual(false);
});

test("gps sim flag", () => {
  const m = parse(GPS_FIX.replace(/}$/, ',"sim":true}'));
  assert(m?.type === "gps");
  expect(m.sim).toStrictEqual(true);
  expect(parse(GPS_FIX.replace(/}$/, ',"sim":false}'))?.type).toStrictEqual("gps");
  rejected(GPS_FIX.replace(/}$/, ',"sim":"yes"}'));
  rejected(GPS_FIX.replace(/}$/, ',"sim":null}'));
  const noFixSim = parse(line('"type":"gps","fix":false,"satellites":null,"sats_view":null,"hdop":null,"age_ms":null,"sim":true'));
  assert(noFixSim?.type === "gps");
  expect(noFixSim.sim).toStrictEqual(true);
});

test("old firmware (no sats_view, no sim) still parses", () => {
  const old = '{"device":"SafeRide-UNO","fw":"1.1.0","type":"gps","fix":true,"lat":8.7,"lon":78.1,"speed_kmph":1,"satellites":6,"hdop":1.5,"age_ms":100}';
  const m = parse(old);
  assert(m?.type === "gps" && m.fix);
  expect(m.sats_view).toStrictEqual(null);
  expect(m.sim).toStrictEqual(false);
  const oldNoFix = parse('{"device":"SafeRide-UNO","fw":"1.0.0","type":"gps","fix":false,"satellites":null,"hdop":null,"age_ms":null}');
  assert(oldNoFix?.type === "gps");
  expect(oldNoFix.sats_view).toStrictEqual(null);
});

test("sats_view must be an integer 0..99", () => {
  const bad = (v: string) => rejected(GPS_FIX.replace('"sats_view":9', `"sats_view":${v}`));
  bad("-1");
  bad("2.5");
  bad("100");
  bad('"9"');
  expect(parse(GPS_FIX.replace('"sats_view":9', '"sats_view":0'))?.type === "gps").toBeTruthy();
  expect(parse(GPS_FIX.replace('"sats_view":9', '"sats_view":null'))?.type === "gps").toBeTruthy();
});

test("gps range checks still apply", () => {
  rejected(GPS_FIX.replace('"lat":8.7642', '"lat":91'));
  rejected(GPS_FIX.replace('"lon":78.1348', '"lon":-181'));
  rejected(GPS_FIX.replace('"fix":true', '"fix":"true"'));
  rejected(GPS_FIX.replace('"satellites":7', '"satellites":2.5'));
});

const DIAG = (extra: string, event = "periodic") =>
  line(`"type":"diag","event":"${event}","oled":"ok","gps_chars":10,"gps_ok":2,"gps_bad":0,"uptime_s":5,"free_ram":900,"i2c_err":null${extra}`);

test("diag lines: imu and request event", () => {
  expect((parse(DIAG(',"imu":"ok"')) as { imu: string }).imu).toStrictEqual("ok");
  expect((parse(DIAG(',"imu":"none"')) as { imu: string }).imu).toStrictEqual("none");
  expect((parse(DIAG("")) as { imu: unknown }).imu).toStrictEqual(null); // older firmware
  expect((parse(DIAG("", "request")) as { event: string }).event).toStrictEqual("request");
  expect((parse(DIAG("", "boot")) as { event: string }).event).toStrictEqual("boot");
  rejected(DIAG(',"imu":"maybe"'));
  rejected(DIAG("", "bogus"));
  rejected(DIAG("").replace('"oled":"ok"', '"oled":"half"'));
  rejected(DIAG("").replace('"uptime_s":5', '"uptime_s":-1'));
  rejected(DIAG("").replace('"i2c_err":null', '"i2c_err":9'));
});

const DIAG20 =
  ',"imu":"none","wifi":"connected","rssi":-61,"cloud":"ready","uploads_ok":12,"uploads_failed":1,"last_http":200';

test("diag lines: ESP32 wifi and cloud fields", () => {
  const m = parse(DIAG(DIAG20));
  assert(m?.type === "diag");
  expect([m.wifi, m.rssi, m.cloud, m.uploads_ok, m.uploads_failed, m.last_http]).toStrictEqual(["connected", -61, "ready", 12, 1, 200]);
  // Older firmware: all optional, parse as null.
  const old = parse(DIAG(',"imu":"none"'));
  assert(old?.type === "diag");
  expect([old.wifi, old.rssi, old.cloud, old.uploads_ok, old.uploads_failed, old.last_http]).toStrictEqual([null, null, null, null, null, null]);
  // Not connected: rssi and last_http null.
  const off = parse(DIAG(',"wifi":"off","rssi":null,"cloud":"off","uploads_ok":0,"uploads_failed":0,"last_http":null'));
  assert(off?.type === "diag");
  expect([off.wifi, off.rssi, off.cloud, off.last_http]).toStrictEqual(["off", null, "off", null]);
  for (const cloud of ["off", "ready", "auth_failed", "error"]) expect(parse(DIAG(`,"cloud":"${cloud}"`))?.type === "diag").toBeTruthy();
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

test("config line", () => {
  expect(parse(CONFIG)).toStrictEqual({
    type: "config", device: "SafeRide-ESP32", fw: "2.0.0", ssid: "My Net",
    url: "https://happy-animal-123.convex.site", interval: 5, cloud: "on", token_set: true, pass_set: true,
  });
  // Nothing configured yet: empty strings are fine.
  const blank = parse(line('"type":"config","ssid":"","url":"","interval":5,"cloud":"off","token_set":false,"pass_set":false'));
  assert(blank?.type === "config");
  expect(blank.ssid).toStrictEqual("");
  expect(blank.cloud).toStrictEqual("off");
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

test("cloud status lines", () => {
  for (const status of ["wifi_connected", "wifi_lost", "upload_dropped", "auth_failed", "event_expired", "event_queue_full", "ble_connected", "ble_disconnected"]) {
    expect((parse(line(`"type":"status","status":"${status}"`)) as { status: string }).status).toStrictEqual(status);
  }
  // An http field on upload_dropped / auth_failed is ignored.
  expect((parse(line('"type":"status","status":"auth_failed","http":401')) as { status: string }).status).toStrictEqual("auth_failed");
});

test("crash event: valid", () => {
  const m = parse(CRASH);
  expect(m).toStrictEqual({
    type: "event", event: "crash", device: "SafeRide-ESP32", fw: "2.0.0", id: 3, source: "gps_decel",
    speed_before: 62.5, speed_after: 1.2, peak_g: null, lat: 8.7642, lon: 78.1348,
    fix_age_ms: null, utc: null, boot: null,
  });
});

test("crash event: every source, id bounds, null position, absent optionals", () => {
  for (const source of ["gps_decel", "impact", "simulated"]) {
    expect(parse(CRASH.replace('"gps_decel"', `"${source}"`))?.type === "event").toBeTruthy();
  }
  expect((parse(CRASH.replace('"id":3', '"id":0')) as { id: number }).id).toStrictEqual(0);
  expect((parse(CRASH.replace('"id":3', '"id":65535')) as { id: number }).id).toStrictEqual(65535);
  const noPos = parse(line('"type":"event","event":"crash","id":1,"source":"impact","speed_before":null,"speed_after":null,"peak_g":9.5,"lat":null,"lon":null'));
  assert(noPos?.type === "event" && noPos.event === "crash");
  expect(noPos.lat).toStrictEqual(null);
  expect(noPos.peak_g).toStrictEqual(9.5);
  const bare = parse(line('"type":"event","event":"crash","id":1,"source":"simulated"'));
  assert(bare?.type === "event" && bare.event === "crash");
  expect(bare.speed_before).toStrictEqual(null);
  expect(bare.lon).toStrictEqual(null);
});

test("crash event: invalid", () => {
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

test("crash_cancelled event", () => {
  const m = parse(line('"type":"event","event":"crash_cancelled","id":3'));
  expect(m).toStrictEqual({ type: "event", event: "crash_cancelled", device: "SafeRide-ESP32", fw: "2.0.0", id: 3, boot: null });
  rejected(line('"type":"event","event":"crash_cancelled"'));
  rejected(line('"type":"event","event":"crash_cancelled","id":70000'));
  rejected(line('"type":"event"'));
});

test("ack lines", () => {
  expect(parse(line('"type":"ack","cmd":"cancel","ok":true'))).toStrictEqual({
    type: "ack", device: "SafeRide-ESP32", fw: "2.0.0", cmd: "cancel", ok: true, error: null, info: null,
  });
  const failed = parse(line('"type":"ack","cmd":"sim","ok":false,"error":"bad argument","info":"usage: sim(lat,lon)"'));
  assert(failed?.type === "ack");
  expect(failed.ok).toStrictEqual(false);
  expect(failed.error).toStrictEqual("bad argument");
  expect(failed.info).toStrictEqual("usage: sim(lat,lon)");
  rejected(line('"type":"ack","ok":true'));
  rejected(line('"type":"ack","cmd":"","ok":true'));
  rejected(line('"type":"ack","cmd":"cancel"'));
  rejected(line('"type":"ack","cmd":"cancel","ok":"yes"'));
  rejected(line('"type":"ack","cmd":"cancel","ok":true,"error":5'));
  rejected(line(`"type":"ack","cmd":"cancel","ok":false,"error":"${"x".repeat(201)}"`));
});

test("non-protocol input is rejected", () => {
  rejected("");
  rejected("   ");
  rejected("not json");
  rejected("[1,2]");
  rejected("null");
  rejected(line('"type":"mystery"'));
  rejected(`{${H}}`);
  rejected(line('"type":"gps","fix":true,"lat":1,"lon":1,"pad":"' + "x".repeat(600) + '"'));
  expect(parse(`  ${GPS_FIX}\r`) !== null).toBeTruthy(); // surrounding whitespace is tolerated
});

test("device and fw header validation", () => {
  rejected(`{"device":"${"x".repeat(33)}","type":"status","status":"boot"}`);
  expect((parse('{"type":"status","status":"boot"}') as { device: unknown }).device).toStrictEqual(null);
});

test("LineSplitter handles chunks and overflow", () => {
  const s = new LineSplitter();
  expect(s.push('{"a":1}\r\n{"b"')).toStrictEqual(['{"a":1}']);
  expect(s.push(":2}\n")).toStrictEqual(['{"b":2}']);
  const small = new LineSplitter(10);
  expect(small.push("x".repeat(50) + "\nok\n")).toStrictEqual(["ok"]);
});

const PROOF = "0123456789abcdef".repeat(4);

test("proof line (reply to prove)", () => {
  expect(parse(line(`"type":"proof","proof":"${PROOF}"`))).toStrictEqual({
    type: "proof", device: "SafeRide-ESP32", fw: "2.0.0", proof: PROOF,
  });
  rejected(line('"type":"proof"'));
  rejected(line(`"type":"proof","proof":"${PROOF.slice(1)}"`));          // 63 characters
  rejected(line(`"type":"proof","proof":"${PROOF.toUpperCase()}"`));      // the firmware sends lower case
  rejected(line(`"type":"proof","proof":"${"g".repeat(64)}"`));
  rejected(line("\"type\":\"proof\",\"proof\":5"));
});

test("proveCommand builds the line the firmware expects and refuses a bad nonce", () => {
  expect(proveCommand("00ff00ff")).toStrictEqual("prove(00ff00ff)\n");
  expect(proveCommand("a".repeat(64))).toStrictEqual(`prove(${"a".repeat(64)})\n`);
  for (const bad of ["", "abc", "a".repeat(65), "ABCDEF12", "0123456g", "0123456) status(", "0123 4567"]) {
    expect(() => proveCommand(bad), bad).toThrow(RangeError);
  }
});

test("unbond command and its ack", () => {
  expect(UNBOND_COMMAND).toStrictEqual("unbond()\n");
  expect(parse(line('"type":"ack","cmd":"unbond","ok":true'))).toStrictEqual({
    type: "ack", device: "SafeRide-ESP32", fw: "2.0.0", cmd: "unbond", ok: true, error: null, info: null,
  });
});

// ---------------------------------------------------------- UNO 1.3.0 and CAM ---
const U = '"device":"SafeRide-UNO","fw":"1.3.0"';
const uno = (rest: string) => `{${U},${rest}}`;
const UNO_GPS =
  '"type":"gps","fix":true,"lat":9.14644,"lon":77.83164,"speed_kmph":32.4,"satellites":7,"sats_view":11,"hdop":1.2,"age_ms":450,"utc":"2026-12-07T16:20:31Z"';
const UNO_CRASH =
  '"type":"event","event":"crash","id":3,"boot":42,"source":"gps_decel","speed_before":40.0,"speed_after":0.0,"peak_g":null,"lat":9.14644,"lon":77.83164,"fix_age_ms":800,"utc":"2026-12-07T16:20:31Z"';

test("UNO 1.3.0 gps line carries utc", () => {
  const m = parse(uno(UNO_GPS));
  assert(m?.type === "gps" && m.fix);
  expect(m.device).toStrictEqual("SafeRide-UNO");
  expect(m.utc).toStrictEqual("2026-12-07T16:20:31Z");
  const noFix = parse(uno('"type":"gps","fix":false,"satellites":0,"sats_view":null,"hdop":null,"age_ms":null,"utc":null'));
  assert(noFix?.type === "gps" && !noFix.fix);
  expect(noFix.utc).toStrictEqual(null);
});

test("UNO 1.3.0 crash and crash_cancelled lines", () => {
  const m = parse(uno(UNO_CRASH));
  assert(m?.type === "event" && m.event === "crash");
  expect(m.boot).toStrictEqual(42);
  expect(m.fix_age_ms).toStrictEqual(800);
  expect(m.utc).toStrictEqual("2026-12-07T16:20:31Z");
  expect(m.lat).toStrictEqual(9.14644);
  // Stale fix: position null, age kept. No fix ever: position and age null. Simulated: utc null.
  const stale = parse(uno(UNO_CRASH.replace('"lat":9.14644,"lon":77.83164', '"lat":null,"lon":null').replace('"fix_age_ms":800', '"fix_age_ms":400000')));
  assert(stale?.type === "event" && stale.event === "crash");
  expect([stale.lat, stale.lon, stale.fix_age_ms]).toStrictEqual([null, null, 400000]);
  const never = parse(uno(UNO_CRASH.replace('"lat":9.14644,"lon":77.83164', '"lat":null,"lon":null').replace('"fix_age_ms":800', '"fix_age_ms":null').replace('"utc":"2026-12-07T16:20:31Z"', '"utc":null')));
  assert(never?.type === "event" && never.event === "crash");
  expect([never.fix_age_ms, never.utc]).toStrictEqual([null, null]);
  const c = parse(uno('"type":"event","event":"crash_cancelled","id":3,"boot":42'));
  assert(c?.type === "event" && c.event === "crash_cancelled");
  expect([c.id, c.boot]).toStrictEqual([3, 42]);
});

test("older lines still parse and get null for the new fields", () => {
  const v100 = '{"device":"SafeRide-UNO","fw":"1.0.0","type":"gps","fix":true,"lat":9.1,"lon":77.8,"speed_kmph":3,"satellites":6,"hdop":1.5,"age_ms":100}';
  const g = parse(v100);
  assert(g?.type === "gps" && g.fix);
  expect(g.utc).toStrictEqual(null);
  const v120 = '{"device":"SafeRide-UNO","fw":"1.2.0","type":"event","event":"crash","id":1,"source":"gps_decel","speed_before":40.0,"speed_after":0.0,"peak_g":null,"lat":9.14644,"lon":77.83164}';
  const e = parse(v120);
  assert(e?.type === "event" && e.event === "crash");
  expect([e.boot, e.fix_age_ms, e.utc]).toStrictEqual([null, null, null]);
  const esp = '{"device":"SafeRide-ESP32","fw":"2.3.0","type":"event","event":"crash_cancelled","id":2}';
  const c = parse(esp);
  assert(c?.type === "event" && c.event === "crash_cancelled");
  expect(c.boot).toStrictEqual(null);
  expect(parse('{"device":"SafeRide-ESP32","fw":"2.3.0","type":"ack","cmd":"unbond","ok":true}')?.type).toStrictEqual("ack");
});

test("an impossible utc date (a GPS with no date yet) reads as null, not rejected", () => {
  for (const utc of ["2000-00-00T00:00:00Z", "2026-13-07T16:20:31Z", "2026-12-07T25:20:31Z", "2026-02-30T10:00:00Z"]) {
    const g = parse(uno(UNO_GPS.replace('"utc":"2026-12-07T16:20:31Z"', `"utc":"${utc}"`)));
    const c = parse(uno(UNO_CRASH.replace('"utc":"2026-12-07T16:20:31Z"', `"utc":"${utc}"`)));
    expect([g?.type, c?.type]).toStrictEqual(["gps", "event"]);
    expect([(g as { utc: unknown }).utc, (c as { utc: unknown }).utc]).toStrictEqual([null, null]);
  }
});

test("bad utc, boot and fix_age_ms are rejected", () => {
  for (const utc of ['"2026-12-07 16:20:31"', '"2026-12-07T16:20:31"', '"2026-12-07T16:20:31+00:00"', "12345", "true"]) {
    rejected(uno(UNO_GPS.replace('"utc":"2026-12-07T16:20:31Z"', `"utc":${utc}`)));
    rejected(uno(UNO_CRASH.replace('"utc":"2026-12-07T16:20:31Z"', `"utc":${utc}`)));
  }
  expect(parse(uno(UNO_CRASH.replace('"boot":42', '"boot":0')))?.type).toStrictEqual("event");
  expect(parse(uno(UNO_CRASH.replace('"boot":42', '"boot":65535')))?.type).toStrictEqual("event");
  for (const boot of ["65536", "-1", "1.5", '"7"']) {
    rejected(uno(UNO_CRASH.replace('"boot":42', `"boot":${boot}`)));
    rejected(uno(`"type":"event","event":"crash_cancelled","id":3,"boot":${boot}`));
  }
  for (const age of ["-1", "2147483649", "1.5", '"5"']) rejected(uno(UNO_CRASH.replace('"fix_age_ms":800', `"fix_age_ms":${age}`)));
  expect(parse(uno(UNO_CRASH.replace('"fix_age_ms":800', '"fix_age_ms":2147483648')))?.type).toStrictEqual("event");
});

test("CAM status lines", () => {
  const cam = (rest: string) => `{"device":"SafeRide-CAM","fw":"0.1.0",${rest}}`;
  for (const status of ["boot", "sd_ok", "sd_missing", "sd_full", "sd_write_error", "cam_ok", "cam_error", "rec_segment", "uno_link_ok", "uno_link_lost", "clip_waiting", "clip_uploading", "clip_saved", "clip_failed", "clip_expired", "wifi_no_ssid"]) {
    const m = parse(cam(`"type":"status","status":"${status}"`));
    assert(m?.type === "status", status);
    expect(m.status).toStrictEqual(status);
    expect(m.device).toStrictEqual("SafeRide-CAM");
  }
  // Extra CAM fields on a status line are ignored.
  expect(parse(cam('"type":"status","status":"rec_segment","seq":123,"bytes":9123456,"frames":298,"fps":9.9'))?.type).toStrictEqual("status");
  expect(parse(cam('"type":"status","status":"sd_ok","sd_total_mb":15193,"sd_free_mb":14980'))?.type).toStrictEqual("status");
  rejected(cam('"type":"status","status":"sd_weird"'));
});

test("CAM diag line", () => {
  const D = '{"device":"SafeRide-CAM","fw":"0.1.0","type":"diag","event":"periodic","cam":"ok","sd":"ok","sd_free_mb":14980,"events_mb":27,"rec":"on","uno_link":true,"heap_int":61234,"psram_free":3120000,"wifi":"connected","rssi":-58,"cloud":"ready","ble":"connected","uploads_ok":12,"uploads_failed":0,"last_http":200,"uptime_s":600}';
  const m = parse(D);
  assert(m?.type === "diag" && "cam" in m);
  expect(m.event).toStrictEqual("periodic");
  expect(m.cam).toStrictEqual("ok");
  expect(m.sd_free_mb).toStrictEqual(14980);
  expect(m.uno_link).toStrictEqual(true);
  expect(m.psram_free).toStrictEqual(3120000);
  expect(m.rssi).toStrictEqual(-58);
  expect(m.uptime_s).toStrictEqual(600);
  // A minimal diag (unconnected, nothing uploaded yet) parses with nulls.
  const min = parse('{"device":"SafeRide-CAM","fw":"0.1.0","type":"diag","event":"boot","cam":"error","sd":"missing","rec":"off","uno_link":false,"wifi":"no_ssid","rssi":null,"last_http":null}');
  assert(min?.type === "diag" && "cam" in min);
  expect([min.cam, min.sd, min.uno_link, min.wifi, min.rssi, min.last_http, min.heap_int]).toStrictEqual(["error", "missing", false, "no_ssid", null, null, null]);
  rejected(D.replace('"event":"periodic"', '"event":"weird"'));
  rejected(D.replace('"uno_link":true', '"uno_link":"yes"'));
  rejected(D.replace('"heap_int":61234', '"heap_int":-5'));
  rejected(D.replace('"sd_free_mb":14980', '"sd_free_mb":1.5'));
  rejected(D.replace('"last_http":200', '"last_http":42'));
  // The UNO/ESP32 diag shape is untouched: it still needs oled and the counters.
  const unoDiag = '{"device":"SafeRide-UNO","fw":"1.3.0","type":"diag","event":"periodic","oled":"ok","imu":"none","gps_chars":5230,"gps_ok":41,"gps_bad":0,"uptime_s":60,"free_ram":700}';
  const d = parse(unoDiag);
  assert(d?.type === "diag" && "oled" in d);
  expect(d.free_ram).toStrictEqual(700);
  rejected(unoDiag.replace('"oled":"ok",', ""));
});
