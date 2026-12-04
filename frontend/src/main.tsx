import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ClerkProvider, useAuth } from "@clerk/react";
import { ConvexProviderWithClerk } from "convex/react-clerk";
import App from "./App";
import { AccountProvider } from "./hooks/useAccount";
import { backendConfigured, clerkPublishableKey, convex } from "./lib/backend";
import "./styles.css";

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error('Missing <div id="root"> in index.html');

createRoot(rootElement).render(
  <StrictMode>
    {backendConfigured && convex ? (
      <ClerkProvider publishableKey={clerkPublishableKey} afterSignOutUrl={window.location.href.split("#")[0]}>
        <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
          <AccountProvider>
            <App />
          </AccountProvider>
        </ConvexProviderWithClerk>
      </ClerkProvider>
    ) : (
      <App />
    )}
  </StrictMode>,
);
