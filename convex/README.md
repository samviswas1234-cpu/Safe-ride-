# SafeRide backend (Convex + Clerk)

The backend for device pairing, telemetry and crash events. Data arrives in two ways:

- **From the ESP32 directly.** It posts over HTTPS to the endpoints in `http.ts`, using a per-device upload token.
- **From the signed-in phone app.** It talks to the device over Bluetooth and forwards what it reads with `telemetry.ingest` and `events.report`.

Both paths run the same validation and storage code. The app reads everything through the live queries below.

## What lives here

| File | Contents |
| --- | --- |
| `schema.ts` | Tables: `devices`, `deviceStatus`, `gpsReadings`, `emergencyEvents`, `claimCodes`, `deviceTokens`, `alertContacts`, `alertInvites`, `alertDeliveries`, `riderProfiles`, `pairingAttempts`, `legacyImport` |
| `alerts.ts` | Emergency contacts and crash alerts: `contacts`, `addEmailContact`, `addTelegramContact`, `resendConfirmation`, `removeContact`, `sendTest`, `deliveries` |
| `profile.ts` | The rider's emergency medical profile: `get`, `save` |
| `alertsSend.ts` | Internal actions that send email (Resend) and Telegram messages |
| `devices.ts` | `list`, `mine`, `status`, `claim`, `release`, `updateSettings`, `issueUploadToken`, `revokeUploadTokens`, `linkChallenge`, `verifyLink` |
| `http.ts` | Device upload endpoints, the email confirm/unsubscribe pages, and the Telegram webhook |
| `deviceApi.ts` | Internal mutations behind those endpoints |
| `telemetry.ts` | `ingest`, `history` |
| `events.ts` | `report`, `recent` |
| `admin.ts` | Internal functions for the project owner (create devices, issue pairing codes and upload tokens) |
| `crons.ts` | Daily history prune, hourly cleanup of pairing attempts, old codes and alert records, daily cleanup of old revoked tokens |
| `migrations.ts` | One-off import of the old Supabase data (see `scripts/migrate/README.md`) |
| `lib/` | Shared logic: validation, hashing, claim, ingest, report, device tokens, profile |
| `auth.config.ts` | Tells Convex to trust Clerk-issued tokens |
| `*.test.ts` | Tests (convex-test + vitest) |

Users live in Clerk. A device owner is the Clerk user id.

## Setup

1. Install dependencies and start a dev deployment from the repo root. The first run opens a browser to log in and create the project. It also writes `CONVEX_DEPLOYMENT` and `CONVEX_URL` to `.env.local`.
   ```
   npm install
   npx convex dev
   ```
2. Create a Clerk application. Sign-in method: email and password, with email verification by code. Turn on the **Convex** integration and copy the Frontend API URL.
3. Give Convex that URL:
   ```
   npx convex env set CLERK_JWT_ISSUER_DOMAIN https://<your-app>.clerk.accounts.dev
   ```
4. Add `CONVEX_SITE_URL` (the deployment's `https://<name>.convex.site` address, shown in the Convex dashboard) to `.env.local`. The ESP32 provisioning script reads it from there. Never commit `.env.local`.
5. The mobile app needs the deployment URL and the Clerk publishable key. Its own README covers that.

Clerk's development instance allows up to 100 users and shows a "Development mode" badge. A production instance needs a domain you own.

## Issue a pairing code

Run these from the repo root. Add `--prod` to target the production deployment.

```
npx convex run admin:createDevice '{"deviceCode":"SR-DEMO-001","displayName":"SafeRide classroom prototype"}'
npx convex run admin:issueClaimCode '{"deviceCode":"SR-DEMO-001"}'
```

`issueClaimCode` prints the 32-character code once. Only its SHA-256 hash is stored. The code is single use and expires after 7 days. Pass `"ttlMinutes"` to change that; it is kept between 5 minutes and 30 days (43200). Issuing a code deletes the device's earlier unused codes, so only the newest works. It refuses devices that are already linked or inactive. Never commit codes.

### Pairing labels (QR codes)

To print a label for a box, run this from the repo root (add `--prod` for production):

```
node scripts/issue-pairing-label.ts SR-DEMO-001 "SafeRide classroom prototype"
```

It creates the device if needed (letters, digits and dashes, at most 32 characters), issues a pairing code valid for 30 days, prints the code and the link `saferide://pair?d=<deviceCode>&c=<code>`, and writes a QR code of that link to `.saferide/labels/<deviceCode>.svg`. The app scans it to pair. `.saferide/` is git-ignored: the code lets whoever holds it claim the device, so treat the label file like a password. Running it again replaces the earlier unused code, so an old label stops working.

Other admin functions: `admin:setDeviceActive '{"deviceCode":"...","isActive":false}'` and `admin:releaseDevice '{"deviceCode":"..."}'`. `releaseDevice` does what the owner's `devices.release` does (see below): it unlinks the device so it can be paired again and wipes what the old owner left on it.

## Device upload tokens (ESP32)

The ESP32 authenticates with an upload token: 32 random bytes as 64 lowercase hex characters. Only its SHA-256 hash is stored. A device has one live token at a time, and issuing a new one revokes the old one.

```
npx convex run admin:issueDeviceToken '{"deviceCode":"SR-DEMO-001"}'
npx convex run admin:revokeDeviceTokens '{"deviceCode":"SR-DEMO-001"}'
```

`scripts/provision-esp32.ps1` issues a token and writes it to the device over USB without printing it. Owners can do the same from the app with `devices.issueUploadToken` and `devices.revokeUploadTokens`.

A token can be issued before the device is paired. Uploads are refused with 403 until the device is linked to an account. They are then stored for that account, exactly as if the owner had sent them.

### HTTP endpoints

Base URL: the deployment's `.convex.site` address.

| Endpoint | Body | Success |
| --- | --- | --- |
| `POST /device/telemetry` | one firmware `gps` line | `{success:true, received_at, fix, stored_history}` |
| `POST /device/event` | one firmware `event` line | `{success:true, event_id}`, plus `duplicate:true` for a repeat, or `alert_suppressed:true` when the crash was stored but not alerted (see Crash alerts) |
| `POST /device/clip-url` | `{boot, id}` of a crash | `{success:true, upload_url}` (see Crash clips) |
| `POST /device/clip` | `{boot, id, storage_id, bytes, seq?, offset_ms?}` | `{success:true, event_id}`, plus `duplicate:true` when that file is already attached |
| `POST /device/health` | ESP32-CAM health: `{type:"health", cam, sd, sd_free_mb, last_segment_ago_s, uno_link, fw}` | `{success:true, received_at}` |

Every request needs the headers `Authorization: Bearer <token>` and `Content-Type: application/json`. Bodies over 2 KB are refused. The response is JSON in the same `{success, error}` shape as the mutations:

| Status | Meaning | What the firmware does |
| --- | --- | --- |
| 200 | Stored | |
| 400 | Invalid body (the same validation errors as below) | Drops it |
| 401 | `Invalid device token.` (missing, malformed, unknown or revoked) | Backs off |
| 403 | `This device is inactive.` or `This device is not linked to an account yet.` | Backs off |
| 409 | `This crash already has a clip.` | Marks the clip as saved |
| 413 | `Request body is too large.` | Drops it |
| 429 | `Too many requests.` (telemetry or events more than once a second per device, each counted separately; health more than once per 10 s; an upload URL for the same crash more than once per 10 s) | Retries later |

The server stamps the arrival time as the reading's time. The firmware therefore never queues old telemetry; it only retries events. An event refused with 429 stores nothing, so its retry is not a duplicate.

## Crash clips (ESP32-CAM)

The ESP32-CAM records 30 s video segments to its SD card all the time. When the UNO reports a crash, the CAM keeps the segment that was recording and uploads it once it is on the rider's phone hotspot. Only that one segment is uploaded (about 9 MB at VGA). The upload goes straight into Convex file storage, in three steps, all with the device token:

1. `POST /device/clip-url {boot, id}`: the crash must be this device's, at most **7 days** old, and have no clip yet. Returns a one-off `upload_url`. Errors: `No matching crash.`, `Crash is too old for a clip.` (400), `This crash already has a clip.` (409), `Too many requests.` (429; at most once per 10 s per crash).
2. `POST <upload_url>` with the AVI file as the body and `Content-Type: video/x-msvideo`. Convex answers `{storageId}`.
3. `POST /device/clip {boot, id, storage_id, bytes, seq?, offset_ms?}`: attaches the file to the crash. `bytes` must equal the stored size, at most 20 MB, and step 1 must have been done for that crash. A refused attach deletes the uploaded file at once. Errors: `Invalid storage_id.`, `Upload not found.`, `No matching crash.`, `No upload was started for this crash.`, `Clip is too large.`, `Clip size does not match.` (400), `This crash already has a clip.` (409). Repeating a successful attach (its reply was lost) answers `duplicate:true`.

`offset_ms` is where in the segment the crash happened. `boot` is the UNO's boot counter (firmware 1.3.0+); with `id` it names one crash.

**Who can see it.** Only the owner, with `events.clipUrl`. Alerts to contacts never carry the clip or a link to it. The owner can delete it with `events.deleteClip`; the event stays.

**How long.** A clip is deleted 30 days after upload (`crons.pruneClips`), or when the device is released. Uploads that were never attached are deleted after 2 hours (`crons.pruneOrphanClips`).

**Quota.** The Free and Starter plans include 1 GB of file storage (backups count towards it too) and 1 GB of data egress a month; Free is a hard cap, Starter bills beyond it ($0.033 per extra GB-month of storage). Uploads are not egress; the owner watching a clip is. At about 9 MB per clip kept for 30 days, 1 GB holds about 110 clips, and 1 GB of egress is about 110 viewings a month. A few real crashes a month fit easily. Heavy testing with `crash()` (each test crash also gets a clip) can fill it: delete test clips with `events.deleteClip`, or add a per-device clip cap if that becomes a problem. Checked 2026-12-07 against [Limits](https://docs.convex.dev/production/state/limits) and [Pricing](https://www.convex.dev/pricing).

## ESP32-CAM health

The CAM posts `{type:"health", cam:"ok"|"error", sd:"ok"|"missing"|"full"|"write_error", sd_free_mb, last_segment_ago_s (or null), uno_link (bool), fw}` to `/device/health` every 60 s and on change, at most once per 10 s. It is stored on the device's `deviceStatus` row (GPS fields untouched) and returned by `devices.status` as `cam_state`, `sd_state`, `sd_free_mb`, `last_segment_ago_s`, `uno_link`, `cam_fw` and `health_at`. Validation errors include `health must be an object.`, `Only reports of type "health" are accepted.`, `Invalid cam.`, `Invalid sd.`, `uno_link must be true or false.` and `Invalid fw.`.

## Several devices, and forgetting one

An account can own more than one device. `devices.list` returns all of them (oldest first, at most 50). `devices.mine` still returns only the first, for clients that show a single device. Every other function takes a `deviceId`, so they already work per device.

`devices.release` is the owner's "forget device". It cannot be undone and pairing again needs a new code from the project owner. In the same transaction it:
- unlinks the device from the account, and resets history to off with 7 days kept;
- revokes the upload tokens (a token left on the hardware can no longer post);
- deletes unused pairing codes, the emergency contacts and the last position.

Right after, in the background (bounded, `crons.purgeDevice`), it deletes the GPS history, the events with their crash clips and the alert log up to the moment of release. `admin:releaseDevice` does exactly the same, so the next owner never inherits the previous one's contacts, locations or crash history.

## Checking that a Bluetooth device is the account's device

The phone app keeps its own Bluetooth id next to the server's device id, and a name like `SafeRide-A1F4` proves nothing: anyone can advertise it. The link check makes the device prove it holds the upload token of that device record, without the token ever leaving it:

1. The app calls `devices.linkChallenge({deviceId})` and gets `{nonce, expires_at}` (valid 2 minutes, single use).
2. The app writes `prove(<nonce>)` to the device over BLE. The device acks, then sends `{"type":"proof","proof":"<64 hex>"}`.
3. The app calls `devices.verifyLink({deviceId, proof})`. `{success:true, verified:true}` means this Bluetooth device is the physical device of that record. The app then stores the binding.

The proof is HMAC-SHA256 of the nonce, keyed with the hex SHA-256 of the token (the value the server stores). It needs firmware 2.2.0+ and a device that has been provisioned with a token (`scripts/provision-esp32.ps1`). It does not need Wi-Fi to be on. An unprovisioned device cannot be checked: `devices.linkChallenge` refuses with `This device has no upload token, so it cannot prove its identity. Provision it first.` Re-run the check after the token is reissued, because the old token no longer proves anything.

Limits: the server holds the key (the token's hash), so someone who could read the database could forge a proof. The check stops a wrong or lookalike device, not an attacker with database access.

## Crash alerts

When a real crash arrives (not a simulated one), every **active** emergency contact of that device is alerted **15 s later**. That is the rider's 10 s cancel window on the device plus 5 s for the cancel to arrive over Wi-Fi: if the crash is cancelled by then, nothing is sent. If the cancel arrives after the alert went out, the contacts that received the crash alert get an "alert cancelled, no action needed" follow-up. Contacts that did not get the alert (added since, or whose send failed) get nothing.

A device can have at most **3 alerted real crashes per 10 minutes**. Further crashes are stored as usual but nobody is alerted, and `events.report` (and `/device/event`) answer with `alert_suppressed:true`. This stops a faulty sensor from calling the contacts over and over. Simulated crashes, crashes with no active contact and repeats of the same crash (the Wi-Fi and phone paths) do not use up the cap. `events.sendNow` is the owner's own action and is not capped.

The alert contains the time, a Google Maps link and the speeds and impact, and, for crashes and SOS only, the rider's **Medical info** (see below). Test messages and all-clears never carry it. The location comes from the crash report; if that had no GPS fix, it uses the last known position, when it is under 30 minutes old. When the crash report says its fix was more than 2 minutes old (`fix_age_ms`, UNO 1.3.0+), the alert calls it the "last known position, N min before the crash". The alert time is the crash's GPS time (`utc`) when the device sent one, else the arrival time.

**Medical info.** The owner keeps one emergency profile per account with `profile.save`: name, blood group, allergies, conditions, medications and notes (and a date of birth, which is never sent). Crash and SOS alerts show the non-empty fields in a "Medical info" section (escaped in the email). It belongs to the account, not the device, so releasing a device keeps it.

**Contacts opt in.** A device can have up to 5. Nobody gets anything until they accept:
- **Email:** the owner calls `alerts.addEmailContact`, which sends a confirmation email from your domain. The contact clicks the link, then a Confirm button. The link works once, for 48 hours. Every alert email has an unsubscribe link.
- **Telegram:** the owner calls `alerts.addTelegramContact`, which returns a `https://t.me/<bot>?start=<code>` link to pass on. The contact opens it and taps Start; the link works once, for 48 hours. They can send `/stop` at any time.

If the confirmation email cannot be sent (bad address, mail service down), `alerts.contacts` shows the reason as `confirm_error` and the owner can call `alerts.resendConfirmation`. A resend issues a new code (the old link stops working) and, for Telegram, a new link. Invitations and resends share the limit: an owner can send at most 10 a day. `alerts.sendTest` sends a clearly marked test message, at most once a minute. `alerts.deliveries` shows what went out and any send errors.

### Setup

1. **Email (Resend):** create a Resend account and add the domain `saferide.grk2012.me`. Add the DNS records Resend shows (SPF, DKIM) at your DNS provider and wait for "Verified". Then create an API key with sending access only.
2. **Telegram:** message @BotFather, `/newbot`, and pick a name and a username. It gives you the bot token.
3. Set these on the deployment (add `--prod` for production). Values never go in the repo:
   ```
   npx convex env set RESEND_API_KEY re_...
   npx convex env set ALERT_EMAIL_FROM "SafeRide Alerts <alerts@saferide.grk2012.me>"
   npx convex env set TELEGRAM_BOT_TOKEN 123456:ABC...
   npx convex env set TELEGRAM_BOT_USERNAME YourBotName
   npx convex env set TELEGRAM_WEBHOOK_SECRET <16+ random letters/digits>
   npx convex env set ALERT_TIME_ZONE Asia/Kolkata          # optional; default UTC
   ```
4. Point the bot at the deployment. The token and secret go in the shell environment, not on the command line:
   ```
   $env:TELEGRAM_BOT_TOKEN = "..."; $env:TELEGRAM_WEBHOOK_SECRET = "..."
   node scripts/setup-telegram-webhook.ts --site https://<name>.convex.site
   ```
5. Add yourself as a contact and run `alerts.sendTest`.

Until a channel is configured, sends to it fail. The failure, for example `Email alerts are not configured (RESEND_API_KEY).`, is recorded in `alerts.deliveries`.

### Endpoints

| Endpoint | What |
| --- | --- |
| `GET /alerts/confirm?code=` | Page with a Confirm button. It changes nothing, so mail scanners that open links do no harm. |
| `POST /alerts/confirm` | Activates the email contact. |
| `GET /alerts/unsubscribe?token=`, `POST` | Same pattern; removes that one contact. |
| `POST /telegram/webhook` | Telegram updates. It requires the `X-Telegram-Bot-Api-Secret-Token` header to match `TELEGRAM_WEBHOOK_SECRET`. It handles `/start <code>` and `/stop` and replies inline. |

## Function contracts

Public functions need a signed-in Clerk user. Mutations never throw for expected problems. They return `{success:false, error:"..."}` or `{success:true, ...}`. Queries return `null` or `[]` for signed-out callers and for devices the caller does not own.

| Function | Args | Returns | Errors |
| --- | --- | --- | --- |
| `devices.list` (query) | none | every owned device, oldest first: `{id, device_code, display_name, is_active, store_history, history_retention_days, claimed_at}`; `[]` when signed out | none |
| `devices.mine` (query) | none | the first of those as `{id, display_name, store_history, history_retention_days}`, or `null` | none |
| `devices.release` (mutation) | `deviceId` | `{success:true}` | `Sign in first.`, `Device not found.` |
| `devices.linkChallenge` (mutation) | `deviceId` | `{success:true, nonce, expires_at}` | `Sign in first.`, `Device not found.`, `This device is inactive.`, `This device has no upload token, so it cannot prove its identity. Provision it first.` |
| `devices.verifyLink` (mutation) | `deviceId`, `proof` (64 hex characters) | `{success:true, device_id, verified:true}` | `Sign in first.`, `Device not found.`, `Proof must be 64 hex characters.`, `Ask for a new challenge first.`, `That Bluetooth device could not prove it is this device.` |
| `devices.status` (query) | `deviceId` | `{fix, latitude, longitude, speed_kmph, satellites, hdop, fix_age_ms, firmware_version, received_at, cam_state, sd_state, sd_free_mb, last_segment_ago_s, uno_link, cam_fw, health_at}` or `null`; the ESP32-CAM fields are `null` until it reports health | none |
| `devices.claim` (mutation) | `code` (32 hex characters, case and spaces ignored) | `{success:true, device_id, display_name}` | `Sign in first.`, `Too many failed attempts. Wait 15 minutes and try again.`, `Enter the 32-character pairing code.`, `Pairing code is invalid, expired, or already used.`, `This device is already linked to an account or is inactive. Contact the project owner.` |
| `devices.updateSettings` (mutation) | `deviceId`, `storeHistory?`, `historyRetentionDays?` | `{success:true}` | `Sign in first.`, `Device not found.`, `Retention must be a whole number of days from 1 to 90.` |
| `telemetry.ingest` (mutation) | `deviceId`, `telemetry` (one firmware `gps` line), `capturedAt?` (ms) | `{success:true, received_at (ms since the epoch, a number), fix, stored_history}` | `Sign in first.`, `Device not found.`, `This device is inactive.`, `Reading is too old to store.`, plus the validation errors below |
| `telemetry.history` (query) | `deviceId`, `limit?` (1-200, default 50) | newest first: `{id, latitude, longitude, speed_kmph, satellites, hdop, fix_age_ms, recorded_at}` | none |
| `events.report` (mutation) | `deviceId`, `event` (one firmware `event` line) | `{success:true, event_id}`, plus `duplicate:true` for a repeat, or `alert_suppressed:true` when the crash was stored but the per-device alert cap (3 per 10 minutes) stopped its alert | `Sign in first.`, `Device not found.`, `This device is inactive.`, `No matching crash to cancel.`, plus the validation errors below |
| `alerts.contacts` (query) | `deviceId` | `{id, channel, name, email, status, link_expires_at, confirm_error, created_at}[]`; `confirm_error` is the last confirmation-email failure of a pending email contact, else `null` | none |
| `alerts.addEmailContact` (mutation) | `deviceId`, `email`, `name?` | `{success:true, contact_id}` | `Sign in first.`, `Device not found.`, `Enter a valid email address.`, `That email is already a contact for this device.`, `A device can have at most 5 emergency contacts.`, `Too many invitations today. Try again tomorrow.` |
| `alerts.addTelegramContact` (mutation) | `deviceId`, `name?` | `{success:true, contact_id, link}` | as above, plus `Telegram alerts are not configured.` |
| `alerts.resendConfirmation` (mutation) | `deviceId`, `contactId` | pending email contact: `{success:true, channel:"email"}`; pending Telegram contact: `{success:true, channel:"telegram", link}` | `Sign in first.`, `Contact not found.`, `This contact is already confirmed.`, `Telegram alerts are not configured.`, `Too many invites. Try again later.` |
| `alerts.removeContact` (mutation) | `contactId` | `{success:true}` | `Sign in first.`, `Contact not found.` |
| `alerts.sendTest` (mutation) | `deviceId` | `{success:true}` | `Sign in first.`, `Device not found.`, `Add and confirm an emergency contact first.`, `Wait a minute between test alerts.` |
| `alerts.deliveries` (query) | `deviceId`, `limit?` (1-100, default 20) | newest first: `{kind, channel, contact_id, event_id, ok, error, at}` | none |
| `profile.get` (query) | none | `null` if never saved or signed out, else `{full_name, blood_group, allergies, conditions, medications, emergency_notes, date_of_birth, updated_at}` (`""` for unset text, `date_of_birth` is `null` when unset) | none |
| `profile.save` (mutation) | `fullName?`, `bloodGroup?`, `allergies?`, `conditions?`, `medications?`, `emergencyNotes?`, `dateOfBirth?` (strings; omitted keeps the value, `""` clears it) | `{success:true, updated_at}` | `Sign in first.`, `Full name is too long (max 80 characters).`, `Allergies`, `Conditions` and `Medications` the same with 300, `Emergency notes ...` with 500, `Blood group must be one of A+, A-, B+, B-, AB+, AB-, O+, O-, Unknown.`, `Date of birth must be a past date as YYYY-MM-DD.` |
| `events.recent` (query) | `deviceId`, `limit?` (1-50, default 10) | newest first: `{id, event_type, event_status, source, device_event_id, boot_id, latitude, longitude, position_age_ms, device_time, speed_before, speed_after, peak_g, cancelled_at, acknowledged_at, has_clip, clip_bytes, clip_uploaded_at, clip_requested_at, created_at}` | none |
| `events.acknowledge` (mutation) | `eventId` | `{success:true, acknowledged_at}`; if it was already acknowledged, the first `acknowledged_at` with `duplicate:true` | `Sign in first.`, `Event not found.` |
| `events.clipUrl` (query) | `eventId` | `{url, bytes, uploaded_at, expires_at}` for the owner's event with a clip, else `null`. The URL is a Convex storage link: do not pass it on | none |
| `events.deleteClip` (mutation) | `eventId` | `{success:true}` | `Sign in first.`, `Event not found.`, `This event has no clip.` |
| `events.sos` (mutation) | `deviceId`, `latitude?`, `longitude?` (the phone's position, both or neither) | `{success:true, event_id}`, plus `duplicate:true` for a press within 60 s of the last, or `no_contacts:true` when nobody can be alerted | `Sign in first.`, `Device not found.`, `This device is inactive.`, `Invalid latitude.`, `Invalid longitude.`, `latitude and longitude must be given together.` |
| `events.sendNow` (mutation) | `deviceId`, `eventId` (a detected crash) | `{success:true, event_id}` | `Sign in first.`, `Device not found.`, `Crash not found.`, `Simulated crashes never alert anyone.`, `This crash was cancelled.`, `Add and confirm an emergency contact first.` |

SOS is stored as `event_type:"sos"`, `event_status:"confirmed"`, `source:"app"`. It has no cancel window: active contacts are alerted at once (delivery `kind:"sos"`), with the device's last position if under 30 minutes old when the phone sends none. `events.sendNow` leaves the 15 s delivery scheduled, which then skips contacts that already got the alert.

Notes:
- Failed pairing attempts are counted per user: at most 5 per 15 minutes. After that, even the right code is refused. "Already linked or inactive" does not count as a failure and leaves the code usable.
- Telemetry: only `type:"gps"` is accepted. Simulated readings (`sim:true`) are refused. A fix older than 2000 ms is stored as `fix:false` with no coordinates. A reading whose `capturedAt` is more than 5 s old is refused, so a queued reading replayed after a reconnect never looks current. Validation errors include `telemetry must be an object.`, `Only telemetry of type "gps" is accepted.`, `Simulated readings are not stored.`, `fix must be true or false.`, `Invalid lat.` and `Invalid lon.`.
- Events: a crash is stored as `detected`, or as `test` when its source is `simulated`. `crash_cancelled` cancels the newest crash with the same device event id (and the same `boot`, when given): a real crash becomes `cancelled`, a simulated one stays `test`. Both get `cancelled_at`. UNO 1.3.0 adds optional `boot` (0-65535), `fix_age_ms` and `utc` (`YYYY-MM-DDTHH:MM:SSZ`); a `utc` more than 30 days in the past or 10 minutes in the future is ignored (a GPS without a date fix), a malformed one is refused (`Invalid utc.`).
- Profile text is trimmed and stripped of control characters (line breaks stay in the multi-line fields). Only the signed-in owner can read or change their profile.
- Repeats: the same crash can arrive from the device over Wi-Fi and from the owner's phone or laptop forwarding the same line. A crash with the same device, `id`, source and readings (speeds, `peak_g`, position) within 10 minutes of the first returns the first event with `duplicate:true` and schedules no second alert. A repeated cancel within 10 minutes of the first does the same, and sends no second all-clear. The `id` restarts at 0 on every boot, so a new crash that reuses an id but has different readings is still recorded. When the crash carries a `boot` counter (UNO 1.3.0+), a repeat is matched by device, `boot` and `id` alone, so the same crash forwarded with slightly different readings is still one event, and the same `id` after a reboot is always a new crash. Validation errors include `event must be an object.`, `Only events of type "event" are accepted.`, `id must be an integer from 0 to 65535.` and `Invalid source.`.
- The latest state is kept in `deviceStatus`, one row per device, overwritten on every line. Its `received_at` is the last contact time.

## History and retention

Off by default. The owner turns it on with `devices.updateSettings` (the app's device settings do this) and picks 1 to 90 days (default 7). Valid fixes are then appended to `gpsReadings`. Old rows are removed in two ways:

- On each insert, up to 20 rows past retention are deleted.
- The daily cron deletes the rest, in pages, so lowering retention from 90 to 1 day clears the backlog.

## Privacy

- Default: only the latest state is kept. No location history.
- Every public query and mutation checks that the caller owns the device. Convex has no row-level security, so this check is in the code.
- No public data. Nothing here is readable without signing in as the owner.
- Pairing codes are stored only as SHA-256 hashes. Failed attempts are deleted after a day. Expired codes, and codes used more than 30 days ago, are deleted by the hourly cron.
- Emergency contacts get a location only when a real crash is not cancelled, and only after they opted in. Link codes are stored as SHA-256 hashes and work once. Delivery logs are deleted after 90 days.
- Releasing a device (by the owner or an admin) wipes the owner's contacts, last position, history, events and alert log, so the next owner inherits none of it. The medical profile belongs to the account and stays.
- The medical profile is read only by its owner and is sent only to that owner's confirmed contacts, in crash and SOS alerts.
- `admin:*`, `deviceApi:*` and `alertsSend:*` functions are internal and cannot be called from a browser.
- Crash clips are readable only by the owner (`events.clipUrl`), are never sent to contacts, and are deleted after 30 days, on `events.deleteClip`, or when the device is released.
- Upload tokens are stored only as SHA-256 hashes, and the firmware never prints them. A token only lets a device add data to its owner's account. It cannot read anything.

## Crons

| Job | When (UTC) | What |
| --- | --- | --- |
| `prune history` | daily, 03:00 | Delete `gpsReadings` past each device's retention. Reschedules itself while more remain. |
| `prune attempts and claim codes` | hourly, minute 17 | Delete `pairingAttempts` older than 1 day, and claim codes expired or used more than 30 days ago. |
| `prune alert invitations and logs` | hourly, minute 41 | Delete expired contact invitations, invitation counters older than a day, and alert deliveries older than 90 days. |
| `prune revoked upload tokens` | daily, 03:30 | Delete upload tokens revoked more than 30 days ago. Reschedules itself while more remain. |
| `prune crash clips` | daily, 03:45 | Delete crash clips uploaded more than 30 days ago (the events stay). Reschedules itself while more remain. |
| `prune unattached clip uploads` | hourly, minute 53 | Delete stored files older than 2 hours that no event references (uploads whose attach never arrived). Pages through file storage. |

## Tests

```
npm test
npm run typecheck
```

Tests run in vitest with `convex-test`. They cover:
- pairing: rate limit, reuse, expiry;
- ingest, events and settings;
- owner-only queries;
- several devices per account, releasing a device, and the Bluetooth link check;
- the device HTTP endpoints and upload tokens;
- crash alerts: opt-in, the cancel window, follow-ups, limits, the per-device alert cap, medical info, confirmation failures and resend, and the Telegram webhook;
- the emergency profile: validation and owner isolation;
- the crons and the migration import.

## Deploy

CI does it. On every push to `main`, `.github/workflows/deploy.yml` runs the tests and then `npx convex deploy` with the `CONVEX_DEPLOY_KEY` repository secret. To deploy by hand, run `npx convex deploy` from the repo root with a production deploy key set in the environment.
