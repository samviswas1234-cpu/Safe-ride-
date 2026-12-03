import { useCallback, useEffect, useRef } from "react";
import { LineSplitter, SERIAL_BAUD_RATE, type Telemetry } from "../lib/serialProtocol";
import { parseTelemetryLine } from "../lib/telemetryValidation";
import type { ConnectionStatus } from "../lib/telemetryStore";

/** Web Serial exists only in secure contexts on Chromium-based desktop browsers. */
export const serialSupported: boolean = typeof navigator !== "undefined" && "serial" in navigator;

export interface SerialOptions {
  onTelemetry: (telemetry: Telemetry) => void;
  /** error is null when there is nothing to report (for example, the user cancelled the picker). */
  onStatus: (status: ConnectionStatus, error: string | null) => void;
}

export interface SerialConnection {
  supported: boolean;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
}

/** Maps a Web Serial failure to a readable message. Returns null when the user simply cancelled. */
function describeSerialError(err: unknown): string | null {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotFoundError") return null;
  if (name === "NetworkError") {
    return "Could not open the port. Another program (for example the Arduino Serial Monitor) may be using it. Close it and try again.";
  }
  if (name === "InvalidStateError") return "The port is already open. Disconnect first, then reconnect.";
  return err instanceof Error ? err.message : String(err);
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
 * user gesture. Keep it as the first await in the chain.
 *
 * TODO: expose the selected port's getInfo() (USB vendor/product IDs) to the UI.
 * TODO: add a reconnect-on-refresh path that reuses getPorts() after a user has granted access.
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

    // Must stay the first await so requestPort() runs inside the click gesture.
    const requestPromise = navigator.serial.requestPort();
    optionsRef.current.onStatus("connecting", null);

    let port: SerialPort;
    try {
      port = await requestPromise;
      await port.open({ baudRate: SERIAL_BAUD_RATE });
    } catch (err) {
      const message = describeSerialError(err);
      optionsRef.current.onStatus(message ? "error" : "disconnected", message);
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

  return { supported: serialSupported, connect, disconnect };
}
