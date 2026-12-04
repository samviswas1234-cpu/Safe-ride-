# SafeRide test plan

This checklist turns section 7 of `docs/ARCHITECTURE.md` into steps you can tick off.
Stages 1 to 5 cover the USB-connected prototype. Stage 6 covers the Convex + Clerk backend.

SafeRide is a prototype. It is not a certified safety device. Do not use the dashboard while riding.

## Stage 1: Hardware checks

- [ ] Inspect the GPS and OLED board voltage markings. Confirm they match the supply voltage used.
- [ ] Confirm common ground between the UNO, GPS, and OLED.
- [ ] Confirm GPS TX reaches Arduino D2.
- [ ] Confirm OLED SDA/SCL use the correct UNO I2C pins (A4/A5 on the UNO).
- [ ] Connect the UNO to the laptop with a data-capable USB cable (not charge-only).

## Stage 2: Firmware checks

- [ ] Select the correct Arduino UNO board and serial port in the Arduino IDE.
- [ ] Install the required libraries (see `firmware/saferide_uno/README.md`).
- [ ] Upload the firmware.
- [ ] Open the Serial Monitor at the firmware's USB baud rate (115200 unless changed).
- [ ] Confirm newline-delimited JSON appears, including a `boot` status line.
- [ ] Close the Serial Monitor before using the browser. Only one program can hold the port.
- [ ] Test outdoors or near a clear view of the sky, and confirm a GPS fix (`"fix":true`) appears.

## Stage 3: Browser checks

- [ ] Run the dashboard (`npm run dev` in `frontend/`, or the deployed HTTPS site) in desktop Chrome or Edge.
- [ ] Click **Connect Arduino** and select the correct port.
- [ ] Confirm the connection status changes to "Connected to Arduino".
- [ ] Confirm valid telemetry updates the GPS status, coordinates, and device info.
- [ ] Confirm the event log shows the boot status line.
- [ ] Unplug the cable and confirm the dashboard reports disconnection, not stale data shown as live.
- [ ] Confirm Disconnect closes the port, and a second Connect works without a page reload.
- [ ] Confirm Firefox, Safari, or a mobile browser shows the "not available" message and preview mode still works.

## Stage 4: Map checks

- [ ] Confirm the map shows the neutral view with "Waiting for a valid GPS fix" before any fix.
- [ ] Confirm the marker appears only after a valid fix (`"fix":true` with in-range lat and lon).
- [ ] Confirm the marker moves when coordinates change.
- [ ] Confirm a `"fix":false` line does not move or clear the last valid marker.
- [ ] Confirm that after 3 s with no GPS message, the fix is shown as stale or last known, with its age.
- [ ] Confirm invalid or stale fixes do not overwrite a newer valid location.
- [ ] Confirm preview mode is labelled SIMULATED in the banner, the map, and the device card.
- [ ] Confirm the OpenStreetMap attribution is visible on the map.

## Stage 5: Recovery checks

- [ ] Refresh the page and reconnect. Confirm no stale coordinates are presented as live.
- [ ] Test GPS signal unavailable (move indoors). Confirm "Signal lost" or "Searching", not a fix.
- [ ] Test malformed serial input. Send a line such as `hello` or `{"type":"gps"` from another tool. Confirm it is ignored and nothing crashes.
- [ ] Test an oversized line (over 512 characters). Confirm it is discarded and the next valid line still works.
- [ ] Test serial port already in use (open the Serial Monitor first). Confirm a readable error appears.
- [ ] Test unplugging the cable during operation. Confirm the status becomes "The Arduino was unplugged." or the stream-ended message.
- [ ] Confirm the dashboard recovers after reconnecting, without a rebuild or a restart of the dev server.

## Stage 6: Backend (Convex + Clerk)

Run this stage only after stages 1 to 5 pass with forwarding off. Forwarding is opt-in. Use a Convex dev deployment and a Clerk development instance, never production.

- [ ] Run `npm test` and `npm run typecheck:convex` in `frontend/`. Both pass.
- [ ] Start a dev deployment (`npx convex dev`) and set `CLERK_JWT_ISSUER_DOMAIN`. Put `VITE_CONVEX_URL` and `VITE_CLERK_PUBLISHABLE_KEY` in `frontend/.env.local`. See `frontend/convex/README.md`.
- [ ] Create a device and issue a pairing code with `npx convex run admin:createDevice` and `npx convex run admin:issueClaimCode`. The code is 32 hex characters.
- [ ] Sign up or sign in through Clerk (email, password, email code).
- [ ] Pair the device with the code. Confirm success and that the app moves on to the paired state.
- [ ] Enter a wrong code. Confirm "Pairing code is invalid, expired, or already used.", not a raw exception.
- [ ] Enter an expired code (issue one with a short `ttlMinutes`). Confirm the same readable error.
- [ ] Reuse an already-claimed code. Confirm a readable error and no second pairing.
- [ ] Enter five wrong codes, then a sixth. Confirm "Too many failed attempts. Wait 15 minutes and try again." even for a correct code.
- [ ] Turn on forwarding in preview mode with a real line. Confirm the My device panel updates live, with no reload.
- [ ] Send an invalid message (for example `fix:true` with lat 200). Confirm the result is `success:false` and nothing is written.
- [ ] Confirm no GPS history is stored unless history is enabled for that device.
- [ ] Turn history on. Confirm readings appear only after that change, then turn it off.
- [ ] Trigger a simulated crash, then cancel it. Confirm the event shows as cancelled.
- [ ] Choose "Continue without an account" with no env vars. Confirm serial-only mode still works.

## Sign-off

- [ ] Stages 1 to 5 passed on the laptop used for the demonstration.
- [ ] Stage 6 passed on a Convex dev deployment, or is marked not applicable.
- [ ] Safety notes from `docs/ARCHITECTURE.md` section 6 were shown to every tester.
