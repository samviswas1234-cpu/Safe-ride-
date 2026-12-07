// Sends crash alerts and contact confirmations: email through Resend, Telegram through the
// Bot API. Internal actions, scheduled by alerts.ts and lib/report.ts. Configuration comes
// from deployment environment variables (see README); secrets never leave this file's fetches.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import type { AlertPayload, PendingEmail } from "./alerts";
import { alertEmailHtml, alertMessage, CANCEL_WINDOW_S, DEFAULT_EMAIL_FROM, escapeHtml } from "./lib/alerts";

type SendResult = { ok: boolean; error?: string };

/** Base URL for links in emails: this deployment's HTTP actions (.convex.site). */
function siteUrl(): string {
  return (process.env.CONVEX_SITE_URL ?? "").replace(/\/+$/, "");
}

async function sendEmail(to: string, subject: string, text: string, html: string): Promise<SendResult> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { ok: false, error: "Email alerts are not configured (RESEND_API_KEY)." };
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: process.env.ALERT_EMAIL_FROM || DEFAULT_EMAIL_FROM, to: [to], subject, text, html }),
    });
    if (res.ok) return { ok: true };
    return { ok: false, error: `Resend ${res.status}: ${(await res.text()).slice(0, 200)}` };
  } catch (e) {
    return { ok: false, error: `Resend unreachable: ${(e as Error).message}` };
  }
}

export async function sendTelegram(chatId: string, text: string): Promise<SendResult> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return { ok: false, error: "Telegram alerts are not configured (TELEGRAM_BOT_TOKEN)." };
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: false }),
    });
    if (res.ok) return { ok: true };
    // The token is part of the URL, never of the response, so the body is safe to keep.
    return { ok: false, error: `Telegram ${res.status}: ${(await res.text()).slice(0, 200)}` };
  } catch (e) {
    return { ok: false, error: `Telegram unreachable: ${(e as Error).message}` };
  }
}

/** Send one alert (crash, its cancellation, or a test) to every active contact that has not had it. */
export const deliver = internalAction({
  args: {
    deviceId: v.id("devices"),
    eventId: v.optional(v.id("emergencyEvents")),
    kind: v.union(v.literal("crash"), v.literal("cancelled"), v.literal("test"), v.literal("sos")),
  },
  handler: async (ctx, args): Promise<{ sent: number; skipped: string | null }> => {
    const payload: AlertPayload = await ctx.runQuery(internal.alerts.alertPayload, args);
    if ("skip" in payload) return { sent: 0, skipped: payload.skip };
    const { subject, lines } = alertMessage(payload.info);
    const text = lines.join("\n\n");
    const results = await Promise.all(payload.recipients.map(async (r) => {
      const res = r.channel === "email"
        ? await sendEmail(
          r.email!,
          subject,
          `${text}\n\nStop these alerts: ${siteUrl()}/alerts/unsubscribe?token=${r.unsubscribeToken}`,
          alertEmailHtml(lines, `${siteUrl()}/alerts/unsubscribe?token=${r.unsubscribeToken}`),
        )
        : await sendTelegram(r.chatId!, `${subject}\n\n${text}`);
      return { contactId: r.id, channel: r.channel, ok: res.ok, error: res.error };
    }));
    await ctx.runMutation(internal.alerts.recordDeliveries, {
      deviceId: args.deviceId,
      eventId: args.eventId,
      kind: args.kind,
      results,
    });
    return { sent: results.filter((r) => r.ok).length, skipped: null };
  },
});

/** The opt-in email for a new email contact. */
export const sendEmailConfirmation = internalAction({
  args: { contactId: v.id("alertContacts"), code: v.string() },
  handler: async (ctx, args): Promise<SendResult> => {
    const c: PendingEmail = await ctx.runQuery(internal.alerts.pendingEmail, { contactId: args.contactId });
    if (!c) return { ok: false, error: "contact gone or already confirmed" };
    const link = `${siteUrl()}/alerts/confirm?code=${args.code}`;
    const lines = [
      `${c.name ? `Hi ${c.name}, the` : "The"} owner of the SafeRide device "${c.deviceName}" wants to add you as an emergency contact.`,
      `If you agree, you will get an email with the rider's location if the device detects a crash that the rider does not cancel within ${CANCEL_WINDOW_S} seconds. Nothing else is shared.`,
      `Confirm here (the link works once, for 48 hours): ${link}`,
      "If you did not expect this, ignore this email and nothing will be sent to you.",
    ];
    const html = `<!doctype html><html><body style="font-family:sans-serif;font-size:16px;line-height:1.4">
${lines.slice(0, 2).map((l) => `<p>${escapeHtml(l)}</p>`).join("\n")}
<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 16px;background:#c62828;color:#fff;text-decoration:none;border-radius:6px">Confirm emergency contact</a></p>
<p style="font-size:13px;color:#666">The link works once, for 48 hours. ${escapeHtml(lines[3])}</p>
</body></html>`;
    const result = await sendEmail(c.email, `Confirm: emergency contact for SafeRide "${c.deviceName}"`, lines.join("\n\n"), html);
    // Otherwise a failed send (bad address, mail service down) leaves the contact "pending"
    // forever with nothing to tell the owner why.
    await ctx.runMutation(internal.alerts.recordConfirmation, { contactId: args.contactId, ...result });
    return result;
  },
});
