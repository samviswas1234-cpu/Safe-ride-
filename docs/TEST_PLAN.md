# SafeRide test plan

This checklist turns section 7 of `docs/ARCHITECTURE.md` into steps you can tick off.
Stages 1 to 5 cover the USB-connected prototype. Stage 6 covers the Supabase backend.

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

## Stage 6: Backend (Supabase)

Run this stage only after stages 1 to 5 pass with forwarding off. Forwarding is opt-in.

- [ ] Run the migrations in `supabase/migrations/` against a local or test project, in filename order.
- [ ] Provision a claim code: 32 hex characters, unused, with an expiry. Store only its hash, if that is the design.
- [ ] Sign in to the frontend with a test user.
- [ ] Pair the device with the claim code. Confirm success and the returned `device_id` and `display_name`.
- [ ] Enter a wrong code. Confirm a readable error (for example "Invalid code"), not a raw exception.
- [ ] Enter an expired code. Confirm a readable error.
- [ ] Reuse an already-claimed code. Confirm a readable error and no second pairing.
- [ ] Send a valid GPS message through `ingest-telemetry` (opt-in forwarding on). Confirm `device_status` is updated.
- [ ] Send an invalid message (for example a `fix:true` with lat 200). Confirm the function returns `success:false` with HTTP 200 and writes nothing.
- [ ] Confirm no `gps_readings` rows are written unless `store_history` is enabled for that device.
- [ ] Turn `store_history` on for a test device. Confirm rows are written only after that change, then turn it back off.

## Sign-off

- [ ] Stages 1 to 5 passed on the laptop used for the demonstration.
- [ ] Stage 6 passed on a test Supabase project, or is marked not applicable.
- [ ] Safety notes from `docs/ARCHITECTURE.md` section 6 were shown to every tester.
