// Crash alerts: contacts and opt-in (email link, Telegram bot), the 10 s cancel window (alerts go out 15 s after the crash),
// cancellation follow-ups, test alerts, limits and owner isolation. fetch is stubbed:
// nothing is sent anywhere.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { ALERT_DELAY_MS, alertMessage, MAX_CONTACTS, normalizeEmail } from "./lib/alerts";
import schema from "./schema";
import { CANCEL, CRASH, seedDevice, type T } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");
const SECRET = "s3cret-webhook-value";

let t: T;
let D1: Id<"devices">;
let sent: { url: string; body: any }[];
let fetchStatus = 200;
const alice = () => t.withIdentity({ subject: "user_alice" });
const bob = () => t.withIdentity({ subject: "user_bob" });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "123:test");
  vi.stubEnv("TELEGRAM_BOT_USERNAME", "SafeRideAlertsBot");
  vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", SECRET);
  vi.stubEnv("CONVEX_SITE_URL", "https://demo-123.convex.site");
  sent = [];
  fetchStatus = 200;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response(fetchStatus === 200 ? '{"ok":true}' : '{"error":"nope"}', { status: fetchStatus });
  }));
  t = convexTest(schema, modules);
  D1 = await seedDevice(t, { ownerId: "user_alice", displayName: "Ravi's bike" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** The error text of a failed mutation result (undefined on success). */
const errOf = async (p: Promise<object>) => ((await p) as { error?: string }).error;
const runScheduled = () => t.finishAllScheduledFunctions(vi.runAllTimers);
const contactRows = () => t.run((ctx) => ctx.db.query("alertContacts").collect());
const deliveryRows = () => t.run((ctx) => ctx.db.query("alertDeliveries").collect());
const emails = () => sent.filter((s) => s.url.includes("resend.com"));
const telegrams = () => sent.filter((s) => s.url.includes("api.telegram.org"));

/** An already-confirmed contact, inserted directly. */
function seedActive(channel: "email" | "telegram", n = 1, deviceId = D1) {
  return t.run((ctx) =>
    ctx.db.insert("alertContacts", {
      deviceId,
      channel,
      ...(channel === "email" ? { email: `c${n}@example.com` } : { telegramChatId: String(1000 + n) }),
      status: "active",
      unsubscribeToken: n.toString(16).padStart(32, "0"),
      createdAt: Date.now(),
    })
  );
}
const report = (event: unknown) => alice().mutation(api.events.report, { deviceId: D1, event });

async function post(path: string, body: string, headers: Record<string, string> = {}) {
  return await t.fetch(path, { method: "POST", headers, body });
}
const telegramUpdate = (text: string, chatId = 555, secret = SECRET) =>
  post("/telegram/webhook", JSON.stringify({ update_id: 1, message: { chat: { id: chatId, type: "private" }, text } }), {
    "Content-Type": "application/json",
    "X-Telegram-Bot-Api-Secret-Token": secret,
  });

describe("message formatting", () => {
  test("crash alert has a maps link and the speeds", () => {
    const m = alertMessage({
      kind: "crash", deviceName: "Bike", at: Date.UTC(2026, 11, 4, 14, 32), latitude: 8.7642, longitude: 78.1348,
      positionSource: "event", positionAgeMs: null, speedBefore: 62.5, speedAfter: 1.2, peakG: 5.14,
    });
    expect(m.subject).toBe("SafeRide CRASH ALERT: Bike");
    const text = m.lines.join("\n");
    expect(text).toContain("https://maps.google.com/?q=8.76420,78.13480");
    expect(text).toContain("speed 63 km/h to 1 km/h, impact 5.1 g");
    expect(text).toContain("14:32");
    expect(text).toContain("did not cancel the alert within 10 seconds");
  });
  test("emails are normalised and checked", () => {
    expect(normalizeEmail("  Ravi@Example.COM ")).toBe("ravi@example.com");
    for (const bad of ["", "ravi", "ravi@", "@x.com", "a b@x.com", "a@x", "a@x.c", "<a@x.com>", 42]) {
      expect(normalizeEmail(bad)).toBeNull();
    }
  });
});

describe("email contacts", () => {
  test("invite, confirm through the page, then active", async () => {
    const r = await alice().mutation(api.alerts.addEmailContact, { deviceId: D1, email: "Mum@Example.com", name: "Mum" });
    expect(r.success).toBe(true);
    await runScheduled();
    expect(emails()).toHaveLength(1);
    const mail = emails()[0].body;
    expect(mail.to).toEqual(["mum@example.com"]);
    expect(mail.from).toBe("SafeRide Alerts <alerts@saferide.grk2012.me>");
    const code = /\/alerts\/confirm\?code=([0-9a-f]{32})/.exec(mail.text)![1];
    expect((await contactRows())[0].status).toBe("pending");

    // GET only shows a button (mail scanners open links); nothing changes.
    const get = await t.fetch(`/alerts/confirm?code=${code}`, { method: "GET" });
    expect(get.status).toBe(200);
    expect(await get.text()).toContain('method="post"');
    expect((await contactRows())[0].status).toBe("pending");

    const ok = await post("/alerts/confirm", `code=${code}`, { "Content-Type": "application/x-www-form-urlencoded" });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("Ravi&#39;s bike");
    const [c] = await contactRows();
    expect(c.status).toBe("active");
    expect(c.linkHash).toBeUndefined();

    // Single use.
    expect((await post("/alerts/confirm", `code=${code}`)).status).toBe(400);
  });

  test("expired and unknown codes are refused", async () => {
    await alice().mutation(api.alerts.addEmailContact, { deviceId: D1, email: "a@example.com" });
    await runScheduled();
    const code = /code=([0-9a-f]{32})/.exec(emails()[0].body.text)![1];
    vi.advanceTimersByTime(49 * 3600_000);
    expect((await post("/alerts/confirm", `code=${code}`)).status).toBe(400);
    expect((await post("/alerts/confirm", `code=${"0".repeat(32)}`)).status).toBe(400);
    expect((await post("/alerts/confirm", "code=<script>")).status).toBe(400);
  });

  test("validation, duplicates and ownership", async () => {
    expect(await t.mutation(api.alerts.addEmailContact, { deviceId: D1, email: "a@example.com" }))
      .toEqual({ success: false, error: "Sign in first." });
    expect(await errOf(alice().mutation(api.alerts.addEmailContact, { deviceId: D1, email: "nope" })))
      .toBe("Enter a valid email address.");
    expect(await errOf(bob().mutation(api.alerts.addEmailContact, { deviceId: D1, email: "a@example.com" })))
      .toBe("Device not found.");
    await alice().mutation(api.alerts.addEmailContact, { deviceId: D1, email: "a@example.com" });
    expect(await errOf(alice().mutation(api.alerts.addEmailContact, { deviceId: D1, email: "A@example.com " })))
      .toBe("That email is already a contact for this device.");
  });

  test("at most 5 contacts and 10 invitations a day", async () => {
    for (let i = 0; i < MAX_CONTACTS; i++) await seedActive("email", i + 1);
    expect(await errOf(alice().mutation(api.alerts.addEmailContact, { deviceId: D1, email: "x@example.com" })))
      .toBe("A device can have at most 5 emergency contacts.");

    const D2 = await seedDevice(t, { deviceCode: "SR-2", ownerId: "user_alice" });
    for (let i = 0; i < 5; i++) await alice().mutation(api.alerts.addEmailContact, { deviceId: D2, email: `p${i}@example.com` });
    const D3 = await seedDevice(t, { deviceCode: "SR-3", ownerId: "user_alice" });
    for (let i = 0; i < 5; i++) await alice().mutation(api.alerts.addEmailContact, { deviceId: D3, email: `q${i}@example.com` });
    const D4 = await seedDevice(t, { deviceCode: "SR-4", ownerId: "user_alice" });
    expect(await errOf(alice().mutation(api.alerts.addEmailContact, { deviceId: D4, email: "r@example.com" })))
      .toBe("Too many invitations today. Try again tomorrow.");
  });

  test("owners list and remove only their own contacts", async () => {
    const id = await seedActive("email");
    expect(await bob().query(api.alerts.contacts, { deviceId: D1 })).toEqual([]);
    expect(await t.query(api.alerts.contacts, { deviceId: D1 })).toEqual([]);
    expect((await alice().query(api.alerts.contacts, { deviceId: D1 }))[0].email).toBe("c1@example.com");
    expect(await errOf(bob().mutation(api.alerts.removeContact, { contactId: id }))).toBe("Contact not found.");
    expect((await alice().mutation(api.alerts.removeContact, { contactId: id })).success).toBe(true);
    expect(await contactRows()).toHaveLength(0);
  });
});

describe("Telegram contacts", () => {
  test("link via /start, then /stop", async () => {
    const r = await alice().mutation(api.alerts.addTelegramContact, { deviceId: D1, name: "Dad" });
    if (!r.success) throw new Error(r.error);
    const code = /^https:\/\/t\.me\/SafeRideAlertsBot\?start=([0-9a-f]{32})$/.exec(r.link)![1];

    const res = await telegramUpdate(`/start ${code}`);
    expect(res.status).toBe(200);
    const reply = await res.json();
    expect(reply.method).toBe("sendMessage");
    expect(reply.chat_id).toBe(555);
    expect(reply.text).toContain("Ravi's bike");
    const [c] = await contactRows();
    expect(c).toMatchObject({ status: "active", telegramChatId: "555" });

    // The link is single use, also from another chat.
    expect((await (await telegramUpdate(`/start ${code}`, 777)).json()).text).toContain("invalid, expired or already used");

    expect((await (await telegramUpdate("/stop")).json()).text).toContain("not get any more");
    expect(await contactRows()).toHaveLength(0);
  });

  test("the webhook needs the secret header", async () => {
    expect((await telegramUpdate("/stop", 555, "wrong")).status).toBe(403);
    expect((await post("/telegram/webhook", "{}")).status).toBe(403);
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "");
    expect((await telegramUpdate("/stop")).status).toBe(503);
  });

  test("anything else gets help; junk is acknowledged", async () => {
    expect((await (await telegramUpdate("hello")).json()).text).toContain("crash alert bot");
    expect((await (await telegramUpdate("/start")).json()).text).toContain("crash alert bot");
    expect((await post("/telegram/webhook", "not json", { "X-Telegram-Bot-Api-Secret-Token": SECRET })).status).toBe(200);
  });

  test("not configured", async () => {
    vi.stubEnv("TELEGRAM_BOT_USERNAME", "");
    expect(await errOf(alice().mutation(api.alerts.addTelegramContact, { deviceId: D1 })))
      .toBe("Telegram alerts are not configured.");
  });
});

describe("crash alerts", () => {
  test("a crash that is not cancelled alerts every active contact after 15 s", async () => {
    await seedActive("email", 1);
    await seedActive("telegram", 2);
    await t.run((ctx) => ctx.db.insert("alertContacts", {
      deviceId: D1, channel: "email", email: "pending@example.com", status: "pending",
      linkHash: "x", linkExpiresAt: Date.now() + 1e6, unsubscribeToken: "f".repeat(32), createdAt: Date.now(),
    }));
    await report(CRASH);
    await t.finishInProgressScheduledFunctions();
    expect(sent).toHaveLength(0); // still inside the cancel window
    vi.advanceTimersByTime(ALERT_DELAY_MS);
    await runScheduled();

    expect(emails()).toHaveLength(1);
    expect(emails()[0].body.to).toEqual(["c1@example.com"]); // not the pending contact
    expect(emails()[0].body.subject).toBe("SafeRide CRASH ALERT: Ravi's bike");
    expect(emails()[0].body.text).toContain("https://maps.google.com/?q=8.76420,78.13480");
    expect(emails()[0].body.text).toContain("/alerts/unsubscribe?token=");
    expect(telegrams()).toHaveLength(1);
    expect(telegrams()[0].body.chat_id).toBe("1002");
    expect(telegrams()[0].body.text).toContain("maps.google.com");
    const rows = await deliveryRows();
    expect(rows.map((d) => [d.kind, d.ok])).toEqual([["crash", true], ["crash", true]]);
  });

  test("timing: nothing at 14 s, the alert at 15 s (10 s cancel window + 5 s margin)", async () => {
    expect(ALERT_DELAY_MS).toBe(15_000);
    await seedActive("telegram");
    const crashAt = Date.now();
    await report(CRASH);
    const [job] = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(job.scheduledTime - crashAt).toBeGreaterThanOrEqual(15_000);
    expect(job.scheduledTime - crashAt).toBeLessThan(15_100);
    vi.advanceTimersByTime(14_000);
    await t.finishInProgressScheduledFunctions();
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(1_000);
    await runScheduled();
    expect(telegrams()).toHaveLength(1);
  });

  test("a cancel 12 s after the crash (inside the margin) still stops the alert", async () => {
    await seedActive("email");
    await report(CRASH);
    vi.advanceTimersByTime(12_000);
    await report(CANCEL);
    await runScheduled();
    expect(sent).toHaveLength(0);
  });

  test("cancelled within the window: nothing is sent", async () => {
    await seedActive("email");
    await report(CRASH);
    await report(CANCEL);
    await runScheduled();
    expect(sent).toHaveLength(0);
    expect(await deliveryRows()).toHaveLength(0);
  });

  test("cancelled after the alert went out: contacts get an all-clear", async () => {
    await seedActive("telegram");
    await report(CRASH);
    await runScheduled();
    expect(telegrams()).toHaveLength(1);
    await report(CANCEL);
    await runScheduled();
    expect(telegrams()).toHaveLength(2);
    expect(telegrams()[1].body.text).toContain("was cancelled by the rider");
  });

  test("one crash reported by two paths alerts once, and one all-clear follows its cancel", async () => {
    await seedActive("telegram");
    await report(CRASH); // the device over Wi-Fi
    await report(CRASH); // the phone forwarding the same line
    expect(await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).toHaveLength(1);
    await runScheduled();
    expect(telegrams()).toHaveLength(1);
    await report(CANCEL);
    await report(CANCEL);
    await runScheduled();
    expect(telegrams()).toHaveLength(2);
    expect(telegrams()[1].body.text).toContain("was cancelled by the rider");
  });

  test("simulated crashes and devices without contacts schedule nothing", async () => {
    await report({ ...CRASH, source: "simulated" });
    await seedActive("email");
    await report({ ...CRASH, source: "simulated", id: 9 });
    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled).toHaveLength(0);
  });

  test("no GPS fix in the report: uses a recent last position", async () => {
    await seedActive("email");
    await t.run((ctx) => ctx.db.insert("deviceStatus", {
      deviceId: D1, fix: true, latitude: 9.1, longitude: 77.5, receivedAt: Date.now() - 2 * 60_000,
    }));
    await report({ ...CRASH, lat: null, lon: null });
    await runScheduled();
    expect(emails()[0].body.text).toContain("last known position, 2 min before the crash");
    expect(emails()[0].body.text).toContain("q=9.10000,77.50000");
  });

  test("a failed send is recorded with its error", async () => {
    await seedActive("email");
    fetchStatus = 500;
    await report(CRASH);
    await runScheduled();
    const [d] = await deliveryRows();
    expect(d.ok).toBe(false);
    expect(d.error).toContain("Resend 500");
    expect((await alice().query(api.alerts.deliveries, { deviceId: D1 }))[0]).toMatchObject({ kind: "crash", ok: false });
  });

  test("unsubscribe link from an alert removes that contact", async () => {
    await seedActive("email", 1);
    await seedActive("email", 2);
    await report(CRASH);
    await runScheduled();
    const token = /unsubscribe\?token=([0-9a-f]{32})/.exec(emails()[0].body.text)![1];
    const get = await t.fetch(`/alerts/unsubscribe?token=${token}`, { method: "GET" });
    expect(await get.text()).toContain('method="post"');
    expect(await contactRows()).toHaveLength(2);
    expect((await post("/alerts/unsubscribe", `token=${token}`)).status).toBe(200);
    expect(await contactRows()).toHaveLength(1);
  });
});

describe("app SOS", () => {
  const sos = (args: { latitude?: number; longitude?: number } = { latitude: 9.2, longitude: 77.6 }) =>
    alice().mutation(api.events.sos, { deviceId: D1, ...args });

  test("alerts every active contact at once with the phone's position", async () => {
    await seedActive("email");
    await seedActive("telegram", 2);
    const r = await sos();
    expect(r).toMatchObject({ success: true });
    await runScheduled();
    expect(emails()[0].body.subject).toBe("SafeRide SOS: Ravi's bike");
    expect(emails()[0].body.text).toContain("pressed SOS");
    expect(emails()[0].body.text).toContain("from the rider's phone");
    expect(emails()[0].body.text).toContain("q=9.20000,77.60000");
    expect(telegrams()).toHaveLength(1);
    expect((await deliveryRows()).map((d) => d.kind)).toEqual(["sos", "sos"]);
    const [ev] = await alice().query(api.events.recent, { deviceId: D1 });
    expect(ev).toMatchObject({ event_type: "sos", event_status: "confirmed", source: "app" });
  });

  test("a second press within a minute counts once; later presses alert again", async () => {
    await seedActive("telegram");
    const first = await sos();
    expect(await sos()).toMatchObject({ success: true, duplicate: true, event_id: (first as { event_id: string }).event_id });
    await runScheduled();
    expect(telegrams()).toHaveLength(1);
    vi.advanceTimersByTime(61_000);
    expect(await sos()).not.toHaveProperty("duplicate");
    await runScheduled();
    expect(telegrams()).toHaveLength(2);
  });

  test("no position falls back to the last known one; no contacts is reported", async () => {
    expect(await sos({})).toMatchObject({ success: true, no_contacts: true });
    vi.advanceTimersByTime(61_000);
    await seedActive("email");
    await t.run((ctx) => ctx.db.insert("deviceStatus", {
      deviceId: D1, fix: true, latitude: 9.1, longitude: 77.5, receivedAt: Date.now() - 3 * 60_000,
    }));
    await sos({});
    await runScheduled();
    expect(emails()[0].body.text).toContain("last known position, 3 min before the SOS");
  });

  test("validation and ownership", async () => {
    expect(await errOf(sos({ latitude: 91, longitude: 0 }))).toBe("Invalid latitude.");
    expect(await errOf(sos({ latitude: 9 }))).toBe("latitude and longitude must be given together.");
    expect(await errOf(bob().mutation(api.events.sos, { deviceId: D1 }))).toBe("Device not found.");
    expect(await errOf(t.mutation(api.events.sos, { deviceId: D1 }))).toBe("Sign in first.");
  });
});

describe("send alert now", () => {
  const sendNow = (eventId: string) => alice().mutation(api.events.sendNow, { deviceId: D1, eventId });
  const crashId = async (event: unknown = CRASH) => ((await report(event)) as { event_id: string }).event_id;

  test("alerts at once, and the 15 s run does not alert twice", async () => {
    await seedActive("telegram");
    const id = await crashId();
    expect(await sendNow(id)).toMatchObject({ success: true });
    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
    expect(telegrams()).toHaveLength(1); // well before the 15 s mark
    vi.advanceTimersByTime(ALERT_DELAY_MS);
    await runScheduled();
    expect(telegrams()).toHaveLength(1);
  });

  test("refuses cancelled, simulated, unknown and other owners' crashes", async () => {
    await seedActive("email");
    const cancelled = await crashId();
    await report(CANCEL);
    expect(await errOf(sendNow(cancelled))).toBe("This crash was cancelled.");
    const sim = await crashId({ ...CRASH, id: 7, source: "simulated" });
    expect(await errOf(sendNow(sim))).toBe("Simulated crashes never alert anyone.");
    expect(await errOf(sendNow("nope"))).toBe("Crash not found.");
    const live = await crashId({ ...CRASH, id: 8 });
    expect(await errOf(bob().mutation(api.events.sendNow, { deviceId: D1, eventId: live }))).toBe("Device not found.");
  });
});

describe("test alerts", () => {
  test("need a contact, are marked as tests, and are rate limited", async () => {
    expect(await errOf(alice().mutation(api.alerts.sendTest, { deviceId: D1 })))
      .toBe("Add and confirm an emergency contact first.");
    await seedActive("telegram");
    expect((await alice().mutation(api.alerts.sendTest, { deviceId: D1 })).success).toBe(true);
    expect(await errOf(alice().mutation(api.alerts.sendTest, { deviceId: D1 }))).toBe("Wait a minute between test alerts.");
    await runScheduled();
    expect(telegrams()).toHaveLength(1);
    expect(telegrams()[0].body.text).toContain("This is a test");
    vi.advanceTimersByTime(61_000);
    expect((await alice().mutation(api.alerts.sendTest, { deviceId: D1 })).success).toBe(true);
    expect(await errOf(bob().mutation(api.alerts.sendTest, { deviceId: D1 }))).toBe("Device not found.");
  });
});

describe("cleanup cron", () => {
  test("drops expired invitations, old counters and 90-day-old logs", async () => {
    await alice().mutation(api.alerts.addEmailContact, { deviceId: D1, email: "late@example.com" });
    const keep = await seedActive("email", 5);
    await t.run(async (ctx) => {
      await ctx.db.insert("alertDeliveries", { deviceId: D1, contactId: keep, channel: "email", kind: "test", ok: true, at: Date.now() });
    });
    vi.advanceTimersByTime(91 * 864e5);
    await t.mutation(internal.crons.pruneAlerts, {});
    const rows = await contactRows();
    expect(rows.map((c) => c.email)).toEqual(["c5@example.com"]);
    expect(await deliveryRows()).toHaveLength(0);
    expect(await t.run((ctx) => ctx.db.query("alertInvites").collect())).toHaveLength(0);
  });
});

describe("medical info in alerts", () => {
  const PROFILE = {
    fullName: "Ravi Kumar", bloodGroup: "O+", allergies: "Penicillin <b>&</b>", conditions: "", medications: "Insulin",
    emergencyNotes: "Diabetic.\nCall my wife first.",
  };
  const save = () => alice().mutation(api.profile.save, PROFILE);
  const crashAndSend = async () => {
    await report(CRASH);
    vi.advanceTimersByTime(ALERT_DELAY_MS);
    await runScheduled();
  };

  test("a crash alert carries the non-empty fields: plain for Telegram, escaped for email", async () => {
    await save();
    await seedActive("email", 1);
    await seedActive("telegram", 2);
    await crashAndSend();
    const tg = telegrams()[0].body.text as string;
    expect(tg).toContain("Medical info");
    expect(tg).toContain("Name: Ravi Kumar");
    expect(tg).toContain("Blood group: O+");
    expect(tg).toContain("Allergies: Penicillin <b>&</b>"); // plain text, as typed
    expect(tg).toContain("Medications: Insulin");
    expect(tg).toContain("Notes: Diabetic.; Call my wife first.");
    expect(tg).not.toContain("Conditions"); // empty, so left out
    expect(tg.indexOf("Medical info")).toBeGreaterThan(tg.indexOf("maps.google.com"));

    const mail = emails()[0].body;
    expect(mail.text).toContain("Blood group: O+");
    expect(mail.html).toContain("Allergies: Penicillin &lt;b&gt;&amp;&lt;/b&gt;");
    expect(mail.html).not.toContain("<b>&</b>");
    expect(mail.html).toContain("Medical info (shared by the rider for emergencies):<br>Name: Ravi Kumar<br>Blood group: O+");
  });

  test("an SOS carries it too", async () => {
    await save();
    await seedActive("telegram");
    await alice().mutation(api.events.sos, { deviceId: D1, latitude: 9.2, longitude: 77.6 });
    await runScheduled();
    expect(telegrams()[0].body.text).toContain("Blood group: O+");
  });

  test("no profile, or an empty one, adds no section", async () => {
    await seedActive("telegram");
    await crashAndSend();
    expect(telegrams()[0].body.text).not.toContain("Medical info");
    await alice().mutation(api.profile.save, { dateOfBirth: "1990-01-02" }); // not sent in alerts
    await report({ ...CRASH, id: 8 });
    vi.advanceTimersByTime(ALERT_DELAY_MS);
    await runScheduled();
    expect(telegrams()[1].body.text).not.toContain("Medical info");
    expect(telegrams()[1].body.text).not.toContain("1990");
  });

  test("tests and all-clears never carry it (payload and message)", async () => {
    await save();
    await seedActive("telegram");
    const payloadFor = async (kind: "test" | "cancelled", eventId?: Id<"emergencyEvents">) => {
      const p = await t.query(internal.alerts.alertPayload, { deviceId: D1, kind, eventId });
      if ("skip" in p) throw new Error(p.skip);
      return p.info;
    };
    expect((await payloadFor("test")).medical).toBeNull();
    // A crash that really was alerted, then cancelled: the all-clear has no medical info.
    const { event_id } = await report(CRASH) as unknown as { event_id: Id<"emergencyEvents"> };
    vi.advanceTimersByTime(ALERT_DELAY_MS);
    await runScheduled();
    await report(CANCEL);
    expect((await payloadFor("cancelled", event_id)).medical).toBeNull();
    await runScheduled();
    const texts = telegrams().map((m) => m.body.text as string);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("Medical info");
    expect(texts[1]).not.toContain("Medical info");
    await alice().mutation(api.alerts.sendTest, { deviceId: D1 });
    await runScheduled();
    expect(telegrams()[2].body.text).toContain("This is a test");
    expect(telegrams()[2].body.text).not.toContain("Medical info");

    // The message function ignores a profile on the wrong kinds even if one is passed in.
    const medical = { fullName: "X", bloodGroup: "A+" };
    const base = { deviceName: "Bike", at: 0, latitude: null, longitude: null, positionSource: null, positionAgeMs: null, speedBefore: null, speedAfter: null, peakG: null, medical } as const;
    for (const kind of ["test", "cancelled"] as const) {
      expect(alertMessage({ ...base, kind }).lines.join("\n")).not.toContain("Medical info");
    }
    expect(alertMessage({ ...base, kind: "crash" }).lines.join("\n")).toContain("Blood group: A+");
    expect(alertMessage({ ...base, kind: "sos" }).lines.join("\n")).toContain("Name: X");
    expect(alertMessage({ ...base, kind: "crash", medical: {} }).lines.join("\n")).not.toContain("Medical info");
  });

  test("the profile belongs to the owner: releasing a device keeps it", async () => {
    await save();
    await alice().mutation(api.devices.release, { deviceId: D1 });
    expect(await alice().query(api.profile.get, {})).toMatchObject({ blood_group: "O+" });
  });
});

describe("all-clear recipients", () => {
  test("only contacts that got the crash alert hear that it was cancelled", async () => {
    await seedActive("telegram", 1);
    await report(CRASH);
    vi.advanceTimersByTime(ALERT_DELAY_MS);
    await runScheduled();
    expect(telegrams().map((m) => m.body.chat_id)).toEqual(["1001"]);
    // Joined after the alert went out: never told about the crash, so not about its cancel.
    await seedActive("telegram", 2);
    await seedActive("email", 3);
    await report(CANCEL);
    await runScheduled();
    expect(telegrams().map((m) => m.body.chat_id)).toEqual(["1001", "1001"]);
    expect(emails()).toHaveLength(0);
  });

  test("a contact whose crash alert failed gets no all-clear", async () => {
    await seedActive("email", 1);
    await seedActive("telegram", 2);
    await report(CRASH);
    // Email works, Telegram fails.
    vi.mocked(fetch).mockImplementation(async (url: any, init: any) => {
      sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return String(url).includes("telegram") ? new Response("nope", { status: 500 }) : new Response("{}", { status: 200 });
    });
    vi.advanceTimersByTime(ALERT_DELAY_MS);
    await runScheduled();
    await report(CANCEL);
    await runScheduled();
    expect(emails()).toHaveLength(2); // alert + all-clear
    expect(telegrams()).toHaveLength(1); // the failed alert only
  });

  test("a contact already sent the all-clear is left out of a second run", async () => {
    await seedActive("telegram");
    const { event_id } = await report(CRASH) as unknown as { event_id: Id<"emergencyEvents"> };
    vi.advanceTimersByTime(ALERT_DELAY_MS);
    await runScheduled();
    await report(CANCEL);
    await runScheduled();
    expect(telegrams()).toHaveLength(2);
    const again = await t.action(internal.alertsSend.deliver, { deviceId: D1, eventId: event_id, kind: "cancelled" });
    expect(again).toEqual({ sent: 0, skipped: "no recipients" });
  });
});

describe("confirmation failures and resend", () => {
  const contactsOf = () => alice().query(api.alerts.contacts, { deviceId: D1 });
  const resend = (contactId: string) => alice().mutation(api.alerts.resendConfirmation, { deviceId: D1, contactId });
  const addEmail = async (email = "mum@example.com") =>
    ((await alice().mutation(api.alerts.addEmailContact, { deviceId: D1, email })) as { contact_id: string }).contact_id;

  test("a failed confirmation email is recorded and shown, then cleared by a good resend", async () => {
    fetchStatus = 500;
    const id = await addEmail();
    await runScheduled();
    let [c] = await contactsOf();
    expect(c).toMatchObject({ status: "pending" });
    expect(c.confirm_error).toContain("Resend 500");

    fetchStatus = 200;
    const oldCode = /code=([0-9a-f]{32})/.exec(emails()[0].body.text)![1];
    expect(await resend(id)).toEqual({ success: true, channel: "email" });
    await runScheduled();
    [c] = await contactsOf();
    expect(c.confirm_error).toBeNull();
    expect(emails()).toHaveLength(2);
    expect(emails()[1].body.to).toEqual(["mum@example.com"]);
    const newCode = /code=([0-9a-f]{32})/.exec(emails()[1].body.text)![1];
    expect(newCode).not.toBe(oldCode);
    // The old link is dead; the new one confirms.
    expect((await post("/alerts/confirm", `code=${oldCode}`)).status).toBe(400);
    expect((await post("/alerts/confirm", `code=${newCode}`)).status).toBe(200);
    expect((await contactsOf())[0]).toMatchObject({ status: "active", confirm_error: null });
  });

  test("a missing email service is shown too; a successful send leaves confirm_error null", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    await addEmail("a@example.com");
    await runScheduled();
    expect((await contactsOf())[0].confirm_error).toContain("RESEND_API_KEY");
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    await addEmail("b@example.com");
    await runScheduled();
    const rows = await contactsOf();
    expect(rows.find((c) => c.email === "b@example.com")!.confirm_error).toBeNull();
  });

  test("resend for a Telegram contact returns a new link, and only the new one works", async () => {
    const r = await alice().mutation(api.alerts.addTelegramContact, { deviceId: D1 }) as { contact_id: string; link: string };
    const first = r.link.split("start=")[1];
    const again = await resend(r.contact_id) as { success: true; channel: string; link: string };
    expect(again).toMatchObject({ success: true, channel: "telegram" });
    expect(again.link).toMatch(/^https:\/\/t\.me\/SafeRideAlertsBot\?start=[0-9a-f]{32}$/);
    const second = again.link.split("start=")[1];
    expect(second).not.toBe(first);
    expect(await emails()).toHaveLength(0); // no email for Telegram contacts
    expect((await contactsOf())[0].confirm_error).toBeNull();
    await telegramUpdate(`/start ${first}`, 777);
    expect((await contactRows())[0].status).toBe("pending");
    await telegramUpdate(`/start ${second}`, 777);
    expect((await contactRows())[0].status).toBe("active");
  });

  test("refused for an active contact, an unknown contact and another owner", async () => {
    const active = await seedActive("email");
    expect(await errOf(resend(active))).toBe("This contact is already confirmed.");
    expect(await errOf(resend("garbage"))).toBe("Contact not found.");
    const id = await addEmail();
    expect(await errOf(bob().mutation(api.alerts.resendConfirmation, { deviceId: D1, contactId: id }))).toBe("Contact not found.");
    expect(await errOf(t.mutation(api.alerts.resendConfirmation, { deviceId: D1, contactId: id }))).toBe("Sign in first.");
    // A contact of one device cannot be resent through another device id.
    const D2 = await seedDevice(t, { deviceCode: "SR-2", ownerId: "user_alice" });
    expect(await errOf(alice().mutation(api.alerts.resendConfirmation, { deviceId: D2, contactId: id }))).toBe("Contact not found.");
  });

  test("resends share the daily invitation limit", async () => {
    const id = await addEmail();
    await t.run(async (ctx) => {
      for (let i = 0; i < 9; i++) await ctx.db.insert("alertInvites", { ownerId: "user_alice", at: Date.now() });
    });
    expect(await errOf(resend(id))).toBe("Too many invites. Try again later.");
    await runScheduled();
    expect(emails()).toHaveLength(1); // only the original invitation was sent
    vi.advanceTimersByTime(25 * 3600_000);
    expect((await resend(id)).success).toBe(true);
  });

  test("a resend after the link expired revives the invitation", async () => {
    const id = await addEmail();
    vi.advanceTimersByTime(49 * 3600_000);
    expect((await resend(id)).success).toBe(true);
    const [c] = await contactsOf();
    expect(c.link_expires_at).toBeGreaterThan(Date.now());
  });
});

describe("crash alert cap", () => {
  const crash = (id: number) => report({ ...CRASH, id }) as Promise<{ success: true; event_id: string; alert_suppressed?: true; duplicate?: true }>;
  const scheduled = async () => (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).length;

  test("the fourth crash in ten minutes is stored but not alerted, and says so", async () => {
    await seedActive("email");
    for (const id of [1, 2, 3]) expect((await crash(id)).alert_suppressed).toBeUndefined();
    const fourth = await crash(4);
    expect(fourth).toMatchObject({ success: true, alert_suppressed: true });
    expect(await scheduled()).toBe(3);
    const rows = await t.run((ctx) => ctx.db.query("emergencyEvents").collect());
    expect(rows).toHaveLength(4);
    expect(rows.find((e) => e._id === fourth.event_id)).toMatchObject({ eventStatus: "detected" });
    vi.advanceTimersByTime(ALERT_DELAY_MS);
    await runScheduled();
    expect(emails()).toHaveLength(3);
    // Ten minutes after the first, alerts work again.
    vi.advanceTimersByTime(10 * 60_000);
    expect((await crash(5)).alert_suppressed).toBeUndefined();
  });

  test("the same crash arriving twice (Wi-Fi and phone) counts once", async () => {
    await seedActive("email");
    expect(await crash(1)).toMatchObject({ success: true });
    expect(await crash(1)).toMatchObject({ success: true, duplicate: true });
    expect(await crash(2)).toMatchObject({ success: true });
    expect(await crash(2)).toMatchObject({ success: true, duplicate: true });
    // Two crashes so far, so the third is still alerted. Counting repeats would suppress it.
    expect((await crash(3)).alert_suppressed).toBeUndefined();
    expect((await crash(4)).alert_suppressed).toBe(true);
    expect(await scheduled()).toBe(3);
  });

  test("cancelled crashes count; simulated crashes and crashes with no contacts do not", async () => {
    for (const id of [1, 2, 3]) await crash(id); // no contacts: stored, nothing scheduled, nothing counted
    for (const id of [11, 12, 13, 14]) await report({ ...CRASH, id, source: "simulated" });
    await seedActive("email");
    expect((await crash(21)).alert_suppressed).toBeUndefined();
    await report({ ...CANCEL, id: 21 });
    expect((await crash(22)).alert_suppressed).toBeUndefined();
    expect((await crash(23)).alert_suppressed).toBeUndefined();
    expect((await crash(24)).alert_suppressed).toBe(true); // the cancelled one used a slot
  });

  test("the cap is per device", async () => {
    const D2 = await seedDevice(t, { deviceCode: "SR-2", ownerId: "user_alice" });
    await seedActive("email", 1, D1);
    await seedActive("email", 2, D2);
    for (const id of [1, 2, 3, 4]) await crash(id);
    const other = await alice().mutation(api.events.report, { deviceId: D2, event: { ...CRASH, id: 1 } }) as { alert_suppressed?: true };
    expect(other.alert_suppressed).toBeUndefined();
  });
});
