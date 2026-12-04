import { useState, type FormEvent } from "react";
import { SignIn, SignUp } from "@clerk/react";
import { claimDevice, PAIRING_CODE_PATTERN } from "../lib/backend";
import type { ConnectionStatus, DeviceInfo } from "../lib/telemetryStore";

const STEPS = ["Account", "Pair device", "Connect Arduino"] as const;

export type OnboardingStep = 0 | 1 | 2;

export function Stepper({ current }: { current: OnboardingStep }) {
  return (
    <ol className="stepper" aria-label="Setup progress">
      {STEPS.map((label, i) => (
        <li key={label} className={i === current ? "step-current" : i < current ? "step-done" : ""}>
          {i + 1}. {label}
        </li>
      ))}
    </ol>
  );
}

interface AccountProps {
  onLocalOnly: () => void;
}

/** Step 1: sign in or create an account with Clerk, or continue without one. */
export function AccountStep({ onLocalOnly }: AccountProps) {
  const [mode, setMode] = useState<"signIn" | "signUp">("signIn");
  return (
    <section className="card" aria-labelledby="account-title">
      <h2 id="account-title">{mode === "signIn" ? "Sign in" : "Create account"}</h2>
      <div className="clerk-embed">
        {mode === "signIn" ? <SignIn routing="hash" /> : <SignUp routing="hash" />}
      </div>
      <p>
        <button type="button" className="link" onClick={() => setMode(mode === "signIn" ? "signUp" : "signIn")}>
          {mode === "signIn" ? "No account yet? Create one" : "Already have an account? Sign in"}
        </button>
      </p>
      <p className="hint">
        An account is optional. It lets you pair a device and send your GPS data to your own account.
      </p>
      <button type="button" className="link" onClick={onLocalOnly}>
        Continue without an account
      </button>
    </section>
  );
}

interface PairProps {
  onSkip: () => void;
}

/** Step 2: claim a device with the 32-character pairing code. */
export function PairStep({ onSkip }: PairProps) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paired, setPaired] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const normalized = code.trim().toLowerCase();
    if (!PAIRING_CODE_PATTERN.test(normalized)) {
      setError("The pairing code is 32 characters, using only 0-9 and a-f.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const claimError = await claimDevice(normalized);
      if (claimError) {
        setError(claimError);
        return;
      }
      // The live devices.mine query picks up the new device and advances the app.
      setPaired(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-labelledby="pair-title">
      <h2 id="pair-title">Pair your device</h2>
      <form className="form" onSubmit={(e) => void submit(e)}>
        <label>
          Pairing code (32 characters)
          <input
            type="text"
            spellCheck={false}
            autoComplete="off"
            maxLength={40}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {paired && <p role="status">Paired. Loading your device...</p>}
        <button type="submit" disabled={busy || paired || code.trim() === ""}>
          Pair device
        </button>
      </form>
      <button type="button" className="link" onClick={onSkip}>
        Skip pairing (local only)
      </button>
    </section>
  );
}

interface ConnectProps {
  supported: boolean;
  status: ConnectionStatus;
  error: string | null;
  device: DeviceInfo;
  receiving: boolean;
  onConnect: () => void;
  onContinue: () => void;
}

/** Step 3: connect the Arduino and wait for the first valid line. */
export function ConnectStep({ supported, status, error, device, receiving, onConnect, onContinue }: ConnectProps) {
  return (
    <section className="card" aria-labelledby="connect-title">
      <h2 id="connect-title">Connect your Arduino</h2>
      <ul className="hint-list">
        <li>Use desktop Chrome or Edge.</li>
        <li>Use a USB cable that carries data, not a charge-only cable.</li>
        <li>Close the Arduino IDE Serial Monitor first. Only one program can use the port.</li>
        <li>In the browser prompt, pick "USB-SERIAL CH340 (COMx)" or "Arduino Uno (COMx)".</li>
      </ul>
      {!supported && (
        <p role="alert" className="error">
          Web Serial is not available in this browser.
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {receiving ? (
        <>
          <p role="status">
            <strong>
              Receiving data from {device.device ?? "device"}
              {device.fw ? ` fw ${device.fw}` : ""}
            </strong>
          </p>
          <button type="button" onClick={onContinue}>
            Open dashboard
          </button>
        </>
      ) : (
        <>
          <button type="button" onClick={onConnect} disabled={!supported || status === "connecting" || status === "connected"}>
            {status === "connecting" ? "Connecting..." : "Connect"}
          </button>
          {status === "connected" && <p className="hint">Connected. Waiting for the first message from the board...</p>}
          <p>
            <button type="button" className="link" onClick={onContinue}>
              Skip and use the dashboard (preview mode available)
            </button>
          </p>
        </>
      )}
    </section>
  );
}
