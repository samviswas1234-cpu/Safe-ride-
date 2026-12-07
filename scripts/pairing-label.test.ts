import { expect, test } from "vitest";
import { isDeviceCode, pairingUrl } from "./pairing-label.ts";

const CODE = "0123456789abcdef0123456789abcdef";

test("the QR URL carries the device code and the pairing code", () => {
  expect(pairingUrl("SR-DEMO-001", CODE)).toBe(`saferide://pair?d=SR-DEMO-001&c=${CODE}`);
});

test("device codes are 1-32 letters, digits and dashes", () => {
  for (const ok of ["A", "SR-DEMO-001", "a1-B2", "x".repeat(32)]) expect(isDeviceCode(ok), ok).toBe(true);
  for (const bad of ["", "x".repeat(33), "SR DEMO", "SR_1", "a&c=1", "../x", "é", "a/b"]) expect(isDeviceCode(bad), bad).toBe(false);
});

test("a bad device code or pairing code never makes a URL", () => {
  expect(() => pairingUrl("a&b", CODE)).toThrow();
  expect(() => pairingUrl("SR-1", "short")).toThrow();
  expect(() => pairingUrl("SR-1", CODE.toUpperCase())).toThrow();
});
