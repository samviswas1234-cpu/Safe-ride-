// Creates a device (if needed), issues a pairing code for it and writes the QR code for its box
// label. The QR holds saferide://pair?d=<deviceCode>&c=<code>; the app scans it to pair.
//
//   node scripts/issue-pairing-label.ts <deviceCode> [displayName] [--prod]
//
// Prints the code and the URL, and writes .saferide/labels/<deviceCode>.svg (git-ignored: the
// code lets whoever holds it claim the device, so treat the file like a password). The code is
// valid for 30 days, and issuing a new one replaces any earlier unused code. Runs the Convex CLI
// from the repo root like scripts/issue-device-token.ts, so it needs the CLI configured.
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import QRCode from "qrcode";
import { convexRun, die, SAFERIDE_DIR } from "./convex-cli.ts";
import { isDeviceCode, pairingUrl } from "./pairing-label.ts";

const LABEL_TTL_MINUTES = 30 * 24 * 60;

const { values, positionals } = parseArgs({ args: process.argv.slice(2), options: { prod: { type: "boolean" } }, allowPositionals: true, strict: true });
const [deviceCode, displayName] = positionals;
if (!deviceCode || positionals.length > 2) die("usage: node scripts/issue-pairing-label.ts <deviceCode> [displayName] [--prod]");
if (!isDeviceCode(deviceCode)) die("deviceCode must be 1-32 letters, digits or dashes.");
const prod = values.prod === true;

let issued: { code?: unknown };
try {
  await convexRun("admin:createDevice", { deviceCode, ...(displayName ? { displayName } : {}) }, prod);
  issued = await convexRun<{ code?: unknown }>("admin:issueClaimCode", { deviceCode, ttlMinutes: LABEL_TTL_MINUTES }, prod);
} catch (e) {
  die(`could not issue a pairing code for ${deviceCode}: ${(e as Error).message}`);
}
if (typeof issued?.code !== "string") die("the Convex function did not return a pairing code.");

const url = pairingUrl(deviceCode, issued.code);
const svg = await QRCode.toString(url, { type: "svg", errorCorrectionLevel: "M", margin: 4 });
const dir = new URL("labels/", SAFERIDE_DIR);
mkdirSync(dir, { recursive: true });
const file = new URL(`${deviceCode}.svg`, dir);
writeFileSync(file, svg);

console.log(`Device:  ${deviceCode}`);
console.log(`Code:    ${issued.code}`);
console.log(`URL:     ${url}`);
console.log(`QR code: ${file.pathname.replace(/^\/([A-Za-z]:)/, "$1")}`);
