import { useCallback, useEffect, useRef } from "react";
import { LineSplitter, SERIAL_BAUD_RATE, type Telemetry } from "../lib/serialProtocol";
import { parseTelemetryLine } from "../lib/telemetryValidation";
import type { ConnectionStatus } from "../lib/telemetryStore";

/** Web Serial exists only in secure contexts on Chromium-based desktop browsers. */
export const serialSupported: boolean = typeof navigator !== "undefined" && "serial" in navigator;

export interface SerialOptions {
  onTelemetry: (telemetry: Telemetry) => void;
  /** error is null when there is nothing to report. */
  onStatus: (status: ConnectionStatus, error: string | null) => void;
}

export interface SerialConnection {
  supported: boolean;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  /** Writes text to the open port. Resolves to an error message, or null when written. */
  send: (text: string) => Promise<string | null>;
}

/** Maps a Web Serial failure to an actionable message. */
function describeSerialError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  const text = err instanceof Error ? err.message : String(err);
  if (name === "NotFoundError") {
    return 'No port was selected. The board may be listed as "USB-SERIAL CH340 (COMx)" (UNO clones) or "Arduino Uno (COMx)". Pick that entry. If the list is empty, check the USB cable carries data and the CH340 driver is installed.';
  }
  if (name === "InvalidStateError" || name === "NetworkError" || /Failed to open serial port/i.test(text)) {
    return "Could not open the port. Another program (Arduino IDE Serial Monitor, another tab, a terminal) is probably using it. Close it and try again.";
  }
  if (name === "SecurityError") {
    return "Web Serial is blocked. Serve the page over HTTPS or from localhost (not file://).";
  }
  return text;
}

/**
 * Closes the reader and port in the right order. Cancelling the reader
 * unwinds the pipe, and port.close() must come after both.
 */
async function releasePort(
  port: SerialPort,
  reader: ReadableStreamDefaultReader<string> | null,
  pipe: Promise<void> | null,
): Promise<void> {
  try {
    await reader?.cancel();
  } catch {
    // Already closed (for example, the device was unplugged).
  }
  await pipe;
  try {
    await port.close();
  } catch {
    // Already closed.
  }
}

/**
 * Web Serial connection to the Arduino.
 *
 * connect() must be called directly from a click handler: requestPort() needs a
 * user gesture. Only the fast getPorts() lookup may come before it.
 *
 * TODO: expose the selected port's getInfo() (USB vendor/product IDs) to the UI.
 */
export function useSerialConnection(options: SerialOptions): SerialConnection {
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });

  const portRef = useRef<SerialPort | null>(null);
  const readerRef = useRef<ReadableStreamDefaultReader<string> | null>(null);
  const pipeRef = useRef<Promise<void> | null>(null);

  /** Ends the session. Pass an error string when the session ended unexpectedly. */
  const teardown = useCallback(async (port: SerialPort, error: string | null) => {
    if (portRef.current !== port) return; // Already torn down or replaced.
    portRef.current = null;
    const reader = readerRef.current;
    const pipe = pipeRef.current;
    readerRef.current = null;
    pipeRef.current = null;
    await releasePort(port, reader, pipe);
    optionsRef.current.onStatus(error ? "error" : "disconnected", error);
  }, []);

  const startReading = useCallback(
    (port: SerialPort) => {
      if (!port.readable) {
        void teardown(port, "The port opened without a readable stream.");
        return;
      }

      // Standard pattern: pipe bytes through a decoder, then read text lines.
      const decoder = new TextDecoderStream();
      // Cast: TextDecoderStream types its writable as BufferSource, but the serial
      // readable yields Uint8Array. The runtime types match.
      pipeRef.current = port.readable
        .pipeTo(decoder.writable as WritableStream<Uint8Array>)
        .catch(() => undefined);
      const reader = decoder.readable.getReader();
      readerRef.current = reader;

      const splitter = new LineSplitter();
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            for (const line of splitter.push(value)) {
              const telemetry = parseTelemetryLine(line);
              // Unrelated or malformed lines are ignored on purpose.
              if (telemetry) optionsRef.current.onTelemetry(telemetry);
            }
          }
          // The stream ended without disconnect(): the cable was pulled or the port closed.
          await teardown(port, "The serial stream ended. Check the cable and reconnect.");
        } catch (err) {
          await teardown(port, `Read error: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
    },
    [teardown],
  );

  const connect = useCallback(async () => {
    if (!serialSupported) {
      optionsRef.current.onStatus("error", "Web Serial is not supported in this browser.");
      return;
    }
    if (portRef.current) return;

    optionsRef.current.onStatus("connecting", null);

    let port: SerialPort;
    try {
      // Reuse a single previously granted port (no chooser). getPorts() resolves
      // quickly, so the click's transient activation is still valid for requestPort().
      const granted = await navigator.serial.getPorts();
      port = granted.length === 1 ? granted[0] : await navigator.serial.requestPort();
      await port.open({ baudRate: SERIAL_BAUD_RATE });
    } catch (err) {
      optionsRef.current.onStatus("error", describeSerialError(err));
      return;
    }

    portRef.current = port;
    optionsRef.current.onStatus("connected", null);
    startReading(port);
  }, [startReading]);

  const disconnect = useCallback(async () => {
    const port = portRef.current;
    if (port) await teardown(port, null);
  }, [teardown]);

  const send = useCallback(async (text: string): Promise<string | null> => {
    const port = portRef.current;
    if (!port?.writable) return "Not connected to the device.";
    const writer = port.writable.getWriter();
    try {
      await writer.write(new TextEncoder().encode(text));
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      writer.releaseLock();
    }
  }, []);

  // Handle the browser's "disconnect" event (cable pulled, device removed).
  useEffect(() => {
    if (!serialSupported) return;
    const onDisconnect = (event: Event) => {
      const port = portRef.current;
      if (port && event.target === port) {
        void teardown(port, "The Arduino was unplugged.");
      }
    };
    navigator.serial.addEventListener("disconnect", onDisconnect);
    return () => navigator.serial.removeEventListener("disconnect", onDisconnect);
  }, [teardown]);

  // Close the port when the component unmounts.
  useEffect(() => {
    return () => {
      void disconnect();
    };
  }, [disconnect]);

  return { supported: serialSupported, connect, disconnect, send };
}
