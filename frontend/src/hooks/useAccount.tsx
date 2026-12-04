import { createContext, useContext, type ReactNode } from "react";
import { useClerk, useUser } from "@clerk/react";
import { useConvexAuth, useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import type { PairedDevice } from "../lib/backend";

export interface AccountState {
  configured: boolean;
  /** True until Convex has confirmed whether the user is signed in. */
  loading: boolean;
  signedIn: boolean;
  email: string | null;
  device: PairedDevice | null;
  /** True while signed in and the live device query has not answered yet. */
  deviceLoading: boolean;
  signOut: () => void;
}

const LOCAL: AccountState = {
  configured: false,
  loading: false,
  signedIn: false,
  email: null,
  device: null,
  deviceLoading: false,
  signOut: () => undefined,
};

export const AccountContext = createContext<AccountState>(LOCAL);

export function useAccount(): AccountState {
  return useContext(AccountContext);
}

/** Fills AccountContext. Must sit inside ClerkProvider and ConvexProviderWithClerk. */
export function AccountProvider({ children }: { children: ReactNode }) {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const { user } = useUser();
  const clerk = useClerk();
  const signedIn = isAuthenticated;
  const device = useQuery(api.devices.mine, signedIn ? {} : "skip");

  const value: AccountState = {
    configured: true,
    loading: isLoading,
    signedIn,
    email: signedIn ? (user?.primaryEmailAddress?.emailAddress ?? null) : null,
    device: device ?? null,
    deviceLoading: signedIn && device === undefined,
    signOut: () => void clerk.signOut(),
  };
  return <AccountContext.Provider value={value}>{children}</AccountContext.Provider>;
}
