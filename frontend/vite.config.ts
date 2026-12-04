import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev server runs on localhost, which keeps Web Serial available (it needs a
// secure context: HTTPS or localhost). Do not add a proxy or public host here
// without reviewing docs/ARCHITECTURE.md section 6 first.
export default defineConfig({
  base: "./",
  plugins: [react()],
});
