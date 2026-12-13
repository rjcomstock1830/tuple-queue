// Sign-in sessions. Accounts and passwords live in accounts.js.
import { checkPassword, getUser } from "./accounts.js";

const COOKIE = "tuq_session";
const enc = new TextEncoder();

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, c => ({ "+": "-", "/": "_", "=": "" }[c]));
}
function b64(s) { return btoa(unescape(encodeURIComponent(s))).replace(/=+$/, ""); }
function unb64(s) { return decodeURIComponent(escape(atob(s))); }

export async function sessionFor(env, user, remember) {
  const days = remember ? 30 : 1;
  const payload = b64(JSON.stringify({ email: user.email, ver: user.ver || 1, rem: !!remember, exp: Date.now() + days * 86400000 }));
  const token = `${payload}.${await hmac(env.SESSION_SECRET, payload)}`;
  const maxAge = remember ? `; Max-Age=${days * 86400}` : "";
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax${maxAge}`;
}

export async function login(env, email, password, remember) {
  const user = await checkPassword(env, email, password);
  if (!user) return null;
  if (user.approved === false) return { pending: true };
  return { name: user.name, cookie: await sessionFor(env, user, remember) };
}

export function logoutCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

// Returns the signed-in person, or null. A password change or removal ends old sessions.
export async function currentRep(request, env) {
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(new RegExp(`${COOKIE}=([^;]+)`));
  if (!m) return null;
  const [payload, sig] = m[1].split(".");
  if (!payload || !sig || sig !== await hmac(env.SESSION_SECRET, payload)) return null;
  let data;
  try { data = JSON.parse(unb64(payload)); } catch { return null; }
  if (!data.exp || data.exp < Date.now()) return null;
  const user = await getUser(env, data.email);
  if (!user || !user.hash || user.approved === false || (user.ver || 1) !== data.ver) return null;
  return { name: user.name, email: user.email, role: user.role, remember: data.rem !== false };
}
