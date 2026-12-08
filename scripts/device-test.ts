// Checks a SafeRide ESP32 capture (from scripts/capture-serial.ps1) reading by reading,
// using the shared protocol parser (scripts/protocol) so the device is held to the exact contract.
//
//   node scripts/device-test.ts [capture.jsonl] [--readings 50] [--forward]
//
// --forward also sends every real GPS reading through telemetry:ingest as the account saved by
// scripts/setup-account.ts (needs CLERK_SECRET_KEY for the token path; otherwise, or with
// --direct, it uses admin:ingestForOwner through the Convex CLI; add --prod for production),
// then reads devices:status.
// Simulated readings (sim:true) are flagged and never forwarded. diag, event (crash) and ack
// lines are not readings: they are listed in their own sections and never counted.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseTelemetryLine } from "./protocol/telemetryValidation.ts";

const { values, positionals } = parseArgs({ args: process.argv.slice(2), options: { readings: { type: "string" }, forward: { type: "boolean" }, direct: { type: "boolean" }, prod: { type: "boolean" } }, allowPositionals: true, strict: true });
const file = String(positionals[0] ?? fileURLToPath(new URL("../.saferide/capture.jsonl", import.meta.url)));
const want = Number(values.readings ?? 50);

type Row = { t_ms: number; line: string };
const rows: Row[] = readFileSync(file, "utf8").replace(/^﻿/, "").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));

type Result = { n: number; t_ms: number; kind: string; verdict: "PASS" | "WARN" | "FAIL"; notes: string[] };
const results: Result[] = [];
const FW = /^\d+\.\d+\.\d+$/;

const bootIdx = rows.findIndex((r) => r.line.includes('"status":"boot"'));
// Diag, event and ack lines are not readings: they are reported separately and never counted.
const isDiag = (r: Row) => r.line.includes('"type":"diag"');
const isEvent = (r: Row) => r.line.includes('"type":"event"');
const isAck = (r: Row) => r.line.includes('"type":"ack"');
const isConfig = (r: Row) => r.line.includes('"type":"config"');
const isProof = (r: Row) => r.line.includes('"type":"proof"');
// Cloud uploader notices (ESP32 2.0.0+) and ESP32-CAM recorder/link/clip notices are status
// lines but not readings.
const isCloudStatus = (r: Row) => /"type":"status","status":"(wifi_|upload_|auth_|event_|sd_|cam_|rec_|uno_link_|clip_)/.test(r.line);
const isReading = (r: Row) => !isDiag(r) && !isEvent(r) && !isAck(r) && !isConfig(r) && !isProof(r) && !isCloudStatus(r);
const readings = rows.slice(bootIdx + 1).filter(isReading).slice(0, want);
const diagRows = rows.filter(isDiag);
const eventRows = rows.filter(isEvent);
const ackRows = rows.filter(isAck);
let prev: { t: number; kind: string } | null = bootIdx >= 0 ? { t: rows[bootIdx].t_ms, kind: "boot" } : null;

readings.forEach((r, i) => {
  const notes: string[] = [];
  let verdict: Result["verdict"] = "PASS";
  const fail = (m: string) => { notes.push(m); verdict = "FAIL"; };
  const warn = (m: string) => { notes.push(m); if (verdict === "PASS") verdict = "WARN"; };

  const m = parseTelemetryLine(r.line);
  let kind = "invalid";
  if (!m) fail("rejected by the app's parser");
  else {
    kind = m.type === "diag" ? `diag:${m.event}`
      : m.type === "event" ? `event:${m.event}`
      : m.type === "ack" ? `ack:${m.cmd}`
      : m.type === "status" ? `status:${m.status}`
      : m.type === "config" ? "config"
      : m.type === "proof" ? "proof"
      : `${m.fix ? "gps:fix" : "gps:nofix"}${m.sim ? ":sim" : ""}`;
    if (m.device !== "SafeRide-UNO" && m.device !== "SafeRide-CAM" && m.device !== "SafeRide-ESP32") fail(`device=${m.device}`);
    if (!m.fw || !FW.test(m.fw)) fail(`fw=${m.fw}`);
    if (m.type === "diag" || m.type === "event" || m.type === "ack" || m.type === "config" || m.type === "proof") {
      fail(`${m.type} line counted as a reading`);
    } else if (m.type === "gps" && m.sim) {
      warn("SIMULATED reading (sim:true): not a real position, never forwarded");
      notes.push(m.fix ? `lat=${m.lat} lon=${m.lon}` : "no position");
    } else if (m.type === "gps" && m.fix) {
      if (m.age_ms === null || m.age_ms > 2000) fail(`fix with age_ms=${m.age_ms}`);
      if (m.speed_kmph === null) warn("fix without speed");
      notes.push(`lat=${m.lat} lon=${m.lon} speed=${m.speed_kmph} km/h sats=${m.satellites}/${m.sats_view ?? "n/a"} (used/in view) hdop=${m.hdop}`);
    } else if (m.type === "gps") {
      const raw = JSON.parse(r.line);
      if ("lat" in raw || "lon" in raw) fail("no-fix line carries coordinates");
      if (m.satellites === null) warn("GPS sending no valid sentences yet");
      else warn(`no fix yet (${m.satellites} used, ${m.sats_view ?? "n/a"} in view)`);
    } else if (m.status === "no_gps_data") fail("GPS module sent no data (check GPS TX->GPIO16 and GPS power)");
  }
  // Timing: GPS lines every 1000 ms; no_gps_data every 5000 ms. The first line after boot
  // is skipped (boot includes the 2 s OLED self-test).
  if (prev && prev.kind !== "boot") {
    const gap = r.t_ms - prev.t;
    const expected = kind === "status:no_gps_data" && prev.kind === kind ? 5000 : kind.startsWith("gps") && prev.kind.startsWith("gps") ? 1000 : null;
    if (expected && Math.abs(gap - expected) > 200) fail(`gap ${gap} ms, expected ~${expected}`);
  }
  prev = { t: r.t_ms, kind };
  results.push({ n: i + 1, t_ms: r.t_ms, kind, verdict, notes });
});

console.log(`Capture: ${file}`);
console.log(`Boot line: ${bootIdx >= 0 ? "PASS" : "FAIL (not found)"}`);
for (const r of results) {
  console.log(`#${String(r.n).padStart(2)} ${String(r.t_ms).padStart(6)} ms  ${r.verdict.padEnd(4)}  ${r.kind.padEnd(18)} ${r.notes.join("; ")}`);
}
const count = (v: string) => results.filter((r) => r.verdict === v).length;
console.log(`\nReadings: ${results.length}/${want}  PASS ${count("PASS")}  WARN ${count("WARN")}  FAIL ${count("FAIL")}`);
if (results.length < want) console.log(`FAIL: only ${results.length} readings captured (wanted ${want}).`);

if (values.forward) {
  const { anyApi, convexRun, resolveConvexUrl, userClient } = await import("./convex-cli.ts");
  const acct = JSON.parse(readFileSync(new URL("../.saferide/account.json", import.meta.url), "utf8"));
  if (!acct.device_id) throw new Error("No device_id in .saferide/account.json; run scripts/setup-account.ts first.");
  const convexUrl: string | undefined = acct.convex_url ?? resolveConvexUrl();
  if (!convexUrl) throw new Error("No convex_url in .saferide/account.json; run scripts/setup-account.ts first.");
  const secret = process.env.CLERK_SECRET_KEY;
  const prod = values.prod === true;
  // Preferred: act as the Clerk user through the real public functions. Fallback: the internal
  // ingestForOwner via the Convex CLI (same logic, needs no token).
  let client: any = null;
  if (secret && !values.direct) {
    try { client = await userClient(convexUrl, secret, acct.user_id); } catch (e) {
      console.log(`Token path failed (${(e as Error).message.slice(0, 160)}); using admin:ingestForOwner via the Convex CLI.`);
    }
  } else console.log("No CLERK_SECRET_KEY (or --direct): using admin:ingestForOwner via the Convex CLI.");
  let ok = 0, bad = 0, skippedSim = 0;
  for (const r of readings) {
    const raw = JSON.parse(r.line);
    if (raw.type !== "gps") continue;
    if (raw.sim === true) { skippedSim++; continue; } // simulated readings are never forwarded
    const res = client
      ? await client.mutation(anyApi.telemetry.ingest, { deviceId: acct.device_id, telemetry: raw, capturedAt: Date.now() })
      : await convexRun("admin:ingestForOwner", { ownerId: acct.user_id, deviceId: acct.device_id, telemetry: raw }, prod);
    if (!res?.success) { bad++; console.log(`forward FAIL: ${res?.error}`); } else ok++;
  }
  const status = client ? await client.query(anyApi.devices.status, { deviceId: acct.device_id }) : null;
  console.log(`\nForwarded GPS readings: ${ok} ok, ${bad} failed, ${skippedSim} simulated skipped.`);
  if (client) {
    console.log(`devices:status now: ${status ? `fix=${status.fix} lat=${status.latitude} lon=${status.longitude} speed=${status.speed_kmph} received_at=${new Date(status.received_at).toISOString()}` : "MISSING"}`);
  } else console.log("devices:status not read (no user token); check the dashboard or Convex data view.");
}

// ------------------------------------------------------------- Events and acks ---
const fmt = (v: number | null) => (v === null ? "n/a" : String(v));
let eventRejected = 0;
const crashes: { simulated: boolean }[] = [];
console.log("\nEvent lines:");
if (eventRows.length === 0) console.log("  none");
for (const r of eventRows) {
  const m = parseTelemetryLine(r.line);
  if (!m || m.type !== "event") { eventRejected++; console.log(`  ${String(r.t_ms).padStart(6)} ms  FAIL  rejected by the app's parser: ${r.line}`); continue; }
  if (m.event === "crash") {
    crashes.push({ simulated: m.source === "simulated" });
    const pos = m.lat === null || m.lon === null ? "no position" : `lat=${m.lat} lon=${m.lon}`;
    console.log(`  ${String(r.t_ms).padStart(6)} ms  CRASH id=${m.id} source=${m.source}${m.source === "simulated" ? " (SIMULATED test)" : ""} speed ${fmt(m.speed_before)}->${fmt(m.speed_after)} km/h peak_g=${fmt(m.peak_g)} ${pos}`);
  } else {
    console.log(`  ${String(r.t_ms).padStart(6)} ms  crash_cancelled id=${m.id}`);
  }
}
console.log(`Crash events: ${crashes.length} (${crashes.filter((c) => c.simulated).length} simulated)`);

let ackRejected = 0;
console.log("\nAck lines:");
if (ackRows.length === 0) console.log("  none");
for (const r of ackRows) {
  const m = parseTelemetryLine(r.line);
  if (!m || m.type !== "ack") { ackRejected++; console.log(`  ${String(r.t_ms).padStart(6)} ms  FAIL  rejected by the app's parser: ${r.line}`); continue; }
  console.log(`  ${String(r.t_ms).padStart(6)} ms  ${m.cmd} ${m.ok ? "ok" : "FAILED"}${m.error ? ` error="${m.error}"` : ""}${m.info ? ` info="${m.info}"` : ""}`);
}

// ---------------------------------------------------------------- Diagnosis ---
const I2C_ERR: Record<number, string> = {
  2: "address not acknowledged (nothing answered at 0x3C: check SDA A4 / SCL A5, VCC, GND, or try address 0x3D)",
  3: "data not acknowledged (device answered its address then refused data: check module / panel type)",
  4: "other I2C bus error (check for shorts and pull-ups)",
  5: "I2C timeout (bus stuck: SDA or SCL held low, check wiring and power)",
};
const i2cText = (c: number | null) => (c === null ? "no I2C error code reported" : `I2C error ${c}: ${I2C_ERR[c] ?? "unknown code"}`);

type Diag = Extract<NonNullable<ReturnType<typeof parseTelemetryLine>>, { type: "diag"; oled: unknown }>;
const diags: { t_ms: number; d: Diag }[] = [];
let diagRejected = 0;
console.log("\nDiag lines:");
for (const r of diagRows) {
  const m = parseTelemetryLine(r.line);
  if (!m || m.type !== "diag") { diagRejected++; console.log(`  ${String(r.t_ms).padStart(6)} ms  FAIL  rejected by the app's parser: ${r.line}`); continue; }
  if (!("oled" in m)) {   // ESP32-CAM diag: no OLED or GPS counters, listed but not diagnosed here
    console.log(`  ${String(r.t_ms).padStart(6)} ms  ${m.event.padEnd(14)} CAM cam=${m.cam} sd=${m.sd} rec=${m.rec} uno_link=${m.uno_link} wifi=${m.wifi} cloud=${m.cloud}`);
    continue;
  }
  diags.push({ t_ms: r.t_ms, d: m });
  const why = m.event === "oled_lost" ? `OLED lost, ${i2cText(m.i2c_err)}`
    : m.event === "oled_recovered" ? "OLED answers again, display re-initialised"
    : m.oled === "missing" ? `OLED missing, ${i2cText(m.i2c_err)}`
    : "OLED ok";
  const imu = m.imu === null ? "" : `; impact sensor ${m.imu === "ok" ? "ok" : "NOT FOUND"}`;
  console.log(`  ${String(r.t_ms).padStart(6)} ms  ${m.event.padEnd(14)} ${why}${imu}; gps chars=${m.gps_chars} ok=${m.gps_ok} bad=${m.gps_bad}; uptime=${m.uptime_s}s free_ram=${m.free_ram}B`);
}

console.log("\nDiagnosis:");
let diagFail = diagRejected > 0 || eventRejected > 0 || ackRejected > 0;
if (diags.length === 0) {
  console.log("  WARN  no diag lines in the capture (firmware older than 1.1.0, or capture too short): cannot explain OLED/GPS state.");
} else {
  const boot = diags.find((x) => x.d.event === "boot")?.d;
  const last = diags[diags.length - 1].d;
  const lost = diags.filter((x) => x.d.event === "oled_lost").length;
  const recovered = diags.filter((x) => x.d.event === "oled_recovered").length;

  if (!boot) console.log("  OLED at boot: unknown (no boot diag line)");
  else if (boot.oled === "ok") console.log("  OLED at boot: PASS (detected)");
  else { diagFail = true; console.log(`  OLED at boot: FAIL not detected, ${i2cText(boot.i2c_err)}`); }

  if (last.oled === "ok") console.log(`  OLED at end:  PASS (ok${lost ? `, dropped ${lost}x and recovered ${recovered}x during the run` : ""})`);
  else { diagFail = true; console.log(`  OLED at end:  FAIL missing, ${i2cText(last.i2c_err)}${lost ? ` (lost ${lost}x, recovered ${recovered}x)` : ""}`); }

  console.log(`  GPS counters at end: chars=${last.gps_chars} checksum_ok=${last.gps_ok} checksum_bad=${last.gps_bad}`);
  if (last.gps_chars === 0) { diagFail = true; console.log("  GPS: FAIL no bytes ever received: check GPS TX->GPIO16, GPS power and common ground."); }
  else if (last.gps_ok === 0 && last.gps_bad > 0) { diagFail = true; console.log("  GPS: FAIL bytes arrive but every sentence fails the checksum: wrong baud (needs 9600), noise, or loose wiring."); }
  else if (last.gps_ok === 0) console.log("  GPS: WARN bytes arrive but no complete sentence yet: wait a few seconds or check wiring.");
  else {
    const pct = (100 * last.gps_bad) / (last.gps_ok + last.gps_bad);
    console.log(`  GPS: PASS link healthy (${pct.toFixed(1)}% of sentences failed the checksum${pct > 5 ? ", high: check wiring" : ""}).`);
  }
  const periodic = diags.filter((x) => x.d.event === "periodic" || x.d.event === "boot");
  if (periodic.length >= 2) {
    const a = periodic[periodic.length - 2].d, b = periodic[periodic.length - 1].d;
    if (b.gps_chars === a.gps_chars) { diagFail = true; console.log("  GPS: FAIL byte counter did not grow between the last two diags: GPS sends nothing (check GPS TX->GPIO16 and power)."); }
  }
  if (last.free_ram < 20000) console.log(`  WARN  low free RAM (${last.free_ram} B).`);
}

process.exit(count("FAIL") > 0 || results.length < want || diagFail ? 1 : 0);
