import { useAccount } from "../hooks/useAccount";

interface Props {
  /** Called on "Sign out" (also clears local UI state, then calls the context's signOut). */
  onSignOut: () => void;
  /** Offered while signed out in local-only mode. */
  onSignIn: () => void;
}

/** Small header showing who is signed in and which device is paired. */
export function AccountBar({ onSignOut, onSignIn }: Props) {
  const { signedIn, email, device } = useAccount();
  return (
    <div className="account-bar">
      <span>
        {email ? `Signed in as ${email}` : signedIn ? "Signed in" : "Local-only mode"}
        {device ? ` | Device: ${device.display_name}` : ""}
      </span>
      {signedIn ? (
        <button type="button" onClick={onSignOut}>
          Sign out
        </button>
      ) : (
        <button type="button" onClick={onSignIn}>
          Sign in
        </button>
      )}
    </div>
  );
}
