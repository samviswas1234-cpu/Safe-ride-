// Pure helpers for scripts/issue-pairing-label.ts (kept apart so they can be tested without
// running the Convex CLI).

/** Device codes printed on labels: letters, digits and dashes, at most 32 characters. */
export const DEVICE_CODE_PATTERN = /^[A-Za-z0-9-]{1,32}$/;

export function isDeviceCode(value: string): boolean {
  return DEVICE_CODE_PATTERN.test(value);
}

/** The deep link the app opens from the QR code: `saferide://pair?d=<deviceCode>&c=<code>`. */
export function pairingUrl(deviceCode: string, code: string): string {
  if (!isDeviceCode(deviceCode)) throw new Error("Device code must be 1-32 letters, digits or dashes.");
  if (!/^[a-f0-9]{32}$/.test(code)) throw new Error("Pairing code must be 32 lowercase hex characters.");
  return `saferide://pair?d=${deviceCode}&c=${code}`;
}
