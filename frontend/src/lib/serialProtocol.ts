// Wire format for the SafeRide Arduino firmware (docs/ARCHITECTURE.md section 3.3).
// The device writes one JSON object per line, at SERIAL_BAUD_RATE.

export const SERIAL_BAUD_RATE = 115200;

/** Longest accepted line in characters, excluding the line terminator. */
export const MAX_LINE_LENGTH = 512;

interface MessageBase {
  /** Device name, e.g. "SafeRide-UNO". Null when the firmware omits it. */
  device: string | null;
  /** Firmware version, e.g. "1.0.0". Null when the firmware omits it. */
  fw: string | null;
}

export interface StatusMessage extends MessageBase {
  type: "status";
  status: "boot" | "no_gps_data";
}

/** GPS sentence carrying a position. Unavailable numbers are null. */
export interface GpsFixMessage extends MessageBase {
  type: "gps";
  fix: true;
  lat: number;
  lon: number;
  speed_kmph: number | null;
  satellites: number | null;
  hdop: number | null;
  age_ms: number | null;
}

/** GPS sentence without a position. lat, lon and speed_kmph are absent. */
export interface GpsNoFixMessage extends MessageBase {
  type: "gps";
  fix: false;
  satellites: number | null;
  hdop: number | null;
  age_ms: number | null;
}

export type GpsTelemetry = GpsFixMessage | GpsNoFixMessage;

export type Telemetry = StatusMessage | GpsTelemetry;

/**
 * Splits a stream of decoded text into complete lines.
 *
 * - Feed chunks with push(); chunks may end mid-line.
 * - Lines end at "\n"; a trailing "\r" is removed.
 * - A line longer than maxLength is discarded in full, and everything up to
 *   the next "\n" is ignored, so a runaway line cannot grow memory.
 */
export class LineSplitter {
  private readonly maxLength: number;
  private pending = "";
  private overflowed = false;

  constructor(maxLength: number = MAX_LINE_LENGTH) {
    this.maxLength = maxLength;
  }

  /** Feed a decoded chunk. Returns every line completed by this chunk. */
  push(chunk: string): string[] {
    const lines: string[] = [];
    let rest = chunk;
    let nl = rest.indexOf("\n");
    while (nl !== -1) {
      this.append(rest.slice(0, nl));
      const line = this.takeLine();
      if (line !== null) lines.push(line);
      rest = rest.slice(nl + 1);
      nl = rest.indexOf("\n");
    }
    this.append(rest);
    return lines;
  }

  /** Drop any partial line, e.g. after a disconnect. */
  reset(): void {
    this.pending = "";
    this.overflowed = false;
  }

  private append(part: string): void {
    if (this.overflowed) return;
    // +1 allows for a trailing "\r" that takeLine() strips.
    if (this.pending.length + part.length > this.maxLength + 1) {
      this.pending = "";
      this.overflowed = true;
      return;
    }
    this.pending += part;
  }

  private takeLine(): string | null {
    const wasOverflowed = this.overflowed;
    let line = this.pending;
    this.pending = "";
    this.overflowed = false;
    if (wasOverflowed) return null;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    return line.length > this.maxLength ? null : line;
  }
}
