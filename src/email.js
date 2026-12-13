// Sends account emails through Resend (resend.com, free up to 3,000 emails a month).
const FALLBACK_FROM = "Tuple Queue <onboarding@resend.dev>";

async function send(env, from, to, subject, html, text, replyTo) {
  const res = await fetch(env.RESEND_URL_OVERRIDE || "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, html, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
  });
  if (res.ok) return null;
  const d = await res.json().catch(() => ({}));
  return d.message || String(res.status);
}

export async function sendEmail(env, to, subject, html, text, { from: fromOverride, replyTo, noFallback } = {}) {
  if (!env.RESEND_API_KEY) throw new Error("Email isn't set up yet (RESEND_API_KEY is missing).");
  const from = fromOverride || env.EMAIL_FROM || FALLBACK_FROM;
  let err = await send(env, from, to, subject, html, text, replyTo);
  if (err && noFallback) throw new Error(`Email failed: ${err}`);
  // If the sending domain isn't verified in Resend yet, fall back to Resend's test sender
  // (which can still reach the Resend account owner).
  if (err && from !== FALLBACK_FROM) err = await send(env, FALLBACK_FROM, to, subject, html, text, replyTo);
  if (err) throw new Error(`Email failed: ${err}`);
}

export const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function linkEmail({ appName, heading, body, button, url, note }) {
  const html = `<!DOCTYPE html><html><body style="margin:0;background:#f6f4f3;font-family:Inter,Arial,sans-serif;color:#18181c">
<div style="max-width:480px;margin:0 auto;padding:32px 20px">
  <div style="background:#232326;border-radius:12px 12px 0 0;padding:18px 24px;color:#fff;font-weight:700;font-size:16px;letter-spacing:.04em">${esc(appName)}</div>
  <div style="background:#fff;border-radius:0 0 12px 12px;padding:28px 24px;border:1px solid #ece3e1;border-top:0">
    <h1 style="font-size:20px;margin:0 0 10px">${esc(heading)}</h1>
    <p style="margin:0 0 22px;line-height:1.55;color:#56565e">${esc(body)}</p>
    <a href="${esc(url)}" style="display:inline-block;background:#c8100f;color:#fff;text-decoration:none;font-weight:600;padding:13px 22px;border-radius:10px">${esc(button)}</a>
    <p style="margin:22px 0 0;font-size:13px;color:#8a8a93;line-height:1.5">${esc(note)}</p>
  </div>
</div></body></html>`;
  const text = `${heading}\n\n${body}\n\n${button}: ${url}\n\n${note}`;
  return { html, text };
}
