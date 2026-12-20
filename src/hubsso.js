// One sign-in from the Tuple Hub (hub.tupletools.com). The hub signs a 2-minute ticket; this tool checks it
// and signs the person in, so reps use the tool inside the hub without a second password. The check runs
// over the private TOOL_HUB link (Cloudflare service binding to the hub's Admin entrypoint), so no shared
// key has to be copied anywhere. A HUB_SSO_SECRET, if set, is checked here instead. With neither, /sso is off.
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/[+/=]/g, c => ({ "+": "-", "/": "_", "=": "" }[c]));
const unb64u = s => { s = String(s).replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return atob(s); };

export const HUB_ORIGIN = "https://hub.tupletools.com";
// Pages may show inside the hub (and nowhere else).
export const FRAME_HEADERS = { "Content-Security-Policy": `frame-ancestors 'self' ${HUB_ORIGIN}` };

async function sign(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
// Ticket = base64url(JSON {e: email, n: name, a: this tool's host, x: expiry ms}) + "." + HMAC.
export const hubSsoOn = env => !!(env.HUB_SSO_SECRET || env.TOOL_HUB);
export async function readHubTicket(env, ticket, host, now = Date.now()) {
  if (!ticket || String(ticket).length > 2000) return null;
  if (!env.HUB_SSO_SECRET && env.TOOL_HUB) {
    let r; try { r = await env.TOOL_HUB.checkTicket(String(ticket), host); } catch { return null; }
    const email = String(r?.email || "").trim().toLowerCase();
    return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? { email, name: String(r.name || "").trim().slice(0, 60) } : null;
  }
  if (!env.HUB_SSO_SECRET) return null;
  const [p, sig] = String(ticket).split(".");
  if (!p || !sig || sig.length > 100) return null;
  const want = await sign(env.HUB_SSO_SECRET, p);
  if (want.length !== sig.length) return null;
  let diff = 0; for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff) return null;
  let d; try { d = JSON.parse(decodeURIComponent(escape(unb64u(p)))); } catch { return null; }
  if (!d || d.a !== host || !Number.isFinite(d.x) || d.x < now || d.x > now + 5 * 60000) return null;
  const email = String(d.e || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  return { email, name: String(d.n || "").trim().slice(0, 60) };
}
// Where to land after sign-in: a path on this tool only.
export const safeTo = to => (/^\/(?!\/)[^\s\\]*$/.test(String(to || "")) ? String(to) : "/");
// For tests (and the hub): make a ticket.
export async function makeHubTicket(secret, { email, name, host, ttl = 120000, now = Date.now() }) {
  const p = b64u(enc.encode(JSON.stringify({ e: email, n: name, a: host, x: now + ttl })));
  return `${p}.${await sign(secret, p)}`;
}
