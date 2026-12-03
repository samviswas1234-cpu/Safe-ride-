import { useEffect, useState } from "react";
import type { GpsFixMessage } from "../lib/serialProtocol";

export interface SimulatedSample {
  gps: GpsFixMessage;
  at: number;
}

// Arbitrary demo point. It is not a real location.
const SIM_CENTER = { lat: 8.7642, lon: 78.1348 };

/**
 * Produces simulated GPS samples once a second while active. Returns null when inactive.
 * Everything it produces is labelled SIMULATED by the UI. Do not feed it into the live store.
 *
 * TODO: replace the random walk with a recorded trace so demos are repeatable.
 */
export function useSimulatedFix(active: boolean): SimulatedSample | null {
  const [sample, setSample] = useState<SimulatedSample | null>(null);

  useEffect(() => {
    if (!active) return;
    let step = 0;
    const tick = () => {
      step += 1;
      const gps: GpsFixMessage = {
        type: "gps",
        fix: true,
        device: "SIMULATED",
        fw: null,
        lat: SIM_CENTER.lat + 0.0002 * Math.sin(step / 5),
        lon: SIM_CENTER.lon + 0.0002 * Math.cos(step / 5),
        speed_kmph: 3 + Math.random() * 2,
        satellites: 7,
        sats_view: 9,
        hdop: 1.2,
        age_ms: 0,
        sim: true,
      };
      setSample({ gps, at: Date.now() });
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [active]);

  return active ? sample : null;
}

interface Props {
  active: boolean;
  onToggle: (active: boolean) => void;
}

export function PreviewMode({ active, onToggle }: Props) {
  return (
    <section className="card" aria-labelledby="preview-title">
      <h2 id="preview-title">Preview mode</h2>
      <p>
        Shows <strong>simulated</strong> coordinates for interface demonstrations only. This is not
        live data and does not come from a device.
      </p>
      <button type="button" aria-pressed={active} onClick={() => onToggle(!active)}>
        {active ? "Stop simulated data" : "Show simulated data"}
      </button>
    </section>
  );
}
