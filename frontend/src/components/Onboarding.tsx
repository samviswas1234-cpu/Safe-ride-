import { useState, type FormEvent } from "react";
import { claimDevice, fetchOwnedDevice, PAIRING_CODE_PATTERN, supabase, type PairedDevice } from "../lib/supabase";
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

/** Step 1: sign in, create an account, or continue without one. */
export function AccountStep({ onLocalOnly }: AccountProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function submit(mode: "signIn" | "signUp") {
    if (!supabase) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const credentials = { email: email.trim(), password };
    if (mode === "signIn") {
      const { error: err } = await supabase.auth.signInWithPassword(credentials);
      if (err) setError(err.message);
    } else {
      const { data, error: err } = await supabase.auth.signUp(credentials);
      if (err) setError(err.message);
      else if (!data.session) setNotice("Check your email to confirm, then sign in.");
    }
    setBusy(false);
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit("signIn");
  };

  return (
    <section className="card" aria-labelledby="account-title">
      <h2 id="account-title">Sign in</h2>
      <form className="form" onSubmit={onSubmit}>
        <label>
          Email
          <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete="current-password"
            required
            minLength={6}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        <div className="row">
          <button type="submit" disabled={busy}>
            Sign in
          </button>
          <button type="button" disabled={busy || !email || password.length < 6} onClick={() => void submit("signUp")}>
            Create account
          </button>
        </div>
      </form>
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
  userId: string;
  onPaired: (device: PairedDevice) => void;
  onSkip: () => void;
}

/** Step 2: claim a device with the 32-character pairing code. */
export function PairStep({ userId, onPaired, onSkip }: PairProps) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      const device = await fetchOwnedDevice(userId);
      if (device) onPaired(device);
      else setError("Paired, but the device could not be loaded. Reload the page.");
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
        <button type="submit" disabled={busy || code.trim() === ""}>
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
