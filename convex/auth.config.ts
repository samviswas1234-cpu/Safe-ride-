import type { AuthConfig } from "convex/server";

// Clerk is the identity provider. CLERK_JWT_ISSUER_DOMAIN is the Clerk Frontend API URL,
// set as a Convex environment variable.
export default {
  providers: [
    {
      domain: process.env.CLERK_JWT_ISSUER_DOMAIN!,
      applicationID: "convex",
    },
  ],
} satisfies AuthConfig;
