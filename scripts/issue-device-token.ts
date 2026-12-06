// Issues a fresh upload token for a device (revoking the previous one) and prints ONLY the
// token on stdout, so a caller (scripts/provision-esp32.ps1) can capture it. Nothing else is
// ever written to stdout; errors go to stderr.
//
//   node scripts/issue-device-token.ts --device-code SR-DEMO-001 [--prod]
//
// Runs `npx convex run admin:issueDeviceToken` from the repo root (the same Convex CLI path as
// scripts/setup-account.ts), so it needs the CLI logged in / configured for the deployment.
import { parseArgs } from "node:util";
import { convexRun, die } from "./convex-cli.ts";

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

const { values, positionals } = parseArgs({ args: process.argv.slice(2), options: { "device-code": { type: "string" }, prod: { type: "boolean" } }, allowPositionals: true, strict: true });
const deviceCode = values["device-code"];
if (!deviceCode) die("--device-code is required.");

let result: { token?: unknown };
try {
  result = await convexRun<{ token?: unknown }>("admin:issueDeviceToken", { deviceCode }, values.prod === true);
} catch (e) {
  // The CLI error text can contain the function arguments but never a token; still, print only the message.
  die(`could not issue a token for ${deviceCode}: ${(e as Error).message}`);
}
if (typeof result?.token !== "string" || !TOKEN_PATTERN.test(result.token)) {
  die("the Convex function did not return a valid token.");
}
console.log(result.token);
