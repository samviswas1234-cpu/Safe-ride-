import type { PairedDevice } from "../lib/supabase";

interface Props {
  email: string | null;
  device: PairedDevice | null;
  /** Sign out when signed in; otherwise null and onSignIn is offered. */
  onSignOut: (() => void) | null;
  onSignIn: (() => void) | null;
}

/** Small header showing who is signed in and which device is paired. */
export function AccountBar({ email, device, onSignOut, onSignIn }: Props) {
  return (
    <div className="account-bar">
      <span>
        {email ? `Signed in as ${email}` : "Local-only mode"}
        {device ? ` | Device: ${device.display_name}` : ""}
      </span>
      {onSignOut && (
        <button type="button" onClick={onSignOut}>
          Sign out
        </button>
      )}
      {onSignIn && (
        <button type="button" onClick={onSignIn}>
          Sign in
        </button>
      )}
    </div>
  );
}
