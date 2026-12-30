// Tuple Queue: a standalone Cloudflare Worker (queue.tupletools.com).
// Reps build a call queue from GHL's time-zone Batch List stages, ranked by Lead Score.
import { login, logoutCookie, currentRep, sessionFor } from "./auth.js";
import { hubUser, getUser, setPassword, addUser, approveUser, removeUser, listUsers, makeToken, useToken, peekToken, checkPassword, passwordProblem, normEmail, validEmail, setQueueTag, queueTagFor, setGhlUser } from "./accounts.js";
import { sendEmail, linkEmail } from "./email.js";
import { isLocked, noteFailure, tooManyLinks } from "./usage.js";
import { loadSetup, fetchPool, enqueue, unqueue, requeue, ghlUsers, stageNames, ZONES, ownerOf, emailDoneTag, stageCount, stageOpps, everBooked, getContact, toPool, ownerNow } from "./ghl.js";
import { isWhale } from "./brands.js";
import { queueStore, rules, outcomeOf, OUTCOME_LABELS } from "./queue.js";
import PAGE from "./page.html";
import { ASSETS } from "./assets.js";
import { readHubTicket, safeTo, FRAME_HEADERS, hubSsoOn } from "./hubsso.js";

export { UsageCounter } from "./usage.js";
export { Accounts } from "./accounts.js";
export { QueueState } from "./queue.js";

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });

async function body(request) {
  try { return await request.json(); } catch { return {}; }
}

const TRADES = {
  roofing: /roof/,
  plumbing: /plumb|rooter|drain|sewer|water heater/,
  hvac: /hvac|heating|cooling|air condition|furnace|heat pump|\bac\b|a\/c/,
  electrical: /electric/,
};
const tradeOf = lead => {
  const hay = `${lead.tags.join(" | ")} | ${lead.name.toLowerCase()}`;
  return Object.keys(TRADES).filter(t => TRADES[t].test(hay));
};
// "Other": the rep types any trade. Matches the lead builder's niche tag or the business name,
// ignoring word endings, so "landscaping" finds "landscapers".
const stem = w => w.replace(/(ing|ers|er|s)$/, "");
function otherMatcher(text) {
  const words = String(text || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w.length > 1).map(stem).filter(w => w.length > 2);
  if (!words.length) return null;
  return lead => {
    const hay = `${lead.tags.join(" ")} ${lead.name}`.toLowerCase();
    return words.every(w => hay.includes(w));
  };
}

const MANIFEST = JSON.stringify({
  name: "Tuple Queue", short_name: "Queue", start_url: "/", display: "standalone",
  background_color: "#232326", theme_color: "#232326",
  icons: [{ src: "/icon-180.png?v=6", sizes: "180x180", type: "image/png" }, { src: "/icon-192.png?v=6", sizes: "192x192", type: "image/png", purpose: "any maskable" }, { src: "/icon-512.png?v=6", sizes: "512x512", type: "image/png", purpose: "any maskable" }],
});
// Minimal service worker so phones offer "Add to Home Screen". Always goes to the network.
const SW = `self.addEventListener("install", e => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => new Response("<h2 style='font-family:sans-serif;padding:24px'>You're offline. Reconnect to build your queue.</h2>", { headers: { "Content-Type": "text/html" } })));
});`;

// Runs GHL tag removals waiting in the store (released, expired or called leads).
// A few at a time, to stay well under GHL's 100 calls per 10 seconds.
async function eachLimited(list, n, fn) {
  const q = [...list];
  await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => { while (q.length) await fn(q.shift()); }));
}
async function finishJobs(env, store, jobs) {
  const done = [], failed = [];
  await eachLimited(jobs, 4, async j => {
    const r = await unqueue(env, j.id, j).catch(() => ({ ok: false }));
    if (r.booked) await store.markBooked(j.id);
    if (r.booked || r.noRedial) j.redial = false;
    (r.ok ? done : failed).push(j);
  });
  const again = await store.jobsDone(done, failed);
  // Leads grabbed again while their removal was running: put them back in the holder's dialer.
  for (const r of again) if (r.user) await requeue(env, r.id, r.user).catch(() => {});
  return { done: done.length, failed: failed.length };
}
async function runJobs(env, limit, tag = null) {
  const store = queueStore(env);
  let jobs = await store.pendingJobs(limit, tag);
  // Nothing of this rep's left: help clear everyone else's.
  if (!jobs.length && tag) jobs = await store.pendingJobs(limit);
  const r = await finishJobs(env, store, jobs);
  return { ran: jobs.length, done: r.done, left: await store.jobCount() };
}

// Rog 2026-12-18: a lead put On Hold that never books an appointment goes back to the pool
// ON_HOLD_DAYS (70) after it entered the stage. Leads that ever booked stay with their rep.
// Runs hourly, a few leads per run (Cloudflare caps calls per run), walking the stage with a cursor.
async function sweepOnHold(env, opts = {}) {
  const days = rules(env).onHoldDays;
  if (!days) return { off: true };
  const setup = await loadSetup(env);
  if (!setup.pipeline || !setup.holdStages.length) return { noStage: true };
  const store = queueStore(env), now = Date.now();
  let cur = (await store.onHoldCursor()) || { stage: 0, page: 1, next: 0 };
  if (cur.next > now && !opts.force) return { waiting: true };
  const maxChecks = opts.checks || 6, cutoff = now - days * 86400000;
  let checks = 0, freed = 0, kept = 0, pages = 0;
  while (pages < 3 && checks < maxChecks) {
    const st = setup.holdStages[cur.stage];
    if (!st) { cur = { stage: 0, page: 1, next: now + 6 * 3600000 }; break; }
    const { list, more } = await stageOpps(env, setup, st.id, cur.page); pages++;
    const old = list.filter(o => o.contactId && o.since && o.since < cutoff).map(o => o.contactId);
    const known = new Set(await store.onHoldKept(old));
    const todo = old.filter(id => !known.has(id) && !(cur.done || []).includes(id));
    for (const id of todo) {
      if (checks >= maxChecks) break;
      checks++;
      cur.done = [...(cur.done || []), id];
      const c = await getContact(env, id);
      if (c.error || c.gone || !c.contact.assignedTo) continue;
      // In someone's queue right now: they're working it. The next pass looks again.
      if (await store.inLiveQueue(id)) continue;
      const booked = await everBooked(env, id);
      if (booked === null) continue;
      if (booked) { await store.onHoldKeep(id); kept++; continue; }
      const r = await toPool(env, id, c.contact, days);
      if (r.ok) { await store.onHoldFree(id); freed++; }
    }
    if (checks >= maxChecks && todo.some(id => !(cur.done || []).includes(id))) break;
    cur.done = [];
    if (more) cur.page++; else { cur.stage++; cur.page = 1; }
  }
  await store.onHoldCursor(cur);
  return { checks, freed, kept, cursor: cur };
}

const NEW_MAX = 400;
// Rog 2026-12-22: a lead in a rep's queue must never belong to another rep. A few queued leads per
// cron run get their GHL owner re-read; if someone else owns one now (booked with another rep,
// reassigned by hand), it leaves this rep's queue and dialer, and its owner is left alone.
async function auditOwners(env, n) {
  const store = queueStore(env);
  const list = await store.auditNext(n);
  let dropped = 0;
  for (const h of list) {
    const o = await ownerNow(env, h.id);
    if (o.error) continue;
    if (o.gone || (o.owner && h.user && o.owner !== h.user)) { await store.dropHold(h.id, h.rep); dropped++; }
  }
  return { checked: list.length, dropped };
}

async function buildQueue(env, rep, input) {
  const zone = ZONES.includes(input.zone) ? input.zone : null;
  if (!zone) throw new Error("Pick a time zone.");
  const size = Math.round(Number(input.size));
  if (!(size >= 1 && size <= NEW_MAX)) throw new Error(`Pick 1 to ${NEW_MAX} new leads.`);
  const trade = ["roofing", "plumbing", "hvac", "electrical", "other"].includes(input.trade) ? input.trade : "all";
  const other = trade === "other" ? otherMatcher(input.otherTrade) : null;
  if (trade === "other" && !other) throw new Error("Type the trade you want to call, like landscaping or pest control.");
  const whales = ["skip", "include", "only"].includes(input.whales) ? input.whales : "skip";

  const setup = await loadSetup(env);
  if (!setup.fields.score) throw new Error('Can\'t find the "Lead Score" custom field in GHL.');
  const store = queueStore(env);
  // Expired holds go back first, so their leads show up in this search.
  await store.expire();
  await runJobs(env, 2);
  const pool = await fetchPool(env, setup, zone, Number(env.MAX_SEARCH_PAGES || 15), rep.user);

  const exclude = String(env.EXCLUDE_TAGS || "do not call,dnc,booked,client,customer,not interested,email sequence").toLowerCase().split(",").map(s => s.trim()).filter(Boolean);
  const skipped = { noPhone: 0, excluded: 0, trade: 0, whales: 0, ungraded: 0 };
  const candidates = [];
  for (const lead of pool.leads) {
    if (!lead.phone || lead.dnd) { skipped.noPhone++; continue; }
    if (lead.tags.some(t => exclude.includes(t))) { skipped.excluded++; continue; }
    if (trade === "other" ? !other(lead) : trade !== "all" && !tradeOf(lead).includes(trade)) { skipped.trade++; continue; }
    const w = isWhale(lead, env);
    lead.whale = w.whale ? w.why : "";
    if (whales === "skip" && w.whale) { skipped.whales++; continue; }
    if (whales === "only" && !w.whale) { skipped.whales++; continue; }
    if (lead.score == null) skipped.ungraded++;
    candidates.push(lead);
  }
  // Best first: Lead Score high to low, ungraded last, then fewer reviews (more room to help).
  candidates.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (a.reviews ?? 0) - (b.reviews ?? 0) || a.name.localeCompare(b.name));

  const r = await store.claim({ email: rep.email, name: rep.name, tag: rep.tag, user: rep.user, zone }, candidates.map(c => c.id), size, rules(env),
    candidates.filter(c => c.owner === rep.user).map(c => c.id));
  const byId = new Map(candidates.map(c => [c.id, c]));
  const fresh = new Set(r.fresh);
  return {
    zone, size, trade: trade === "other" ? String(input.otherTrade || "").trim().slice(0, 40).toLowerCase() : trade, whales,
    found: r.picked.length,
    asked: size,
    poolTotal: pool.leads.length,
    poolTruncated: pool.truncated,
    available: candidates.length - Object.values(r.counts).reduce((a, b) => a + b, 0),
    blocked: r.counts, skipped,
    released: r.released,
    tag: rep.tag,
    leads: r.picked.map((id, i) => {
      const c = byId.get(id);
      return { id, rank: i + 1, name: c.name, city: c.city, state: c.state, score: c.score, grade: c.grade, reviews: c.reviews, rating: c.rating, website: !!c.website, whale: c.whale, emailed: c.tags.includes(emailDoneTag(env)), isNew: fresh.has(id) };
    }),
  };
}

// Pipeline leads: people already worked (booked, no show, agreement sent...). One stage per call;
// the app calls once per stage the rep picked. Adds to the queue (never swaps other leads out),
// takes the rep's own leads plus unowned ones, and never changes or clears an owner.
const PIPELINE_MAX = 500;
// Everyone in a pipeline stage this rep may call (theirs or unowned, has a phone, not DNC), own first then score.
async function stageCandidates(env, rep, stageId) {
  const setup = await loadSetup(env);
  const stage = (setup.followStages || []).find(s => s.id === String(stageId || ""));
  if (!stage) throw new Error("That pipeline stage wasn't found. Refresh and pick it again.");
  const pool = await fetchPool(env, setup, null, Number(env.MAX_SEARCH_PAGES || 15), rep.user, stage);
  const dnc = ["do not call", "dnc"];
  const skipped = { noPhone: 0, excluded: 0 };
  const candidates = [];
  for (const lead of pool.leads) {
    if (!lead.phone || lead.dnd) { skipped.noPhone++; continue; }
    if (lead.tags.some(t => dnc.includes(t))) { skipped.excluded++; continue; }
    candidates.push(lead);
  }
  candidates.sort((a, b) => (b.owner === rep.user) - (a.owner === rep.user) || (b.score ?? -1) - (a.score ?? -1) || a.name.localeCompare(b.name));
  return { stage, pool, candidates, skipped };
}

// The people in one stage, for picking by hand. Leads in another rep's queue are left out.
async function stageLeads(env, rep, stageId) {
  const { stage, candidates } = await stageCandidates(env, rep, stageId);
  const store = queueStore(env);
  const view = await store.pipelineView(rep.email, candidates.map(c => c.id));
  const leads = candidates.filter(c => !view.blocked.includes(c.id)).slice(0, PIPELINE_MAX).map(c => ({
    id: c.id, name: c.name, person: c.person, city: c.city, state: c.state, score: c.score, grade: c.grade,
    reviews: c.reviews, rating: c.rating, mine: c.owner === rep.user, queued: view.queued.includes(c.id),
  }));
  return { stage: stage.name, leads };
}

async function buildPipeline(env, rep, input) {
  // Picked by hand (ids), a number, or "all".
  const picked = Array.isArray(input.ids) ? [...new Set(input.ids.map(String))].slice(0, PIPELINE_MAX) : null;
  if (picked && !picked.length) throw new Error("Pick at least one person.");
  const all = !picked && input.size === "all";
  const size = picked ? picked.length : all ? PIPELINE_MAX : Math.round(Number(input.size));
  if (!(size >= 1 && size <= PIPELINE_MAX)) throw new Error(`Pick 1 to ${PIPELINE_MAX} leads, or All.`);
  const store = queueStore(env);
  await store.expire();
  await runJobs(env, 2);
  let { stage, pool, candidates, skipped } = await stageCandidates(env, rep, input.stageId);
  if (picked) { const want = new Set(picked); candidates = candidates.filter(c => want.has(c.id)); }
  const r = await store.claim({ email: rep.email, name: rep.name, tag: rep.tag, user: rep.user, zone: stage.name }, candidates.map(c => c.id), size, rules(env), [], true);
  const byId = new Map(candidates.map(c => [c.id, c]));
  const fresh = new Set(r.fresh);
  return {
    pipeline: true, zone: stage.name, stage: stage.name, size: all ? "all" : size, handPicked: !!picked, trade: "all",
    found: r.picked.length, asked: all ? r.picked.length : size,
    poolTotal: pool.leads.length, poolTruncated: pool.truncated,
    blocked: r.counts, skipped, released: 0, tag: rep.tag,
    leads: r.picked.map((id, i) => {
      const c = byId.get(id);
      return { id, rank: i + 1, name: c.name, city: c.city, state: c.state, score: c.score, grade: c.grade, reviews: c.reviews, rating: c.rating, website: !!c.website, whale: "", mine: c.owner === rep.user, stage: stage.name, isNew: fresh.has(id) };
    }),
  };
}

// Pipeline stages a rep can pull from, with how many open leads are theirs or unowned.
async function pipelineStages(env, rep) {
  const setup = await loadSetup(env);
  if (!setup.pipeline) return { stages: [] };
  const list = (setup.followStages || []).slice(0, 30);
  const counts = await Promise.all(list.map(s => stageCount(env, setup, s.id, rep.user).catch(() => null)));
  return { stages: list.map((s, i) => ({ id: s.id, name: s.name, count: counts[i] })) };
}

// Tags leads in rank order so the dialer gets the best ones first. Failed ones go back to the pool.
async function pushTags(env, rep, ids) {
  ids = ids.slice(0, 5);
  const store = queueStore(env);
  // A lead just released by another rep may still sit in their dialer: clear it there first,
  // so the GHL workflow sends it to this rep.
  const stale = await store.jobsFor(ids, rep.tag);
  if (stale.length) await finishJobs(env, store, stale);
  const results = [];
  for (const id of ids) {
    const r = await enqueue(env, id, rep.user).catch(e => ({ ok: false, data: { message: e.message } }));
    results.push({ id, ok: r.ok, taken: !!r.taken, note: r.ok ? "" : (r.data?.message || `Error ${r.status}`) });
  }
  // Another rep owns it now: drop it from this rep's queue and leave it (and its owner) alone.
  const taken = results.filter(r => r.taken).map(r => r.id);
  if (taken.length) await store.unclaim(rep.email, taken);
  const failed = results.filter(r => !r.ok && !r.taken).map(r => r.id);
  if (failed.length) {
    // Undo a half-done send: the owner may already be set (pipeline leads keep theirs).
    const keep = new Set(await store.pipelineIds(failed));
    await store.unclaim(rep.email, failed);
    for (const id of failed) await unqueue(env, id, { user: rep.user, removeTag: true, clearOwner: !keep.has(id) }).catch(() => {});
  }
  return { results };
}

// GHL workflow webhook: one call outcome. Sends the contact id and the outcome as custom data.
async function hook(env, request, url) {
  const key = url.searchParams.get("key") || request.headers.get("X-Hook-Key");
  if (!env.HOOK_KEY || key !== env.HOOK_KEY) return json({ error: "Bad key" }, 403);
  const b = await body(request);
  const cd = b.customData || b.custom_data || {};
  const id = cd.contact_id || cd.contactId || b.contact_id || b.contactId || b.contact?.id || b.id;
  // The disposition can arrive under any custom-data key with "outcome" or "dispo" in its name.
  const pick = o => Object.entries(o || {}).find(([k, v]) => /outcome|dispo/i.test(k) && v && typeof v === "string")?.[1];
  const raw = cd.outcome || cd.disposition || pick(cd) || b.outcome || b.disposition || pick(b) || b.callStatus || b.call_status || "";
  const outcome = outcomeOf(raw);
  if (!id || !outcome) return json({ ok: false, error: "Need a contact id and an outcome.", got: { id: !!id, outcome: raw } });
  const store = queueStore(env);
  // Email collected on a lead that isn't in anyone's queue (a rep's own lead): it stays with its owner.
  const meta = outcome === "email" ? { user: await ownerOf(env, String(id)).catch(() => null) } : {};
  const r = await store.outcome(String(id), outcome, rules(env), meta);
  return json({ ok: true, outcome, label: OUTCOME_LABELS[outcome], rep: r.rep || null, duplicate: !!r.duplicate, alreadyEmailed: !!r.repeatEmail });
}

// Where "Go to queue" sends the rep: their GHL Manual Actions page, filtered to them.
// Reps can see every rep's Manual Actions in GHL, so without the assignee filter "Let's Start"
// began with another rep's calls (Andrew got Jeff's queue, 2026-12-30).
export function manualActionsUrl(env, userId = "") {
  if (env.GHL_MANUAL_ACTIONS_URL) return env.GHL_MANUAL_ACTIONS_URL;
  if (!env.GHL_LOCATION_ID) return "";
  const app = String(env.GHL_APP_URL || "https://app.cheddarcrm.com").replace(/\/+$/, "");
  const base = `${app}/v2/location/${encodeURIComponent(env.GHL_LOCATION_ID)}/conversations/manual_actions`;
  return userId ? `${base}?type=workflow&workflow=&campaign=&assignee=${encodeURIComponent(userId)}` : base;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const appName = env.APP_NAME || "Tuple Queue";
    const ip = request.headers.get("CF-Connecting-IP") || "local";

    if (request.method === "GET" && (path === "/" || path === "/index.html")) {
      return new Response(PAGE, { headers: {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...(hubSsoOn(env) ? FRAME_HEADERS : { "X-Frame-Options": "DENY" }), "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex, nofollow",
      } });
    }
    if (request.method === "GET" && ASSETS[path]) {
      const a = ASSETS[path];
      return new Response(a.body(), { headers: { "Content-Type": a.type, "Cache-Control": "public, max-age=86400" } });
    }
    if (path === "/manifest.webmanifest") return new Response(MANIFEST, { headers: { "Content-Type": "application/manifest+json" } });
    if (path === "/sw.js") return new Response(SW, { headers: { "Content-Type": "text/javascript", "Cache-Control": "no-store" } });

    if (path === "/api/hook/outcome" && request.method === "POST") return hook(env, request, url);

    // One sign-in from the Tuple Hub: a signed 2-minute ticket becomes a normal session.
    if (path === "/sso" && request.method === "GET") {
      const who = await readHubTicket(env, url.searchParams.get("t"), url.hostname);
      if (!who) return new Response("This link has expired. Go back to the Tuple Hub and open it again.", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", ...FRAME_HEADERS } });
      const user = await hubUser(env, who.email, who.name);
      return new Response(null, { status: 302, headers: { Location: safeTo(url.searchParams.get("to")), "Set-Cookie": await sessionFor(env, user, true), "Cache-Control": "no-store", ...FRAME_HEADERS } });
    }
    if (path === "/api/login" && request.method === "POST") {
      if (await isLocked(env, ip)) return json({ error: "Too many tries. Wait 15 minutes and try again." }, 429);
      const { email, password, remember } = await body(request);
      const s = await login(env, email, password, remember !== false);
      if (!s) { await noteFailure(env, ip); return json({ error: "That email and password don't match." }, 401); }
      if (s.pending) return json({ error: "Your account is waiting for approval." }, 403);
      return json({ name: s.name }, 200, { "Set-Cookie": s.cookie });
    }
    // Setup check with no secrets revealed.
    if (path === "/api/health") {
      const users = env.ACCOUNTS ? await listUsers(env).catch(() => []) : [];
      return json({
        SESSION_SECRET: Boolean(env.SESSION_SECRET), OWNER_EMAIL: Boolean(env.OWNER_EMAIL), RESEND_API_KEY: Boolean(env.RESEND_API_KEY),
        TEAM_CODE: Boolean(env.TEAM_CODE), GHL_TOKEN: Boolean(env.GHL_TOKEN), GHL_LOCATION_ID: Boolean(env.GHL_LOCATION_ID),
        HOOK_KEY: Boolean(env.HOOK_KEY), QUEUE_WORKFLOW_ID: Boolean(env.QUEUE_WORKFLOW_ID),
        accounts: users.length ? `${users.length} (${users.filter(u => u.hasPassword).length} with a password)` : "none yet",
      });
    }
    if (path === "/api/forgot" && request.method === "POST") {
      const { email } = await body(request);
      const e = normEmail(email);
      if (!validEmail(e)) return json({ error: "Enter a valid email." }, 400);
      if (await tooManyLinks(env, ip)) return json({ error: "Too many requests. Wait 15 minutes and try again." }, 429);
      const user = await getUser(env, e);
      if (user) {
        const token = await makeToken(env, e, 30);
        const { html, text } = linkEmail({ appName, heading: user.hash ? "Reset your password" : "Set your password",
          body: `Click the button to choose a ${user.hash ? "new " : ""}password for ${appName}. The link works once and expires in 30 minutes.`,
          button: user.hash ? "Reset password" : "Set password", url: `${url.origin}/?reset=${token}`,
          note: "If you didn't ask for this, you can ignore this email. Your password stays the same." });
        try { await sendEmail(env, e, user.hash ? `Reset your ${appName} password` : `Set your ${appName} password`, html, text); }
        catch (err) { return json({ error: err.message }, 500); }
      }
      return json({ ok: true });
    }
    // Sign up with the team code: the rep is in right away. The owner removes access in Account.
    if (path === "/api/signup" && request.method === "POST") {
      const { name, email, password, code } = await body(request);
      const e = normEmail(email);
      if (!String(name || "").trim()) return json({ error: "Add your name." }, 400);
      if (!validEmail(e)) return json({ error: "Enter a valid email." }, 400);
      const problem = passwordProblem(password);
      if (problem) return json({ error: problem }, 400);
      if (await tooManyLinks(env, ip)) return json({ error: "Too many tries. Wait 15 minutes and try again." }, 429);
      if (!env.TEAM_CODE) return json({ error: "Sign-up isn't open yet. Ask your manager for an invite." }, 400);
      if (String(code || "").trim().toLowerCase() !== String(env.TEAM_CODE).trim().toLowerCase()) { await noteFailure(env, ip); return json({ error: "That team code isn't right. Ask your manager for it." }, 400); }
      const existing = await getUser(env, e);
      // An account that exists but has no password yet (the owner, or someone invited): email a set-password
      // link instead of letting a team code claim it.
      if (existing && !existing.hash) {
        const token = await makeToken(env, e, 30);
        const { html, text } = linkEmail({ appName, heading: "Set your password",
          body: `Your ${appName} account is ready. Click the button to choose your password. The link works once and expires in 30 minutes.`,
          button: "Set password", url: `${url.origin}/?reset=${token}`, note: "If you didn't ask for this, you can ignore this email." });
        try { await sendEmail(env, e, `Set your ${appName} password`, html, text); }
        catch (err) { return json({ error: err.message }, 500); }
        return json({ emailed: true, message: "You already have an account here. We just emailed you a link to set your password." });
      }
      if (existing) return json({ error: "That email already has an account. Sign in, or use Forgot password." }, 400);
      await addUser(env, e, name, { approved: true });
      const user = await setPassword(env, e, password);
      if (env.OWNER_EMAIL && env.RESEND_API_KEY) {
        const { html, text } = linkEmail({ appName, heading: "New rep signed up",
          body: `${user.name} (${e}) joined ${appName}. Their leads go to the GHL user with the same email. If their GHL email is different, link them under Account.`,
          button: "Open Tuple Queue", url: url.origin, note: "You can link a GHL user or remove access under Account." });
        await sendEmail(env, normEmail(env.OWNER_EMAIL), `New ${appName} rep: ${user.name}`, html, text).catch(() => {});
      }
      return json({ name: user.name }, 200, { "Set-Cookie": await sessionFor(env, user, true) });
    }
    if (path === "/api/reset-check" && request.method === "POST") {
      const { token } = await body(request);
      const email = await peekToken(env, token);
      return email ? json({ email }) : json({ error: "This link has expired or was already used. Ask for a new one." }, 400);
    }
    if (path === "/api/reset" && request.method === "POST") {
      const { token, password } = await body(request);
      const problem = passwordProblem(password);
      if (problem) return json({ error: problem }, 400);
      const email = await useToken(env, token);
      if (!email) return json({ error: "This link has expired or was already used. Ask for a new one." }, 400);
      const user = await setPassword(env, email, password);
      return json({ name: user.name }, 200, { "Set-Cookie": await sessionFor(env, user, true) });
    }
    if (path === "/api/logout" && request.method === "POST") return json({ ok: true }, 200, { "Set-Cookie": logoutCookie() });

    if (!path.startsWith("/api/")) return new Response("Not found", { status: 404 });

    // Everything below needs a signed-in account.
    if (request.headers.get("Origin") && new URL(request.headers.get("Origin")).host !== url.host) return json({ error: "Bad origin" }, 403);
    const signedIn = await currentRep(request, env);
    if (!signedIn) return json({ error: "Please log in again." }, 401);
    const rep = { ...signedIn, tag: await queueTagFor(env, signedIn.email) };
    // The rep's GHL user: linked by the owner, or matched by email.
    const ghlUser = async () => {
      const u = await getUser(env, rep.email);
      if (u?.ghlUserId) return u.ghlUserId;
      const match = (await ghlUsers(env)).find(g => g.email === normEmail(rep.email));
      if (!match) throw new Error(`There's no GHL user with ${rep.email}. Ask Rog to link your GHL user under Account.`);
      await setGhlUser(env, rep.email, match.id);
      return match.id;
    };

    try {
      if (path === "/api/me") {
        const stages = stageNames(env);
        // Rolling session: every time the app opens, the clock restarts (30 days if "Keep me signed in" was on).
        const renewed = await sessionFor(env, await getUser(env, rep.email), rep.remember);
        return json({ name: rep.name, email: rep.email, role: rep.role, tag: rep.tag, rules: rules(env), manualActionsUrl: manualActionsUrl(env, await ghlUser().catch(() => "")), zones: ZONES.map(z => ({ zone: z, stage: stages[z] })),
          status: await queueStore(env).repStatus(rep.email) }, 200, { "Set-Cookie": renewed });
      }
      if (path === "/api/queue/build" && request.method === "POST") {
        rep.user = await ghlUser();
        const input = await body(request);
        return json(input.stageId ? await buildPipeline(env, rep, input) : await buildQueue(env, rep, input));
      }
      if (path === "/api/queue/stage-leads" && request.method === "GET") { rep.user = await ghlUser(); return json(await stageLeads(env, rep, url.searchParams.get("stageId"))); }
      if (path === "/api/queue/stages" && request.method === "GET") { rep.user = await ghlUser(); return json(await pipelineStages(env, rep)); }
      if (path === "/api/queue/push" && request.method === "POST") {
        const { ids } = await body(request);
        if (!Array.isArray(ids) || !ids.length) return json({ error: "Nothing to send." }, 400);
        rep.user = await ghlUser();
        return json(await pushTags(env, rep, ids.map(String)));
      }
      // Clears this rep's released leads out of their GHL dialer, a few at a time.
      if (path === "/api/queue/cleanup" && request.method === "POST") return json(await runJobs(env, 6, rep.tag));
      if (path === "/api/queue/release" && request.method === "POST") {
        const { fresh } = await body(request).catch(() => ({}));
        const n = await queueStore(env).releaseRep(rep.email, !!fresh);
        return json({ released: n });
      }
      if (path === "/api/queue/status") return json(await queueStore(env).repStatus(rep.email));

      if (path === "/api/account/password" && request.method === "POST") {
        const { current, password } = await body(request);
        if (!(await checkPassword(env, rep.email, current))) return json({ error: "Your current password isn't right." }, 400);
        const problem = passwordProblem(password);
        if (problem) return json({ error: problem }, 400);
        const user = await setPassword(env, rep.email, password);
        return json({ ok: true }, 200, { "Set-Cookie": await sessionFor(env, user, rep.remember) });
      }

      // ---- Owner only ----
      if ((path.startsWith("/api/account/") || path.startsWith("/api/admin/")) && rep.role !== "admin") return json({ error: "Only the owner can do that." }, 403);
      if (path === "/api/admin/stats") return json(await queueStore(env).teamStats(url.searchParams.get("day")));
      if (path === "/api/admin/owner-audit" && request.method === "POST") { const b = await body(request); return json(await auditOwners(env, Math.min(40, Number(b.n) || 20))); }
      if (path === "/api/admin/onhold-sweep" && request.method === "POST") { const b = await body(request); return json(await sweepOnHold(env, { force: true, checks: Math.min(20, Number(b.checks) || 6) })); }
      if (path === "/api/admin/check") {
        const s = await loadSetup(env, true);
        const users = await ghlUsers(env, true).then(u => u.length).catch(e => e.message);
        return json({ pipeline: s.pipeline?.name || null, stages: Object.fromEntries(ZONES.map(z => [z, s.stages[z]?.name || null])), scoreField: !!s.fields.score,
          reviewField: !!s.fields.reviews, workflowId: !!env.QUEUE_WORKFLOW_ID, hookKey: !!env.HOOK_KEY, ghlUsers: users, queueTag: String(env.QUEUE_TAG || "call queue") });
      }
      if (path === "/api/admin/remove-leads" && request.method === "POST") {
        // Owner: take leads out of the queue for good, like a Not a Fit call (Rog 2026-12-22, supply houses).
        const b = await body(request);
        const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean).slice(0, 100);
        if (!ids.length) return json({ error: "Add contact ids." }, 400);
        const done = ["not_fit", "bad"].includes(b.outcome) ? b.outcome : "not_fit";
        const store = queueStore(env), results = [];
        for (const id of ids) results.push({ id, ...(await store.adminRemove(id, done)) });
        return json({ ok: true, removed: results.length, held: results.filter(r => r.held).length, results });
      }
      if (path === "/api/admin/reset-lead" && request.method === "POST") {
        const { id } = await body(request);
        if (!id) return json({ error: "Add a contact id." }, 400);
        await queueStore(env).resetLead(String(id));
        return json({ ok: true });
      }
      if (path === "/api/account/users") {
        const users = await listUsers(env);
        const ghl = await ghlUsers(env, true).catch(() => []);
        return json({ users: users.map(u => ({ ...u, ghlName: ghl.find(g => g.id === u.ghlUserId)?.name || "", ghlMatch: ghl.find(g => g.email === u.email)?.name || "" })),
          ghlUsers: ghl.map(g => ({ id: g.id, name: g.name, email: g.email })) });
      }
      if (path === "/api/account/ghl-user" && request.method === "POST") {
        const { email, ghlUserId } = await body(request);
        await setGhlUser(env, email, ghlUserId);
        return json({ ok: true });
      }
      if (path === "/api/account/tag" && request.method === "POST") {
        const { email, tag } = await body(request);
        const u = await setQueueTag(env, email, tag);
        return json({ ok: true, tag: u.queueTag });
      }
      if (path === "/api/account/invite" && request.method === "POST") {
        const { email, name } = await body(request);
        const e = normEmail(email);
        if (!validEmail(e)) return json({ error: "Enter a valid email." }, 400);
        await addUser(env, e, name);
        const token = await makeToken(env, e, 72 * 60);
        const { html, text } = linkEmail({ appName, heading: `You're invited to ${appName}`,
          body: `${rep.name} added you to ${appName}. Click the button to choose your password. The link expires in 3 days.`,
          button: "Set my password", url: `${url.origin}/?reset=${token}`, note: `After that, sign in at ${url.origin} with this email.` });
        try { await sendEmail(env, e, `You're invited to ${appName}`, html, text); }
        catch (err) { return json({ ok: true, warning: `Account added, but the email didn't send: ${err.message}` }); }
        return json({ ok: true });
      }
      if (path === "/api/account/approve" && request.method === "POST") {
        const { email } = await body(request);
        await approveUser(env, email);
        return json({ ok: true });
      }
      if (path === "/api/account/remove" && request.method === "POST") {
        const { email } = await body(request);
        await queueStore(env).releaseRep(normEmail(email));
        await removeUser(env, email);
        return json({ ok: true });
      }
      return json({ error: "Not found" }, 404);
    } catch (e) {
      return json({ error: e.message || "Something went wrong." }, 500);
    }
  },

  // Every 2 minutes: expired holds go back to the pool and leave the rep's dialer.
  async scheduled(event, env, ctx) {
    // Hourly (the :16 run of the 2-minute cron; the free plan allows only 5 crons per account):
    // On Hold leads that never booked go back to the pool after ON_HOLD_DAYS.
    if (new Date(event.scheduledTime || Date.now()).getUTCMinutes() === 16 && env.GHL_TOKEN) await sweepOnHold(env).catch(() => {});
    await queueStore(env).expire();
    if (env.GHL_TOKEN) await runJobs(env, 7);
    if (env.GHL_TOKEN && new Date(event.scheduledTime || Date.now()).getUTCMinutes() !== 16) await auditOwners(env, 6).catch(() => {});
  },
};

export { Admin } from "./admin.js";
