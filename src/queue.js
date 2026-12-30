// Who is holding which lead, call outcomes, rest periods and per-rep stats.
// One Durable Object holds it all, so two reps building at the same moment can never
// grab the same lead: each build runs start to finish before the next one starts.
import { DurableObject } from "cloudflare:workers";

const DAY = 86400000, HOUR = 3600000;
const CLEARED_HOURS = 24; // "Start fresh" keeps the cleared leads out of that rep's builds this long.

import { rules } from "./rules.js";
export { rules };

import { outcomeOf, OUTCOME_LABELS } from "./outcomes.js";
export { outcomeOf, OUTCOME_LABELS };

const today = (t = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(new Date(t));

export class QueueState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.leads = new Map();   // contactId -> state
    this.jobs = new Map();    // contactId -> { tag, at }  (tag to remove in GHL)
    ctx.blockConcurrencyWhile(async () => {
      for (const [k, v] of await ctx.storage.list({ prefix: "l:" })) this.leads.set(k.slice(2), v);
      for (const [k, v] of await ctx.storage.list({ prefix: "j:" })) this.jobs.set(k.slice(2), v);
    });
  }

  _save(id) {
    const s = this.leads.get(id);
    if (s) this.ctx.storage.put("l:" + id, s); else this.ctx.storage.delete("l:" + id);
  }
  // A GHL cleanup for one lead. tag = the rep it belonged to; user = their GHL user id.
  // removeTag: take it out of the dialer. clearOwner: unassign it (unless booked).
  _job(id, tag, notBefore = 0, opts = {}) {
    if (!tag) return;
    const old = this.jobs.get(id);
    // Pipeline leads (booked, no show, agreement out...) always keep their owner.
    const keep = !!this.leads.get(id)?.pipeline;
    const j = { tag, user: opts.user || null, removeTag: opts.removeTag !== false, clearOwner: !!opts.clearOwner && !keep, emailDone: !!opts.emailDone, redial: !!opts.redial, at: Date.now(), notBefore };
    if (old && !old.started && old.user === j.user) { j.removeTag = j.removeTag || old.removeTag; j.emailDone = j.emailDone || !!old.emailDone; }
    this.jobs.set(id, j); this.ctx.storage.put("j:" + id, j);
  }
  // For the stage picker: which of these are already in this rep's queue, and which another rep holds (or DNC/bad).
  async pipelineView(email, ids) {
    const now = Date.now(), queued = [], blocked = [];
    for (const id of ids) {
      const h = this.leads.get(id)?.hold;
      if (h && h.until > now && h.rep === email && h.kind === "queue") queued.push(id);
      else if (this._blocked(id, email, now, true)) blocked.push(id);
    }
    return { queued, blocked };
  }
  async pipelineIds(ids) { return ids.filter(id => this.leads.get(id)?.pipeline); }
  async markBooked(id) {
    const s = this.leads.get(id) || { tries: 0 };
    s.done = "booked"; s.hold = null; this.leads.set(id, s); this._save(id);
  }
  _unjob(id) { this.jobs.delete(id); this.ctx.storage.delete("j:" + id); }

  // Why a lead can't go in this rep's queue right now (null = free).
  _blocked(id, email, now, pipeline = false) {
    const s = this.leads.get(id);
    if (!s) return null;
    if (pipeline) {
      // Pipeline leads: booked or resting doesn't matter, only DNC / bad numbers and other reps' holds.
      if (s.done === "dnc" || s.done === "bad" || s.done === "not_fit") return s.done;
      if (s.hold && s.hold.until > now && s.hold.rep !== email) return s.hold.kind === "queue" ? "held" : s.hold.kind;
      return null;
    }
    if (s.done) return s.done;
    // In a rep's 2-week email sequence: theirs, nobody else's (not even a fresh queue of their own).
    if (s.hold?.kind === "email" && s.hold.until > now) return "email";
    if (s.restUntil && s.restUntil > now) return "resting";
    if (s.cleared?.rep === email && s.cleared.until > now && !(s.hold && s.hold.until > now)) return "cleared";
    if (s.hold && s.hold.until > now) {
      if (s.hold.kind === "callback") return "callback";
      if (s.hold.rep !== email) return "held";
    }
    return null;
  }

  // Builds a rep's queue from candidates already sorted best first.
  // Adds to their queue; leads already in it are left alone.
  async claim(rep, candidateIds, n, cfg, ownedIds = [], pipeline = false) {
    const now = Date.now();
    const owned = new Set(ownedIds);
    const picked = [], counts = { held: 0, resting: 0, callback: 0, email: 0, booked: 0, dnc: 0, bad: 0, owned: 0 };
    for (const id of candidateIds) {
      // Owned by this rep but not in their current queue: theirs for another reason (booked). Skip.
      const h = this.leads.get(id)?.hold;
      if (owned.has(id) && !(h?.kind === "queue" && h.rep === rep.email && h.until > now)) { counts.owned++; continue; }
      // Already in this rep's queue: adding never re-picks or erases it, it just stays.
      if (h?.kind === "queue" && h.rep === rep.email && h.until > now) { counts.queued = (counts.queued || 0) + 1; continue; }
      const why = this._blocked(id, rep.email, now, pipeline);
      if (why) { counts[why] = (counts[why] || 0) + 1; continue; }
      if (picked.length < n) picked.push(id);
    }
    const pickedSet = new Set(picked);
    // This rep's current queue (unexpired queue holds).
    const mine = [];
    // Every build ADDS to the queue (Rog 2026-12-17): nothing already in it is released or erased.
    let released = 0;
    for (const id of mine) {
      if (pickedSet.has(id)) continue;
      const s = this.leads.get(id);
      const user = s.hold?.user || rep.user;
      s.hold = null; this._save(id); this._job(id, rep.tag, 0, { user, clearOwner: true }); released++;
    }
    const fresh = [];
    picked.forEach((id, i) => {
      { const t = this.leads.get(id) || { tries: 0 }; t.pipeline = pipeline; this.leads.set(id, t); }
      const s = this.leads.get(id) || { tries: 0 };
      const already = s.hold?.kind === "queue" && s.hold.rep === rep.email && s.hold.until > now;
      // A lead still waiting on a tag removal for this same rep keeps its tag: nothing to re-add.
      const job = this.jobs.get(id);
      let pendingSameTag = job?.tag === rep.tag;
      // Not started yet: cancel it, the tag stays on. Already running: leave it; when it finishes
      // the runner puts the tag back (see jobsDone).
      if (pendingSameTag && !job.started && !job.redial) this._unjob(id);
      // An expired hold the cleanup job hasn't reached yet: the old tag is still on the lead.
      const prev = s.hold;
      if (prev?.kind === "queue" && prev.until <= now) {
        if (prev.tag === rep.tag) pendingSameTag = true; else this._job(id, prev.tag, 0, { user: prev.user, clearOwner: true });
      }
      // Pipeline leads are the rep's own: they stay in the queue until called or released, no expiry.
      s.hold = { kind: "queue", rep: rep.email, name: rep.name, tag: rep.tag, user: rep.user, at: now, until: now + (pipeline ? 3650 * 24 : cfg.holdHours) * HOUR, rank: i + 1 };
      this.leads.set(id, s); this._save(id);
      if (!already && !pendingSameTag) fresh.push(id);
    });
    await this.ctx.storage.put("rep:" + rep.email, { zone: rep.zone, builtAt: now, size: picked.length, until: now + cfg.holdHours * HOUR });
    return { picked, fresh, released, counts };
  }

  // Undo for leads that couldn't be tagged in GHL, so they go straight back to the pool.
  // Owner audit: the next n live queue holds, round robin (cursor = last id checked).
  async auditNext(n) {
    const now = Date.now();
    const live = [...this.leads].filter(([, s]) => s.hold && s.hold.until > now && s.hold.user && (s.hold.kind === "queue" || s.hold.kind === "callback")).map(([id, s]) => ({ id, rep: s.hold.rep, user: s.hold.user })).sort((a, b) => a.id < b.id ? -1 : 1);
    if (!live.length) return [];
    const cur = (await this.ctx.storage.get("audit:cursor")) || "";
    let i = live.findIndex(h => h.id > cur); if (i < 0) i = 0;
    const out = [];
    for (let k = 0; k < Math.min(n, live.length); k++) out.push(live[(i + k) % live.length]);
    await this.ctx.storage.put("audit:cursor", out[out.length - 1].id);
    return out;
  }
  // Another rep owns this lead now: out of this rep's queue and dialer; the GHL owner is not touched.
  async dropHold(id, email) {
    const s = this.leads.get(id);
    if (!s?.hold || s.hold.rep !== email) return;
    const h = s.hold;
    s.hold = null; this._save(id);
    if (h.tag) this._job(id, h.tag, 0, { user: h.user, removeTag: h.kind === "queue", clearOwner: false });
    else this._unjob(id);
  }
  async unclaim(email, ids) {
    for (const id of ids) {
      const s = this.leads.get(id);
      if (s?.hold?.rep === email && s.hold.kind === "queue") { s.hold = null; this._save(id); }
    }
  }

  // Rep empties their queue now.
  // fresh = "Clear my queue and start fresh" (Rog 2026-12-30): the cleared new leads also stay out
  // of this rep's next builds for CLEARED_HOURS, so the fresh list never pulls them straight back.
  async releaseRep(email, fresh = false) {
    const now = Date.now();
    let n = 0;
    for (const [id, s] of this.leads) {
      if (s.hold?.kind === "queue" && s.hold.rep === email && s.hold.until > now) {
        this._job(id, s.hold.tag, 0, { user: s.hold.user, clearOwner: true }); s.hold = null;
        if (fresh && !s.pipeline) s.cleared = { rep: email, until: now + CLEARED_HOURS * 3600e3 };
        this._save(id); n++;
      }
    }
    await this.ctx.storage.delete("rep:" + email);
    return n;
  }

  // Offboarding (Onboard tool): queue holds go back to the pool like a release; Follow Up and
  // Email Collected holds are hot leads, so their ids go back to Onboard (which reassigns the owner).
  async offboardRep(email) {
    const now = Date.now();
    const released = await this.releaseRep(email);
    const hot = [];
    for (const [id, s] of this.leads) {
      if ((s.hold?.kind === "callback" || s.hold?.kind === "email") && s.hold.rep === email && s.hold.until > now) { hot.push(id); s.hold = null; this._save(id); }
    }
    return { released, hot };
  }

  // A call outcome from GHL. Returns the tag to remove (if any) and what happened.
  async outcome(id, outcome, cfg, meta = {}) {
    const now = Date.now();
    const s = this.leads.get(id) || { tries: 0 };
    // GHL can send the same webhook twice: ignore a repeat of the same outcome within 1 minute (a real redial takes longer).
    if (s.last && s.last.outcome === outcome && now - s.last.at < 60000) return { duplicate: true, rep: s.last.rep };
    const holder = s.hold?.rep || meta.repEmail || null;
    const holderName = s.hold?.name || meta.repName || null;
    const tag = s.hold?.tag || meta.tag || null;
    const user = s.hold?.user || meta.user || null;
    // A lead in its email sequence stays with that rep through any other call result,
    // unless it's booked, Do Not Call or a bad number.
    const emailHold = s.hold?.kind === "email" && s.hold.until > now ? s.hold : null;
    const liveHold = s.hold && s.hold.until > now ? s.hold : null;
    let redial = false;
    s.last = { outcome, at: now, rep: holder, name: holderName };
    s.hold = null;
    let repeatEmail = false;
    switch (outcome) {
      case "booked": s.done = "booked"; break;
      case "dnc": s.done = "dnc"; break;
      case "bad": s.done = "bad"; break;
      case "not_fit": s.done = "not_fit"; break;
      case "not_interested": s.restUntil = now + cfg.notInterestedDays * DAY; s.tries = 0; break;
      case "callback":
        s.hold = { kind: "callback", rep: holder, name: holderName, tag, user, at: now, until: now + cfg.callbackDays * DAY };
        break;
      case "email":
        if (emailHold) { s.hold = emailHold; break; }
        // Already went through the sequence once: no second sequence. Treat it as a Follow Up.
        if (s.emailDone) {
          repeatEmail = true;
          s.hold = { kind: "callback", rep: holder, name: holderName, tag, user, at: now, until: now + cfg.callbackDays * DAY };
          break;
        }
        s.hold = { kind: "email", rep: holder, name: holderName, tag, user, at: now, until: now + cfg.emailDays * DAY };
        s.emailAt = now;
        break;
      default: // no answer, voicemail, gatekeeper, talked with no result
        // No rest (Rog 2026-12-17): the lead stays in the rep's queue and goes back to the end of
        // their Manual Actions, so they can dial it again today. After maxDials in one hold it
        // goes back to the pool right away. A Follow Up hold just stays a Follow Up.
        s.tries = (s.tries || 0) + 1;
        delete s.restUntil;
        if (liveHold?.kind === "queue") {
          const dials = (liveHold.dials || 0) + 1;
          if (dials < cfg.maxDials) { s.hold = { ...liveHold, dials }; redial = true; }
        } else if (liveHold?.kind === "callback") s.hold = liveHold;
    }
    if (emailHold && !s.done) s.hold = emailHold;
    this.leads.set(id, s); this._save(id);
    const keepOwner = ["booked", "callback", "email"].includes(outcome) || !!(emailHold && !s.done) || redial || s.hold?.kind === "callback";
    // Take it out of the rep's dialer 15 minutes later, so the dialer isn't disturbed mid-call.
    // Booked and Follow Up leads keep the rep as owner; the rest go back to unassigned.
    // A redial goes back in the dialer a couple of minutes after the call (once the post-call screen is done).
    if (tag && redial) this._job(id, tag, now + (outcome === "gatekeeper" ? cfg.gatekeeperMinutes : cfg.redialMinutes) * 60000, { user, redial: true });
    else if (tag) this._job(id, tag, now + cfg.outcomeCleanupMinutes * 60000, { user, clearOwner: !keepOwner });
    // Per-rep daily stats.
    const key = `stat:${today(now)}:${holder || "unknown"}`;
    const st = (await this.ctx.storage.get(key)) || { name: holderName, calls: 0 };
    st.calls++; st[outcome] = (st[outcome] || 0) + 1; if (holderName) st.name = holderName;
    await this.ctx.storage.put(key, st);
    return { tag, rep: holder, state: s, repeatEmail };
  }

  // Owner reset for one lead (for example a booking that fell through).
  // On Hold sweep bookkeeping: cursor, leads known to have booked (they stay with the rep), freeing a lead.
  async onHoldCursor(v) { if (v !== undefined) await this.ctx.storage.put("oh:cursor", v); return (await this.ctx.storage.get("oh:cursor")) || null; }
  async onHoldKept(ids) {
    const got = await this.ctx.storage.get(ids.map(id => "ohk:" + id));
    return ids.filter(id => got.has("ohk:" + id) || this.leads.get(id)?.done === "booked");
  }
  async onHoldKeep(id) { await this.ctx.storage.put("ohk:" + id, Date.now()); }
  async inLiveQueue(id) { const h = this.leads.get(id)?.hold; return !!(h && h.until > Date.now()); }
  async onHoldFree(id) {
    const s = this.leads.get(id);
    if (s) { s.hold = null; s.pipeline = false; this._save(id); }
    this._unjob(id);
  }
  async resetLead(id) { this.leads.delete(id); this._save(id); }
  // Owner removes a lead for good (e.g. a supply house) without a call: no rep stats change.
  // A rep holding it loses it from their dialer and as owner right away.
  async adminRemove(id, done = "not_fit") {
    const s = this.leads.get(id) || {};
    const h = s.hold && s.hold.until > Date.now() ? s.hold : null;
    s.done = done; s.hold = null; s.pipeline = false;
    this.leads.set(id, s); this._save(id);
    if (h?.tag) this._job(id, h.tag, 0, { user: h.user, clearOwner: true });
    return { held: !!h, rep: h?.name || h?.rep || null };
  }

  // Expired queue holds go back to the pool; their tags join the removal list.
  async expire() {
    const now = Date.now();
    let n = 0;
    for (const [id, s] of this.leads) {
      if (s.hold && s.hold.until <= now) {
        if (s.hold.kind === "queue") { this._job(id, s.hold.tag, 0, { user: s.hold.user, clearOwner: true }); n++; }
        // A Follow Up hold ran out: the lead stops being this rep's (its tag is already gone).
        else if (s.hold.kind === "callback" && s.hold.user) this._job(id, s.hold.tag || "callback", 0, { user: s.hold.user, removeTag: false, clearOwner: true });
        // Two weeks of emails with no booking: mark it in GHL (tag + note) so no rep restarts the
        // sequence, then it goes back to the pool (owner cleared unless it has an appointment).
        else if (s.hold.kind === "email") { s.emailDone = now; this._job(id, s.hold.tag || "email", 0, { user: s.hold.user, removeTag: false, clearOwner: true, emailDone: true }); }
        s.hold = null; this._save(id);
      }
    }
    return n;
  }

  // Tag removals waiting to run in GHL. Optionally only one rep's.
  // Hands out due jobs and stamps them as started.
  async pendingJobs(limit, tag = null) {
    const now = Date.now(), out = [];
    for (const [id, j] of this.jobs) {
      if (out.length >= limit) break;
      if (tag && j.tag !== tag) continue;
      if (j.notBefore && j.notBefore > now) continue;
      if (j.started && now - j.started < 120000) continue; // another runner has it
      j.started = now; this.ctx.storage.put("j:" + id, j);
      out.push({ id, tag: j.tag, user: j.user, removeTag: j.removeTag, clearOwner: j.clearOwner, emailDone: j.emailDone, redial: j.redial, started: now });
    }
    return out;
  }
  // Finishes jobs. Returns leads that were put in a queue WHILE their removal was running:
  // those need their holder's tag put back on (remove + add, so GHL re-runs the workflow).
  async jobsDone(list, failed = []) {
    const requeue = [];
    for (const { id, tag, started, redial } of list) {
      if (this.jobs.get(id)?.tag === tag) this._unjob(id);
      const h = this.leads.get(id)?.hold;
      const live = h?.kind === "queue" && h.until > Date.now();
      // Re-claimed while the removal ran, or a no-answer redial for the same rep: back in their dialer.
      if (live && ((started && h.at >= started) || (redial && h.tag === tag))) requeue.push({ id, tag: h.tag, user: h.user });
    }
    for (const { id, tag } of failed) { const j = this.jobs.get(id); if (j?.tag === tag) { delete j.started; this.ctx.storage.put("j:" + id, j); } }
    return requeue;
  }
  async jobCount() { return this.jobs.size; }
  // Pending removals of OTHER reps' tags on these leads (must run before the new rep's tag goes on).
  async jobsFor(ids, tag) {
    const now = Date.now();
    return ids.filter(id => this.jobs.has(id) && this.jobs.get(id).tag !== tag).map(id => {
      const j = this.jobs.get(id); j.started = now; this.ctx.storage.put("j:" + id, j);
      return { id, tag: j.tag, user: j.user, removeTag: j.removeTag, clearOwner: j.clearOwner, emailDone: j.emailDone, redial: j.redial, started: now };
    });
  }

  // A rep's current queue and today's numbers.
  async repStatus(email) {
    const now = Date.now();
    const held = [];
    for (const [id, s] of this.leads) if (s.hold?.kind === "queue" && s.hold.rep === email && s.hold.until > now) held.push({ id, rank: s.hold.rank, until: s.hold.until, pipe: !!s.pipeline });
    held.sort((a, b) => a.rank - b.rank);
    const callbacks = [...this.leads.values()].filter(s => s.hold?.kind === "callback" && s.hold.rep === email && s.hold.until > now).length;
    const emailing = [...this.leads.values()].filter(s => s.hold?.kind === "email" && s.hold.rep === email && s.hold.until > now).length;
    const meta = (await this.ctx.storage.get("rep:" + email)) || null;
    const stats = (await this.ctx.storage.get(`stat:${today(now)}:${email}`)) || { calls: 0 };
    const fresh = held.filter(h => !h.pipe);
    return { held: held.length, pipeline: held.length - fresh.length, until: fresh.length ? Math.max(...fresh.map(h => h.until)) : null, zone: meta?.zone || null, builtAt: meta?.builtAt || null, callbacks, emailing, today: stats };
  }

  // Owner view: today's (or a given day's) numbers for every rep, plus pool health.
  async teamStats(day) {
    const d = day || today();
    const rows = [];
    for (const [k, v] of await this.ctx.storage.list({ prefix: `stat:${d}:` })) rows.push({ email: k.split(":").slice(2).join(":"), ...v });
    const now = Date.now();
    let held = 0, resting = 0, callbacks = 0, emailing = 0, booked = 0, dnc = 0;
    for (const s of this.leads.values()) {
      if (s.done === "booked") booked++;
      else if (s.done) dnc++;
      else if (s.hold?.kind === "queue" && s.hold.until > now) held++;
      else if (s.hold?.kind === "callback" && s.hold.until > now) callbacks++;
      else if (s.hold?.kind === "email" && s.hold.until > now) emailing++;
      else if (s.restUntil > now) resting++;
    }
    return { day: d, reps: rows, pool: { held, resting, callbacks, emailing, booked, removed: dnc, tracked: this.leads.size, tagRemovalsWaiting: this.jobs.size } };
  }
}

const stub = env => env.QUEUE.get(env.QUEUE.idFromName("queue"));
export const queueStore = stub;
