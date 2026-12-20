// Accounts live inside the tool (a Cloudflare Durable Object, created automatically).
// Passwords are salted + hashed (PBKDF2) and peppered with SESSION_SECRET, never stored as typed.
import { DurableObject } from "cloudflare:workers";

export class Accounts extends DurableObject {
  async getUser(email) { return (await this.ctx.storage.get("user:" + email)) || null; }
  async putUser(user) { await this.ctx.storage.put("user:" + user.email, user); return user; }
  async removeUser(email) { await this.ctx.storage.delete("user:" + email); }
  async listUsers() {
    const m = await this.ctx.storage.list({ prefix: "user:" });
    return [...m.values()].map(u => ({ email: u.email, name: u.name, role: u.role, hasPassword: !!u.hash, approved: u.approved !== false, createdAt: u.createdAt, queueTag: u.queueTag || "", ghlUserId: u.ghlUserId || "" }));
  }
  async putToken(id, data) { await this.ctx.storage.put("tok:" + id, data); }
  async takeToken(id) {
    const t = await this.ctx.storage.get("tok:" + id);
    if (t) await this.ctx.storage.delete("tok:" + id);
    return t || null;
  }
}

const enc = new TextEncoder();
const ITERATIONS = 30000;
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const store = env => env.ACCOUNTS.get(env.ACCOUNTS.idFromName("accounts"));

export const normEmail = e => String(e || "").trim().toLowerCase();
export const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

async function hashPassword(env, password, saltHex) {
  const key = await crypto.subtle.importKey("raw", enc.encode(`${password}\u0000${env.SESSION_SECRET}`), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(saltHex.match(/../g).map(h => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS }, key, 256));
}

function sameHex(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export function passwordProblem(pw) {
  pw = String(pw || "");
  if (pw.length < 10) return "Use at least 10 characters.";
  if (pw.length > 200) return "That password is too long.";
  return null;
}

// The owner (OWNER_EMAIL secret) always has an account, so they can set a password by email.
export async function getUser(env, email) {
  email = normEmail(email);
  const s = store(env);
  let u = await s.getUser(email);
  if (!u && email && email === normEmail(env.OWNER_EMAIL)) {
    u = await s.putUser({ email, name: env.OWNER_NAME || "Owner", role: "admin", hash: "", salt: "", ver: 1, createdAt: Date.now() });
  }
  return u;
}

export async function checkPassword(env, email, password) {
  const u = await getUser(env, email);
  if (!u || !u.hash) { await hashPassword(env, String(password || ""), "00".repeat(16)); return null; } // same timing either way
  return sameHex(await hashPassword(env, String(password || ""), u.salt), u.hash) ? u : null;
}

export async function setPassword(env, email, password) {
  const u = await getUser(env, email);
  if (!u) throw new Error("No account for that email.");
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  u.salt = salt;
  u.hash = await hashPassword(env, password, salt);
  u.ver = (u.ver || 1) + 1; // signs out every other session
  await store(env).putUser(u);
  return u;
}

// Signed in through the Tuple Hub: the hub already checked who they are, so make sure they can use this tool.
// New people get a member account (with their queue tag). "hub" stands in for a password hash (it never matches a password).
export async function hubUser(env, email, name) {
  email = normEmail(email);
  const s = store(env);
  let u = await getUser(env, email);
  if (!u) u = await addUser(env, email, name, { approved: true });
  if (u.hash && u.approved !== false) return u;
  if (!u.hash) u.hash = "hub";
  u.approved = true;
  return s.putUser(u);
}

export async function addUser(env, email, name, { approved = true } = {}) {
  email = normEmail(email);
  const s = store(env);
  if (await s.getUser(email)) throw new Error("That email already has an account.");
  const clean = String(name || "").trim().slice(0, 60) || email.split("@")[0];
  return s.putUser({ email, name: clean, role: "member", approved, hash: "", salt: "", ver: 1, createdAt: Date.now(), queueTag: await freeTag(s, clean) });
}

// Each rep gets a GHL tag like "queue josh". The GHL queue workflow sends that tag's
// leads to that rep's Manual Actions. Two reps with the same first name get "queue josh r".
const tagSlug = s => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
async function freeTag(s, name) {
  const taken = new Set((await s.listUsers()).map(u => u.queueTag));
  const parts = tagSlug(name).split(" ").filter(Boolean);
  const first = parts[0] || "rep";
  const tries = [`queue ${first}`, parts[1] ? `queue ${first} ${parts[1][0]}` : null, parts[1] ? `queue ${first} ${parts[1]}` : null].filter(Boolean);
  for (const t of tries) if (!taken.has(t)) return t;
  for (let i = 2; ; i++) if (!taken.has(`queue ${first} ${i}`)) return `queue ${first} ${i}`;
}

// Owner can change a rep's tag (it must match the branch in the GHL workflow).
export async function setQueueTag(env, email, tag) {
  const s = store(env);
  const u = await s.getUser(normEmail(email));
  if (!u) throw new Error("No account for that email.");
  const t = tagSlug(tag);
  if (!t.startsWith("queue ")) throw new Error('The tag has to start with "queue ", like "queue josh".');
  const clash = (await s.listUsers()).find(x => x.queueTag === t && x.email !== u.email);
  if (clash) throw new Error(`${clash.name} already uses that tag.`);
  u.queueTag = t;
  return s.putUser(u);
}

// The rep's GHL user id (the Manual Call goes to the contact owner, so this is who gets the lead).
export async function setGhlUser(env, email, ghlUserId) {
  const s = store(env);
  const u = await s.getUser(normEmail(email));
  if (!u) throw new Error("No account for that email.");
  u.ghlUserId = ghlUserId || "";
  return s.putUser(u);
}

// The owner's account gets a tag the first time it's needed.
export async function queueTagFor(env, email) {
  const s = store(env);
  const u = await s.getUser(normEmail(email));
  if (!u) return null;
  if (!u.queueTag) { u.queueTag = await freeTag(s, u.name); await s.putUser(u); }
  return u.queueTag;
}

export async function approveUser(env, email) {
  const s = store(env);
  const u = await s.getUser(normEmail(email));
  if (!u) throw new Error("No account for that email.");
  u.approved = true;
  return s.putUser(u);
}

export async function removeUser(env, email) {
  email = normEmail(email);
  if (email === normEmail(env.OWNER_EMAIL)) throw new Error("The owner account can't be removed.");
  await store(env).removeUser(email);
}

export const listUsers = env => store(env).listUsers();

// One-time link tokens for "set / reset password". Only a hash of the token is stored.
export async function makeToken(env, email, minutes) {
  const raw = hex(crypto.getRandomValues(new Uint8Array(32)));
  const id = hex(await crypto.subtle.digest("SHA-256", enc.encode(raw)));
  await store(env).putToken(id, { email: normEmail(email), exp: Date.now() + minutes * 60000 });
  return raw;
}

export async function useToken(env, raw) {
  if (!/^[0-9a-f]{64}$/.test(String(raw || ""))) return null;
  const id = hex(await crypto.subtle.digest("SHA-256", enc.encode(raw)));
  const t = await store(env).takeToken(id);
  return t && t.exp > Date.now() ? t.email : null;
}

// Checks a token without using it up (to show the "set password" screen).
export async function peekToken(env, raw) {
  if (!/^[0-9a-f]{64}$/.test(String(raw || ""))) return null;
  const id = hex(await crypto.subtle.digest("SHA-256", enc.encode(raw)));
  const s = store(env);
  const t = await s.takeToken(id);
  if (t) await s.putToken(id, t);
  return t && t.exp > Date.now() ? t.email : null;
}

